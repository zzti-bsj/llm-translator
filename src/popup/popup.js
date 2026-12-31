import { getConfig, saveConfig, configSummary } from '../shared/config.js';

const $ = (id) => document.getElementById(id);

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${kind}`;
}

async function refresh() {
  const cfg = await getConfig();
  $('summary').textContent = configSummary(cfg);
  $('keyState').textContent = cfg.apiKey
    ? `接口：${cfg.baseUrl}`
    : '还没有填写 API Key，点「打开设置」去配置。';
  $('selectionBubble').checked = cfg.selectionBubble;
  $('autoTranslate').checked = cfg.autoTranslate;
  $('speakOnTranslate').checked = cfg.speakOnTranslate;
}

let pageActive = false;

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function refreshPageButton() {
  const btn = $('pageToggle');
  const tab = await currentTab();
  if (!tab || !/^https?:/i.test(tab.url || '')) {
    btn.disabled = true;
    btn.textContent = '当前页面不支持翻译';
    btn.title = '只支持普通网页（http/https），Chrome 内置 PDF 阅读器、chrome:// 页面不支持';
    return;
  }
  btn.disabled = false;
  try {
    const st = await chrome.tabs.sendMessage(tab.id, { action: 'pageTranslateState' });
    pageActive = Boolean(st && st.active);
  } catch {
    pageActive = false; // 页面还没注入内容脚本时
  }
  btn.textContent = pageActive ? '还原原文' : '翻译本页';
  btn.title = pageActive ? '移除本页所有译文块' : '把本页英文段落翻译成中文并插在原文下方';
}

async function togglePage() {
  const tab = await currentTab();
  if (!tab) return;
  const btn = $('pageToggle');
  btn.disabled = true;
  setStatus(pageActive ? '正在还原…' : '正在整理页面…');
  try {
    const action = pageActive ? 'pageTranslateRestore' : 'pageTranslateStart';
    const res = await chrome.tabs.sendMessage(tab.id, { action });
    if (res && res.ok) {
      if (pageActive) setStatus('已还原原文', 'ok');
      else setStatus(`开始翻译，共 ${res.total} 段`, 'ok');
    } else {
      setStatus(`失败：${res?.error || '未知错误'}`, 'err');
    }
  } catch (err) {
    setStatus('无法在当前页面运行（页面可能由浏览器内置阅读器打开）', 'err');
  } finally {
    btn.disabled = false;
    await refreshPageButton();
  }
}

async function main() {
  await refresh();
  await refreshPageButton();

  for (const key of ['selectionBubble', 'autoTranslate', 'speakOnTranslate']) {
    $(key).addEventListener('change', async (e) => {
      await saveConfig({ [key]: e.target.checked });
      setStatus('已保存', 'ok');
    });
  }

  $('pageToggle').addEventListener('click', togglePage);

  $('openOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  $('test').addEventListener('click', async () => {
    setStatus('测试中…');
    $('test').disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'testConnection' });
      if (res?.ok) setStatus(`连接成功（${res.elapsed} ms）`, 'ok');
      else setStatus(`连接失败：${res?.message || '未知错误'}`, 'err');
    } catch (err) {
      setStatus(`连接失败：${err?.message || err}`, 'err');
    } finally {
      $('test').disabled = false;
    }
  });
}

main();