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

async function main() {
  await refresh();

  for (const key of ['selectionBubble', 'autoTranslate', 'speakOnTranslate']) {
    $(key).addEventListener('change', async (e) => {
      await saveConfig({ [key]: e.target.checked });
      setStatus('已保存', 'ok');
    });
  }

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
