import { DEFAULT_SYSTEM_PROMPT } from './config.js';

/**
 * 组装发给 /chat/completions 的 messages。
 * 源语言提示放进 system，避免污染 user 文本被模型照抄。
 */
export function buildMessages({ text, targetLang, sourceLang = 'auto', systemPrompt = DEFAULT_SYSTEM_PROMPT }) {
  const lang = String(targetLang || '中文（简体）').trim();
  let sys = String(systemPrompt || DEFAULT_SYSTEM_PROMPT).replaceAll('{{targetLang}}', lang);
  if (sourceLang && sourceLang !== 'auto') {
    sys += `\n源语言是 ${sourceLang}，不必在译文里标注。`;
  }
  return [
    { role: 'system', content: sys },
    { role: 'user', content: String(text ?? '') },
  ];
}

/** 组装请求体（OpenAI 兼容格式，DeepSeek 相同） */
export function buildRequestBody(config, messages, { stream = true } = {}) {
  const body = {
    model: config.model,
    messages,
    stream,
  };
  if (Number.isFinite(Number(config.temperature)) && config.temperature !== null && config.temperature !== '') {
    body.temperature = Number(config.temperature);
  }
  return body;
}

/** 从非流式响应里取出译文文本 */
export function extractMessageText(json) {
  return json?.choices?.[0]?.message?.content ?? '';
}
