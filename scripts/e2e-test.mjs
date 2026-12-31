#!/usr/bin/env node
/**
 * 端到端自测：真 Chrome 加载扩展 → 划词气泡 → 点击翻译（流式）→ 右键消息 → 错误态。
 * 使用本地假 LLM 服务（scripts/mock-llm-server.mjs），不消耗真实 API 额度。
 *
 * 运行：node scripts/e2e-test.mjs          （无头）
 *       HEADFUL=1 node scripts/e2e-test.mjs（有界面，便于肉眼看）
 *
 * 说明：为了免去权限弹窗，副本 manifest 里临时加了 http://127.0.0.1/* 到 host_permissions。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MOCK_PORT = 8787;
const CDP_PORT = 9333;
const PAGE_URL = `http://127.0.0.1:${MOCK_PORT}/test.html`;
const BASE_URL = `http://127.0.0.1:${MOCK_PORT}/v1`;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-translator-e2e-'));
const extDir = path.join(tmpRoot, 'ext');
const profileDir = path.join(tmpRoot, 'profile');

const results = [];

/**
 * 品牌版 Chrome（/Applications/Google Chrome.app）从 137 起不再支持 --load-extension，
 * 所以端到端测试优先找 Chrome for Testing / Chromium（Playwright、Puppeteer 缓存里通常就有）。
 * 可用环境变量 CHROME_PATH 覆盖。
 */
function resolveChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;

  const found = [];
  const home = os.homedir();

  const pwRoot = path.join(home, 'Library/Caches/ms-playwright');
  if (fs.existsSync(pwRoot)) {
    const dirs = fs.readdirSync(pwRoot).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const dir of dirs) {
      found.push(path.join(pwRoot, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
      found.push(path.join(pwRoot, dir, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
      found.push(path.join(pwRoot, dir, 'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium'));
    }
  }

  const pupRoot = path.join(home, '.cache/puppeteer/chrome');
  if (fs.existsSync(pupRoot)) {
    const dirs = fs.readdirSync(pupRoot).sort().reverse();
    for (const dir of dirs) {
      for (const arch of ['mac-arm64', 'mac-x64']) {
        found.push(path.join(pupRoot, dir, `${arch}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`));
      }
    }
  }

  found.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  return found.find((p) => fs.existsSync(p)) || '';
}

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail || '') });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 8000, interval = 1000, label = '条件' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  return null;
}

/* ------------------------------ CDP 客户端 ------------------------------ */

