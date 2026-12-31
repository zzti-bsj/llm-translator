# LLM 翻译助手（Chrome MV3 扩展）

划词即译、右键翻译、朗读发音的 Chrome 扩展。**模型可配置，默认 DeepSeek**（任何 OpenAI 兼容接口都能接：OpenAI / 硅基流动 / Ollama / 自建网关）。

- 划词 → 出现「译」小气泡 → 点一下出结果（也可开启「选中即自动翻译」）
- **查单词自动走词条卡**：音标（英/美）· 整词中文拟音 · 按词性分组的多条释义 · 末尾「音标怎么读」逐符号给出**中文近似 + 发音时嘴巴/牙齿/舌头的位置技巧**；面板里可一键切「整句」翻译
- **整页翻译（中英对照）**：弹窗点「翻译本页」或右键 →「翻译整页（中英对照）」；英文原文保留，译文块插在每段下方；**默认只翻正文**（自动识别正文容器，跳过 header/nav/aside/footer、链接密集的目录/侧栏和按钮文字，设置里可切「整个页面」）；**滚动加载的新内容会自动补翻**；右下角浮标显示进度并可随时「还原原文」
- 右键 → 「翻译选中文字」/「朗读选中文字」
- 结果面板：流式输出、**读原文 / 读译文**（浏览器语音）、复制、Esc 关闭
- 设置页：服务商 / Base URL / 模型名 / API Key / 源语言 / 目标语言 / 提示词 / 温度 / TTS 音色语速，支持「测试连接」和「授权接口域名」

## 目录结构

```
llm-translator/
├── manifest.json                 # MV3 清单
├── icons/                        # 16/32/48/128 图标（scripts/make_icons.py 生成）
├── src/
│   ├── background/service-worker.js   # 右键菜单、流式翻译（fetch 在这里发）、测试连接
│   ├── content/content.js             # 划词气泡 + 翻译面板（整句/词条卡）+ TTS（Shadow DOM 隔离样式）
│   ├── content/page-translate.js      # 整页翻译：收集/聚合/分批/插入/自动补翻/还原/进度浮标
│   ├── options/options.{html,js}      # 设置页
│   ├── popup/popup.{html,js}          # 工具栏弹窗（快速开关 + 测试连接）
│   └── shared/
│       ├── config.js             # 配置模型（默认值 / 预设 / 归一化 / 校验 / storage 读写）
│       ├── prompt.js             # messages 组装、请求体组装
│       ├── sse.js                # OpenAI 兼容 SSE 增量解析
│       ├── wordEntry.js          # 词条模式：提示词、JSON 解析、词/句判断
│       ├── pageText.js           # 整页翻译纯逻辑：过滤/分批/批量提示词/结果解析
│       ├── phonetics.js          # 本地音标表（48+ 符号：中文近似 + 口型技巧）
│       ├── errors.js             # 面向用户的错误文案
│       └── ui.css                # 设置页 / 弹窗共用样式
├── scripts/
│   ├── make_icons.py             # 生成图标
│   ├── mock-llm-server.mjs       # 本地假 LLM 服务（离线验证，不烧 token）
│   └── e2e-test.mjs              # 真浏览器端到端自测（CDP 驱动）
├── tests/shared.test.mjs         # 单元测试：配置/提示词/SSE/错误文案
├── tests/word.test.mjs           # 单元测试：音标表/词条解析/词句判断
├── tests/page.test.mjs           # 单元测试：整页过滤/分批/批量解析
└── docs/e2e-screenshot.png       # 最近一次 e2e 的面板截图（整句）
    docs/e2e-word-screenshot.png  # 词条卡截图
    docs/e2e-page-screenshot.png  # 整页翻译截图
    docs/e2e-docs-screenshot.png  # 「只翻正文」模式截图
```

## 安装（开发者模式加载）

1. 打开 Chrome：`chrome://extensions`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选中本目录 `/Users/bsj/Project/Dev/llm-translator`
4. 点扩展图标 → 「打开设置」→ 填 API Key（DeepSeek 的 key 在 https://platform.deepseek.com/api_keys 申请）
5. 点「测试连接」，看到「连接成功」即可

> 默认配置：`provider=deepseek`、`baseUrl=https://api.deepseek.com`、`model=deepseek-flash`。
> 改成别的服务商：服务商选「自定义」，填 Base URL（按 OpenAI 兼容格式自动拼 `/chat/completions`）和模型名，然后点一次「授权接口域名」（浏览器会弹窗确认授权，否则跨域请求会被拦）。

## 日常使用

