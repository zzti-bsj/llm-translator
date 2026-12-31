import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeText,
  looksLikeAlreadyTarget,
  isTranslatableText,
  buildBatches,
  buildBatchSystemPrompt,
  buildBatchUserContent,
  parseBatchTranslations,
} from '../src/shared/pageText.js';

test('normalizeText：折叠空白、去首尾', () => {
  assert.equal(normalizeText('  Hello\n\n  world \t !  '), 'Hello world !');
  assert.equal(normalizeText(null), '');
});

test('isTranslatableText：太短 / 纯数字符号 / 已中文 → 跳过', () => {
  const zh = '中文（简体）';
  assert.equal(isTranslatableText('', zh), false);
  assert.equal(isTranslatableText('a', zh), false);
  assert.equal(isTranslatableText('12345', zh), false);
  assert.equal(isTranslatableText('---- 2024 ****', zh), false);
  assert.equal(isTranslatableText('这篇已经是中文了，不用翻。', zh), false);
  assert.equal(isTranslatableText('第 3 页，共 10 页', zh), false);

  assert.equal(isTranslatableText('The quick brown fox jumps over the lazy dog.', zh), true);
  assert.equal(isTranslatableText('Hello world', zh), true);
  assert.equal(isTranslatableText('API v2 docs: quick start', zh), true);
});

test('isTranslatableText：目标是英文时，英文段落跳过、中文段落要翻', () => {
  const en = 'English';
  assert.equal(isTranslatableText('This is already English text.', en), false);
  assert.equal(isTranslatableText('这是一段需要翻译的中文文本。', en), true);
});

test('looksLikeAlreadyTarget：中英混排按占比判断', () => {
  assert.equal(looksLikeAlreadyTarget('OpenAI 是人工智能公司', '中文（简体）'), true);
  assert.equal(looksLikeAlreadyTarget('OpenAI is an artificial intelligence company', '中文（简体）'), false);
});

test('buildBatches：按条数和字符数贪心分批，超长单条独占一批', () => {
  const mk = (n, len = 10) =>
    Array.from({ length: n }, (_, i) => ({ key: String(i), text: 'x'.repeat(len) }));

  assert.deepEqual(buildBatches(mk(3), { maxItems: 10, maxChars: 1000 }).map((b) => b.length), [3]);
  assert.deepEqual(buildBatches(mk(25), { maxItems: 10, maxChars: 1000 }).map((b) => b.length), [10, 10, 5]);
  // 每条 100 字符，maxChars=250 → 每批 2 条
  assert.deepEqual(buildBatches(mk(5, 100), { maxItems: 10, maxChars: 250 }).map((b) => b.length), [2, 2, 1]);
  // 超长单条独占一批，不和别人挤
  const long = [{ key: '0', text: 'y'.repeat(5000) }, { key: '1', text: 'ok' }];
  assert.deepEqual(buildBatches(long, { maxItems: 10, maxChars: 1000 }).map((b) => b.length), [1, 1]);
  assert.deepEqual(buildBatches([], { maxItems: 10, maxChars: 100 }), []);
});

test('buildBatchUserContent：输出 JSON 对象，键是段落编号', () => {
  const content = buildBatchUserContent([
    { key: '0', text: 'Hello' },
    { key: '1', text: 'World' },
  ]);
  assert.deepEqual(JSON.parse(content), { '0': 'Hello', '1': 'World' });
});

test('buildBatchSystemPrompt：带上目标语言与不合并规则', () => {
  const sys = buildBatchSystemPrompt('中文（简体）');
  assert.match(sys, /中文（简体）/);
  assert.match(sys, /不合并/);
  assert.match(sys, /JSON/);
  assert.doesNotMatch(buildBatchSystemPrompt('English'), /中文/);
});

test('parseBatchTranslations：标准 JSON 对象', () => {
  const { translations, missing } = parseBatchTranslations(
    '{"0":"你好","1":"世界"}',
    ['0', '1'],
  );
  assert.deepEqual(translations, { '0': '你好', '1': '世界' });
  assert.deepEqual(missing, []);
});

test('parseBatchTranslations：容忍代码围栏和前后废话', () => {
  const raw = '好的：\n```json\n{"0":"甲","1":"乙"}\n```\n完成';
  const { translations } = parseBatchTranslations(raw, ['0', '1']);
  assert.deepEqual(translations, { '0': '甲', '1': '乙' });
});

test('parseBatchTranslations：数组形式按顺序对号入座', () => {
  const { translations, missing } = parseBatchTranslations('["一","二"]', ['0', '1']);
  assert.deepEqual(translations, { '0': '一', '1': '二' });
  assert.deepEqual(missing, []);

  const partial = parseBatchTranslations('["一", ""]', ['0', '1']);
  assert.deepEqual(partial.missing, ['1']);
});

test('parseBatchTranslations：缺条目 / 空字符串记为 missing', () => {
  const { translations, missing } = parseBatchTranslations('{"0":"有","2":"多给的"}', ['0', '1']);
  assert.deepEqual(translations, { '0': '有' });
  assert.deepEqual(missing, ['1']);
});

test('parseBatchTranslations：单条批次回纯文本也能兜底；多条批次非 JSON 抛错', () => {
  const single = parseBatchTranslations('这就是译文，模型没返回 JSON', ['0']);
  assert.equal(single.translations['0'], '这就是译文，模型没返回 JSON');

  assert.throws(() => parseBatchTranslations('模型开始聊天了', ['0', '1']), /格式不对/);
  assert.throws(() => parseBatchTranslations('{坏掉的 json}', ['0', '1']), /格式不对/);
});
