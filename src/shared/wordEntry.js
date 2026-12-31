/**
 * 词条模式：提示词、JSON 解析、以及「这句是不是该查词」的判断。
 * 纯函数，可被 node 单测 import。
 */

export const WORD_SYSTEM_PROMPT = `你是一个英汉词典编纂引擎。用户会给你一个英文单词（或短语）、以及它出现的那句原句作为 context。返回一个严格的 JSON 对象（不要 markdown 代码围栏，不要任何解释文字）。

JSON 结构如下：
{
  "word": "词条（保留用户给的单复数/时态原样）",
  "phonetic": { "uk": "/英式音标/", "us": "/美式音标/" },
  "respell": "整词的中文拟音，用连字符按音节分开，如 迪-利-伯-瑞特",
  "respellTip": "重音提示，如 重音在\"利\"；没有就写空字符串",
  "senses": [
    { "pos": "adj.", "phonetic": "", "meanings": ["释义一", "释义二", "释义三"] }
  ]
}

要求：
1. phonetic 用 IPA 并带斜杠；英式和美式相同就写一样的。
2. senses 按词性分组，每个词性一个对象。
3. 【上下文优先】先判断这个词在 context 里用的是哪个词性、哪条释义：
   - 该词性放在 senses 数组的第一位；
   - 该词性的 meanings 数组里，符合上下文的释义放在第一条；
   - 其它词性 / 其它义项仍要保留，排在后面。
4. 【必须给多种释义】多义词不能只写一条：每个词性给 2–4 条中文释义（按常用程度排序，上下文的排第一）；这个词如果有多个常用词性，每个词性都要单独列出来。整条词条释义总数不超过 8 条。
5. 某个词性读音和通用音标不同时，在该词性对象的 phonetic 里写出它的音标（例如 deliberate 作动词是 /dɪˈlɪbəreɪt/），否则留空字符串。
6. respell 是给不会音标的人看的整词中文拟音，尽量贴近实际读音。
7. meanings 用 {{targetLang}} 书写。
8. 只输出 JSON 对象本身。`;

export function buildWordMessages({ word, targetLang = '中文（简体）', context = '' }) {
  const sys = WORD_SYSTEM_PROMPT.replaceAll('{{targetLang}}', String(targetLang || '中文（简体）'));
  const user = context
    ? `单词：${String(word ?? '').trim()}\n上下文（这个词出现的原句）：${String(context).trim()}`
    : `单词：${String(word ?? '').trim()}`;
  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/** 去掉 markdown 围栏，截出最外层 {...} */
function extractJsonObject(raw) {
  let text = String(raw ?? '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

function str(v) {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

/**
 * 解析模型返回的词条 JSON。
 * 返回 { word, phonetic:{uk,us}, respell, respellTip, senses:[{pos,phonetic,meanings:[]}] }
 * 解析失败抛 Error，message 给用户看。
 */
export function parseWordEntry(raw) {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) throw new Error('词条返回格式不对（没找到 JSON）');

  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw new Error('词条返回格式不对（JSON 解析失败）');
  }

  const phonetic = data.phonetic && typeof data.phonetic === 'object' ? data.phonetic : {};
  const rawSenses = Array.isArray(data.senses) ? data.senses : [];
  const senses = rawSenses
    .map((s) => {
      if (!s || typeof s !== 'object') return null;
      const meanings = (Array.isArray(s.meanings) ? s.meanings : s.meaning ? [s.meaning] : [])
        .map(str)
        .filter(Boolean);
      if (!meanings.length) return null;
      return { pos: str(s.pos), phonetic: str(s.phonetic), meanings };
    })
    .filter(Boolean);

  if (!senses.length) throw new Error('词条返回里没有释义');

  return {
    word: str(data.word),
    phonetic: { uk: str(phonetic.uk), us: str(phonetic.us) },
    respell: str(data.respell),
    respellTip: str(data.respellTip),
    senses,
  };
}

/** 一个词的完整音标文本（英 + 美 + 各词性差异音标），用于提取符号表 */
export function allPhoneticsOf(entry) {
  if (!entry) return [];
  const list = [entry.phonetic?.uk, entry.phonetic?.us];
  for (const s of entry.senses || []) list.push(s.phonetic);
  return list.filter(Boolean);
}

/**
 * 判断选中的文本该走「词条」还是「整句翻译」。
 * 规则：英文、1-3 个词、没有句子标点、不超过 60 字符。
 */
export function looksLikeWordQuery(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 60) return false;
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(t)) return false; // 中文/日文/韩文 → 走翻译
  if (/[.!?;:,\n]/.test(t)) return false;
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return false;
  if (!/[A-Za-z]/.test(t)) return false;
  return /^[A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2}$/.test(t);
}
/** 决定走词条还是整句翻译：mode = 'auto' | 'word' | 'sentence' */
export function resolveMode(mode, text) {
  if (mode === 'word' || mode === 'sentence') return mode;
  return looksLikeWordQuery(text) ? 'word' : 'sentence';
}