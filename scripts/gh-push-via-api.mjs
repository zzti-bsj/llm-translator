#!/usr/bin/env node
/**
 * 通过 GitHub REST API 推送当前分支。
 *
 * 为什么需要它：这台机器直连 github.com:443 不通（git push 会超时），
 * 但 api.github.com 可以访问，所以用 Git Data API 把本地提交原样重放上去：
 * 上传 blob → 建 tree → 建 commit（保留 author/date 和父子关系）→ 更新 ref。
 *
 * 用法：
 *   node scripts/gh-push-via-api.mjs                 # 用 origin 的仓库，推当前分支
 *   node scripts/gh-push-via-api.mjs --branch main
 *   node scripts/gh-push-via-api.mjs --repo owner/name
 *
 * Token 来源：环境变量 GITHUB_TOKEN，或 ~/.git-credentials 里 github.com 那条。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const argOf = (name, def = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const branch = argOf('--branch', execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim());
const fresh = args.includes('--fresh'); // 忽略远端历史，从空父提交重放整条链（清掉重复历史用）

function git(cmdArgs, opts = {}) {
  return execFileSync('git', cmdArgs, { maxBuffer: 64 * 1024 * 1024, ...opts });
}

function readToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  const file = path.join(os.homedir(), '.git-credentials');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.trim().match(/^https:\/\/([^:]+):([^@]+)@github\.com/);
      if (m) return m[2];
    }
  }
  throw new Error('没有找到 GitHub token（GITHUB_TOKEN 或 ~/.git-credentials）');
}

function repoFromOrigin() {
  let url = '';
  try {
    url = git(['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  } catch {
    /* 没有 origin */
  }
  const m = url.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/);
  if (!m) throw new Error(`解析不出仓库（origin=${url || '无'}），请用 --repo owner/name`);
  return `${m[1]}/${m[2]}`;
}

const token = readToken();
const repo = argOf('--repo', repoFromOrigin());
const api = async (method, endpoint, body) => {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'gh-push-via-api',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  if (!res.ok) {
    throw new Error(`${method} ${endpoint} → ${res.status} ${json?.message || text.slice(0, 200)}`);
  }
  return json;
};

function lsTree(commit) {
  const out = git(['ls-tree', '-r', '-z', commit]).toString('utf8');
  return out
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta, p] = line.split('\t');
      const [mode, type, sha] = meta.split(' ');
      return { mode, type, sha, path: p };
    })
    .filter((e) => e.type === 'blob');
}

function commitMeta(commit) {
  const fmt = '%an%n%ae%n%ad%n%cn%n%ce%n%cd%n%B';
  const [an, ae, ad, cn, ce, cd, ...rest] = git(['show', '-s', `--format=${fmt}`, '--date=iso-strict', commit], {
    encoding: 'utf8',
  }).split('\n');
  return {
    author: { name: an, email: ae, date: ad },
    committer: { name: cn, email: ce, date: cd },
    message: rest.join('\n').trimEnd(),
  };
}