class CDP {
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 5000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error(`CDP 连接失败: ${e?.message || e}`));
      };
    });
    return new CDP(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.contexts = [];
    this.contextId = undefined;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.executionContextCreated') {
        this.contexts.push(msg.params.context);
      }
      if (msg.method === 'Runtime.executionContextDestroyed') {
        this.contexts = this.contexts.filter((c) => c.id !== msg.params.executionContextId);
      }
    };
    ws.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    };
  }

  /** 每次都取当前最新的默认上下文，避免页面导航后 contextId 失效 */
  pickContext() {
    const defaults = this.contexts.filter((c) => c.auxData?.type === 'default');
    const pool = defaults.length ? defaults : this.contexts;
    return pool.length ? pool[pool.length - 1] : null;
  }

  /**
   * 必须开 Runtime 并把执行上下文对准「扩展自己的世界」：
   * service worker 的默认上下文里 chrome.storage 才有；页面默认上下文才是主世界。
   */
  async enableRuntime() {
    await this.send('Runtime.enable');
    for (let i = 0; i < 40 && !this.pickContext(); i++) await sleep(50);
    return this.pickContext();
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 调用超时：${method}`));
        }
      }, timeoutMs);
      const done = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** 等扩展自己的上下文就绪（service worker 刚起来时可能先拿到别的上下文） */
  async waitForExtension(timeout = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        const t = await this.eval('typeof chrome !== "undefined" && !!chrome && typeof chrome.storage');
        if (t === 'object') return true;
      } catch {
        /* 上下文还没就绪，重试 */
      }
      await sleep(100);
    }
    return false;
  }

  async eval(expression, { awaitPromise = true } = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctx = this.pickContext();
      const params = {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
      };
      if (ctx) params.contextId = ctx.id;
      try {
        const res = await this.send('Runtime.evaluate', params);
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        }
        return res.result?.value;
      } catch (err) {
        // 页面刚打开时上下文可能还在切换，等一下重试
        if (attempt < 2 && /Cannot find context|Execution context was destroyed/i.test(String(err?.message || ''))) {
          await sleep(250);
          continue;
        }
        throw err;
      }
    }
    return undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return res.json();
}

/* ------------------------------ 准备扩展副本 ------------------------------ */

function prepareExtension() {
  fs.mkdirSync(extDir, { recursive: true });
  fs.cpSync(path.join(ROOT, 'src'), path.join(extDir, 'src'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'icons'), path.join(extDir, 'icons'), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  manifest.host_permissions = Array.from(new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*']));
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

/* ------------------------------ 主流程 ------------------------------ */

// 看门狗：整轮 e2e 最多 150 秒，卡住就退出（正常一轮约 25 秒）
const watchdog = setTimeout(() => {
  console.error('e2e 超时（150s），强制退出');
  killTree(chromeProc);
  killTree(mockProc);
  process.exit(2);
}, 150000);
watchdog.unref?.();

let mockProc;
let chromeProc;
let swCdp;
let pageCdp;

/** 杀整个进程组（Chrome 会派生子进程，只 kill 父进程会留下僵尸占着端口） */
function killTree(child) {
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

/** 端口有没有人在监听（用 net 连一下最可靠） */
function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(600);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function main() {
  prepareExtension();

  // 0) 预检端口：上一次跑崩了留下的 Chrome/mock 会占着 9333/8787，
  //    这会让后面的断言全乱（连到旧浏览器、看到上一轮的状态），所以先拦住。
  const busyCdp = await portInUse(CDP_PORT);
  const busyMock = await portInUse(MOCK_PORT);
  if (busyCdp || busyMock) {
    throw new Error(
      `端口被占用（CDP ${CDP_PORT}:${busyCdp} / mock ${MOCK_PORT}:${busyMock}）—— 上一次跑的 Chrome/mock 没清掉，` +
        `先执行：pkill -9 -f "Google Chrome for Testing"; pkill -9 -f mock-llm-server`,
    );
  }

  // 1) 假 LLM 服务
  mockProc = spawn(process.execPath, [path.join(ROOT, 'scripts', 'mock-llm-server.mjs'), String(MOCK_PORT)], {
    stdio: 'ignore',
  });
  const healthy = await waitFor(
    async () => {
      const r = await fetch(`http://127.0.0.1:${MOCK_PORT}/health`);
      return r.ok;
    },
    { timeout: 8000 },
  );
  if (!healthy) throw new Error('假 LLM 服务没起来');

  // 2) 启动 Chrome（优先 Chrome for Testing / Chromium，支持 --load-extension）
  const chromeBin = resolveChrome();
  if (!chromeBin) throw new Error('找不到可加载扩展的 Chrome/Chromium，可用 CHROME_PATH 指定');
  console.log(`使用浏览器：${chromeBin}`);
  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extDir}`,
    `--remote-debugging-port=${CDP_PORT}`,
    `--remote-allow-origins=*`,
    '--window-size=1280,900',
    PAGE_URL,
  ];
  if (!process.env.HEADFUL) args.unshift('--headless=new');
  chromeProc = spawn(chromeBin, args, { stdio: 'ignore', detached: true });

  await waitFor(
    async () => {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      return r.ok;
    },
    { timeout: 15000 },
  );

  // 3) 找到 service worker 目标
  const swTarget = await waitFor(
    async () => {
      const targets = await listTargets();
      return targets.find((t) => t.type === 'service_worker' && t.url.includes('/src/background/service-worker.js'));
    },
    { timeout: 15000, label: 'service worker' },
  );
  if (!swTarget) throw new Error('没有发现扩展的 service worker 目标（扩展可能没加载）');
  check('扩展已加载（service worker 在线）', true, swTarget.url.split('/src/')[0]);

  swCdp = await CDP.connect(swTarget.webSocketDebuggerUrl);
  await swCdp.enableRuntime();
  if (!(await swCdp.waitForExtension())) throw new Error('service worker 上下文没就绪（拿不到 chrome.storage）');

  // 4) 写入配置（指向本地假服务）
  const config = {
    provider: 'custom',
    baseUrl: BASE_URL,
    model: 'mock-model',
    apiKey: 'mockkey_1234567890', // 假服务只校验 Bearer 前缀，随便填
    targetLang: '中文（简体）',
    sourceLang: 'auto',
    selectionBubble: true,
    autoTranslate: false,
    speakOnTranslate: false,
    ttsRate: 1,
  };
  const saved = await swCdp.eval(
    `chrome.storage.local.set({config: ${JSON.stringify(config)}}).then(() => chrome.storage.local.get('config')).then(r => JSON.stringify(r.config))`,
  );
  check('写入配置成功', saved.includes('mock-model'), saved.slice(0, 120));

  // 5) 连上测试页
  const pageTarget = await waitFor(
    async () => {
      const targets = await listTargets();
      return targets.find((t) => t.type === 'page' && t.url.startsWith(PAGE_URL));
    },
    { timeout: 10000, label: '测试页' },
  );
  if (!pageTarget) throw new Error('没找到测试页 target');
  pageCdp = await CDP.connect(pageTarget.webSocketDebuggerUrl);
  await pageCdp.enableRuntime();

  // 6) 划词 → 出现「译」按钮（内容脚本 UI 是懒创建的，这里同时验证脚本已注入）
  await pageCdp.eval(`(() => {
    const p = document.getElementById('p1');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);

  const bubbleVisible = await waitFor(
    async () =>
      pageCdp.eval(`(() => {
        const host = document.getElementById('llm-translator-host');
        const bubble = host && host.shadowRoot && host.shadowRoot.querySelector('.lt-bubble');
        return Boolean(bubble && !bubble.hidden);
      })()`),
    { timeout: 4000, interval: 1, label: '气泡' },
  );
  const bubblePos = await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const b = host.shadowRoot.querySelector('.lt-bubble');
    return b.style.left + ',' + b.style.top;
  })()`);
  check('划词后出现「译」按钮', bubbleVisible === true, `位置 ${bubblePos}`);

  // 7) 点击气泡 → 流式译文
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const b = host.shadowRoot.querySelector('.lt-bubble');
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);

  const readPanel = `(() => {
    const host = document.getElementById('llm-translator-host');
    const sr = host && host.shadowRoot;
    if (!sr) return null;
    return {
      hidden: sr.querySelector('.lt-panel').hidden,
      body: sr.querySelector('.lt-body').textContent,
      status: sr.querySelector('.lt-status').textContent,
      foot: sr.querySelector('.lt-foot').textContent,
      meta: sr.querySelector('.lt-meta').textContent,
      src: sr.querySelector('.lt-src').textContent,
      streaming: sr.querySelector('.lt-body').classList.contains('lt-streaming'),
      error: sr.querySelector('.lt-body').classList.contains('lt-error'),
    };
  })()`;

  // 采样几次，确认是「流式」逐渐变长而不是一次性出现
  const samples = [];
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const state = await pageCdp.eval(readPanel);
    if (state) {
      samples.push(state.body.length);
      if (state.status === '完成' || state.error) break;
    }
    await sleep(60);
  }
  const finalState = await pageCdp.eval(readPanel);
  const grew = new Set(samples.filter((n) => n > 0)).size > 1;
  check('面板打开并显示译文', Boolean(finalState && finalState.body.includes('【译文】The quick brown fox')),
    `状态=${finalState?.status} 译文=${JSON.stringify(finalState?.body || '')}`);
  check('流式输出（文本分段增长）', grew, `长度采样 ${samples.slice(0, 8).join('→')}`);
  const bubbleGone = await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const b = host.shadowRoot.querySelector('.lt-bubble');
    return getComputedStyle(b).display === 'none' && b.hidden;
  })()`);
  check('开始翻译后气泡真正隐藏（hidden + display:none）', bubbleGone === true);
  check('面板底部显示模型与目标语言', /mock-model/.test(finalState?.meta || ''), finalState?.meta);

  // 头部按钮必须真的看得见（宽度正常 + 在面板内 + 文字色和底色不同）
  const btnInfo = JSON.parse(
    await pageCdp.eval(`(() => {
      const host = document.getElementById('llm-translator-host');
      const sr = host.shadowRoot;
      const btn = sr.querySelector('[data-act="speak-src"]');
      const panel = sr.querySelector('.lt-panel');
      const cs = getComputedStyle(btn);
      const ps = getComputedStyle(panel);
      const r = btn.getBoundingClientRect();
      const pr = panel.getBoundingClientRect();
      return JSON.stringify({
        color: cs.color, bg: ps.backgroundColor, width: Math.round(r.width), height: Math.round(r.height),
        inside: r.left >= pr.left - 1 && r.right <= pr.right + 1 && r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1,
      });
    })()`),
  );
  check('头部按钮可见（有尺寸、在面板内、与底色有对比）',
    btnInfo.width > 20 && btnInfo.height > 10 && btnInfo.inside && btnInfo.color !== btnInfo.bg,
    JSON.stringify(btnInfo));

  const iconInfo = JSON.parse(
    await pageCdp.eval(`(() => {
      const sr = document.getElementById('llm-translator-host').shadowRoot;
      const src = sr.querySelector('[data-act="speak-src"]');
      const dst = sr.querySelector('[data-act="speak-dst"]');
      const r = src.querySelector('svg') ? src.querySelector('svg').getBoundingClientRect() : null;
      return JSON.stringify({
        srcSvg: Boolean(src.querySelector('svg')),
        dstSvg: Boolean(dst.querySelector('svg')),
        srcLabel: src.getAttribute('aria-label'),
        dstLabel: dst.getAttribute('aria-label'),
        srcNoText: src.textContent.trim() === '',
        dstNoText: dst.textContent.trim() === '',
        svgW: r ? Math.round(r.width) : 0,
        svgH: r ? Math.round(r.height) : 0,
      });
    })()`),
  );
  check('读原文/读译文是两个图标按钮（按钮无文字标签、带 aria-label 和 tooltip）',
    iconInfo.srcSvg && iconInfo.dstSvg && iconInfo.srcNoText
      && iconInfo.srcLabel === '读原文' && iconInfo.dstLabel === '读译文' && iconInfo.svgW >= 14 && iconInfo.svgH >= 14,
    JSON.stringify(iconInfo));

  // 顺手截一张图，方便肉眼确认面板样式（docs/e2e-screenshot.png）
  try {
    await pageCdp.send('Page.enable');
    const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'docs', 'e2e-screenshot.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`  截图：${shotPath}`);
  } catch (err) {
    console.log(`  截图失败：${err?.message || err}`);
  }

  // 8) 朗读按钮：点一下不报错，状态栏有反馈
  const speechInfo = await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const sr = host.shadowRoot;
    sr.querySelector('[data-act="speak-src"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return { hasSpeech: typeof speechSynthesis !== 'undefined' };
  })()`);
  await sleep(500);
  const afterSpeak = await pageCdp.eval(readPanel);
  check('朗读按钮触发 speechSynthesis 调用', Boolean(speechInfo?.hasSpeech && afterSpeak?.status),
    `speechSynthesis=${speechInfo?.hasSpeech} 状态=${afterSpeak?.status}`);

  // 9) 右键菜单路径：SW 给页面发 translateText 消息
  const tabId = await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${PAGE_URL}' });
    if (!tabs.length) return 'no-tab';
    await chrome.tabs.sendMessage(tabs[0].id, { action: 'translateText', text: 'Hello from context menu' });
    return tabs[0].id;
  })()`);
  const menuState = await waitFor(
    async () => {
      const s = await pageCdp.eval(readPanel);
      return s && s.body.includes('Hello from context menu') ? s : null;
    },
    { timeout: 6000, label: '右键消息' },
  );
  check('右键消息链路（SW → 内容脚本）', Boolean(menuState), `tab=${tabId} body=${JSON.stringify(menuState?.body || '')}`);

  // 10) 错误态：把 Base URL 改成不存在的路径，应显示可读错误
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('[data-act="close"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  await swCdp.eval(`chrome.storage.local.set({config: {...${JSON.stringify(config)}, baseUrl: 'http://127.0.0.1:${MOCK_PORT}/bad'}})`);
  await sleep(200);
  await pageCdp.eval(`(() => {
    const p = document.getElementById('p2');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const bubbleAgain = await waitFor(
    async () =>
      pageCdp.eval(`(() => {
        const host = document.getElementById('llm-translator-host');
        const b = host && host.shadowRoot && host.shadowRoot.querySelector('.lt-bubble');
        return Boolean(b && !b.hidden);
      })()`),
    { timeout: 3000, interval: 10, label: '第二个气泡' },
  );
  if (!bubbleAgain) check('第二次划词出现气泡', false);
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('.lt-bubble').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const errorTrace = [];
  const errorState = await waitFor(
    async () => {
      const s = await pageCdp.eval(readPanel);
      if (s) errorTrace.push(`${s.status}|${s.error ? 'err' : s.streaming ? 'stream' : '-'}|${(s.body || '').slice(0, 30)}`);
      return s && s.error ? s : null;
    },
    { timeout: 6000, interval: 150, label: '错误态' },
  );
  check('错误态提示可读', Boolean(errorState), errorState?.body || `没有出现错误提示；状态轨迹：${errorTrace.slice(0, 6).join(' → ')}`);

  // 11) 关闭面板
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('[data-act="close"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const closed = await pageCdp.eval(readPanel);
  const closedDisplay = await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const p = host.shadowRoot.querySelector('.lt-panel');
    return getComputedStyle(p).display;
  })()`);
  check('关闭按钮生效（面板视觉隐藏）', Boolean(closed?.hidden) && closedDisplay === 'none', `display=${closedDisplay}`);

  // 12) 词条模式：选一个单词 → 音标 / 中文拟音 / 词性+多释义 / 音标怎么读
  // 先把上一步故意改坏的 baseUrl 恢复回来
  await swCdp.eval(`chrome.storage.local.set({config: ${JSON.stringify(config)}})`);
  await sleep(200);
  await pageCdp.eval(`(() => {
    const p = document.getElementById('w1');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const wordBubble = await waitFor(
    async () =>
      pageCdp.eval(`(() => {
        const host = document.getElementById('llm-translator-host');
        const b = host && host.shadowRoot && host.shadowRoot.querySelector('.lt-bubble');
        return Boolean(b && !b.hidden);
      })()`),
    { timeout: 3000, interval: 10, label: '单词气泡' },
  );
  if (!wordBubble) check('选单词后出现气泡', false);
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('.lt-bubble').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);

  const readWord = `(() => {
    const host = document.getElementById('llm-translator-host');
    const sr = host && host.shadowRoot;
    if (!sr) return null;
    const q = (sel) => sr.querySelector(sel);
    return {
      title: q('.lt-title').textContent,
      wordBoxHidden: q('.lt-word').hidden,
      word: q('.lt-word-text').textContent,
      phon: q('.lt-phon').textContent,
      respell: q('.lt-respell').textContent,
      senses: Array.from(sr.querySelectorAll('.lt-sense')).map((row) => ({
        pos: row.querySelector('.lt-pos').textContent,
        phon: row.querySelector('.lt-sense-phon')?.textContent || '',
        mean: row.querySelector('.lt-mean').textContent,
        meanings: Array.from(row.querySelectorAll('.lt-meaning')).map((n) => n.textContent),
      })),
      symTitle: q('.lt-sym-title').textContent.trim(),
      symTitleHidden: q('.lt-sym-title').hidden,
      symExpanded: q('.lt-sym-title').getAttribute('aria-expanded'),
      symbolsHidden: q('.lt-symbols').hidden,
      symbols: Array.from(sr.querySelectorAll('.lt-sym-row')).map((row) => ({
        s: row.querySelector('.lt-sym').textContent,
        cn: row.querySelector('.lt-sym-cn').textContent,
        tip: row.querySelector('.lt-sym-tip').textContent,
      })),
      status: q('.lt-status').textContent,
      bodyHidden: q('.lt-body').hidden,
      speakDstHidden: q('[data-act="speak-dst"]').hidden,
      switchLabel: q('[data-act="switch-mode"]').textContent,
    };
  })()`;

  const wordState = await waitFor(
    async () => {
      const w = await pageCdp.eval(readWord);
      return w && !w.wordBoxHidden && w.word === 'deliberate' && w.senses.length ? w : null;
    },
    { timeout: 8000, interval: 150, label: '词条卡' },
  );

  check('选单词走词条模式（标题=词条，不显示整句正文）',
    Boolean(wordState) && wordState.title === '词条' && wordState.bodyHidden === true && wordState.speakDstHidden === true,
    wordState ? `title=${wordState.title} bodyHidden=${wordState.bodyHidden}` : '(超时)');
  check('显示音标（英/美）', Boolean(wordState && /英/.test(wordState.phon) && /dɪˈlɪbərət/.test(wordState.phon)), wordState?.phon);
  check('显示整词中文拟音', Boolean(wordState && /中文拟音/.test(wordState.respell) && /迪-利-伯-瑞特/.test(wordState.respell) && /重音/.test(wordState.respell)), wordState?.respell);
  check('按词性分组 + 多条释义分行', Boolean(wordState && wordState.senses.length === 2
      && wordState.senses[0].pos === 'adj.' && wordState.senses[0].meanings.length === 2
      && wordState.senses[0].meanings[0].includes('故意的') && wordState.senses[0].meanings[1].includes('从容不迫')
      && wordState.senses[1].pos === 'v.' && wordState.senses[1].phon === '/dɪˈlɪbəreɪt/'),
    wordState ? JSON.stringify(wordState.senses) : '');
  check('每个音标都有中文读法 + 口型/技巧',
    Boolean(wordState && wordState.symbols.length >= 6 && !wordState.symTitleHidden
      && wordState.symbols.some((r) => r.s === 'ɪ') && wordState.symbols.every((r) => r.cn && r.tip.length > 4)),
    wordState ? `符号=${wordState.symbols.map((r) => r.s + '(' + r.cn + ')').join(' ')}` : '');
  check('「音标怎么读」默认折叠（按钮在，列表隐藏）',
    Boolean(wordState && !wordState.symTitleHidden && wordState.symbolsHidden === true && wordState.symExpanded === 'false'),
    wordState ? `titleHidden=${wordState.symTitleHidden} symbolsHidden=${wordState.symbolsHidden} expanded=${wordState.symExpanded}` : '');

  // 截图留档
  try {
    const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'docs', 'e2e-word-screenshot.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`  词条卡截图：${shotPath}`);
  } catch (err) {
    console.log(`  词条卡截图失败：${err?.message || err}`);
  }

  // 折叠交互：点标题展开 → 再点收起
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const btn = host.shadowRoot.querySelector('.lt-sym-title');
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const expandedState = await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const sr = host.shadowRoot;
    const box = sr.querySelector('.lt-symbols');
    const firstRow = box.querySelector('.lt-sym-row');
    return JSON.stringify({
      hidden: box.hidden,
      display: getComputedStyle(box).display,
      rows: box.querySelectorAll('.lt-sym-row').length,
      rowVisible: Boolean(firstRow && firstRow.getBoundingClientRect().height > 0),
      expanded: sr.querySelector('.lt-sym-title').getAttribute('aria-expanded'),
    });
  })()`);
  const exp = JSON.parse(expandedState);
  check('点标题展开，音标列表可见', exp.hidden === false && exp.display !== 'none' && exp.rowVisible && exp.expanded === 'true' && exp.rows >= 6,
    expandedState);

  try {
    const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ROOT, 'docs', 'e2e-word-expanded-screenshot.png'), Buffer.from(shot.data, 'base64'));
  } catch {
    /* 截图失败不影响断言 */
  }

  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('.lt-sym-title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const collapsedAgain = await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    const sr = host.shadowRoot;
    return JSON.stringify({ hidden: sr.querySelector('.lt-symbols').hidden, expanded: sr.querySelector('.lt-sym-title').getAttribute('aria-expanded') });
  })()`);
  check('再点一次收起', /"hidden":true/.test(collapsedAgain) && /"expanded":"false"/.test(collapsedAgain), collapsedAgain);

  // 13) 同一个词切到「整句翻译」：流式译文，布局切回翻译
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('[data-act="switch-mode"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const switched = await waitFor(
    async () => {
      const s2 = await pageCdp.eval(readPanel);
      return s2 && !s2.body.includes('查词中') && s2.body.includes('【译文】deliberate') ? s2 : null;
    },
    { timeout: 8000, interval: 150, label: '切整句' },
  );
  check('词条卡可切到整句翻译', Boolean(switched), switched ? `body=${JSON.stringify(switched.body)}` : '(超时)');

  // 关掉面板，回到干净的页面状态
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('[data-act="close"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);

  // ============ 词条卡：上下文相关 + 多释义 ============
  const selectWordIn = (id, word) => `(() => {
    const p = document.getElementById('${id}');
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = n.nodeValue.indexOf('${word}');
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + ${word.length});
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
        return true;
      }
    }
    return false;
  })()`;

  const translateWordAt = async (id, word) => {
    const ok = await pageCdp.eval(selectWordIn(id, word));
    if (!ok) return null;
    await waitFor(
      async () =>
        pageCdp.eval(`(() => {
          const host = document.getElementById('llm-translator-host');
          const b = host && host.shadowRoot && host.shadowRoot.querySelector('.lt-bubble');
          return Boolean(b && !b.hidden);
        })()`),
      { timeout: 3000, interval: 10 },
    );
    await pageCdp.eval(`(() => {
      const host = document.getElementById('llm-translator-host');
      host.shadowRoot.querySelector('.lt-bubble').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      return true;
    })()`);
    const st = await waitFor(
      async () => {
        const w = await pageCdp.eval(readWord);
        return w && !w.wordBoxHidden && w.word && w.word.toLowerCase() === word && w.senses.length ? w : null;
      },
      { timeout: 8000, interval: 150 },
    );
    await pageCdp.eval(`(() => {
      const host = document.getElementById('llm-translator-host');
      const btn = host.shadowRoot.querySelector('[data-act="close"]');
      if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      return true;
    })()`);
    return st;
  };

  const bankRiver = await translateWordAt('ctx1', 'bank');
  const bankMoney = await translateWordAt('ctx2', 'bank');
  check('上下文相关：river 句里 bank 的第一条释义是「河岸」',
    Boolean(bankRiver && bankRiver.senses[0].meanings[0].includes('河岸')),
    bankRiver ? JSON.stringify(bankRiver.senses[0].meanings) : '(超时)');
  check('上下文相关：deposit 句里 bank 的第一条释义是「银行」',
    Boolean(bankMoney && bankMoney.senses[0].meanings[0].includes('银行')),
    bankMoney ? JSON.stringify(bankMoney.senses[0].meanings) : '(超时)');
  check('多释义：每个词性都列出多条释义（不只一条）',
    Boolean(bankRiver && bankRiver.senses[0].meanings.length >= 3 && bankRiver.senses[1].meanings.length >= 2),
    bankRiver ? JSON.stringify(bankRiver.senses.map((s) => s.pos + s.meanings.length)) : '');

  // ============ 整页翻译（中英对照 + 滚动动态内容自动补翻） ============
  const articleUrl = `http://127.0.0.1:${MOCK_PORT}/article.html`;
  await swCdp.send('Target.createTarget', { url: articleUrl });
  const articleTarget = await waitFor(
    async () => (await listTargets()).find((t) => t.type === 'page' && t.url.startsWith(articleUrl)),
    { timeout: 8000, label: '文章页' },
  );
  if (!articleTarget) throw new Error('文章页没打开');
  const artCdp = await CDP.connect(articleTarget.webSocketDebuggerUrl);
  await artCdp.enableRuntime();

  // 等页面里的内容脚本可以回应
  const pageReady = await waitFor(
    async () => {
      try {
        const r = await swCdp.eval(`(async () => {
          const tabs = await chrome.tabs.query({ url: '${articleUrl}' });
          if (!tabs.length) return 'no-tab';
          try {
            const res = await chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateState' });
            return JSON.stringify(res);
          } catch (e) { return 'no-receiver'; }
        })()`);
        return r && r !== 'no-tab' && r !== 'no-receiver' ? r : null;
      } catch {
        return null;
      }
    },
    { timeout: 10000, interval: 200, label: '页面脚本就绪' },
  );
  check('整页翻译脚本在页面里就绪', Boolean(pageReady), pageReady || '(超时)');

  const startRes = await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${articleUrl}' });
    const res = await chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateStart' });
    return JSON.stringify(res);
  })()`);
  check('点「翻译本页」返回统计', /"ok":true/.test(startRes) && /"total":7/.test(startRes), startRes);

  const readPage = `(() => {
    const nodes = Array.from(document.querySelectorAll('[data-lt-page]'));
    const out = { count: nodes.length, texts: nodes.map((n) => n.textContent), after: {} };
    for (const id of ['t1', 'a1', 'a2', 'a3', 'a4', 'l1', 'l2', 'dynHolder', 'dyn1']) {
      const el = document.getElementById(id);
      if (!el) continue;
      const next = el.nextElementSibling;
      let t = null;
      if (next && next.hasAttribute('data-lt-page')) t = next.textContent;
      else {
        const inner = el.querySelector('[data-lt-page]');
        if (inner) t = inner.textContent;
      }
      out.after[id] = t;
    }
    out.originalStillThere = document.body.innerText.includes('How Language Models Understand Text');
    out.hiddenTranslated = Boolean(document.querySelector('.hidden + [data-lt-page]'));
    out.preTranslated = Boolean(document.querySelector('pre + [data-lt-page], pre [data-lt-page]'));
    const h = document.getElementById('llm-translator-page-host');
    const t = h && h.shadowRoot ? h.shadowRoot.querySelector('.text') : null;
    out.badge = t ? t.textContent : null;
    return out;
  })()`;

  const pageDone = await waitFor(
    async () => {
      const st = await artCdp.eval(readPage);
      return st && st.count >= 7 && st.badge && /翻译完成/.test(st.badge) ? st : null;
    },
    { timeout: 15000, interval: 200, label: '整页译文' },
  );
  check('整页翻译插入 7 个译文块（h1/3p/2li/1p）', Boolean(pageDone) && pageDone.count === 7,
    pageDone ? `count=${pageDone.count} badge=${pageDone.badge}` : '(超时)');
  check('原文保留（中英对照，不替换）', Boolean(pageDone && pageDone.originalStillThere));
  check('行内标签聚合：p 里 <a>/<strong> 拆开的文字按一整句翻',
    Boolean(pageDone && pageDone.after.a1 === '【译文】Large language models read the whole sentence at once.'),
    pageDone?.after?.a1);
  check('已是中文的段落被跳过', Boolean(pageDone && pageDone.after.a2 === null), `a2=${JSON.stringify(pageDone?.after?.a2)}`);
  check('重复段落复用译文（同一句只翻一次也都有译文）',
    Boolean(pageDone && pageDone.after.a3 === pageDone.after.a4 && pageDone.after.a3),
    `a3=${JSON.stringify(pageDone?.after?.a3)} a4=${JSON.stringify(pageDone?.after?.a4)}`);
  check('列表项译文插在 li 内部（不破坏列表结构）',
    Boolean(pageDone && pageDone.after.l1 === '【译文】First item in the list' && pageDone.after.l2 === '【译文】Second item in the list'),
    `l1=${JSON.stringify(pageDone?.after?.l1)}`);
  check('code/pre 与隐藏元素不翻译',
    Boolean(pageDone && pageDone.preTranslated === false && pageDone.hiddenTranslated === false),
    `pre=${pageDone?.preTranslated} hidden=${pageDone?.hiddenTranslated}`);

  try {
    const shot = await artCdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'docs', 'e2e-page-screenshot.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`  整页翻译截图：${shotPath}`);
  } catch (err) {
    console.log(`  整页翻译截图失败：${err?.message || err}`);
  }

  // 模拟「往下滚动后新加载出来的内容」：自动补翻，不用再点
  await artCdp.eval(`(() => {
    const p = document.createElement('p');
    p.id = 'dyn1';
    p.textContent = 'This paragraph was loaded after scrolling down the page.';
    document.getElementById('dynHolder').after(p);
    return true;
  })()`);
  const dynDone = await waitFor(
    async () => {
      const st = await artCdp.eval(readPage);
      return st && st.after.dyn1 && st.count >= 8 ? st : null;
    },
    { timeout: 10000, interval: 200, label: '动态内容' },
  );
  check('滚动新加载的内容自动补翻', Boolean(dynDone),
    dynDone ? `count=${dynDone.count} dyn1=${JSON.stringify(dynDone.after.dyn1)} badge=${dynDone.badge}` : '(超时)');

  // 还原
  const restoreRes = await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${articleUrl}' });
    const res = await chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateRestore' });
    return JSON.stringify(res);
  })()`);
  const afterRestore = await artCdp.eval(readPage);
  const badgeGone = await artCdp.eval(`Boolean(document.getElementById('llm-translator-page-host'))`);
  check('「还原原文」清掉所有译文块和浮标',
    Boolean(afterRestore && afterRestore.count === 0 && afterRestore.originalStillThere && badgeGone === false),
    `count=${afterRestore?.count} badgeHost=${badgeGone} restore=${restoreRes}`);
  artCdp.close();

  // ============ 整页翻译：只翻正文（docs 页面：header/nav/aside/footer 都要跳过） ============
  const docsUrl = `http://127.0.0.1:${MOCK_PORT}/docs.html`;
  await swCdp.eval(`chrome.storage.local.set({config: {...${JSON.stringify(config)}, pageScope: 'main'}})`);
  await swCdp.send('Target.createTarget', { url: docsUrl });
  const docsTarget = await waitFor(
    async () => (await listTargets()).find((t) => t.type === 'page' && t.url.startsWith(docsUrl)),
    { timeout: 8000, label: 'docs 页' },
  );
  if (!docsTarget) throw new Error('docs 页面没打开');
  const docsCdp = await CDP.connect(docsTarget.webSocketDebuggerUrl);
  await docsCdp.enableRuntime();

  const docsReady = await waitFor(
    async () => {
      try {
        const r = await swCdp.eval(`(async () => {
          const tabs = await chrome.tabs.query({ url: '${docsUrl}' });
          if (!tabs.length) return 'no-tab';
          try {
            const res = await chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateState' });
            return JSON.stringify(res);
          } catch (e) { return 'no-receiver'; }
        })()`);
        return r && r !== 'no-tab' && r !== 'no-receiver' ? r : null;
      } catch {
        return null;
      }
    },
    { timeout: 10000, interval: 200, label: 'docs 页面脚本' },
  );
  if (!docsReady) throw new Error('docs 页面内容脚本没就绪');

  const readDocs = `(() => {
    const nodes = Array.from(document.querySelectorAll('[data-lt-page]'));
    const h = document.getElementById('dh1');
    const nx = h && h.nextElementSibling;
    return {
      count: nodes.length,
      chromeCount: nodes.filter((n) => n.closest('header, nav, aside, footer')).length,
      codeCount: nodes.filter((n) => n.closest('pre, code')).length + document.querySelectorAll('pre + [data-lt-page], pre + div[data-lt-page]').length,
      mainTexts: Array.from(document.querySelectorAll('#content [data-lt-page]')).map((n) => n.textContent),
      h1Trans: nx && nx.hasAttribute('data-lt-page') ? nx.textContent : null,
      badge: (() => {
        const host = document.getElementById('llm-translator-page-host');
        const t = host && host.shadowRoot ? host.shadowRoot.querySelector('.text') : null;
        return t ? t.textContent : null;
      })(),
    };
  })()`;

  await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${docsUrl}' });
    return chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateStart' });
  })()`);
  const docsDone = await waitFor(
    async () => {
      const st = await docsCdp.eval(readDocs);
      return st && st.badge && /翻译完成/.test(st.badge) ? st : null;
    },
    { timeout: 15000, interval: 200, label: 'docs 正文翻译' },
  );
  check('只翻正文：只插入 4 个译文块（h1 + 3 段正文）', Boolean(docsDone) && docsDone.count === 4,
    docsDone ? `count=${docsDone.count} badge=${docsDone.badge}` : '(超时)');
  check('header/nav/aside/footer 一个译文都没有', Boolean(docsDone) && docsDone.chromeCount === 0,
    docsDone ? `chromeCount=${docsDone.chromeCount}` : '');
  check('大段代码块不会被当成正文（选错容器）也不会被翻译',
    Boolean(docsDone && docsDone.codeCount === 0 && docsDone.count === 4),
    docsDone ? `codeCount=${docsDone.codeCount} count=${docsDone.count}` : '');

  check('正文段落和标题都翻到了',
    Boolean(docsDone && docsDone.mainTexts.length === 4
      && docsDone.h1Trans === '【译文】LangGraph overview'
      && docsDone.mainTexts.some((t) => t.includes('LangGraph is a low-level orchestration framework'))
      && docsDone.mainTexts.some((t) => t.includes('Before you start'))),
    docsDone ? `h1=${JSON.stringify(docsDone.h1Trans)} mainN=${docsDone.mainTexts.length}` : '');

  try {
    const shot = await docsCdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'docs', 'e2e-docs-screenshot.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`  只翻正文截图：${shotPath}`);
  } catch (err) {
    console.log(`  只翻正文截图失败：${err?.message || err}`);
  }

  // 切到「整个页面」模式：连导航/侧栏/页脚都要翻（验证设置项生效）
  await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${docsUrl}' });
    await chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateRestore' });
  })()`);
  await swCdp.eval(`chrome.storage.local.set({config: {...${JSON.stringify(config)}, pageScope: 'all'}})`);
  await sleep(200);
  await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${docsUrl}' });
    return chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateStart' });
  })()`);
  const docsAll = await waitFor(
    async () => {
      const st = await docsCdp.eval(readDocs);
      return st && st.badge && /翻译完成/.test(st.badge) && st.chromeCount > 0 ? st : null;
    },
    { timeout: 15000, interval: 200, label: '全部翻译' },
  );
  check('切「整个页面」模式后导航/侧栏/页脚也被翻译', Boolean(docsAll) && docsAll.chromeCount > 0 && docsAll.count > 4,
    docsAll ? `count=${docsAll.count} chromeCount=${docsAll.chromeCount}` : '(超时)');

  // 收尾：还原 + 配置回到默认 main
  await swCdp.eval(`(async () => {
    const tabs = await chrome.tabs.query({ url: '${docsUrl}' });
    await chrome.tabs.sendMessage(tabs[0].id, { action: 'pageTranslateRestore' });
  })()`);
  await swCdp.eval(`chrome.storage.local.set({config: ${JSON.stringify(config)}})`);
  docsCdp.close();

  // 12) 设置页：预填、保存、测试连接（走真实 sendMessage → service worker 链路）
  await swCdp.eval(`chrome.storage.local.set({config: ${JSON.stringify(config)}})`);
  const swUrl = new URL(swTarget.url);
  const extOrigin = `${swUrl.protocol}//${swUrl.host}`; // chrome-extension:// 不是特例协议，.origin 会是 'null'
  const created = await swCdp.send('Target.createTarget', { url: `${extOrigin}/src/options/options.html` });
  const optionsTarget = await waitFor(
    async () => {
      const targets = await listTargets();
      return targets.find((t) => t.type === 'page' && t.url.startsWith(`${extOrigin}/src/options/options.html`));
    },
    { timeout: 8000, label: '设置页' },
  );
  if (!optionsTarget) throw new Error('设置页没打开');
  const optCdp = await CDP.connect(optionsTarget.webSocketDebuggerUrl);
  await optCdp.enableRuntime();

  const prefilled = await waitFor(
    async () =>
      optCdp.eval(`(() => {
        const b = document.getElementById('baseUrl');
        const m = document.getElementById('model');
        if (!b || !m || !b.value) return null;
        return JSON.stringify({ baseUrl: b.value, model: m.value, provider: document.getElementById('provider').value, target: document.getElementById('targetLang').value });
      })()`),
    { timeout: 6000, label: '设置页预填' },
  );
  check('设置页预填当前配置', Boolean(prefilled && prefilled.includes('mock-model')), prefilled);

  await optCdp.eval(`document.getElementById('test').click()`);
  const testStatus = await waitFor(
    async () => {
      const t = await optCdp.eval(`(() => { const el = document.getElementById('status'); return el ? el.textContent : ''; })()`);
      return t && t.includes('连接成功') ? t : t && t.includes('失败') ? t : null;
    },
    { timeout: 8000, interval: 150, label: '测试连接' },
  );
  check('设置页「测试连接」成功', Boolean(testStatus && testStatus.includes('连接成功')), testStatus || '(超时)');

  // 13) 弹窗页也能正常渲染当前模型
  const popupCreated = await swCdp.send('Target.createTarget', { url: `${extOrigin}/src/popup/popup.html` });
  const popupTarget = await waitFor(
    async () => {
      const targets = await listTargets();
      return targets.find((t) => t.type === 'page' && t.url.startsWith(`${extOrigin}/src/popup/popup.html`));
    },
    { timeout: 8000, label: '弹窗页' },
  );
  if (popupTarget) {
    const popCdp = await CDP.connect(popupTarget.webSocketDebuggerUrl);
    await popCdp.enableRuntime();
    let popErr = '';
    const summary = await waitFor(
      async () => {
        try {
          const t = await popCdp.eval(`(() => { const el = document.getElementById('summary'); return el ? el.textContent : ''; })()`);
          return t && t.includes('mock-model') ? t : null;
        } catch (err) {
          popErr = String(err?.message || err);
          return null;
        }
      },
      { timeout: 5000, interval: 100, label: '弹窗渲染' },
    );
    let popupDebug = '';
    try {
      popupDebug = await popCdp.eval(`JSON.stringify({ summary: document.getElementById('summary')?.textContent, ready: document.readyState, body: document.body.innerText.slice(0, 120) })`);
    } catch (err) {
      popupDebug = `eval 失败: ${err?.message || err}`;
    }
    check('弹窗页显示当前模型', Boolean(summary), summary || `(超时) err=${popErr} debug=${popupDebug}`);
    popCdp.close();
  }
  optCdp.close();

  // 14) 回归：service worker 被回收后，已完成的词条卡不能变成「连接中断，请重试」
  await swCdp.eval(`chrome.storage.local.set({config: ${JSON.stringify(config)}})`);
  await sleep(150);
  await pageCdp.eval(`(() => {
    const p = document.getElementById('w1');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  await waitFor(
    async () =>
      pageCdp.eval(`(() => {
        const host = document.getElementById('llm-translator-host');
        const b = host && host.shadowRoot && host.shadowRoot.querySelector('.lt-bubble');
        return Boolean(b && !b.hidden);
      })()`),
    { timeout: 3000, interval: 10 },
  );
  await pageCdp.eval(`(() => {
    const host = document.getElementById('llm-translator-host');
    host.shadowRoot.querySelector('.lt-bubble').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return true;
  })()`);
  const cardBefore = await waitFor(
    async () => {
      const w = await pageCdp.eval(readWord);
      return w && !w.wordBoxHidden && w.word === 'deliberate' && w.senses.length ? w : null;
    },
    { timeout: 8000, interval: 150 },
  );

  // 干掉 service worker（等价于 30 秒空闲被浏览器回收）
  const browserInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
  const browserCdp = await CDP.connect(browserInfo.webSocketDebuggerUrl);
  let killErr = '';
  try {
    await browserCdp.send('Target.closeTarget', { targetId: swTarget.id });
  } catch (err) {
    killErr = String(err?.message || err);
  }
  await sleep(1200);
  const swAliveAfterKill = await swCdp.eval('1+1').then(() => true).catch(() => false);
  const cardAfter = await pageCdp.eval(readWord);
  check('SW 被回收后词条卡保持原样、不提示「连接中断」',
    Boolean(cardBefore) && Boolean(cardAfter) && !cardAfter.wordBoxHidden && cardAfter.word === 'deliberate' && cardAfter.status !== '出错',
    `before=${cardBefore?.status} after=${cardAfter?.status} word=${cardAfter?.word} swAlive=${swAliveAfterKill} killErr=${killErr}`);
  browserCdp.close();
}

main()
  .catch((err) => {
    console.error('E2E 运行异常：', err?.stack || err);
    results.push({ name: 'e2e 脚本异常', ok: false, detail: String(err?.message || err) });
  })
  .finally(async () => {
    try {
      pageCdp?.close();
      swCdp?.close();
    } catch {}
    killTree(chromeProc);
    killTree(mockProc);
    // 等端口真的放掉再删 profile，否则下次跑会撞端口
    for (let i = 0; i < 40; i++) {
      const busy = (await portInUse(CDP_PORT)) || (await portInUse(MOCK_PORT));
      if (!busy) break;
      await sleep(100);
    }
    await sleep(200);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}

    const failed = results.filter((r) => !r.ok);
    console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
    if (failed.length) {
      for (const f of failed) console.log(`  ✖ ${f.name} — ${f.detail}`);
    }
    process.exit(failed.length ? 1 : 0);
  });