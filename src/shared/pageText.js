/**
 * 整页翻译的纯逻辑：文本归一化、能不能翻、分批、批量提示词与结果解析。
 * 不依赖 DOM，可被 node 单测直接 import。
 */

export function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function isTargetChinese(targetLang) {
  return /中文|漢|汉|chinese|zh/i.test(String(targetLang || ''));
}

/** 文本看起来已经是目标语言？（中文页面翻中文 / 英文页面改英文目标时用来跳过） */
export function looksLikeAlreadyTarget(text, targetLang) {
  const s = normalizeText(text);
  if (!s) return true;
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (isTargetChinese(targetLang)) {
    // 中文占比够高就算已经是中文（保留一些混合内容里的英文术语）
    return cjk >= 2 && cjk / Math.max(1, cjk + latin) >= 0.3;
  }
  // 目标是英文：没有中文且大部分是拉丁字母 → 跳过
  return cjk === 0 && latin > 0 && latin / Math.max(1, s.replace(/\s/g, '').length) >= 0.6;
}

/** 值不值得发出去翻：太短、纯数字符号、已是目标语言都跳过 */
export function isTranslatableText(text, targetLang) {
  const s = normalizeText(text);
  if (s.length < 2) return false;
  // 必须含字母（\p{L} 包含中日韩文字）；纯数字、纯符号、纯标点都跳过
  if (!/\p{L}/u.test(s)) return false;
  return !looksLikeAlreadyTarget(s, targetLang);
}

/**
 * 贪心分批：每批最多 maxItems 条、总字符不超过 maxChars（超长单条也允许独占一批）。
 * segments: [{ key, text }] → [[{key,text}], ...]
 */
export function buildBatches(segments, { maxItems = 12, maxChars = 1200 } = {}) {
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

/** 批量翻译的系统提示词：输入/输出都是 {"0":"...","1":"..."} 的 JSON 对象 */
export function buildBatchSystemPrompt(targetLang = '中文（简体）') {
  return [
    '你是一名专业网页翻译引擎。',
    `用户会给你一个 JSON 对象，键是段落编号，值是要翻译的文本。把每个值翻译成${targetLang}，`,
    '然后返回一个结构完全相同的 JSON 对象（同样的键，值是译文）。',
    '规则：',
    '1. 逐条翻译，不合并、不拆分、不改键名、不增删条目；',
    '2. 保留原文的换行和标点风格；',
    '3. 只输出这个 JSON 对象本身，不要 markdown 代码围栏，不要任何解释；',
    '4. 如果某条已经是目标语言，原样返回。',
  ].join('\n');
}

export function buildBatchUserContent(segments) {
  const obj = {};
  for (const s of segments) obj[String(s.key)] = s.text;
  return JSON.stringify(obj);
}

function extractJson(raw) {
  let text = String(raw ?? '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const objStart = text.indexOf('{');
  const arrStart = text.indexOf('[');
  const useArray = arrStart !== -1 && (objStart === -1 || arrStart < objStart);
  if (useArray) {
    const end = text.lastIndexOf(']');
    return end > arrStart ? text.slice(arrStart, end + 1) : null;
  }
  const end = text.lastIndexOf('}');
  if (objStart === -1 || end === -1 || end <= objStart) return null;
  return text.slice(objStart, end + 1);
}

/**
 * 解析批量翻译结果。
 * 返回 { translations: { key: text }, missing: [key...] }
 * 单条批次且模型没按 JSON 返回时，直接把整段回复当成译文（兜底）。
 */
export function parseBatchTranslations(raw, expectedKeys = []) {
  const keys = expectedKeys.map(String);
  const jsonText = extractJson(raw);
  if (!jsonText) {
    if (keys.length === 1) {
      const plain = String(raw ?? '').trim();
      if (plain) return { translations: { [keys[0]]: plain }, missing: [] };
    }
    throw new Error('整页翻译返回格式不对（没找到 JSON）');
  }

  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    if (keys.length === 1) {
      const plain = String(raw ?? '').trim();
      if (plain) return { translations: { [keys[0]]: plain }, missing: [] };
    }
    throw new Error('整页翻译返回格式不对（JSON 解析失败）');
  }

  const translations = {};
  const missing = [];

  if (Array.isArray(data)) {
    // 模型偷懒回成数组：按顺序对号入座
    keys.forEach((k, i) => {
      const v = data[i];
      if (typeof v === 'string' && v.trim()) translations[k] = v;
      else missing.push(k);
    });
    return { translations, missing };
  }

  for (const key of keys) {
    const v = data[key];
    if (typeof v === 'string' && v.trim()) translations[key] = v;
    else if (v != null && typeof v !== 'object' && String(v).trim()) translations[key] = String(v);
    else missing.push(key);
  }
  return { translations, missing };
}