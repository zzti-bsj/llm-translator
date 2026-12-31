/**
 * OpenAI 兼容 SSE 流的增量解析器（纯函数，可在 node 里单测）。
 *
 * 用法：
 *   const parser = createSSEParser();
 *   for (const evt of parser.feed(chunkString)) { const { content } = extractDelta(evt); }
 *   for (const evt of parser.flush()) { ... }
 */

export function createSSEParser() {
  let buf = '';

  function drain() {
    const events = [];
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const evt = parseRawEvent(raw);
      if (evt) events.push(evt);
    }
    return events;
  }

  return {
    feed(chunk) {
      buf = (buf + String(chunk ?? '')).replace(/\r\n/g, '\n');
      return drain();
    },
    flush() {
      // 末尾没有空行分隔的残留事件
      const rest = buf.trim();
      buf = '';
      if (!rest) return [];
      const evt = parseRawEvent(rest);
      return evt ? [evt] : [];
    },
  };
}

export function parseRawEvent(raw) {
  const lines = String(raw).split('\n');
  const dataLines = [];
  let event = null;
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue; // 注释 / 心跳
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    }
  }
  if (!dataLines.length) return null;
  return { event, data: dataLines.join('\n') };
}

/** 从一条 SSE 事件里取出增量内容 */
export function extractDelta(evt) {
  const data = evt?.data;
  if (!data) return { content: '', done: false };
  if (data === '[DONE]') return { content: '', done: true };
  try {
    const json = JSON.parse(data);
    const choice = json?.choices?.[0];
    const content = choice?.delta?.content ?? choice?.message?.content ?? '';
    return { content: typeof content === 'string' ? content : '', done: Boolean(choice?.finish_reason) };
  } catch {
    return { content: '', done: false, error: 'SSE 数据不是合法 JSON' };
  }
}

/** 把一整段 SSE 文本（测试 / 调试用）解析成译文 */
export function collectSSEText(chunks) {
  const parser = createSSEParser();
  let out = '';
  let finished = false;
  for (const chunk of chunks) {
    for (const evt of parser.feed(chunk)) {
      const { content, done } = extractDelta(evt);
      out += content;
      finished = finished || done;
    }
  }
  for (const evt of parser.flush()) {
    const { content, done } = extractDelta(evt);
    out += content;
    finished = finished || done;
  }
  return { text: out, finished };
}
