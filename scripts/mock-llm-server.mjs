#!/usr/bin/env node
/**
 * 本地假 LLM 服务（OpenAI 兼容），用于离线验证插件链路，不消耗任何 token。
 *
 * 启动：node scripts/mock-llm-server.mjs [port]   （默认 8787）
 * 端点：
 *   POST /v1/chat/completions   流式/非流式
 *   GET  /test.html             测试页面
 *   GET  /health                {"ok":true}
 */
import http from 'node:http';

const port = Number(process.argv[2] || 8787);

const TEST_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>LLM Translator Test Page</title>
<style>body{font:18px/1.8 -apple-system,sans-serif;max-width:720px;margin:60px auto;padding:0 20px}</style>
</head>
<body>
  <h1>Translation test page</h1>
  <p id="p1">The quick brown fox jumps over the lazy dog near the river bank.</p>
  <p id="p2">Artificial intelligence is transforming how people learn languages.</p>
  <p id="p3">这是一段中文文本，用来测试中译英。</p>
  <p id="w1">deliberate</p>
  <p id="ctx1">We sat on the river bank and watched the water flow by.</p>
  <p id="ctx2">She went to the bank to deposit her salary.</p>
</body>
</html>`;

const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Article - page translate test</title>
<style>
  body { font: 17px/1.8 -apple-system, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; }
  .hidden { display: none; }
</style>
</head>
<body>
  <article>
    <h1 id="t1">How Language Models Understand Text</h1>
    <p id="a1">Large language models read the <a href="#">whole sentence</a> at <strong>once</strong>.</p>
    <p id="a2">翻译测试：这一段已经是中文，应该被跳过。</p>
    <p id="a3">The quick brown fox jumps over the lazy dog.</p>
    <p id="a4">The quick brown fox jumps over the lazy dog.</p>
    <pre><code>const shouldNotBeTranslated = true;</code></pre>
    <div class="hidden">Hidden text must never be translated.</div>
    <ul>
      <li id="l1">First item in the list</li>
      <li id="l2">Second item in the list</li>
    </ul>
    <p id="dynHolder">Placeholder paragraph for dynamic content.</p>
  </article>
</body>
</html>`;