| 操作 | 效果 |
|---|---|
| 选中**单词/短语** → 点「译」 | 词条卡：音标 + 中文拟音 + 词性释义 + 音标怎么读 |
| 选中整句 → 点「译」 | 流式出译文 |
| 弹窗「翻译本页」/ 右键「翻译整页」 | 整页中英对照，滚动新内容自动补翻，浮标里「还原原文」 |
| 选中文字 → 右键 → 翻译选中文字 | 同上，不依赖气泡 |
| 选中文字 → 右键 → 朗读选中文字 | 直接朗读，用系统语音读原文 |
| 面板里「读原文 / 读译文」 | 原文按检测出的语言读，译文按目标语言读 |
| `Esc` 或点面板外 | 关闭面板并中断上游请求 |

朗读用的是浏览器 `speechSynthesis`，免费、不需要额外 key。macOS 可在「系统设置 → 辅助功能 → 朗读内容 → 系统声音」里下载更多中文音色，然后在设置页选择。

## 配置项说明

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `deepseek` | `deepseek` / `openai` / `custom`，切换时自动填预设的 baseUrl 和 model |
| `baseUrl` | `https://api.deepseek.com` | 末尾斜杠会自动去掉，接口固定为 `<baseUrl>/chat/completions` |
| `model` | `deepseek-flash` | DeepSeek 当前模型名（`deepseek-v4-pro` 亦可） |
| `apiKey` | 空 | 存 `chrome.storage.local`，本机明文可读，公共电脑别存 |
| `sourceLang` | `auto` | 源语言，`auto` 表示让模型自己判断 |
| `targetLang` | `中文（简体）` | 决定提示词里的 `{{targetLang}}`，也决定「读译文」的语音语言 |
| `systemPrompt` | 见 `src/shared/config.js` | 支持 `{{targetLang}}` 占位符 |
| `temperature` | `0.2` | 翻译建议 0.1–0.3 |
| `selectionBubble` | `true` | 划词后是否出现「译」按钮 |
| `autoTranslate` | `false` | 选中即翻译（会取代气泡点击） |
| `speakOnTranslate` | `false` | 翻译完成后自动朗读译文 |
| `ttsRate` | `1.0` | 0.5–2.0 |
| `ttsVoiceSource` / `ttsVoiceTarget` | 空 | 留空 = 按语言自动挑系统音色 |
| `maxSelectionLength` | `3000` | 超过就不弹气泡，避免误发长文本烧 token |
| `pageScope` | `main` | 整页翻译范围：`main` 只翻正文（自动识别）／`all` 整个页面（含导航、侧栏、页脚） |

## 开发与验证

```bash
npm test                 # 45 条单测（配置、提示词、SSE、错误文案、音标表、词条、整页过滤/分批/批量解析）
npm run mock-llm         # 起本地假 LLM 服务 127.0.0.1:8787（可选）
npm run e2e              # 真浏览器端到端自测（37 项检查，自动起 mock 服务 + 临时 profile）
npm run icons            # 重新生成图标
```

> 本机直连 `github.com:443` 不通时（`git push` 会超时），用 `node scripts/gh-push-via-api.mjs` 走 GitHub REST API 推送：它把本地每个提交的 blob/tree 上传、重建 commit（保留 author/日期和父子关系），再更新分支 ref，最后校验远端 tree 与本地一致。Token 取自 `GITHUB_TOKEN` 或 `~/.git-credentials`。

`scripts/e2e-test.mjs` 做的事：复制一份扩展 → 起假 LLM → 启动 Chrome 加载扩展 → 写入配置 → 模拟划词 → 检查气泡 → 点击翻译 → 断言流式增长 / 按钮可见 / 错误态 / 右键消息链路 / 关闭 → **选单词断言词条卡**（音标/拟音/词性释义/音标读法/切整句）→ 打设置页和弹窗页断言 → 两张截图。全程不消耗真实 API 额度。

注意：**品牌版 Chrome 从 137 起不再支持 `--load-extension`**，所以 e2e 脚本会自动去找 Chrome for Testing / Chromium（本机 Playwright 缓存里有）。找不到时用 `CHROME_PATH=/path/to/chrome npm run e2e` 指定；`HEADFUL=1` 可见界面运行。

### 架构要点（改代码前先看）

