# 开发笔记

给改代码的人看的：目录结构、实现要点、已知限制、Roadmap。

## 目录结构

```
src/
├── background/service-worker.js   右键菜单、流式翻译/词条/整页批量请求（fetch 都在这里发）、测试连接
├── content/content.js             划词气泡 + 面板（整句 / 词条卡）+ 朗读（Shadow DOM 隔离样式）
├── content/page-translate.js      整页翻译：收集/聚合/分批/插入/自动补翻/还原/进度浮标
├── options/options.{html,js}      设置页
├── popup/popup.{html,js}          工具栏弹窗
└── shared/                        纯函数，可被 node 单测 import
    ├── config.js                  配置模型（默认值/预设/归一化/校验/storage 读写）
    ├── prompt.js                  整句：messages 与请求体组装
    ├── wordEntry.js               词条：提示词、JSON 解析、词/句判断
    ├── pageText.js                整页：过滤/分批/批量提示词/结果解析
    ├── phonetics.js               本地音标表（50 条：中文近似 + 口型技巧）
    ├── sse.js                     OpenAI 兼容 SSE 增量解析
    ├── errors.js                  面向用户的错误文案
    └── ui.css                     设置页 / 弹窗样式
scripts/
├── mock-llm-server.mjs            本地假 LLM（离线验证，不烧 token）
├── e2e-test.mjs                   真浏览器端到端（CDP 驱动）
├── make_icons.py                  生成图标
└── gh-push-via-api.mjs            本机 git push 不通时，走 GitHub REST API 推送
tests/                             node --test：shared / word / page 三组单测
docs/                              各模式截图 + 本文件
```

## 验证

```bash
npm test          # 46 条单测
npm run e2e       # 45 项真浏览器端到端
npm run mock-llm  # 本地假 LLM 服务 127.0.0.1:8787
npm run icons     # 重新生成图标
```

`e2e-test.mjs` 流程：复制一份扩展（给副本 manifest 加 `http://127.0.0.1/*` 省掉权限弹窗）→ 起假 LLM → 启动 Chrome 加载扩展 → 写配置 → 模拟划词 → 断言气泡/流式/图标按钮/错误态/右键消息链路/关闭 → 选单词断言词条卡（音标、拟音、词性释义、折叠与展开、上下文相关）→ 整页翻译（文章页 + 只翻正文的 docs 页 + 滚动补翻 + 还原）→ 设置页与弹窗页 → 最后杀掉 service worker 验证「休眠不误报连接中断」。截图落在 `docs/`。

两个踩过的坑：

- **品牌版 Chrome 从 137 起不再支持 `--load-extension`**，e2e 会自动找 Chrome for Testing / Chromium（Playwright、Puppeteer 缓存里常见）。找不到时 `CHROME_PATH=... npm run e2e` 指定，`HEADFUL=1` 可见界面跑。
- **残留进程会污染下一轮**：e2e 结束时杀整个进程组并等端口释放，启动前也会检查 9333/8787 是否被占（否则会连到上一轮的旧浏览器，断言莫名失败）。

## 架构要点

- **fetch 只在 service worker 里发**：内容脚本发跨域请求受页面 CORS 约束；SW 有 `host_permissions` 才行。
- **流式走 Port**：content `chrome.runtime.connect({name:'llm-translate'})`，SW 读 SSE 边 `port.postMessage({type:'chunk'})`；关面板 → `port.disconnect()` → SW `AbortController.abort()`。
- **状态全在 storage**：SW 30 秒空闲会被回收，不要在内存里存配置；内容脚本用 `chrome.storage.onChanged` 跟随设置页修改。
- **别把 SW 休眠当连接出错**：端口断开有两种原因。内容脚本用 `requestPending` 标志区分，只有「还在等结果」才提示「连接中断」；收尾走 `finishRequest(port)`。等首字时每 15 秒发 `{type:'ping'}` 给 SW 续命（思考型模型首字可能超过 30 秒）。
- **UI 在 Shadow DOM 里**：宿主 `#llm-translator-host`。`[hidden]` 必须写 `display:none !important`，否则会被 `.lt-panel{display:flex}` 覆盖。
- **权限**：只预授权 `https://api.deepseek.com/*`；其它域名走 `optional_host_permissions` + 设置页「授权接口域名」（`chrome.permissions.request` 要在点击手势里调用）。

### 词条模式

选中 1–3 个英文词、无句末标点 → 自动走词条。请求非流式 JSON（`stream:false`），返回 `{word, phonetic:{uk,us}, respell, respellTip, senses:[{pos,phonetic,meanings}]}`；**连同选中词所在段落（`context`）一起发**，提示词要求「符合上下文的词性排 `senses[0]`、符合语境的释义排 `meanings[0]`」，并强制每个词性给 2–4 条释义。**音标符号的中文近似 + 口型技巧来自本地 `IPA_TABLE`**（不让模型现编），符号表由 `describeSymbols()` 从英/美/各词性音标里提取去重。面板里「整句 / 词条」按钮可互切。

### 整页翻译

`TreeWalker` → 按最近块级祖先聚合（行内 `<a>/<strong>` 不会被翻碎）→ 过滤（纯数字、已目标语言、隐藏、`code/pre`、自己插的 `[data-lt-page]`）→ 同文本去重 → 每批 ≤10 段/≤1000 字拼成 `{"0":"..."}` 返回同 key JSON → 每批完成即插入译文块（`li/td` 插进元素，其余插兄弟位）→ `MutationObserver` 500ms 防抖自动补翻。进度浮标是独立 Shadow DOM 宿主 `#llm-translator-page-host`。

**正文识别**（`pageScope: 'main'`）：给每个容器算分 = 覆盖的可翻文字量 × (1−链接占比) × 语义权重（main/article ×1.6；class/id 含 content|markdown|mdx|prose|doc ×1.4；含 sidebar|toc|nav|footer|comment ×0.2），取最高分并在 ≥85% 的同一梯队里挑最内层；分太低退回 `body`。不要用「一层层往上加分」的写法——真实文档站上一个大代码块或一个紧凑列表就能赢过正文。

## 已知限制

- Chrome 内置 PDF 阅读器进不去内容脚本；`<iframe>`、canvas 文字、Shadow DOM 组件内部翻不到
- `input/textarea` 里的选区不支持
- 朗读只用浏览器 `speechSynthesis`（免费）；要更自然的音色得接 `/audio/speech`
- 没有缓存：同一个词 / 同一段文字重复翻译会重复请求

## Roadmap

- [ ] 词条 + 译文缓存（按 `词 / 目标语言 / 上下文指纹` 存 `chrome.storage.local`，LRU）
- [ ] 整页翻译：iframe、Shadow DOM 组件内文本、虚拟列表旧译文回收
- [ ] 可选云端 TTS（OpenAI 兼容 `/audio/speech`）
- [ ] 快捷键（`commands` API）
- [ ] 术语表 / 个人翻译偏好

## 推送（这台机器）

`github.com:443` 直连不通（`git push` 超时），但 `api.github.com` 可用，所以走 REST Git Data API：

```bash
node scripts/gh-push-via-api.mjs            # 增量：按 tree 对齐远端已推到本地第几个提交
node scripts/gh-push-via-api.mjs --fresh    # 忽略远端历史重放整条链（改写历史用）
```

Token 取自 `GITHUB_TOKEN` 或 `~/.git-credentials` 里 github.com 那条。空仓库第一次会 409，脚本会先用 Contents API 建占位提交再 force。
