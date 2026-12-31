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
    [hidden] { display: none !important; }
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
    .lt-actions { display: flex; gap: 3px; flex-shrink: 0; align-items: center; }
    .lt-btn {
      border: 1px solid transparent; background: transparent; color: var(--lt-fg);
      border-radius: 7px; padding: 3px 7px; font-size: 12px; line-height: 1.4; cursor: pointer; white-space: nowrap;
      font-family: inherit;
    }
    .lt-btn:hover { background: var(--lt-hover); }
    .lt-icon-btn { padding: 2px 4px; display: inline-flex; align-items: center; justify-content: center; }
    .lt-ico { width: 20px; height: 20px; display: block; }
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
    /* ---------- 词条卡 ---------- */
    .lt-word { padding: 10px 12px 4px; max-height: 56vh; overflow: auto; }
    .lt-word-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
    .lt-word-text { font-size: 18px; font-weight: 700; letter-spacing: .01em; }
    .lt-phon { font-size: 12.5px; color: var(--lt-muted); font-family: ui-monospace, Menlo, monospace; }
    .lt-phon b { font-weight: 600; color: var(--lt-muted); margin-right: 2px; }
    /* 中文拟音只是辅助，弱化：更小、更浅、字重不变 */
    .lt-respell { margin-top: 2px; font-size: 11px; line-height: 1.5; color: var(--lt-muted); opacity: .42; font-weight: 400; }
    .lt-senses { margin: 8px 0 2px; }
    .lt-sense { display: flex; gap: 6px; margin-bottom: 4px; font-size: 13.5px; line-height: 1.55; }
    .lt-pos { flex-shrink: 0; font-style: italic; color: var(--lt-muted); min-width: 38px; }
    .lt-sense-phon { flex-shrink: 0; font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: var(--lt-muted); }
    .lt-mean { flex: 1; display: flex; flex-direction: column; gap: 1px; }
    .lt-meaning { display: block; }
    .lt-meaning:first-child { font-weight: 500; }
    .lt-meaning + .lt-meaning { color: var(--lt-muted); }
    /* 音标小抄也是辅助信息：整块降一档，全用次要色、不加粗 */
    .lt-sym-title {
      display: flex; align-items: center; gap: 5px; width: 100%;
      margin-top: 10px; padding: 7px 0 0; border: none; border-top: 1px dashed var(--lt-border);
      background: transparent; text-align: left; cursor: pointer;
      font-size: 11px; color: var(--lt-muted); font-weight: 400; opacity: .7; letter-spacing: .02em;
      font-family: inherit;
    }
    .lt-sym-title:hover { opacity: 1; }
    .lt-sym-caret { display: inline-block; transition: transform .12s ease; font-size: 10px; }
    .lt-sym-title[aria-expanded="true"] .lt-sym-caret { transform: rotate(90deg); }
    .lt-symbols { margin-top: 2px; opacity: .68; }
    .lt-sym-row { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; border-bottom: 1px solid var(--lt-border); }
    .lt-sym-row:last-child { border-bottom: none; }
    .lt-sym { flex-shrink: 0; width: 34px; font-family: ui-monospace, Menlo, monospace; font-size: 13px; font-weight: 500; color: var(--lt-muted); }
    .lt-sym-cn { flex-shrink: 0; width: 92px; font-size: 12px; font-weight: 400; color: var(--lt-muted); }
    .lt-sym-tip { flex: 1; font-size: 11.5px; color: var(--lt-muted); line-height: 1.5; }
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
  let wordBox = null;
  let wordText = null;
  let phonBox = null;
  let respellBox = null;
  let sensesBox = null;
  let symTitle = null;
  let symbolsBox = null;
  let speakSrcBtn = null;
  let speakDstBtn = null;
  let switchBtn = null;

  let lastRect = null;
  let lastSelectionText = '';
  let lastSelectionContext = ''; // 选中那段文字所在的原句，给词条模式当 context
  let currentPort = null;
  let requestPending = false; // 是否正在等这次请求的结果（等结果时才把断线当错误）
  let keepAliveTimer = null;  // 长时间等首字时，给 service worker 续命用
  let currentText = '';
  let currentTranslation = '';
  let lastAutoTranslatedText = '';
  let currentMode = 'sentence'; // 'sentence' | 'word'
  let currentEntry = null;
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
            <button class="lt-btn lt-icon-btn" type="button" data-act="speak-src" title="读原文（浏览器语音）" aria-label="读原文">
              <svg class="lt-ico" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 9.5h3.6L12 5.5v13L6.6 14.5H3z" fill="currentColor"/>
                <path d="M15.4 9.4a3.7 3.7 0 0 1 0 5.2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>
              </svg>
            </button>
            <button class="lt-btn lt-icon-btn" type="button" data-act="speak-dst" title="读译文（浏览器语音）" aria-label="读译文">
              <svg class="lt-ico" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M2.5 9.5h3L10.5 5.5v13L5.5 14.5h-3z" fill="currentColor"/>
                <text x="12.2" y="17.6" font-size="12" font-weight="700" fill="currentColor" font-family="-apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif">译</text>
              </svg>
            </button>
            <button class="lt-btn" type="button" data-act="switch-mode" title="换一种方式">整句</button>
            <button class="lt-btn" type="button" data-act="copy" title="复制结果">复制</button>
            <button class="lt-btn" type="button" data-act="close" title="关闭（Esc）">✕</button>
          </div>
        </div>
        <div class="lt-word" hidden>
          <div class="lt-word-head">
            <span class="lt-word-text"></span>
            <span class="lt-phon"></span>
          </div>
          <div class="lt-respell"></div>
          <div class="lt-senses"></div>
          <button class="lt-sym-title" type="button" data-act="toggle-symbols" hidden aria-expanded="false">
            <span class="lt-sym-caret">▸</span>
            <span>音标怎么读（本词用到）</span>
          </button>
          <div class="lt-symbols" hidden></div>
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
    wordBox = shadow.querySelector('.lt-word');
    wordText = shadow.querySelector('.lt-word-text');
    phonBox = shadow.querySelector('.lt-phon');
    respellBox = shadow.querySelector('.lt-respell');
    sensesBox = shadow.querySelector('.lt-senses');
    symTitle = shadow.querySelector('.lt-sym-title');
    symbolsBox = shadow.querySelector('.lt-symbols');
    speakSrcBtn = shadow.querySelector('[data-act="speak-src"]');
    speakDstBtn = shadow.querySelector('[data-act="speak-dst"]');
    switchBtn = shadow.querySelector('[data-act="switch-mode"]');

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
      else if (act === 'toggle-symbols') {
        setSymbolsExpanded(symTitle.getAttribute('aria-expanded') !== 'true');
        placePanel(panelAnchor);
      }
      else if (act === 'switch-mode') {
        const next = currentMode === 'word' ? 'sentence' : 'word';
        if (currentText) requestTranslation(currentText, panelAnchor || defaultAnchor(), { mode: next });
      }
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

  /** 选中文字所在块（段落）的整句文字，作为语境传给词条模式 */
  function selectionContextOf(sel, maxLen = 320) {
    try {
      let el = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).startContainer : null;
      if (!el) return '';
      if (el.nodeType !== 1) el = el.parentElement;
      while (el && el !== document.body) {
        const display = getComputedStyle(el).display || '';
        if (display && !display.startsWith('inline') && display !== 'contents') break;
        el = el.parentElement;
      }
      const block = el && el !== document.documentElement ? el : null;
      let text = block ? block.innerText || block.textContent || '' : '';
      text = String(text).replace(/\s+/g, ' ').trim();
      if (text.length > maxLen) text = text.slice(0, maxLen);
      return text;
    } catch {
      return '';
    }
  }

  /** 当前请求要用哪个上下文：选区还在且文字一致就用现在的，否则沿用上次记的 */
  function contextFor(text) {
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && String(sel.toString() || '').trim() === text) {
        const fresh = selectionContextOf(sel);
        if (fresh) lastSelectionContext = fresh;
      }
    } catch {
      /* ignore */
    }
    return lastSelectionContext || '';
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
    lastSelectionContext = selectionContextOf(sel);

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

  /** 本地判断：单选中的能不能当词条查（与 SW 里的规则保持一致，SW 的结果优先） */
  function guessWordMode(text) {
    const t = String(text || '').trim();
    if (!t || t.length > 60) return false;
    if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(t)) return false;
    if (/[.!?;:,\n]/.test(t)) return false;
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length === 0 || words.length > 3) return false;
    return /^[A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2}$/.test(t);
  }

  /** 按模式切换面板布局（词条卡 / 整句译文） */
  function layoutFor(mode) {
    currentMode = mode;
    const isWord = mode === 'word';
    wordBox.hidden = !isWord;
    panelSrc.hidden = isWord;
    panelBody.hidden = isWord;
    if (isWord) symTitle.hidden = true;
    panelTitle.textContent = isWord ? '词条' : '翻译';
    if (speakSrcBtn) {
      const label = isWord ? '读单词' : '读原文';
      speakSrcBtn.title = `${label}（浏览器语音）`;
      speakSrcBtn.setAttribute('aria-label', label);
    }
    if (speakDstBtn) speakDstBtn.hidden = isWord;
    if (switchBtn) switchBtn.textContent = isWord ? '整句' : '词条';
  }

  function openPanel(text, anchor, mode = 'sentence') {
    ensureUI();
    panelAnchor = anchor;
    panel.hidden = false;
    layoutFor(mode);
    panelStatus.textContent = mode === 'word' ? '查词中…' : '连接中…';
    panelSrc.textContent = text;
    panelBody.textContent = '';
    panelBody.classList.remove('lt-error', 'lt-dark-error');
    panelBody.classList.add('lt-streaming');
    panelMeta.textContent = `${config.model || 'model'} → ${config.targetLang || '中文（简体）'}`;
    if (mode === 'word') {
      currentEntry = null;
      wordText.textContent = text;
      phonBox.textContent = '';
      respellBox.textContent = '查词中…';
      sensesBox.textContent = '';
      symbolsBox.textContent = '';
    }
    placePanel(anchor);
    // 内容撑开后可能改变高度，重新收一下边界
    requestAnimationFrame(() => {
      if (panel && !panel.hidden && panelAnchor) placePanel(panelAnchor);
    });
  }

  function closePanel() {
    requestPending = false;
    stopKeepAlive();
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

  /* ------------------------------ 词条卡渲染 ------------------------------ */

  function phonNode(label, value) {
    const span = document.createElement('span');
    const b = document.createElement('b');
    b.textContent = label;
    span.appendChild(b);
    span.appendChild(document.createTextNode(value));
    return span;
  }

  function setSymbolsExpanded(expanded) {
    if (!symTitle || !symbolsBox) return;
    symTitle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    symbolsBox.hidden = !expanded;
  }

  function renderWordEntry(msg) {
    const entry = msg.entry || {};
    currentEntry = entry;
    layoutFor('word');
    wordText.textContent = entry.word || currentText;

    phonBox.textContent = '';
    const uk = entry.phonetic?.uk || '';
    const us = entry.phonetic?.us || '';
    if (uk) phonBox.appendChild(phonNode('英', uk));
    if (us && us !== uk) phonBox.appendChild(phonNode('美', us));
    else if (us && !uk) phonBox.appendChild(phonNode('美', us));

    const tip = entry.respellTip ? `（${entry.respellTip}）` : '';
    respellBox.textContent = entry.respell ? `中文拟音：${entry.respell}${tip}` : '';

    sensesBox.textContent = '';
    for (const sense of entry.senses || []) {
      const row = document.createElement('div');
      row.className = 'lt-sense';
      const pos = document.createElement('span');
      pos.className = 'lt-pos';
      pos.textContent = sense.pos || '';
      row.appendChild(pos);
      if (sense.phonetic) {
        const ph = document.createElement('span');
        ph.className = 'lt-sense-phon';
        ph.textContent = sense.phonetic;
        row.appendChild(ph);
      }
      const meanBox = document.createElement('span');
      meanBox.className = 'lt-mean';
      (sense.meanings || []).forEach((m) => {
        const line = document.createElement('span');
        line.className = 'lt-meaning';
        line.textContent = m;
        meanBox.appendChild(line);
      });
      row.appendChild(meanBox);
      sensesBox.appendChild(row);
    }

    symbolsBox.textContent = '';
    const symbols = Array.isArray(msg.symbols) ? msg.symbols : [];
    symTitle.hidden = symbols.length === 0;
    setSymbolsExpanded(false); // 每次出词条都先折叠，需要时再点开
    for (const sym of symbols) {
      const row = document.createElement('div');
      row.className = 'lt-sym-row';
      const s1 = document.createElement('span');
      s1.className = 'lt-sym';
      s1.textContent = sym.symbol;
      const s2 = document.createElement('span');
      s2.className = 'lt-sym-cn';
      s2.textContent = sym.cn;
      const s3 = document.createElement('span');
      s3.className = 'lt-sym-tip';
      s3.textContent = sym.tip;
      row.append(s1, s2, s3);
      symbolsBox.appendChild(row);
    }

    panelBody.classList.remove('lt-streaming');
    panelStatus.textContent = '完成';
    placePanel(panelAnchor);
    if (config.speakOnTranslate) speakSource();
  }

  function requestTranslation(text, anchor, opts = {}) {
    ensureUI();
    hideBubble();
    closePanel();
    currentText = text;
    currentTranslation = '';
    const requested = opts.mode || 'auto';
    const layout = requested === 'auto' ? (guessWordMode(text) ? 'word' : 'sentence') : requested;
    openPanel(text, anchor, layout);

    let port;
    try {
      port = chrome.runtime.connect({ name: 'llm-translate' });
    } catch {
      showError('扩展已更新或重新加载，请刷新当前页面后再试');
      return;
    }
    currentPort = port;
    requestPending = true;

    // MV3 的 service worker 空闲 30 秒会被回收。等模型首字时（比如思考型模型）
    // 每 15 秒给 SW 发个 ping，避免请求被中途掐断。
    stopKeepAlive();
    keepAliveTimer = setInterval(() => {
      if (currentPort !== port) return;
      try {
        port.postMessage({ type: 'ping' });
      } catch {
        /* 端口已断，onDisconnect 会处理 */
      }
    }, 15000);

    port.onMessage.addListener((msg) => {
      if (currentPort !== port) return;
      if (msg?.type === 'word') {
        renderWordEntry(msg);
        finishRequest(port);
      } else if (msg?.type === 'chunk') {
        if (currentMode !== 'sentence') {
          layoutFor('sentence');
          panelBody.classList.add('lt-streaming');
        }
        currentTranslation += msg.delta;
        panelBody.textContent = currentTranslation;
        panelBody.scrollTop = panelBody.scrollHeight;
        setStatus('翻译中…');
      } else if (msg?.type === 'done') {
        currentTranslation = msg.text || currentTranslation;
        panelBody.textContent = currentTranslation;
        panelBody.classList.remove('lt-streaming');
        if (!currentTranslation.trim()) showError('模型返回了空内容');
        else setStatus('完成');
        placePanel(panelAnchor);
        if (config.speakOnTranslate) speakTarget();
        finishRequest(port);
      } else if (msg?.type === 'error') {
        showError(msg.message || '翻译失败');
        finishRequest(port);
      }
    });

    port.onDisconnect.addListener(() => {
      if (currentPort !== port) return;
      currentPort = null;
      stopKeepAlive();
      // 只有「还在等结果」时才算出错；请求已完成、SW 正常休眠导致的断开不算错
      if (requestPending) {
        requestPending = false;
        if (panel && !panel.hidden) {
          let msg = '连接中断，请重试';
          try {
            // 扩展被重载/更新时旧页面里的内容脚本会失去 runtime，提示更准确
            if (!chrome.runtime?.id) msg = '扩展已更新或重新加载，请刷新当前页面';
          } catch {
            msg = '扩展已更新或重新加载，请刷新当前页面';
          }
          showError(msg);
        }
      }
    });

    port.postMessage({
      type: 'translate',
      text,
      mode: requested,
      context: requested === 'sentence' ? '' : contextFor(text),
      targetLang: config.targetLang,
      sourceLang: config.sourceLang || 'auto',
    });
  }

  /** 请求拿到最终结果（或出错）后收尾：停 ping、断开端口 */
  function finishRequest(port) {
    requestPending = false;
    stopKeepAlive();
    if (currentPort === port) currentPort = null;
    try {
      port.disconnect();
    } catch {
      /* ignore */
    }
  }

  function stopKeepAlive() {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  }

  function showError(message) {
    if (!panelBody) return;
    // 词条模式下出错：把错误显示在正文区，避免被词条卡挡住
    if (currentMode === 'word') {
      wordBox.hidden = true;
      panelSrc.hidden = false;
      panelBody.hidden = false;
    }
    panelBody.classList.remove('lt-streaming');
    panelBody.classList.add('lt-error');
    panelBody.textContent = message || '翻译失败';
    setStatus('出错');
    placePanel(panelAnchor);
  }

  /** 复制：词条模式复制整理好的文本，整句模式复制译文 */
  function copyText() {
    if (currentMode === 'word' && currentEntry) {
      const e = currentEntry;
      const lines = [e.word || currentText];
      const uk = e.phonetic?.uk;
      const us = e.phonetic?.us;
      if (uk || us) lines.push([uk ? `英 ${uk}` : '', us && us !== uk ? `美 ${us}` : ''].filter(Boolean).join('  '));
      if (e.respell) lines.push(`中文拟音：${e.respell}${e.respellTip ? `（${e.respellTip}）` : ''}`);
      for (const sense of e.senses || []) {
        lines.push(`${sense.pos || ''} ${sense.phonetic || ''} ${(sense.meanings || []).join('；')}`.replace(/\s+/g, ' ').trim());
      }
      return lines.join('\n');
    }
    return currentTranslation || '';
  }

  function copyTranslation() {
    const text = copyText();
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
    translate: (text, mode = 'auto') => requestTranslation(String(text || '').trim(), defaultAnchor(), { mode }),
    speak: (text) => speak(String(text || ''), detectLangTag(text), config.ttsVoiceSource),
    close: () => closePanel(),
    getState: () => ({
      panelOpen: Boolean(panel && !panel.hidden),
      mode: currentMode,
      panelText: panelBody ? panelBody.textContent : '',
      status: panelStatus ? panelStatus.textContent : '',
      selectionText: lastSelectionText,
      model: config.model,
      targetLang: config.targetLang,
      speechSupported,
    }),
  };
})();