import {
  PRESETS,
  TARGET_LANGS,
  DEFAULT_CONFIG,
  DEFAULT_SYSTEM_PROMPT,
  normalizeConfig,
  validateConfig,
  getConfig,
  saveConfig,
} from '../shared/config.js';

const $ = (id) => document.getElementById(id);

const els = {
  provider: $('provider'),
  baseUrl: $('baseUrl'),
  model: $('model'),
  apiKey: $('apiKey'),
  sourceLang: $('sourceLang'),
  targetLang: $('targetLang'),
  temperature: $('temperature'),
  selectionBubble: $('selectionBubble'),
  autoTranslate: $('autoTranslate'),
  speakOnTranslate: $('speakOnTranslate'),
  maxSelectionLength: $('maxSelectionLength'),
  pageScope: $('pageScope'),
  systemPrompt: $('systemPrompt'),
  ttsRate: $('ttsRate'),
  ttsRateValue: $('ttsRateValue'),
  ttsVoiceSource: $('ttsVoiceSource'),
  ttsVoiceTarget: $('ttsVoiceTarget'),
  save: $('save'),
  test: $('test'),
  grant: $('grant'),
  reset: $('reset'),
  status: $('status'),
  permHint: $('permHint'),
};

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = `status ${kind}`;
}

/* ------------------------------ 初始化下拉框 ------------------------------ */

function initSelects() {
  els.provider.innerHTML = Object.entries(PRESETS)
    .map(([key, p]) => `<option value="${key}">${p.label}</option>`)
    .join('');

  els.sourceLang.innerHTML = ['auto', ...TARGET_LANGS]
    .map((l) => `<option value="${l}">${l === 'auto' ? '自动检测' : l}</option>`)
    .join('');

  els.targetLang.innerHTML = TARGET_LANGS.map((l) => `<option value="${l}">${l}</option>`).join('');

  els.systemPrompt.placeholder = DEFAULT_SYSTEM_PROMPT;
  els.provider.addEventListener('change', () => {
    const preset = PRESETS[els.provider.value];
    if (preset && preset.baseUrl) {
      els.baseUrl.value = preset.baseUrl;
      els.model.value = preset.model;
    }
    refreshPermissionHint();
  });
  els.baseUrl.addEventListener('change', refreshPermissionHint);
  els.ttsRate.addEventListener('input', () => {
    els.ttsRateValue.textContent = Number(els.ttsRate.value).toFixed(1);
  });
}

