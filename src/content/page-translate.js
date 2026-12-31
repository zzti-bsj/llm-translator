/**
 * 整页翻译：保留英文原文，把译文块插在原文段落下面（双语对照），
 * 滚动加载的新内容会被 MutationObserver 自动补翻。
 *
 * 说明：内容脚本不能 import ES module，所以这里的纯逻辑是
 * src/shared/pageText.js 的镜像（那边有单测），改动时两边保持一致。
 */
(() => {
  'use strict';

  if (window.__llmPageTranslator) return;
  window.__llmPageTranslator = true;

  const BADGE_HOST_ID = 'llm-translator-page-host';
  const MAX_CONCURRENCY = 2;
  const MAX_BATCH_ITEMS = 10;
  const MAX_BATCH_CHARS = 1000;
  const SCAN_DEBOUNCE = 500;
  const KEEPALIVE_MS = 15000;

  const CHROME_SELECTOR = 'nav, header, footer, aside, [role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"], [role="search"], [aria-hidden="true"]';

  // 整页翻译「只翻正文」时，这些语义标签连同「链接密集的列表/目录」都不翻
  const LINKY_SELECTOR = '[role="button"], [onclick]';

  const EXCLUDED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'CODE', 'PRE', 'SVG', 'CANVAS', 'IFRAME', 'KBD', 'SAMP', 'BUTTON',
    'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'MATH', 'HEAD', 'META', 'LINK', 'TITLE',
  ]);

  /* ------------------------------ 纯逻辑（镜像 pageText.js） ------------------------------ */

  function normalizeText(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  function isTargetChinese(targetLang) {
    return /中文|漢|汉|chinese|zh/i.test(String(targetLang || ''));
  }

  function looksLikeAlreadyTarget(text, targetLang) {
    const s = normalizeText(text);
    if (!s) return true;
    const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    if (isTargetChinese(targetLang)) return cjk >= 2 && cjk / Math.max(1, cjk + latin) >= 0.3;
    return cjk === 0 && latin > 0 && latin / Math.max(1, s.replace(/\s/g, '').length) >= 0.6;
  }

  function isTranslatableText(text, targetLang) {
    const s = normalizeText(text);
    if (s.length < 2) return false;
    if (!/\p{L}/u.test(s)) return false;
    return !looksLikeAlreadyTarget(s, targetLang);
  }

  function buildBatches(segments, { maxItems = MAX_BATCH_ITEMS, maxChars = MAX_BATCH_CHARS } = {}) {
    const batches = [];
    let cur = [];
    let chars = 0;
    for (const seg of segments) {
      const len = String(seg.text || '').length;
      if (cur.length && (cur.length >= maxItems || chars + len > maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(seg);
      chars += len;
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  /* ------------------------------ 状态 ------------------------------ */

  const state = {
    active: false,
    targetLang: '中文（简体）',
    sourceLang: 'auto',
    scope: 'main',      // 'main' 只翻正文 / 'all' 整个页面
    root: null,         // 正文容器（main 模式下确定后缓存）
    port: null,
    observer: null,
    scanTimer: null,
    keepAliveTimer: null,
    hideTimer: null,
    queue: [],           // 待发送的批次：[[{key,text}], ...]
    inFlight: 0,
    nextKey: 1,
    requestSeq: 1,
    total: 0,
    done: 0,
    failed: 0,
    keyToEntry: new Map(),   // key -> { text, els: [] }
    pendingByText: new Map(), // text -> key（同一段文字在排队中就合并）
    cacheByText: new Map(),  // text -> 译文
    transByEl: new Map(),    // 原块元素 -> 插入的译文节点
    pendingRequests: new Map(), // requestId -> { batch, attempts }
    badgeHost: null,
    badgeText: null,
  };

  /* ------------------------------ DOM 收集 ------------------------------ */

  function isExcludedElement(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.id === BADGE_HOST_ID || el.id === 'llm-translator-host') return true;
    const tag = el.tagName;
    if (EXCLUDED_TAGS.has(tag)) return true;
    if (el.closest('[data-lt-page], [contenteditable="true"], #llm-translator-host, #llm-translator-page-host')) return true;
    // code/pre 之类里面的所有文字都不翻（包括 <pre> 里嵌套的 div/span）
    if (el.closest('pre, code, svg, canvas, textarea, iframe, button, select, kbd, samp, math')) return true;
    if (state.scope === 'main' && el.closest(CHROME_SELECTOR)) return true;
    if (state.scope === 'main' && el.closest(LINKY_SELECTOR)) return true;
    // 隐藏元素（display:none 之类）不翻
    try {
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return true;
      } else if (el.getClientRects().length === 0) {
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  function findBlockAncestor(el) {
    let cur = el;
    while (cur && cur !== document.body) {
      let display = '';
      try {
        display = getComputedStyle(cur).display || '';
      } catch {
        display = '';
      }
      if (display && !display.startsWith('inline') && display !== 'contents') return cur;
      cur = cur.parentElement;
    }
    return document.body;
  }

  /** 链接密度高的块（导航项、目录、按钮式元素）在「只翻正文」模式跳过 */
  function isLinky(el) {
    try {
      const textLen = (el.innerText || '').trim().length;
      if (!textLen || textLen > 400) return false;
      let linkLen = 0;
      for (const a of el.querySelectorAll('a')) linkLen += (a.innerText || '').trim().length;
      if (el.tagName === 'A') linkLen += textLen;
      return linkLen / textLen >= 0.6;
    } catch {
      return false;
    }
  }

  const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, td, dd, blockquote';
  const CONTAINER_SELECTOR = 'main, article, [role="main"], section, div, td';
  const GOOD_HINT = /(content|article|post|markdown|mdx|prose|entry|main|doc|readme|body|text)/i;
  const BAD_HINT = /(sidebar|side-bar|navbar|menu|toc|footer|header|breadcrumb|comment|related|advert|promo|cookie|banner)/i;
  const CODE_AREA = 'pre, code, svg, canvas, textarea, iframe, button, select, [contenteditable="true"]';

  function isInOurOwnArea(el) {
    return Boolean(el.closest('#llm-translator-host, #llm-translator-page-host, [data-lt-page]'));
  }

  /**
   * 找正文容器：不是「一层层往上加分」（那样一个 700 字的代码块或一个紧凑列表就能赢），
   * 而是给每个容器直接算「它盖住的、值得翻的文字量 ×（1 − 链接占比）× 语义权重」，
   * 再在同一梯队里挑最内层（文字最少）的那个，避免把侧栏也包进去的大壳子。
   */
  function pickContentRoot() {
    const body = document.body;
    if (!body) return null;

    // 值得翻的文字块：段落/标题/列表项/表格单元/引用；排除代码区、链接块、隐藏区
    const blocks = new Map();
    for (const el of body.querySelectorAll(BLOCK_SELECTOR)) {
      if (isInOurOwnArea(el)) continue;
      if (el.closest(CHROME_SELECTOR)) continue;
      if (el.closest(CODE_AREA)) continue;
      const len = (el.innerText || '').trim().length;
      if (len < 24) continue;
      let linkLen = 0;
      for (const a of el.querySelectorAll('a')) linkLen += (a.innerText || '').trim().length;
      if (el.tagName === 'A') linkLen += len;
      if (linkLen / len >= 0.6) continue;
      blocks.set(el, len);
    }
    if (!blocks.size) return body;

    const scored = [];
    for (const el of body.querySelectorAll(CONTAINER_SELECTOR)) {
      if (isInOurOwnArea(el) || el.closest(CODE_AREA)) continue;
      if (el.closest(CHROME_SELECTOR)) continue;

      let para = 0;
      let count = 0;
      for (const child of el.querySelectorAll(BLOCK_SELECTOR)) {
        const len = blocks.get(child);
        if (len === undefined) continue;
        para += len;
        count += 1;
      }
      if (count === 0 || para < 120) continue;

      const totalText = Math.max(1, (el.innerText || '').trim().length);
      let linkLen = 0;
      for (const a of el.querySelectorAll('a')) linkLen += (a.innerText || '').trim().length;
      const density = Math.min(1, linkLen / totalText);
      let score = para * (1 - density);

      const hint = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
      if (el.tagName === 'MAIN' || el.tagName === 'ARTICLE' || el.getAttribute('role') === 'main') score *= 1.6;
      else if (GOOD_HINT.test(hint)) score *= 1.4;
      if (BAD_HINT.test(hint)) score *= 0.2;

      scored.push({ el, score, textLen: totalText });
    }

    if (!scored.length) return body;
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (top.score < 120) return body;

    // 同一梯队（≥85% 最高分）里取文字最少的 = 最内层的那个
    const band = scored.filter((s2) => s2.score >= top.score * 0.85).sort((a, b) => a.textLen - b.textLen);
    const chosen = band[0].textLen >= 100 ? band[0] : top;
    if (chosen.textLen < 120) return body;
    return chosen.el;
  }

  /** 扫描页面，返回还没翻过的段 [{key, text}] */
  function collectSegments(root) {
    if (!root) return [];
    const segments = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);

    const blocks = new Map(); // 块元素 -> 文本节点数组
    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue || '';
      if (!value.trim()) continue;
      const parent = node.parentElement;
      if (!parent || isExcludedElement(parent)) continue;
      const blockEl = findBlockAncestor(parent);
      if (!blockEl) continue;
      if (state.transByEl.has(blockEl)) continue; // 这一块已经翻过
      let arr = blocks.get(blockEl);
      if (!arr) {
        arr = [];
        blocks.set(blockEl, arr);
      }
      arr.push(node);
    }

    for (const [blockEl, nodes] of blocks) {
      const raw = nodes.map((n) => n.nodeValue).join('');
      const text = normalizeText(raw);
      if (!isTranslatableText(text, state.targetLang)) continue;
      if (state.scope === 'main' && isLinky(blockEl)) continue;

      // 同一段文字翻过一次了：直接复用译文，不再发请求
      if (state.cacheByText.has(text)) {
        insertTranslation(blockEl, state.cacheByText.get(text));
        state.done += 1;
        continue;
      }

      const pendingKey = state.pendingByText.get(text);
      if (pendingKey !== undefined) {
        const entry = state.keyToEntry.get(pendingKey);
        if (entry) {
          entry.els.push(blockEl);
          continue;
        }
      }
      const key = String(state.nextKey++);
      state.keyToEntry.set(key, { text, els: [blockEl] });
      state.pendingByText.set(text, key);
      segments.push({ key, text });
    }

    return segments;
  }

  /* ------------------------------ 插入译文 ------------------------------ */

  const INLINE_BLOCK_TAGS = new Set(['TD', 'TH', 'LI', 'DT', 'DD', 'BLOCKQUOTE', 'FIGCAPTION', 'CAPTION']);

  function makeTransNode(text) {
    const div = document.createElement('div');
    div.setAttribute('data-lt-page', '1');
    div.setAttribute('translate', 'no');
    div.style.cssText = [
      'display:block',
      'margin:4px 0 10px',
      'padding:2px 0 2px 10px',
      'border-left:2px solid rgba(37,99,235,.45)',
      'color:inherit',
      'opacity:.74',
      'background:transparent',
      'font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif',
      'font-size:.94em',
      'font-style:normal',
      'font-weight:400',
      'line-height:1.65',
      'letter-spacing:normal',
      'text-indent:0',
      'text-align:left',
      'white-space:pre-wrap',
      'word-break:break-word',
    ].join(' !important;') + ' !important;';
    div.textContent = text;
    return div;
  }

  function insertTranslation(blockEl, text) {
    if (!blockEl || !blockEl.isConnected || !text) return null;
    if (state.transByEl.has(blockEl)) return state.transByEl.get(blockEl);
    const node = makeTransNode(text);
    try {
      if (blockEl === document.body || blockEl === document.documentElement) {
        document.body.appendChild(node);
      } else if (INLINE_BLOCK_TAGS.has(blockEl.tagName)) {
        blockEl.appendChild(node);
      } else if (blockEl.parentNode) {
        blockEl.parentNode.insertBefore(node, blockEl.nextSibling);
      } else {
        blockEl.appendChild(node);
      }
    } catch {
      return null;
    }
    state.transByEl.set(blockEl, node);
    return node;
  }

  function finishSegment(key, translation) {
    const entry = state.keyToEntry.get(key);
    if (!entry) return;
    state.keyToEntry.delete(key);
    state.pendingByText.delete(entry.text);
    state.cacheByText.set(entry.text, translation);
    for (const el of entry.els) insertTranslation(el, translation);
    state.done += entry.els.length;
  }

  /* ------------------------------ 队列 / 端口 ------------------------------ */

  function enqueue(segments) {
    if (!segments.length) return;
    const batches = buildBatches(segments);
    for (const batch of batches) {
      state.queue.push({ batch, attempts: 0 });
      // 进度按「页面上的段落块」计（同一段文字出现两次算两块）
      for (const seg of batch) {
        const entry = state.keyToEntry.get(seg.key);
        state.total += entry && entry.els ? entry.els.length : 1;
      }
    }
    updateBadge();
    pump();
  }

  function pump() {
    while (state.active && state.inFlight < MAX_CONCURRENCY && state.queue.length) {
      const job = state.queue.shift();
      sendBatch(job);
    }
  }

  function sendBatch(job) {
    if (!state.port) return;
    state.inFlight += 1;
    const id = state.requestSeq++;
    state.pendingRequests.set(id, job);
    try {
      state.port.postMessage({
        type: 'pageBatch',
        id,
        targetLang: state.targetLang,
        sourceLang: state.sourceLang,
        segments: job.batch.map((s) => ({ key: s.key, text: s.text })),
      });
    } catch {
      state.pendingRequests.delete(id);
      state.inFlight -= 1;
      requeueOrFail(job);
    }
  }

  /** 失败/断线：批次拆成单条重试一次，仍失败就记失败数 */
  function requeueOrFail(job, message) {
    if (job.attempts < 1) {
      job.attempts += 1;
      if (job.batch.length > 1) {
        for (const seg of job.batch) state.queue.push({ batch: [seg], attempts: 1 });
      } else {
        state.queue.push(job);
      }
      return;
    }
    for (const seg of job.batch) {
      const e = state.keyToEntry.get(seg.key);
      state.failed += e && e.els ? e.els.length : 1;
    }
    for (const seg of job.batch) {
      const entry = state.keyToEntry.get(seg.key);
      if (entry) {
        state.keyToEntry.delete(seg.key);
        state.pendingByText.delete(entry.text);
      }
    }
    if (message) console.warn('[llm-translator] 整页翻译有段落失败：', message);
  }

  function onPortMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'pageResult') {
      const job = state.pendingRequests.get(msg.id);
      state.pendingRequests.delete(msg.id);
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (job) {
        for (const seg of job.batch) {
          const t = msg.translations && msg.translations[seg.key];
          if (typeof t === 'string' && t.trim()) finishSegment(seg.key, t);
          else requeueOrFail({ batch: [seg], attempts: 1 }, '该段没有返回译文');
        }
      }
      updateBadge();
      pump();
      maybeFinish();
    } else if (msg.type === 'pageError') {
      const job = state.pendingRequests.get(msg.id);
      state.pendingRequests.delete(msg.id);
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (job) requeueOrFail(job, msg.message || '');
      else state.failed += 1;
      updateBadge();
      pump();
      maybeFinish();
    }
  }

  function connectPort() {
    if (state.port) {
      try {
        state.port.disconnect();
      } catch {
        /* ignore */
      }
    }
    const port = chrome.runtime.connect({ name: 'llm-page' });
    state.port = port;
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(() => {
      if (state.port !== port) return;
      state.port = null;
      // 正在进行的批次丢了：放回队列
      const lost = Array.from(state.pendingRequests.values());
      state.pendingRequests.clear();
      state.inFlight = 0;
      for (const job of lost) state.queue.unshift(job);
      if (state.active) {
        setTimeout(() => {
          if (!state.active) return;
          try {
            connectPort();
          } catch {
            /* 扩展上下文失效 */
          }
          pump();
        }, 400);
      }
    });
  }

  /* ------------------------------ 进度浮标 ------------------------------ */

  function ensureBadge() {
    if (state.badgeHost && state.badgeHost.isConnected) return;
    const host = document.createElement('div');
    host.id = BADGE_HOST_ID;
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .box {
          display: flex; align-items: center; gap: 10px;
          padding: 8px 10px 8px 12px;
          border-radius: 10px;
          background: #111827; color: #f9fafb;
          box-shadow: 0 10px 30px rgba(0, 0, 0, .3);
          font: 12.5px/1.4 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
          max-width: 320px;
        }
        .text { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        button {
          border: 1px solid rgba(255,255,255,.22); background: transparent; color: inherit;
          border-radius: 7px; padding: 3px 8px; font: inherit; cursor: pointer; white-space: nowrap;
        }
        button:hover { background: rgba(255,255,255,.12); }
      </style>
      <div class="box">
        <span class="text">准备翻译…</span>
        <button type="button" class="stop">还原原文</button>
      </div>
    `;
    shadow.querySelector('.stop').addEventListener('click', () => restore());
    state.badgeHost = host;
    state.badgeText = shadow.querySelector('.text');
  }

  function updateBadge() {
    if (!state.badgeHost) return;
    ensureBadge();
    const pendingCount = state.queue.reduce((n, j) => n + j.batch.length, 0) + state.inFlight * 0;
    let text;
    if (state.total === 0) text = '本页没有需要翻译的英文内容';
    else if (state.done + state.failed >= state.total && pendingCount === 0) {
      text = state.failed ? `翻译完成 ${state.done}/${state.total}（${state.failed} 段失败）` : `翻译完成 ${state.done}/${state.total}`;
    } else text = `正在翻译 ${state.done}/${state.total}`;
    if (state.badgeText) state.badgeText.textContent = text;
    state.badgeHost.style.display = 'block';
  }

  function hideBadgeLater() {
    if (state.hideTimer) clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(() => {
      if (state.badgeHost) state.badgeHost.style.display = 'none';
    }, 2500);
  }

  function removeBadge() {
    if (state.hideTimer) clearTimeout(state.hideTimer);
    if (state.badgeHost) {
      state.badgeHost.remove();
      state.badgeHost = null;
      state.badgeText = null;
    }
  }

  function maybeFinish() {
    const pending = state.queue.length + state.inFlight;
    if (state.active && pending === 0) hideBadgeLater();
  }

  /* ------------------------------ 扫描 / 观察 ------------------------------ */

  function scan() {
    if (!state.active) return;
    if (state.scope === 'all') {
      state.root = document.body;
    } else if (!state.root || !state.root.isConnected) {
      state.root = pickContentRoot();
    }
    const segments = collectSegments(state.root || document.body);
    if (segments.length) enqueue(segments);
    else {
      updateBadge();
      maybeFinish();
    }
  }

  function scheduleScan() {
    if (state.scanTimer) return;
    state.scanTimer = setTimeout(() => {
      state.scanTimer = null;
      scan();
    }, SCAN_DEBOUNCE);
  }

  function installObserver() {
    if (state.observer) return;
    state.observer = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        for (const n of m.addedNodes || []) {
          if (n.nodeType === 1) {
            if (n.hasAttribute && n.hasAttribute('data-lt-page')) continue;
            if (n.id === BADGE_HOST_ID || n.id === 'llm-translator-host') continue;
          }
          relevant = true;
          break;
        }
        if (relevant) break;
      }
      if (relevant) scheduleScan();
    });
    state.observer.observe(document.body, { childList: true, subtree: true });
  }

  /* ------------------------------ 启动 / 还原 ------------------------------ */

  async function loadConfig() {
    const res = await chrome.storage.local.get('config');
    const cfg = res && res.config ? res.config : {};
    state.targetLang = cfg.targetLang || '中文（简体）';
    state.sourceLang = cfg.sourceLang || 'auto';
    state.scope = cfg.pageScope === 'all' ? 'all' : 'main';
  }

  async function start() {
    if (state.active) {
      scan();
      return snapshot();
    }
    try {
      await loadConfig();
    } catch {
      /* 用默认配置 */
    }
    state.active = true;
    state.root = null; // 每次开始都重新识别正文
    ensureBadge();
    updateBadge();

    try {
      connectPort();
    } catch {
      state.active = false;
      return snapshot();
    }

    if (state.keepAliveTimer) clearInterval(state.keepAliveTimer);
    state.keepAliveTimer = setInterval(() => {
      if (!state.active || !state.port) return;
      try {
        state.port.postMessage({ type: 'ping' });
      } catch {
        /* onDisconnect 会处理 */
      }
    }, KEEPALIVE_MS);

    installObserver();
    scan();
    return snapshot();
  }

  function restore() {
    state.active = false;
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.scanTimer) {
      clearTimeout(state.scanTimer);
      state.scanTimer = null;
    }
    if (state.keepAliveTimer) {
      clearInterval(state.keepAliveTimer);
      state.keepAliveTimer = null;
    }
    if (state.port) {
      try {
        state.port.disconnect();
      } catch {
        /* ignore */
      }
      state.port = null;
    }
    state.queue = [];
    state.root = null;
    state.pendingRequests.clear();
    state.inFlight = 0;

    for (const node of state.transByEl.values()) {
      try {
        node.remove();
      } catch {
        /* ignore */
      }
    }
    // 兜底：清掉所有带标记的节点（包括上次页面会话留下的）
    document.querySelectorAll('[data-lt-page]').forEach((n) => n.remove());

    state.transByEl.clear();
    state.cacheByText.clear();
    state.keyToEntry.clear();
    state.pendingByText.clear();
    state.total = 0;
    state.done = 0;
    state.failed = 0;
    state.nextKey = 1;
    removeBadge();
    return snapshot();
  }

  function snapshot() {
    return { active: state.active, done: state.done, total: state.total, failed: state.failed };
  }

  /* ------------------------------ 消息入口 ------------------------------ */

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return undefined;
    if (msg.action === 'pageTranslateStart') {
      start()
        .then((s) => sendResponse({ ok: true, ...s }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    if (msg.action === 'pageTranslateRestore') {
      sendResponse({ ok: true, ...restore() });
      return undefined;
    }
    if (msg.action === 'pageTranslateState') {
      sendResponse({ ok: true, ...snapshot(), translated: document.querySelectorAll('[data-lt-page]').length });
      return undefined;
    }
    return undefined;
  });

  // 调试钩子（隔离世界）
  window.__llmPageTranslatorApi = {
    start,
    restore,
    snapshot,
    debug: () => {
      const el = state.root;
      const desc = el
        ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${
            typeof el.className === 'string' && el.className ? '.' + el.className.split(/\s+/).slice(0, 3).join('.') : ''
          }`
        : null;
      return {
        scope: state.scope,
        root: desc,
        rootTextLen: el ? (el.innerText || '').length : 0,
        bodyTextLen: (document.body.innerText || '').length,
        total: state.total,
        done: state.done,
        failed: state.failed,
        queue: state.queue.length,
        inFlight: state.inFlight,
        blocks: document.querySelectorAll('[data-lt-page]').length,
      };
    },
  };
})();