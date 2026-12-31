/**
 * Service Worker：
 * - 右键菜单（翻译选中文字 / 朗读选中文字）
 * - 通过 Port 给内容脚本做流式翻译（fetch 在 SW 里发，不走页面 CORS）
 * - 设置页的「测试连接」
 */
import { getConfig, ensureDefaults, chatEndpoint } from '../shared/config.js';
import { buildMessages, buildRequestBody, extractMessageText } from '../shared/prompt.js';
import { createSSEParser, extractDelta } from '../shared/sse.js';
import { httpErrorMessage, errorMessage } from '../shared/errors.js';
import { buildWordMessages, parseWordEntry, allPhoneticsOf, resolveMode } from '../shared/wordEntry.js';
import { describeSymbols } from '../shared/phonetics.js';
import { buildBatchSystemPrompt, buildBatchUserContent, parseBatchTranslations } from '../shared/pageText.js';

const MENU_TRANSLATE = 'lt-translate-selection';
const MENU_SPEAK = 'lt-speak-selection';
const MENU_TRANSLATE_PAGE = 'lt-translate-page';
const MENU_RESTORE_PAGE = 'lt-restore-page';
const CONTENT_SCRIPT_PATH = 'src/content/content.js';
const PAGE_SCRIPT_PATH = 'src/content/page-translate.js';

/* ------------------------------ 安装 / 菜单 ------------------------------ */

chrome.runtime.onInstalled.addListener(async () => {
  await ensureDefaults();
  createMenus();
});

chrome.runtime.onStartup.addListener(() => {
  createMenus();
});

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_TRANSLATE,
      title: '翻译选中文字（LLM 翻译助手）',
      contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: MENU_SPEAK,
      title: '朗读选中文字（LLM 翻译助手）',
      contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: MENU_TRANSLATE_PAGE,
      title: '翻译整页（中英对照）',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: MENU_RESTORE_PAGE,
      title: '还原整页译文',
      contexts: ['page'],
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === MENU_TRANSLATE_PAGE) {
    await sendToTab(tab.id, { action: 'pageTranslateStart' }, true);
    return;
  }
  if (info.menuItemId === MENU_RESTORE_PAGE) {
    await sendToTab(tab.id, { action: 'pageTranslateRestore' }, true);
    return;
  }
  const text = String(info.selectionText || '').trim();
  if (!text) return;
  const action = info.menuItemId === MENU_SPEAK ? 'speakText' : 'translateText';
  await sendToTab(tab.id, { action, text });
});

/** 给页面里的内容脚本发消息；没注入过就补注入一次 */
async function sendToTab(tabId, message, withPageScript = false) {
  try {
    await chrome.tabs.sendMessage(tabId, message);
    return true;
  } catch {
    // 页面是扩展安装前打开的 / content script 未注入
  }
  try {
    const files = withPageScript ? [CONTENT_SCRIPT_PATH, PAGE_SCRIPT_PATH] : [CONTENT_SCRIPT_PATH];
    await chrome.scripting.executeScript({ target: { tabId }, files });
    await chrome.tabs.sendMessage(tabId, message);
    return true;
  } catch (err) {
    console.warn('[llm-translator] 无法在当前页面注入内容脚本：', err?.message || err);
    return false;
  }
}