async function main() {
  console.log(`仓库：${repo}，分支：${branch}`);
  const commits = git(['rev-list', '--reverse', branch], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  console.log(`本地提交：${commits.length} 个`);

  // 远端当前指向哪（空仓库就是没有）
  let remoteHead = null;
  try {
    const ref = await api('GET', `/repos/${repo}/git/ref/heads/${branch}`);
    remoteHead = ref.object.sha;
  } catch {
    remoteHead = null;
  }
  let refExists = Boolean(remoteHead);

  // 空仓库：Git Data API 会返回 409 "Git Repository is empty"，
  // 先用 Contents API 塞一个占位提交把仓库激活，稍后把 main 强推到本地历史（占位提交变成孤儿对象）
  if (!refExists) {
    try {
      await api('PUT', `/repos/${repo}/contents/.bootstrap`, {
        message: 'bootstrap',
        content: Buffer.from('').toString('base64'),
      });
    } catch (err) {
      if (!/422|already exists/i.test(String(err?.message || ''))) throw err;
    }
    refExists = true;
    console.log('空仓库：已建占位提交激活，稍后 main 会强推到本地历史（占位提交丢弃）');
  }

  const localHead = git(['rev-parse', branch], { encoding: 'utf8' }).trim();
  if (remoteHead === localHead && !fresh) {
    console.log('远端已经和本地一致，不用推');
    return;
  }

  // API 重建的 commit sha 和本地不同，但 tree 相同 —— 用 tree 对齐「远端已经推到哪一个本地提交」，
  // 只推它之后的提交（不然每推一次把整条历史重放一遍，远端会堆出重复提交）。
  let baseIndex = -1;
  if (remoteHead && !fresh) {
    const remoteCommit = await api('GET', `/repos/${repo}/git/commits/${remoteHead}`);
    for (let i = commits.length - 1; i >= 0; i--) {
      const treeSha = git(['rev-parse', `${commits[i]}^{tree}`], { encoding: 'utf8' }).trim();
      if (treeSha === remoteCommit.tree.sha) {
        baseIndex = i;
        break;
      }
    }
  }
  const toPush = baseIndex >= 0 ? commits.slice(baseIndex + 1) : commits;
  let parent = baseIndex >= 0 ? remoteHead : null;
  if (baseIndex >= 0) console.log(`远端已推到本地第 ${baseIndex + 1} 个提交，只推后面 ${toPush.length} 个`);
  else console.log(`将重放全部 ${toPush.length} 个提交${fresh ? '（--fresh：忽略远端历史）' : ''}`);

  const blobCache = new Map(); // 本地 blob sha → 远端 blob sha
  for (let i = 0; i < toPush.length; i++) {
    const commit = toPush[i];
    const entries = lsTree(commit);
    const tree = [];
    for (const e of entries) {
      let remoteSha = blobCache.get(e.sha);
      if (!remoteSha) {
        const content = git(['cat-file', 'blob', e.sha], { encoding: 'buffer' });
        const blob = await api('POST', `/repos/${repo}/git/blobs`, {
          content: content.toString('base64'),
          encoding: 'base64',
        });
        remoteSha = blob.sha;
        blobCache.set(e.sha, remoteSha);
      }
      tree.push({ path: e.path, mode: e.mode, type: 'blob', sha: remoteSha });
    }

    const meta = commitMeta(commit);
    const createdTree = await api('POST', `/repos/${repo}/git/trees`, { tree });
    const createdCommit = await api('POST', `/repos/${repo}/git/commits`, {
      message: meta.message,
      tree: createdTree.sha,
      parents: parent ? [parent] : [],
      author: meta.author,
      committer: meta.committer,
    });
    parent = createdCommit.sha;
    console.log(`  [${i + 1}/${toPush.length}] ${commit.slice(0, 7)} → ${parent.slice(0, 7)}  ${meta.message.split('\n')[0].slice(0, 60)}`);
  }

  if (refExists) {
    await api('PATCH', `/repos/${repo}/git/refs/heads/${branch}`, { sha: parent, force: true });
  } else {
    await api('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: parent });
  }

  // 校验：远端 ref 是否等于本地 HEAD，远端 tree 是否等于本地 tree
  const ref = await api('GET', `/repos/${repo}/git/ref/heads/${branch}`);
  const remoteCommit = await api('GET', `/repos/${repo}/git/commits/${ref.object.sha}`);
  const localTree = git(['rev-parse', `${branch}^{tree}`], { encoding: 'utf8' }).trim();
  console.log(`远端 ${branch} = ${ref.object.sha}`);
  console.log(`本地 ${branch} = ${localHead}`);
  const treeOk = remoteCommit.tree.sha === localTree;
  console.log(`tree 一致：${treeOk}（远端 ${remoteCommit.tree.sha.slice(0, 12)} / 本地 ${localTree.slice(0, 12)}）`);
  if (!treeOk) {
    throw new Error('远端 tree 和本地 HEAD 的 tree 不一致，推送不完整');
  }
  if (ref.object.sha !== localHead) {
    console.log('提示：GitHub 按 API 里的 author/committer 重新生成了 commit（内容/tree 一致），所以 commit sha 和本地不同，属正常');
  }
  console.log('✅ 推送完成');
}

main().catch((err) => {
  console.error('推送失败：', err?.message || err);
  process.exit(1);
});