- **fetch 只在 service worker 里发**：内容脚本发跨域请求会受页面 CORS 限制；SW 有 `host_permissions` 就不受限制。
- **流式走 Port**：内容脚本 `chrome.runtime.connect({name:'llm-translate'})`，SW 边读 SSE 边 `port.postMessage({type:'chunk'})`；内容脚本关面板 → `port.disconnect()` → SW `AbortController.abort()`，不浪费 token。
- **状态全在 storage**：MV3 的 service worker 30 秒空闲会被回收，不要在内存里存配置。内容脚本用 `chrome.storage.onChanged` 实时跟随设置页修改。
- **别把 SW 休眠当连接出错**：端口断开有两种原因——请求真被打断（出错），或请求早已完成、SW 正常休眠。内容脚本用 `requestPending` 标志区分，只有「还在等结果」时才提示「连接中断」；收尾统一走 `finishRequest(port)`（停 ping + 断开端口）。另外等模型首字时每 15 秒往端口发一个 `{type:'ping'}` 给 SW 续命，避免思考型模型（首字 >30s）被中途掐断。
- **UI 在 Shadow DOM 里**：宿主 `#llm-translator-host` 挂在 `<html>` 下，样式不会被网页污染。注意 `[hidden]` 必须显式写 `display: none !important`，否则会被 `.lt-panel{display:flex}` 覆盖。
- **权限**：`host_permissions` 只预授权了 `https://api.deepseek.com/*`；其它域名走 `optional_host_permissions` + 设置页「授权接口域名」按钮（`chrome.permissions.request` 必须在用户点击手势里调用）。
- **正文识别**（`pageScope: 'main'`，默认）：给每个容器（main/article/section/div/td）直接算分 = 它盖住的可翻文字量（p/h1-6/li/td/dd/blockquote，**排除 code/pre、链接块、nav/header/footer/aside 里的**）×（1−链接占比）× 语义权重（main/article/[role=main] ×1.6；id/class 含 content|article|markdown|mdx|prose|doc… ×1.4；含 sidebar|toc|nav|footer|comment… ×0.2）；取最高分，再在 ≥85% 分值的同一梯队里挑文字最少的（最内层，避免把侧栏也包进去的大壳子）；分数 <120 或文字 <120 时退回 `body`。容器内再按块做链接密度过滤（≥60% 且 <400 字 → 当导航/目录跳过）。⚠️ 别用「一层层往上加分」的老办法：一个 700 字的代码块或一个紧凑列表就能把 `div` 顶成「正文」，整个页面就只剩 1 段被翻。
- **整页翻译**（`src/content/page-translate.js` + `src/shared/pageText.js`）：`TreeWalker` 找文本节点 → **按最近块级祖先聚合成一段**（行内 `<a>/<strong>` 拆开的文字不会被翻碎）→ 过滤（纯数字、已目标语言、隐藏、`code/pre`、我们自己插的 `[data-lt-page]`）→ 同文本去重（`cacheByText`/`pendingByText`）→ 每批 ≤10 段/≤1000 字拼成 `{"0":"..."}` 给模型返回同 key JSON → 每批完成即插入译文块（`li/td` 插到元素内，其余插到兄弟位置）→ `MutationObserver` 500ms 防抖扫新增节点自动补翻。进度浮标是独立的 Shadow DOM 宿主 `#llm-translator-page-host`；请求期间每 15s ping 一次 SW 保活；端口断开自动重连并把丢掉的批次放回队列。
- **词条模式**（`src/shared/wordEntry.js` + `phonetics.js`）：选中 1–3 个英文词、无句末标点 → 自动走词条；**会把选中词所在段落（`context`）一起发给模型**，提示词要求「符合上下文的词性排 `senses[0]`、符合语境的释义排 `meanings[0]`」，同时强制每个词性给 2–4 条释义（多义词不许只给一条）；请求是**非流式** JSON（`stream:false`），模型返回 `{word, phonetic:{uk,us}, respell, respellTip, senses:[{pos,phonetic,meanings}]}`；**每个音标符号的中文近似 + 口型技巧来自本地 `IPA_TABLE`**（不让模型现编，保证稳定），符号表由 `describeSymbols()` 从英/美/各词性音标里提取去重；整句仍走原来的流式翻译，面板里 `switch-mode` 按钮可互切。

## 已知限制 / 后续可做

- Chrome 自带 PDF 阅读器里内容脚本注入不进去，PDF 翻译做不了（需要另外解析 PDF 文件）
- `input/textarea` 里的选区不支持（`window.getSelection` 拿不到）
- 整页翻译翻不到：Chrome 内置 PDF 阅读器、`<iframe>`、canvas 文字、Shadow DOM 组件内部
- 朗读只走浏览器内置语音；想换更自然的音色可以接 `/audio/speech`（OpenAI 兼容 TTS），在 `content.js` 的 `speak()` 里加分支即可
- 没有缓存：同一段文字重复翻译会重复请求

### Roadmap

- [ ] 翻译结果缓存（`chrome.storage.session` / IndexedDB）
- [ ] 整页翻译：翻 iframe 内内容、Shadow DOM 组件内文本、虚拟列表滚动时的旧译文回收
- [ ] 可选云端 TTS（OpenAI 兼容 `/audio/speech`）
- [ ] 快捷键（`commands` API）与自定义触发键
- [ ] 术语表 / 个人翻译偏好