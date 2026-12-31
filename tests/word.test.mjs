import test from 'node:test';
import assert from 'node:assert/strict';

import { IPA_TABLE, tokenizeIPA, describeSymbols } from '../src/shared/phonetics.js';
import {
  WORD_SYSTEM_PROMPT,
  buildWordMessages,
  parseWordEntry,
  allPhoneticsOf,
  looksLikeWordQuery,
  resolveMode,
} from '../src/shared/wordEntry.js';

/* ------------------------------ 音标符号表 ------------------------------ */

test('音标表覆盖元音/辅音/重音，每项都有中文近似和口型技巧', () => {
  assert.ok(Object.keys(IPA_TABLE).length >= 45);
  for (const [sym, info] of Object.entries(IPA_TABLE)) {
    assert.ok(info.cn && info.cn.length > 0, `${sym} 缺中文近似`);
    assert.ok(info.tip && info.tip.length > 5, `${sym} 缺口型/技巧说明`);
  }
  for (const must of ['ɪ', 'æ', 'ə', 'ˈ', 'θ', 'ð', 'ʃ', 'tʃ', 'ŋ']) {
    assert.ok(IPA_TABLE[must], `缺少音标 ${must}`);
  }
});

test('tokenizeIPA：按最长匹配拆符号，双元音和长音不被拆散', () => {
  assert.deepEqual(tokenizeIPA('dɪˈlɪbərət'), ['d', 'ɪ', 'ˈ', 'l', 'ɪ', 'b', 'ə', 'r', 'ə', 't']);
  assert.deepEqual(tokenizeIPA('/ˈæpl/'), ['ˈ', 'æ', 'p', 'l']);
  assert.deepEqual(tokenizeIPA('/eɪ/'), ['eɪ']);
  assert.deepEqual(tokenizeIPA('/iː/'), ['iː']);
  assert.deepEqual(tokenizeIPA('/ˈdelɪbərət/'.replace('e', 'eɪ')), ['ˈ', 'd', 'eɪ', 'l', 'ɪ', 'b', 'ə', 'r', 'ə', 't']);
  assert.deepEqual(tokenizeIPA('[tʃɜːtʃ]'), ['tʃ', 'ɜː', 'tʃ']);
});

test('describeSymbols：按出现顺序去重，返回中文近似 + 技巧', () => {
  const rows = describeSymbols('/dɪˈlɪbərət/');
  const symbols = rows.map((r) => r.symbol);
  assert.deepEqual(symbols, ['d', 'ɪ', 'ˈ', 'l', 'b', 'ə', 'r', 't']);
  for (const r of rows) {
    assert.ok(r.cn && r.tip);
  }
  assert.equal(rows.find((r) => r.symbol === 'ɪ').cn, '短促的"衣"');
  assert.match(rows.find((r) => r.symbol === 'ˈ').tip, /重/);
});

test('describeSymbols：英式/美式合并去重，ɡ 与 g 算同一个音', () => {
  const rows = describeSymbols('/ɡəʊ/', '/goʊ/');
  const symbols = rows.map((r) => r.symbol);
  assert.ok(symbols.filter((s) => s === 'ɡ' || s === 'g').length === 1, `重复的 g: ${symbols}`);
  assert.ok(symbols.includes('əʊ') && symbols.includes('oʊ'));
});

test('describeSymbols：空输入返回空数组', () => {
  assert.deepEqual(describeSymbols(), []);
  assert.deepEqual(describeSymbols('', null, undefined), []);
});

/* ------------------------------ 词条提示词 ------------------------------ */

test('buildWordMessages：system 里替换目标语言，user 是单词本身', () => {
  const msgs = buildWordMessages({ word: ' deliberate ', targetLang: '中文（简体）' });
  assert.equal(msgs.length, 2);
  assert.deepEqual(msgs[1], { role: 'user', content: '单词：deliberate' });
  assert.doesNotMatch(msgs[0].content, /\{\{targetLang\}\}/);
  assert.match(msgs[0].content, /JSON/);
  assert.match(msgs[0].content, /respell/);
  assert.match(WORD_SYSTEM_PROMPT, /senses/);
});

test('buildWordMessages：有上下文时带上原句，并要求上下文释义排第一 + 必须多种释义', () => {
  const msgs = buildWordMessages({
    word: 'bank',
    targetLang: '中文（简体）',
    context: 'We sat on the river bank and watched the water flow by.',
  });
  assert.match(msgs[1].content, /^单词：bank/);
  assert.match(msgs[1].content, /上下文/);
  assert.match(msgs[1].content, /river bank/);

  assert.match(WORD_SYSTEM_PROMPT, /上下文优先/);
  assert.match(WORD_SYSTEM_PROMPT, /放在第一条/);
  assert.match(WORD_SYSTEM_PROMPT, /必须给多种释义/);
  assert.match(WORD_SYSTEM_PROMPT, /2–4 条/);
});

