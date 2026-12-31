/**
 * 配置模型：纯函数 + chrome.storage 读写。
 * 注意：本文件被 node 测试直接 import，顶层不要触碰 chrome.*。
 */

export const PRESETS = {
  deepseek: { label: 'DeepSeek（默认）', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  custom: { label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' },
};

export const TARGET_LANGS = [
  '中文（简体）',
  '中文（繁體）',
  'English',
  '日本語',
  '한국어',
  'Français',
  'Deutsch',
  'Español',
  'Русский',
];

export const DEFAULT_SYSTEM_PROMPT = [
  '你是一名专业翻译引擎。把用户发来的文本翻译成 {{targetLang}}。',
  '要求：',
  '1. 只输出译文，不要解释、不要加引号或任何前缀；',
  '2. 保留原文的换行、列表、代码块和专有名词格式；',
  '3. 如果原文已经是目标语言，原样返回。',
].join('\n');

export const DEFAULT_CONFIG = {
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  apiKey: '',
  sourceLang: 'auto',
  targetLang: '中文（简体）',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  temperature: 0.2,
  selectionBubble: true,
  autoTranslate: false,
  speakOnTranslate: false,
  ttsRate: 1.0,
  ttsVoiceSource: '',
  ttsVoiceTarget: '',
  maxSelectionLength: 3000,
  pageScope: 'main', // 'main' = 自动识别正文容器；'all' = 整个页面
};

export const MAX_TTS_RATE = 2;
export const MIN_TTS_RATE = 0.5;

/** 去掉尾部斜杠，允许用户填 https://api.deepseek.com/ 或 https://api.deepseek.com */
export function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** 接口地址：所有 provider 都按 OpenAI 兼容的 /chat/completions 拼接 */
export function chatEndpoint(baseUrl) {
  return `${normalizeBaseUrl(baseUrl)}/chat/completions`;
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 把任意存档 / 表单值收敛成一份完整、类型正确的配置 */
export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const provider = src.provider in PRESETS ? src.provider : DEFAULT_CONFIG.provider;
  const preset = PRESETS[provider];

  return {
    provider,
    baseUrl: normalizeBaseUrl(src.baseUrl) || preset.baseUrl || DEFAULT_CONFIG.baseUrl,
    model: String(src.model || '').trim() || preset.model || DEFAULT_CONFIG.model,
    apiKey: String(src.apiKey || '').trim(),
    sourceLang: String(src.sourceLang || 'auto').trim() || 'auto',
    targetLang: String(src.targetLang || '').trim() || DEFAULT_CONFIG.targetLang,
    systemPrompt: String(src.systemPrompt || '').trim() || DEFAULT_SYSTEM_PROMPT,
    temperature: clamp(src.temperature, 0, 2, DEFAULT_CONFIG.temperature),
    selectionBubble: src.selectionBubble !== false,
    autoTranslate: src.autoTranslate === true,
    speakOnTranslate: src.speakOnTranslate === true,
    ttsRate: clamp(src.ttsRate, MIN_TTS_RATE, MAX_TTS_RATE, DEFAULT_CONFIG.ttsRate),
    ttsVoiceSource: String(src.ttsVoiceSource || ''),
    ttsVoiceTarget: String(src.ttsVoiceTarget || ''),
    maxSelectionLength: clamp(src.maxSelectionLength, 100, 20000, DEFAULT_CONFIG.maxSelectionLength),
    pageScope: src.pageScope === 'all' ? 'all' : 'main',
  };
}

export function validateConfig(config) {
  const errors = [];
  const cfg = normalizeConfig(config);
  if (!cfg.baseUrl) errors.push('Base URL 不能为空');
  else {
    try {
      const u = new URL(cfg.baseUrl);
      if (!/^https?:$/.test(u.protocol)) errors.push('Base URL 只支持 http / https');
    } catch {
      errors.push('Base URL 格式不正确，应形如 https://api.deepseek.com');
    }
  }
  if (!cfg.model) errors.push('模型名不能为空');
  if (!cfg.apiKey) errors.push('API Key 不能为空');
  return { ok: errors.length === 0, errors, config: cfg };
}

/** 设置页 / 弹窗里展示的一行摘要 */
export function configSummary(config) {
  const cfg = normalizeConfig(config);
  return `${cfg.model} · ${cfg.targetLang}${cfg.apiKey ? '' : ' · 未填 Key'}`;
}

/* ------------------------- chrome.storage 访问 ------------------------- */

const STORAGE_KEY = 'config';

export async function getConfig() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  return normalizeConfig(res?.[STORAGE_KEY]);
}

export async function saveConfig(patch) {
  const current = await getConfig();
  const next = normalizeConfig({ ...current, ...patch });
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export async function ensureDefaults() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  if (!res?.[STORAGE_KEY]) {
    await chrome.storage.local.set({ [STORAGE_KEY]: DEFAULT_CONFIG });
  }
}