/* ------------------------------ 流式翻译 ------------------------------ */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'llm-page') {
    handlePagePort(port);
    return;
  }
  if (port.name !== 'llm-translate') return;

  const controller = new AbortController();
  let started = false;

  port.onDisconnect.addListener(() => {
    // 用户关掉面板 → 中断上游请求，别浪费 token
    controller.abort();
  });

  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'translate' || started) return;
    started = true;

    try {
      const cfg = await getConfig();
      const text = String(msg.text ?? '').trim();
      if (!text) throw new UserFacingError('没有可翻译的文本');
      if (!cfg.apiKey) throw new UserFacingError('还没有配置 API Key，请打开扩展设置填写');

      const targetLang = msg.targetLang || cfg.targetLang;
      const sourceLang = msg.sourceLang || cfg.sourceLang || 'auto';

      // 词条模式：非流式，一次拿回 JSON 词条（带上原文上下文，用于把符合语境的释义排第一）
      if (resolveMode(msg.mode, text) === 'word') {
        const context = typeof msg.context === 'string' ? msg.context.slice(0, 400) : '';
        const entry = await fetchWordEntry(cfg, text, targetLang, controller.signal, context);
        safePost(port, {
          type: 'word',
          entry,
          symbols: describeSymbols(...allPhoneticsOf(entry)),
          model: cfg.model,
          targetLang,
        });
        return;
      }

      const messages = buildMessages({ text, targetLang, sourceLang, systemPrompt: cfg.systemPrompt });
      const body = buildRequestBody(cfg, messages, { stream: true });

      const res = await fetch(chatEndpoint(cfg.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const detail = await safeText(res);
        throw new UserFacingError(httpErrorMessage(res.status, detail));
      }

      let full = '';
      const contentType = res.headers.get('content-type') || '';

      if (contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = createSSEParser();

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          for (const evt of parser.feed(chunk)) {
            const { content } = extractDelta(evt);
            if (content) {
              full += content;
              safePost(port, { type: 'chunk', delta: content });
            }
          }
        }
        for (const evt of parser.flush()) {
          const { content } = extractDelta(evt);
          if (content) full += content;
        }
      } else {
        // 不支持流式的兼容服务：整包返回
        const json = await res.json().catch(() => null);
        full = extractMessageText(json);
        if (full) safePost(port, { type: 'chunk', delta: full });
      }

      if (!full.trim()) throw new UserFacingError('模型返回了空内容，请检查模型名是否正确');
      safePost(port, { type: 'done', text: full });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      safePost(port, { type: 'error', message: errorMessage(err) });
    }
  });
});

/* ------------------------------ 整页翻译（批量） ------------------------------ */

function handlePagePort(port) {
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());

  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'pageBatch') return; // ping / 其它忽略
    const id = msg.id;
    try {
      const cfg = await getConfig();
      if (!cfg.apiKey) throw new UserFacingError('还没有配置 API Key，请打开扩展设置填写');
      const segments = Array.isArray(msg.segments) ? msg.segments.filter((s) => s && s.text) : [];
      if (!segments.length) throw new UserFacingError('没有可翻译的段落');

      const targetLang = msg.targetLang || cfg.targetLang;
      const body = buildRequestBody(
        cfg,
        [
          { role: 'system', content: buildBatchSystemPrompt(targetLang) },
          { role: 'user', content: buildBatchUserContent(segments) },
        ],
        { stream: false },
      );

      const res = await fetch(chatEndpoint(cfg.baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) throw new UserFacingError(httpErrorMessage(res.status, await safeText(res)));
      const json = await res.json().catch(() => null);
      const content = extractMessageText(json);
      if (!content) throw new UserFacingError('模型没有返回整页翻译内容');

      const { translations, missing } = parseBatchTranslations(content, segments.map((s) => s.key));
      safePost(port, { type: 'pageResult', id, translations, missing });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      safePost(port, { type: 'pageError', id, message: errorMessage(err) });
    }
  });
}

/** 词条：非流式请求 + JSON 解析 */
async function fetchWordEntry(cfg, text, targetLang, signal, context = '') {
  const messages = buildWordMessages({ word: text, targetLang, context });
  const body = buildRequestBody(cfg, messages, { stream: false });
  const res = await fetch(chatEndpoint(cfg.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new UserFacingError(httpErrorMessage(res.status, await safeText(res)));
  const json = await res.json().catch(() => null);
  const content = extractMessageText(json);
  if (!content) throw new UserFacingError('模型没有返回词条内容');
  return parseWordEntry(content);
}

/* ------------------------------ 测试连接 ------------------------------ */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'testConnection') return undefined;

  (async () => {
    try {
      const cfg = await getConfig();
      if (!cfg.apiKey) throw new UserFacingError('还没有配置 API Key');
      const body = buildRequestBody(
        cfg,
        [{ role: 'user', content: 'Reply with the single word: pong' }],
        { stream: false },
      );
      body.max_tokens = 8;

      const started = Date.now();
      const res = await fetch(chatEndpoint(cfg.baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
      });
      const elapsed = Date.now() - started;
      if (!res.ok) {
        const detail = await safeText(res);
        throw new UserFacingError(httpErrorMessage(res.status, detail));
      }
      const json = await res.json().catch(() => null);
      const reply = extractMessageText(json).trim();
      sendResponse({ ok: true, reply, elapsed });
    } catch (err) {
      sendResponse({ ok: false, message: errorMessage(err) });
    }
  })();

  return true; // 异步回调
});

/* ------------------------------ 工具函数 ------------------------------ */

class UserFacingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserFacingError';
  }
}

function safePost(port, message) {
  try {
    port.postMessage(message);
  } catch {
    // 面板已关闭
  }
}

async function safeText(res) {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return '';
  }
}