/* ------------------------------ 词条解析 ------------------------------ */

const SAMPLE = {
  word: 'deliberate',
  phonetic: { uk: '/dɪˈlɪbərət/', us: '/dɪˈlɪbərət/' },
  respell: '迪-利-伯-瑞特',
  respellTip: '重音在"利"',
  senses: [
    { pos: 'adj.', phonetic: '', meanings: ['故意的，蓄意的', '从容不迫的'] },
    { pos: 'v.', phonetic: '/dɪˈlɪbəreɪt/', meanings: ['仔细考虑，深思熟虑'] },
  ],
};

test('parseWordEntry：正常 JSON 解析成结构化词条', () => {
  const entry = parseWordEntry(JSON.stringify(SAMPLE));
  assert.equal(entry.word, 'deliberate');
  assert.equal(entry.phonetic.uk, '/dɪˈlɪbərət/');
  assert.equal(entry.respell, '迪-利-伯-瑞特');
  assert.equal(entry.senses.length, 2);
  assert.deepEqual(entry.senses[1].meanings, ['仔细考虑，深思熟虑']);
  assert.equal(entry.senses[1].phonetic, '/dɪˈlɪbəreɪt/');
});

test('parseWordEntry：容忍 ```json 代码围栏和前后废话', () => {
  const raw = '好的，词条如下：\n```json\n' + JSON.stringify(SAMPLE) + '\n```\n希望有帮助';
  const entry = parseWordEntry(raw);
  assert.equal(entry.word, 'deliberate');
});

test('parseWordEntry：meaning 写成单字段也接受，空释义被过滤', () => {
  const raw = JSON.stringify({
    word: 'x',
    phonetic: { uk: '/x/' },
    senses: [{ pos: 'n.', meaning: '唯一释义' }, { pos: 'v.', meanings: [] }, null],
  });
  const entry = parseWordEntry(raw);
  assert.equal(entry.senses.length, 1);
  assert.deepEqual(entry.senses[0].meanings, ['唯一释义']);
  assert.equal(entry.phonetic.us, '');
  assert.equal(entry.respell, '');
});

test('parseWordEntry：解析失败 / 缺释义 都抛出可读错误', () => {
  assert.throws(() => parseWordEntry('模型胡说了些啥'), /格式不对/);
  assert.throws(() => parseWordEntry('{不是 json}'), /格式不对/);
  assert.throws(() => parseWordEntry(JSON.stringify({ word: 'x', senses: [] })), /没有释义/);
});

test('allPhoneticsOf：汇总英/美/各词性音标，用于生成符号表', () => {
  const entry = parseWordEntry(JSON.stringify(SAMPLE));
  assert.deepEqual(allPhoneticsOf(entry), ['/dɪˈlɪbərət/', '/dɪˈlɪbərət/', '/dɪˈlɪbəreɪt/']);
  const rows = describeSymbols(...allPhoneticsOf(entry));
  const symbols = rows.map((r) => r.symbol);
  assert.ok(symbols.includes('eɪ'), `动词音标里的 eɪ 应该出现：${symbols}`);
});

/* ------------------------------ 模式判断 ------------------------------ */

test('looksLikeWordQuery：单词/短语走词条，句子走翻译', () => {
  assert.equal(looksLikeWordQuery('deliberate'), true);
  assert.equal(looksLikeWordQuery('  hello  '), true);
  assert.equal(looksLikeWordQuery('take care'), true);
  assert.equal(looksLikeWordQuery('take care of'), true);
  assert.equal(looksLikeWordQuery("don't"), true);
  assert.equal(looksLikeWordQuery('well-known'), true);

  assert.equal(looksLikeWordQuery('take care of it'), false, '4 个词算句子');
  assert.equal(looksLikeWordQuery('Hello, world'), false);
  assert.equal(looksLikeWordQuery('Where are you?'), false);
  assert.equal(looksLikeWordQuery('你好'), false);
  assert.equal(looksLikeWordQuery('apple.banana'), false);
  assert.equal(looksLikeWordQuery(''), false);
  assert.equal(looksLikeWordQuery('12345'), false);
  assert.equal(looksLikeWordQuery('a'.repeat(80)), false);
});

test('resolveMode：auto 按内容判断，显式指定优先', () => {
  assert.equal(resolveMode('auto', 'apple'), 'word');
  assert.equal(resolveMode('auto', 'The quick brown fox jumps.'), 'sentence');
  assert.equal(resolveMode('sentence', 'apple'), 'sentence');
  assert.equal(resolveMode('word', 'The quick brown fox jumps.'), 'word');
  assert.equal(resolveMode(undefined, 'apple'), 'word');
});
