import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CONFIG,
  PRESETS,
  normalizeConfig,
  normalizeBaseUrl,
  chatEndpoint,
  validateConfig,
  configSummary,
  TARGET_LANGS,
} from '../src/shared/config.js';
import { buildMessages, buildRequestBody, extractMessageText } from '../src/shared/prompt.js';
import { createSSEParser, extractDelta, collectSSEText } from '../src/shared/sse.js';
import { httpErrorMessage, errorMessage } from '../src/shared/errors.js';

test('默认配置指向 DeepSeek', () => {
  assert.equal(DEFAULT_CONFIG.provider, 'deepseek');
  assert.equal(DEFAULT_CONFIG.baseUrl, 'https://api.deepseek.com');
  assert.equal(DEFAULT_CONFIG.model, 'deepseek-flash');
  assert.equal(DEFAULT_CONFIG.targetLang, '中文（简体）');
  assert.equal(DEFAULT_CONFIG.selectionBubble, true);
  assert.equal(DEFAULT_CONFIG.autoTranslate, false);
});

test('normalizeBaseUrl 去掉尾部斜杠', () => {
  assert.equal(normalizeBaseUrl('https://api.deepseek.com/'), 'https://api.deepseek.com');
  assert.equal(normalizeBaseUrl('  https://api.openai.com/v1/// '), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl(undefined), '');
});

test('chatEndpoint 统一拼 /chat/completions', () => {
  assert.equal(chatEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions');
  assert.equal(chatEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions');
});

test('normalizeConfig 补齐默认值并收窄数值范围', () => {
  const cfg = normalizeConfig({ apiKey: ' sk-test ', temperature: 9, ttsRate: 10, maxSelectionLength: 1 });
  assert.equal(cfg.apiKey, 'sk-test');
  assert.equal(cfg.provider, 'deepseek');
  assert.equal(cfg.baseUrl, 'https://api.deepseek.com');
  assert.equal(cfg.model, 'deepseek-flash');
  assert.equal(cfg.temperature, 2);
  assert.equal(cfg.ttsRate, 2);
  assert.equal(cfg.maxSelectionLength, 100);
  assert.equal(cfg.selectionBubble, true);
  assert.equal(cfg.autoTranslate, false);
});

test('normalizeConfig 保留自定义 provider / 目标语言', () => {
  const cfg = normalizeConfig({ provider: 'custom', baseUrl: 'http://127.0.0.1:8787/v1/', model: 'my-model', targetLang: 'English', autoTranslate: true });
  assert.equal(cfg.provider, 'custom');
  assert.equal(cfg.baseUrl, 'http://127.0.0.1:8787/v1');
  assert.equal(cfg.model, 'my-model');
  assert.equal(cfg.targetLang, 'English');
  assert.equal(cfg.autoTranslate, true);
  assert.ok(PRESETS.deepseek);
  assert.ok(TARGET_LANGS.includes('English'));
});

test('normalizeConfig 对垃圾输入不抛错', () => {
  assert.doesNotThrow(() => normalizeConfig(null));
  assert.doesNotThrow(() => normalizeConfig('abc'));
  assert.doesNotThrow(() => normalizeConfig({ provider: 'nope', temperature: 'x' }));
  assert.equal(normalizeConfig({ provider: 'nope' }).provider, 'deepseek');
});

test('validateConfig 报出缺失项', () => {
  const res = validateConfig({ apiKey: '' });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('API Key')));

  const bad = validateConfig({ apiKey: 'sk-1', baseUrl: 'not a url' });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('Base URL')));

  const good = validateConfig({ apiKey: 'sk-1' });
  assert.equal(good.ok, true);
});

test('pageScope：默认只翻正文，可选整个页面', () => {
  assert.equal(DEFAULT_CONFIG.pageScope, 'main');
  assert.equal(normalizeConfig({}).pageScope, 'main');
  assert.equal(normalizeConfig({ pageScope: 'all' }).pageScope, 'all');
  assert.equal(normalizeConfig({ pageScope: 'nonsense' }).pageScope, 'main');
});

test('configSummary 显示模型与未填 Key 状态', () => {
  assert.match(configSummary({ apiKey: '' }), /deepseek-flash · 中文（简体） · 未填 Key/);
  assert.doesNotMatch(configSummary({ apiKey: 'sk-x' }), /未填 Key/);
});