function initVoices() {
  const fill = () => {
    const voices = typeof speechSynthesis !== 'undefined' ? speechSynthesis.getVoices() : [];
    const prevSrc = els.ttsVoiceSource.value;
    const prevDst = els.ttsVoiceTarget.value;
    const options = ['<option value="">自动（按语言匹配）</option>']
      .concat(voices.map((v) => `<option value="${escapeHtml(v.name)}">${escapeHtml(v.name)} · ${escapeHtml(v.lang)}</option>`))
      .join('');
    els.ttsVoiceSource.innerHTML = options;
    els.ttsVoiceTarget.innerHTML = options;
    els.ttsVoiceSource.value = prevSrc;
    els.ttsVoiceTarget.value = prevDst;
  };
  fill();
  if (typeof speechSynthesis !== 'undefined') {
    speechSynthesis.addEventListener?.('voiceschanged', fill);
    speechSynthesis.onvoiceschanged = fill;
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/* ------------------------------ 表单 → 配置 ------------------------------ */

function fillForm(config) {
  const cfg = normalizeConfig(config);
  els.provider.value = cfg.provider;
  els.baseUrl.value = cfg.baseUrl;
  els.model.value = cfg.model;
  els.apiKey.value = cfg.apiKey;
  els.sourceLang.value = cfg.sourceLang;
  els.targetLang.value = TARGET_LANGS.includes(cfg.targetLang) ? cfg.targetLang : TARGET_LANGS[0];
  els.temperature.value = cfg.temperature;
  els.selectionBubble.checked = cfg.selectionBubble;
  els.autoTranslate.checked = cfg.autoTranslate;
  els.speakOnTranslate.checked = cfg.speakOnTranslate;
  els.maxSelectionLength.value = cfg.maxSelectionLength;
  els.pageScope.value = cfg.pageScope;
  els.systemPrompt.value = cfg.systemPrompt;
  els.ttsRate.value = cfg.ttsRate;
  els.ttsRateValue.textContent = Number(cfg.ttsRate).toFixed(1);
  els.ttsVoiceSource.value = cfg.ttsVoiceSource || '';
  els.ttsVoiceTarget.value = cfg.ttsVoiceTarget || '';
  refreshPermissionHint();
}

function readForm() {
  return normalizeConfig({
    provider: els.provider.value,
    baseUrl: els.baseUrl.value,
    model: els.model.value,
    apiKey: els.apiKey.value,
    sourceLang: els.sourceLang.value,
    targetLang: els.targetLang.value,
    temperature: els.temperature.value,
    selectionBubble: els.selectionBubble.checked,
    autoTranslate: els.autoTranslate.checked,
    speakOnTranslate: els.speakOnTranslate.checked,
    maxSelectionLength: els.maxSelectionLength.value,
    pageScope: els.pageScope.value,
    systemPrompt: els.systemPrompt.value,
    ttsRate: els.ttsRate.value,
    ttsVoiceSource: els.ttsVoiceSource.value,
    ttsVoiceTarget: els.ttsVoiceTarget.value,
  });
}

/* ------------------------------ 域名授权 ------------------------------ */

function originPatternOf(baseUrl) {
  try {
    return `${new URL(String(baseUrl).trim()).origin}/*`;
  } catch {
    return '';
  }
}

async function refreshPermissionHint() {
  const pattern = originPatternOf(els.baseUrl.value);
  if (!pattern) {
    els.permHint.textContent = '';
    els.grant.disabled = true;
    return;
  }
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    granted = false;
  }
  els.grant.disabled = granted;
  els.permHint.textContent = granted
    ? `接口域名 ${pattern} 已授权。`
    : `接口域名 ${pattern} 尚未授权；如翻译时报「网络请求失败」，点「授权接口域名」允许访问。`;
}

/* ------------------------------ 动作 ------------------------------ */

async function onSave() {
  const raw = readForm();
  const { ok, errors, config } = validateConfig(raw);
  if (!ok && errors.some((e) => !e.includes('API Key'))) {
    setStatus(errors.join('；'), 'err');
    return;
  }
  await saveConfig(config);
  setStatus('已保存', 'ok');
  await refreshPermissionHint();
}

async function onTest() {
  const raw = readForm();
  const { errors } = validateConfig(raw);
  if (errors.length) {
    setStatus(`先补全配置再测试：${errors.join('；')}`, 'err');
    return;
  }
  await saveConfig(raw);
  setStatus('测试中…');
  els.test.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'testConnection' });
    if (res?.ok) {
      setStatus(`连接成功（${res.elapsed} ms）· 模型回复：${res.reply || '(空)'}`, 'ok');
    } else {
      setStatus(`连接失败：${res?.message || '未知错误'}`, 'err');
    }
  } catch (err) {
    setStatus(`连接失败：${err?.message || err}`, 'err');
  } finally {
    els.test.disabled = false;
  }
}

async function onGrant() {
  const pattern = originPatternOf(els.baseUrl.value);
  if (!pattern) {
    setStatus('Base URL 格式不正确，无法授权', 'err');
    return;
  }
  try {
    const granted = await chrome.permissions.request({ origins: [pattern] });
    setStatus(granted ? '域名授权成功' : '未授权：翻译请求会被浏览器拦截', granted ? 'ok' : 'warn');
  } catch (err) {
    setStatus(`授权失败：${err?.message || err}`, 'err');
  }
  await refreshPermissionHint();
}

async function onReset() {
  await saveConfig(DEFAULT_CONFIG);
  fillForm(DEFAULT_CONFIG);
  setStatus('已恢复默认设置', 'ok');
}

/* ------------------------------ 启动 ------------------------------ */

async function main() {
  initSelects();
  initVoices();
  fillForm(await getConfig());

  els.save.addEventListener('click', onSave);
  els.test.addEventListener('click', onTest);
  els.grant.addEventListener('click', onGrant);
  els.reset.addEventListener('click', onReset);
}

main();
