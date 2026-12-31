/**
 * 内容脚本：划词气泡 / 翻译面板 / 朗读（speechSynthesis）
 * 原生 JS，无构建；UI 全部放在 Shadow DOM 里，避免被页面样式污染。
 */
(() => {
  'use strict';

  if (window.__llmTranslatorLoaded) return;
  window.__llmTranslatorLoaded = true;

  const HOST_ID = 'llm-translator-host';

  const FALLBACK_CONFIG = {
    model: 'deepseek-flash',
    targetLang: '中文（简体）',
    sourceLang: 'auto',
    selectionBubble: true,
    autoTranslate: false,
    speakOnTranslate: false,
    ttsRate: 1,
    ttsVoiceSource: '',
    ttsVoiceTarget: '',
    maxSelectionLength: 3000,
  };

  const TARGET_LANG_TAGS = {
    '中文（简体）': 'zh-CN',
    '中文（繁體）': 'zh-TW',
    English: 'en-US',
    日本語: 'ja-JP',
    한국어: 'ko-KR',
    Français: 'fr-FR',
    Deutsch: 'de-DE',
    Español: 'es-ES',
    Русский: 'ru-RU',
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .lt-bubble[hidden], .lt-panel[hidden] { display: none !important; }
    .lt-bubble {
      position: fixed; width: 32px; height: 32px; padding: 0;
      display: flex; align-items: center; justify-content: center;
      border-radius: 9px; border: 1px solid rgba(15, 23, 42, .14);
      background: #111827; color: #fff; cursor: pointer;
      font: 600 15px/1 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      box-shadow: 0 8px 22px rgba(15, 23, 42, .28);
      transition: transform .12s ease, background .12s ease;
      z-index: 2;
    }
    .lt-bubble:hover { background: #2563eb; transform: translateY(-1px); }

    .lt-panel {
      position: fixed; width: 380px; max-width: calc(100vw - 24px);
      display: flex; flex-direction: column;
      border-radius: 12px; overflow: hidden;
      --lt-bg: #ffffff;
      --lt-fg: #0f172a;
      --lt-muted: #64748b;
      --lt-border: rgba(15, 23, 42, .1);
      --lt-hover: rgba(15, 23, 42, .08);
      --lt-head-bg: #f8fafc;
      background: var(--lt-bg);
      color: var(--lt-fg);
      border: 1px solid rgba(15, 23, 42, .12);
      box-shadow: 0 16px 48px rgba(15, 23, 42, .24);
      font: 14px/1.65 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      z-index: 3;
    }
    .lt-head {
      display: flex; align-items: center; gap: 8px;
      padding: 8px 8px 8px 12px;
      border-bottom: 1px solid var(--lt-border);
      background: var(--lt-head-bg);
    }
    .lt-title { flex: 1; font-weight: 600; font-size: 13px; white-space: nowrap; }
    .lt-actions { display: flex; gap: 2px; flex-shrink: 0; }
    .lt-btn {
      border: 1px solid transparent; background: transparent; color: var(--lt-fg);
      border-radius: 7px; padding: 3px 7px; font-size: 12px; line-height: 1.4; cursor: pointer; white-space: nowrap;
      font-family: inherit;
    }
    .lt-btn:hover { background: var(--lt-hover); }
    .lt-btn[disabled] { opacity: .4; cursor: default; }
    .lt-src {
      padding: 8px 12px; font-size: 12px; color: var(--lt-muted);
      border-bottom: 1px dashed var(--lt-border);
      max-height: 72px; overflow: auto; white-space: pre-wrap; word-break: break-word;
    }
    .lt-body {
      padding: 10px 12px; max-height: 46vh; overflow: auto;
      white-space: pre-wrap; word-break: break-word; min-height: 44px;
      font-size: 14px;
    }
    .lt-body.lt-streaming::after { content: "▍"; opacity: .55; }
    .lt-body.lt-error { color: #b91c1c; font-size: 13px; }
    .lt-foot {
      display: flex; align-items: center; gap: 8px;
      padding: 6px 12px; border-top: 1px solid var(--lt-border);
      font-size: 11px; color: var(--lt-muted);
    }
    .lt-status { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lt-meta { flex-shrink: 0; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (prefers-color-scheme: dark) {
      .lt-panel {
        --lt-bg: #111827;
        --lt-fg: #e5e7eb;
        --lt-muted: #94a3b8;
        --lt-border: rgba(255, 255, 255, .12);
        --lt-hover: rgba(255, 255, 255, .1);
        --lt-head-bg: #0b1220;
        border-color: rgba(255, 255, 255, .12);
      }
      .lt-body.lt-error { color: #fca5a5; }
    }
  `;

  let config = { ...FALLBACK_CONFIG };
  let host = null;
  let shadow = null;
  let bubble = null;
  let panel = null;
  let panelTitle = null;
  let panelStatus = null;
  let panelSrc = null;
  let panelBody = null;
  let panelFoot = null;
  let panelMeta = null;

  let lastRect = null;
  let lastSelectionText = '';
  let currentPort = null;
  let currentText = '';
  let currentTranslation = '';
  let lastAutoTranslatedText = '';
  let panelAnchor = null; // 用于面板定位的屏幕坐标
  let speechSupported = typeof speechSynthesis !== 'undefined';

  /* ------------------------------ 配置加载 ------------------------------ */

  try {
    chrome.storage.local.get('config', (res) => {
      if (res && res.config) config = { ...config, ...res.config };
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.config && changes.config.newValue) {
        config = { ...config, ...changes.config.newValue };
      }
    });
  } catch {
    /* 扩展上下文已失效（扩展被重载），忽略 */
  }

  /* ------------------------------ UI 构建 ------------------------------ */

  function ensureUI() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
    (document.documentElement || document.body).appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${CSS}</style>
      <button class="lt-bubble" type="button" title="翻译选中文字" hidden>译</button>
      <div class="lt-panel" hidden>
        <div class="lt-head">
          <span class="lt-title">翻译</span>
          <div class="lt-actions">
            <button class="lt-btn" type="button" data-act="speak-src" title="朗读原文（浏览器语音）">读原文</button>
            <button class="lt-btn" type="button" data-act="speak-dst" title="朗读译文（浏览器语音）">读译文</button>
            <button class="lt-btn" type="button" data-act="copy" title="复制译文">复制</button>
            <button class="lt-btn" type="button" data-act="close" title="关闭（Esc）">✕</button>
          </div>
        </div>
        <div class="lt-src"></div>
        <div class="lt-body"></div>
        <div class="lt-foot">
          <span class="lt-status"></span>
          <span class="lt-meta"></span>
        </div>
      </div>
    `;

    bubble = shadow.querySelector('.lt-bubble');
    panel = shadow.querySelector('.lt-panel');
    panelTitle = shadow.querySelector('.lt-title');
    panelStatus = shadow.querySelector('.lt-status');
    panelSrc = shadow.querySelector('.lt-src');
    panelBody = shadow.querySelector('.lt-body');
    panelFoot = shadow.querySelector('.lt-foot');
    panelMeta = shadow.querySelector('.lt-meta');

    bubble.addEventListener('mousedown', (e) => e.preventDefault());
    bubble.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = lastSelectionText;
      if (!text) return;
      requestTranslation(text, lastRect || defaultAnchor());
    });

    shadow.addEventListener('click', (e) => {
      const btn = e.composedPath().find((el) => el instanceof Element && el.dataset && el.dataset.act);
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'close') closePanel();
      else if (act === 'copy') copyTranslation();
      else if (act === 'speak-src') speakSource();
      else if (act === 'speak-dst') speakTarget();
    });
  }

  /* ------------------------------ 定位 ------------------------------ */

  function defaultAnchor() {
    return {
      left: window.innerWidth / 2 - 190,
      top: 120,
      right: window.innerWidth / 2 + 190,
      bottom: 120,
      width: 380,
      height: 0,
    };
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function placeBubble(rect) {
    const size = 32;
    const pad = 6;
    const left = clamp(rect.right - size / 2, pad, window.innerWidth - size - pad);
    let top = rect.bottom + 8;
    if (top + size > window.innerHeight - pad) top = Math.max(pad, rect.top - size - 8);
    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;
  }

  function placePanel(anchor) {
    const pad = 12;
    const width = panel.offsetWidth || 380;
    const height = panel.offsetHeight || 180;
    let left = anchor.left;
    if (typeof anchor.width === 'number' && anchor.width > 0) {
      left = anchor.left;
    }
    left = clamp(left, pad, Math.max(pad, window.innerWidth - width - pad));
    let top = anchor.bottom + 8;
    if (top + height > window.innerHeight - pad) top = anchor.top - height - 8;
    top = clamp(top, pad, Math.max(pad, window.innerHeight - height - pad));
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  /* ------------------------------ 气泡 ------------------------------ */

  function showBubble(rect) {
    ensureUI();
    placeBubble(rect);
    bubble.hidden = false;
  }

  function hideBubble() {
    if (bubble) bubble.hidden = true;
  }

  /* ------------------------------ 选中检测 ------------------------------ */

  function selectionTextOf(sel) {
    if (!sel || sel.rangeCount === 0) return '';
    return String(sel.toString() || '').trim();
  }

  function selectionRectOf(sel) {
    try {
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return null;
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
    } catch {
      return null;
    }
  }

  function onMouseUp(e) {
    const path = e.composedPath ? e.composedPath() : [];
    if (host && path.includes(host)) return;
    // 等浏览器把选区落定
    setTimeout(checkSelection, 10);
  }

  function checkSelection() {
    const sel = window.getSelection();
    const text = selectionTextOf(sel);
    if (!text) {
      hideBubble();
      return;
    }
    if (text.length > (Number(config.maxSelectionLength) || 3000)) {
      hideBubble();
      return;
    }
    const rect = selectionRectOf(sel);
    if (!rect) {
      hideBubble();
      return;
    }

    lastRect = rect;
    lastSelectionText = text;

    if (config.autoTranslate) {
      hideBubble();
      if (text !== lastAutoTranslatedText) {
        lastAutoTranslatedText = text;
        requestTranslation(text, rect);
      }
      return;
    }
    if (config.selectionBubble !== false) showBubble(rect);
    else hideBubble();
  }

  /* ------------------------------ 翻译面板 ------------------------------ */

  function openPanel(text, anchor) {
    ensureUI();
    panelAnchor = anchor;
    panel.hidden = false;
    panelTitle.textContent = '翻译';
    panelStatus.textContent = '连接中…';
    panelSrc.textContent = text;
    panelBody.textContent = '';
    panelBody.classList.remove('lt-error', 'lt-dark-error');
    panelBody.classList.add('lt-streaming');
    panelMeta.textContent = `${config.model || 'model'} → ${config.targetLang || '中文（简体）'}`;
    placePanel(anchor);
    // 内容撑开后可能改变高度，重新收一下边界
    requestAnimationFrame(() => {
      if (panel && !panel.hidden && panelAnchor) placePanel(panelAnchor);
    });
  }

  function closePanel() {
    if (currentPort) {
      const port = currentPort;
      currentPort = null;
      try {
        port.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (panel) panel.hidden = true;
    panelBody?.classList.remove('lt-streaming');
    if (speechSupported) {
      try {
        speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  function setStatus(text) {
    if (panelStatus) panelStatus.textContent = text;
  }

  function requestTranslation(text, anchor) {
    ensureUI();
    hideBubble();
    closePanel();
    currentText = text;
    currentTranslation = '';
    openPanel(text, anchor);

    let port;
    try {
      port = chrome.runtime.connect({ name: 'llm-translate' });
    } catch {
      showError('扩展已更新或重新加载，请刷新当前页面后再试');
      return;
    }
    currentPort = port;

    port.onMessage.addListener((msg) => {
      if (currentPort !== port) return;
      if (msg?.type === 'chunk') {
        currentTranslation += msg.delta;
        panelBody.textContent = currentTranslation;
        panelBody.scrollTop = panelBody.scrollHeight;
        setStatus('翻译中…');
      } else if (msg?.type === 'done') {
        currentTranslation = msg.text || currentTranslation;
        panelBody.textContent = currentTranslation;
        panelBody.classList.remove('lt-streaming');
        setStatus('完成');
        placePanel(panelAnchor);
        if (config.speakOnTranslate) speakTarget();
      } else if (msg?.type === 'error') {
        showError(msg.message || '翻译失败');
      }
    });

    port.onDisconnect.addListener(() => {
      if (currentPort !== port) return;
      currentPort = null;
      if (panel && !panel.hidden && panelBody.classList.contains('lt-streaming')) {
        showError('连接中断，请重试');
      }
    });

    port.postMessage({
      type: 'translate',
      text,
      targetLang: config.targetLang,
      sourceLang: config.sourceLang || 'auto',
    });
  }

  function showError(message) {
    if (!panelBody) return;
    panelBody.classList.remove('lt-streaming');
    panelBody.classList.add('lt-error');
    panelBody.textContent = message || '翻译失败';
    setStatus('出错');
    placePanel(panelAnchor);
  }

  function copyTranslation() {
    const text = currentTranslation || '';
    if (!text) return;
    const done = () => setStatus('已复制');
    try {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } catch {
      fallback();
    }
    function fallback() {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        setStatus('复制失败');
      }
      ta.remove();
    }
  }

  /* ------------------------------ 朗读 ------------------------------ */

  function detectLangTag(text) {
    const s = String(text || '');
    if (/[\u3040-\u30ff]/.test(s)) return 'ja-JP';
    if (/[\uac00-\ud7af]/.test(s)) return 'ko-KR';
    if (/[\u4e00-\u9fff]/.test(s)) return 'zh-CN';
    if (/[\u0400-\u04ff]/.test(s)) return 'ru-RU';
    if (/[äöüß]/i.test(s)) return 'de-DE';
    if (/[ñáíóú¿¡]/i.test(s)) return 'es-ES';
    if (/[àâçéèêëîïôûùüÿœ]/i.test(s)) return 'fr-FR';
    return 'en-US';
  }

  function targetLangTag() {
    const tag = TARGET_LANG_TAGS[config.targetLang];
    if (tag) return tag;
    const t = String(config.targetLang || '');
    if (/中文|漢|汉/.test(t)) return t.includes('繁') ? 'zh-TW' : 'zh-CN';
    return 'zh-CN';
  }

  function pickVoice(voices, langTag, voiceName) {
    if (!voices || !voices.length) return null;
    if (voiceName) {
      const exact = voices.find((v) => v.name === voiceName);
      if (exact) return exact;
    }
    const lower = langTag.toLowerCase();
    const prefix = lower.split('-')[0];
    return (
      voices.find((v) => v.lang && v.lang.toLowerCase() === lower) ||
      voices.find((v) => v.lang && v.lang.toLowerCase().replace('_', '-').startsWith(prefix)) ||
      null
    );
  }

  function speak(text, langTag, voiceName) {
    const content = String(text || '').trim();
    if (!content) return;
    if (!speechSupported) {
      setStatus('当前浏览器不支持朗读');
      return;
    }
    try {
      speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
    const utterance = new SpeechSynthesisUtterance(content.slice(0, 2000));
    utterance.lang = langTag;
    const rate = Number(config.ttsRate);
    utterance.rate = Number.isFinite(rate) && rate > 0 ? Math.min(2, Math.max(0.5, rate)) : 1;
    const voice = pickVoice(speechSynthesis.getVoices(), langTag, voiceName);
    if (voice) utterance.voice = voice;
    utterance.onstart = () => setStatus(`朗读中（${langTag}）`);
    utterance.onend = () => setStatus('朗读结束');
    utterance.onerror = () => setStatus('朗读失败');
    try {
      speechSynthesis.speak(utterance);
    } catch {
      setStatus('朗读失败');
    }
  }

  function speakSource() {
    const text = currentText || lastSelectionText;
    speak(text, detectLangTag(text), config.ttsVoiceSource);
  }

  function speakTarget() {
    const text = currentTranslation || panelBody?.textContent || '';
    if (!text) return;
    speak(text, targetLangTag(), config.ttsVoiceTarget);
  }

  /* ------------------------------ 全局事件 ------------------------------ */

  function isInsideHost(e) {
    return Boolean(host && e.composedPath && e.composedPath().includes(host));
  }

  document.addEventListener('mouseup', onMouseUp, true);

  document.addEventListener('mousedown', (e) => {
    if (isInsideHost(e)) return;
    hideBubble();
    if (panel && !panel.hidden) closePanel();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideBubble();
      if (panel && !panel.hidden) closePanel();
    }
  }, true);

  window.addEventListener('scroll', () => hideBubble(), true);

  /* ------------------------------ 消息通道 ------------------------------ */

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return undefined;

    if (msg.action === 'ping') {
      sendResponse({ ok: true });
      return undefined;
    }

    if (msg.action === 'translateText') {
      const text = String(msg.text || '').trim();
      if (!text) {
        sendResponse({ ok: false, error: '空文本' });
        return undefined;
      }
      const sel = window.getSelection();
      const rect = (sel && sel.rangeCount > 0 ? selectionRectOf(sel) : null) || defaultAnchor();
      if (!panel || panel.hidden || currentText !== text) requestTranslation(text, rect);
      sendResponse({ ok: true });
      return undefined;
    }

    if (msg.action === 'speakText') {
      const text = String(msg.text || '').trim();
      if (!text) {
        sendResponse({ ok: false, error: '空文本' });
        return undefined;
      }
      currentText = text;
      speak(text, detectLangTag(text), config.ttsVoiceSource);
      sendResponse({ ok: true });
      return undefined;
    }

    return undefined;
  });

  // 供调试 / 自动化测试使用（挂在隔离世界的 window 上，页面脚本读不到）
  window.__llmTranslator = {
    translate: (text) => requestTranslation(String(text || '').trim(), defaultAnchor()),
    speak: (text) => speak(String(text || ''), detectLangTag(text), config.ttsVoiceSource),
    close: () => closePanel(),
    getState: () => ({
      panelOpen: Boolean(panel && !panel.hidden),
      panelText: panelBody ? panelBody.textContent : '',
      status: panelStatus ? panelStatus.textContent : '',
      selectionText: lastSelectionText,
      model: config.model,
      targetLang: config.targetLang,
      speechSupported,
    }),
  };
})();