test('buildMessages 替换目标语言并保留源语言提示', () => {
  const msgs = buildMessages({ text: 'hello', targetLang: 'English', sourceLang: 'auto' });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /English/);
  assert.doesNotMatch(msgs[0].content, /\{\{targetLang\}\}/);
  assert.equal(msgs[1].content, 'hello');

  const withSrc = buildMessages({ text: 'hi', targetLang: '中文（简体）', sourceLang: 'English' });
  assert.match(withSrc[0].content, /源语言是 English/);
});

test('buildMessages 尊重自定义 systemPrompt', () => {
  const msgs = buildMessages({ text: 'x', targetLang: '日本語', systemPrompt: '只输出译文，目标 {{targetLang}}' });
  assert.equal(msgs[0].content, '只输出译文，目标 日本語');
});

test('buildRequestBody 带 stream 与 temperature', () => {
  const body = buildRequestBody({ model: 'deepseek-flash', temperature: 0.2 }, [{ role: 'user', content: 'x' }], { stream: true });
  assert.deepEqual(body, { model: 'deepseek-flash', messages: [{ role: 'user', content: 'x' }], stream: true, temperature: 0.2 });

  const noTemp = buildRequestBody({ model: 'm', temperature: null }, [], { stream: false });
  assert.equal('temperature' in noTemp, false);
  assert.equal(noTemp.stream, false);
});

test('extractMessageText 取非流式内容', () => {
  assert.equal(extractMessageText({ choices: [{ message: { content: 'pong' } }] }), 'pong');
  assert.equal(extractMessageText(null), '');
});

test('SSE：跨块切分的 delta 能正确拼回来', () => {
  const payload = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"choices":[{"delta":{"content":"，世界"}}]}\n\ndata: [DONE]\n\n';
  const chunks = [payload.slice(0, 17), payload.slice(17, 51), payload.slice(51)];
  const { text, finished } = collectSSEText(chunks);
  assert.equal(text, '你好，世界');
  assert.equal(finished, true);
});

test('SSE：单块多事件 + CRLF + 心跳注释 + 空 delta', () => {
  const raw = [
    ': keep-alive',
    '',
    'data: {"choices":[{"delta":{"role":"assistant"}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"A"}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"B"},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\r\n');
  const parser = createSSEParser();
  const events = parser.feed(raw);
  const text = events.map((e) => extractDelta(e).content).join('');
  assert.equal(text, 'AB');
  assert.equal(events.length, 4);
  assert.equal(extractDelta(events[3]).done, true);
});

test('SSE：flush 能取出没有结尾空行的残留事件', () => {
  const parser = createSSEParser();
  const first = parser.feed('data: {"choices":[{"delta":{"content":"尾巴"}}]}');
  assert.equal(first.length, 0);
  const rest = parser.flush();
  assert.equal(extractDelta(rest[0]).content, '尾巴');
});

test('SSE：非法 JSON 不抛错', () => {
  const parser = createSSEParser();
  const events = parser.feed('data: {not json}\n\n');
  const delta = extractDelta(events[0]);
  assert.equal(delta.content, '');
  assert.ok(delta.error);
});

test('SSE：非流式风格 message.content 也能取到（兼容模式）', () => {
  const parser = createSSEParser();
  const events = parser.feed('data: {"choices":[{"message":{"content":"整包"}}]}\n\n');
  assert.equal(extractDelta(events[0]).content, '整包');
});

test('错误文案：状态码映射', () => {
  assert.match(httpErrorMessage(401, 'bad key'), /401/);
  assert.match(httpErrorMessage(402), /余额不足/);
  assert.match(httpErrorMessage(404), /模型名/);
  assert.match(httpErrorMessage(429), /429/);
  assert.match(httpErrorMessage(503), /服务端错误/);
  assert.match(httpErrorMessage(418), /请求失败（418）/);
});

test('错误文案：网络失败给出可操作提示', () => {
  const msg = errorMessage(new TypeError('Failed to fetch'));
  assert.match(msg, /授权域名/);
  const userErr = new Error('还没有配置 API Key');
  userErr.name = 'UserFacingError';
  assert.equal(errorMessage(userErr), '还没有配置 API Key');
  assert.equal(errorMessage(new Error('')), '未知错误');
});