const DOCS_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Docs - main content detection test</title>
<style>
  body { margin: 0; padding: 16px; display: grid; grid-template-columns: 200px 1fr 180px; gap: 24px;
         font: 15px/1.7 -apple-system, sans-serif; }
  header { grid-column: 1 / -1; display: flex; gap: 16px; align-items: center;
           border-bottom: 1px solid #e5e7eb; padding-bottom: 8px; }
  header a { margin-right: 12px; }
  aside { font-size: 13px; }
  aside ul { padding-left: 16px; }
  footer { grid-column: 1 / -1; border-top: 1px solid #e5e7eb; padding-top: 8px; color: #6b7280; }
  main { min-width: 0; }
</style>
</head>
<body>
  <header>
    <strong>LangChain Docs</strong>
    <nav><a href="#">Overview</a> <a href="#">Get started</a> <a href="#">Integrations</a></nav>
  </header>
  <aside id="sidebar">
    <ul>
      <li><a href="#">Overview</a></li>
      <li><a href="#">Quickstart</a></li>
      <li><a href="#">Changelog</a></li>
      <li><a href="#">Capabilities</a></li>
    </ul>
  </aside>
  <main id="content">
    <h1 id="dh1">LangGraph overview</h1>
    <p id="dp1">LangGraph is a low-level orchestration framework and runtime for long-running, stateful agents.</p>
    <p id="dp2">LangGraph focuses on orchestration capabilities such as durable execution, streaming, and human-in-the-loop.</p>
    <p id="dp3">Before you start, learn the building blocks agents use, especially models and tools.</p>
    <pre><code id="dcode">from langgraph.graph import StateGraph, MessagesState, START, END
from langgraph.checkpoint.memory import InMemorySaver

def call_model(state: MessagesState):
    response = model.invoke(state["messages"])
    return {"messages": [response]}

def should_continue(state: MessagesState):
    last = state["messages"][-1]
    if getattr(last, "tool_calls", None):
        return "tools"
    return END

builder = StateGraph(MessagesState)
builder.add_node("call_model", call_model)
builder.add_edge(START, "call_model")
builder.add_conditional_edges("call_model", should_continue, ["tools", END])
graph = builder.compile(checkpointer=InMemorySaver())</code></pre>
  </main>
  <aside id="toc">
    <ul>
      <li><a href="#">Install</a></li>
      <li><a href="#">Capabilities</a></li>
      <li><a href="#">See also</a></li>
    </ul>
  </aside>
  <footer id="foot"><p>Copyright 2026 LangChain Inc. All rights reserved.</p></footer>
</body>
</html>`;

function parseWordRequest(userText) {
  const text = String(userText || '');
  const w = text.match(/单词：(.+?)(?:\n|$)/);
  const c = text.match(/上下文[^：]*：([\s\S]*)$/);
  return { word: w ? w[1].trim() : text.trim(), context: c ? c[1].trim() : '' };
}

function mockWordEntry(word, context = '') {
  const lower = String(word || '').toLowerCase();
  // bank 是经典的多义词：根据上下文决定哪条释义排第一（e2e 用它验证「上下文相关的释义放最上面」）
  if (lower === 'bank') {
    const river = /river|water|shore|stream|boat/i.test(String(context || ''));
    const primary = river ? '河岸，河堤' : '银行';
    const secondary = river ? '银行' : '河岸，河堤';
    return {
      word,
      phonetic: { uk: '/bæŋk/', us: '/bæŋk/' },
      respell: '邦克',
      respellTip: '一个音节，短促有力',
      senses: [
        { pos: 'n.', phonetic: '', meanings: [primary, secondary, '库，存储（如 data bank）'] },
        { pos: 'v.', phonetic: '', meanings: ['把…存入银行', '（飞机）倾斜着飞'] },
      ],
    };
  }
  return {
    word,
    phonetic: { uk: '/dɪˈlɪbərət/', us: '/dɪˈlɪbərət/' },
    respell: '迪-利-伯-瑞特',
    respellTip: '重音在“利”',
    senses: [
      { pos: 'adj.', phonetic: '', meanings: ['故意的，蓄意的', '从容不迫的'] },
      { pos: 'v.', phonetic: '/dɪˈlɪbəreɪt/', meanings: ['仔细考虑，深思熟虑'] },
    ],
  };
}

function mockTranslation(text) {
  return `【译文】${text}`.slice(0, 200);
}

function sseChunks(reply) {
  // 按 4 个字符切块模拟流式
  const parts = [];
  for (let i = 0; i < reply.length; i += 4) parts.push(reply.slice(i, i + 4));
  return parts;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/docs.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(DOCS_HTML);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/article.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ARTICLE_HTML);
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/test.html' || url.pathname === '/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(TEST_HTML);
    return;
  }

  // 只接受标准端点，写成别的路径会得到 404（用于验证插件的错误提示）
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const raw = await readBody(req);
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid json' } }));
      return;
    }

    // 简单的鉴权模拟：必须带 Authorization
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || auth.length < 10) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'missing or invalid api key' } }));
      return;
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const userText = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const reply = mockTranslation(userText);

    if (!body.stream) {
      // 探测请求回 pong；词条模式（系统提示词要求 JSON 词典）回词条 JSON
      const sysText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      let content = 'pong';
      if (/网页翻译引擎|段落编号/.test(sysText)) {
        // 整页翻译：回 {"0":"【译文】...","1":...}
        let input = {};
        try {
          input = JSON.parse(userText);
        } catch {
          input = {};
        }
        const out = {};
        for (const [k, v] of Object.entries(input)) out[k] = '【译文】' + String(v);
        content = JSON.stringify(out);
      } else if (/词典|JSON/.test(sysText)) {
        const { word, context } = parseWordRequest(userText);
        content = JSON.stringify(mockWordEntry(word, context));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'mock-1',
          object: 'chat.completion',
          model: body.model || 'mock',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }),
      );
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    let i = 0;
    const parts = sseChunks(reply);
    const timer = setInterval(() => {
      if (i >= parts.length) {
        res.write(`data: {"id":"mock-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        clearInterval(timer);
        return;
      }
      const piece = JSON.stringify({ id: 'mock-1', choices: [{ index: 0, delta: { content: parts[i] }, finish_reason: null }] });
      res.write(`data: ${piece}\n\n`);
      i += 1;
    }, 40);
    req.on('close', () => clearInterval(timer));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock-llm listening on http://127.0.0.1:${port}`);
  console.log(`  Base URL 填: http://127.0.0.1:${port}/v1`);
  console.log(`  测试页: http://127.0.0.1:${port}/test.html`);
});