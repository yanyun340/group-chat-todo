# AGENTS.md

> 本文件是项目的 AI 协作者规则（提交清单要求的文件名）。CLAUDE.md 通过 `@AGENTS.md` 引入同一份内容，不另存副本。

## 这是什么项目
「话里有事」（群聊待办提取器 · 国赛 v2）：一个**轻量全栈** Web 应用（前端原生 ES Modules 零构建 + 后端零外部依赖 Node.js 服务）。用户粘贴群聊文字、粘贴微信/QQ 截图（或一键「试例图」）、或拖入聊天记录文件，系统通过「本地规则预筛（含防提示词注入）+ `deepseek-flash` SSE 流式推理 + 逐字原文证据校验」抽出待办、截止时间与**群聊延期/取消变更提醒**，并提供多群管理（含 3 群动态演示包）、月历冲突预警与 **`✦ 助手错峰`**、`.ics` 导出（含助手对话直发 `.ics` 下载卡）、行动简报、**双轨语音可控日程 Action Agent**、Document PiP 悬浮窗、纸白/牛皮纸/墨夜三主题、PWA 独立安装、轻量 MCP 接口与 **46 样本 11 场景防注入与隐含语义消融评测面板**。断网或未配 Key 时自动降级本地规则。全程只用合成数据。

需求边界以 PRD.md 为准，**多会话执行进度与接口契约以 `docs/V2-PLAN.md` 为准**，改任何功能前先读这两份文件。

## 先读什么（按顺序）
1. `docs/V2-PLAN.md` —— **多会话共享活文档**（实时里程碑看板、防冲突目录锁、REST/SSE/MCP 接口契约、交接日志）。每次开工前先看看板占坑，收工前必须更新看板和交接日志。
2. `PRD.md` —— 需求边界和验收标准。
3. `index.html` / `styles.css` / `bg-shader.js` / `src/**` / `server/**` —— 现有实现。
4. `sample-chat.txt` 与 `eval/benchmark.json` —— 合成群聊样本与评测集，不要编造真实群聊隐私数据。

## 可以改哪里
- 前端代码按领域拆放在 `src/`（`rules/`、`store/`、`ai/`、`ui/`、`main.js`）。
- 后端代码放在 `server/`（纯原生 Node.js ESM，禁止引入重型第三方运行时依赖）。
- 主题颜色只改 `styles.css` 的语义层和 `:root[data-theme="kraft"]` / `:root[data-theme="ink"]` 映射，组件规则不要直接写死色值；背景色在 `bg-shader.js` 里同步。
- 自动化测试放在 `tests/`，使用原生 `node --test`（`npm test`）。

## 核心架构护栏（不可破坏的单一权威源）
- **模型与安全统一收口**：后端所有上游模型调用必须走 `server/llm.js`（`resolveLLMProvider` + `validateBaseUrl` + `assertSafeRemoteHost` + `createTimedAbort`）；`validateBaseUrl` 通过 8×16-bit IPv6 展开拦截全部私网/链路本地/云元数据/RFC 8215 NAT64/RFC 3056 6to4/Teredo/TEST-NET/URL `#`/`?`/userinfo 走私，上游 LLM `fetch` 统一传 `redirect: 'manual'` 禁止跟随 3xx 重定向；传入 `customAI`（即便 Ollama 留空 Key）时**严禁**回落借用服务端 `DEEPSEEK_API_KEY`；默认模型保持 `deepseek-flash`（DeepSeek 4 Flash），本地降级标识统一为 `local-rules`。
- **限流与防刷全覆盖**：凡可能消耗服务端 Key 的接口（`/api/extract/*`、`/api/assistant/chat`、`/api/assistant/transcribe`、`/api/mcp`、`/api/eval/run`）必须接入 `ratelimit.js` 且先校验入参再扣额；多图 Vision 与多图 `/api/ingest` 按 `{ ipCost: 1, globalCost: slices + 1 }` 双维度记账以锁死全站账单上界；评测面板走**方案 A**（自有 Key 全量 46 条，服务端免费体验抽样控额并按次扣减）；`/api/mcp` 的 `update_todo` 与零新增 `extract_from_text` 绝不触发磁盘访客文件淘汰。
- **SSE 与持久化稳定性**：SSE 路由外层异常必须先检查 `res.headersSent`，并在 `res.on('close')` 中止上游请求；`data/store.json` 读写修改统一走 `server/storage.js` 的串行 `storage.update`、单次损坏 `.corrupt` 备份拒写与 `revision`/`baseRevision` 合并机制；前端 `syncFromServer`/`hydrateFromServer` 在 `localDirty` 时按条目 `updatedAt` 合并且不盲推 `serverRevision`，防止覆盖 `/api/ingest` 与 `/api/mcp` 的外部写入。
- **前后端契约一致与三道防注入**：提取 Prompt 唯一源为 `src/rules/prompts.js`，防提示词注入在整行预筛（`extractor.js`）、AI 管线清洗（`agent.js`）、逐字证据校验（`evidence.js`）与变更检测（`changes.js`）四处一致收口；多群空间与条目清洗（含 `cancelled` 与 `history` 白名单及保底截断）的唯一权威源为 `src/rules/normalizer.js`，任务状态流转、只读日程派生与字段级确定性证据拆解统一收口在 `src/rules/lifecycle.js`（供前端全视图、后端 `/api/ingest`、`server/mcp.js`、`server/ics.js`、`server/digest.js`、`server/assistant-actions.js` 共享，禁止在组件层绕过状态机手改 `done`/`cancelled`/`history`）；后端路由按领域收口在 `server/routes/{workspace,extract,tools}.js` 与 `server/http-utils.js`；前端 SSE 解析统一复用 `consumeSSEStream`；文本上限以 `/api/health` 的 `limits.maxTextChars` 为准；排期来源字段统一 `dueDateSource`（向下兼容 `manualDue`）；动态 HTML 属性（如 `data-id`）必须 `escapeHTML`，选择器查询必须 `CSS.escape`。
- **公网多访客隔离与反代安全**：前端所有依赖工作区的后端请求（`/api/workspaces`、`/api/export/ics`、`/api/digest`、`/api/assistant/chat`、`/api/assistant/transcribe`）必须统一通过 `src/store/state.js` 导出的 `getWorkspaceHeaders()` 透传 `X-Workspace-Id`；公网访问全局默认空间（`ws.isGlobal && !allowLoopback`）统一走 `verifyIngestAuth` 鉴权；`TRUST_PROXY=1` 时仅信任显式白名单 `TRUST_PROXY_HEADER` 或 `X-Forwarded-For` 尾部按 `TRUST_PROXY_HOPS` 取真实 IP，且有转发头时禁止判为 `allowLoopback`；访客磁盘淘汰必须串行化并在删文件前 `storage.flush()`。
- **多窗口同步与 PWA 离线契约**：悬浮窗（`src/ui/floating.js`）与日程助手跨群定位统一复用 `ctx.focusItem(id)`（严禁直接改写 `state.activeGroupId` 绕过 `switchGroup`），主列表/日历/悬浮窗勾选及详情转正均须同步更新 `updatedAt`（及 `doneAt`）并刷新悬浮窗；增删或重命名 `src/**/*.js` 模块时必须同步更新 `sw.js` 的 `SHELL_ASSETS` 与缓存版本（`npm test` 的 PWA 契约测试会自动拦截遗漏）。

## 怎么检查
- 先跑 `npm test`（当前 **137/137**）与 `npm run eval:benchmark` 保证单元测试、生命周期状态机、证据校验、变更检测、Action Agent、API 与 MCP 测试全部通过。
- 启动 `npm start` 后**必须在浏览器里实际打开验证并截图检查**（含纸白 / 牛皮纸 / 墨夜三主题 + 390px 移动端），不能只读代码判断。
- 回归省赛 10 条基本验收 + 对应里程碑的 v2 验收项（见 `docs/V2-PLAN.md` §6）。
- 提交前自检 `git grep -n "sk-"` 确认无密钥泄露；每次里程碑做细粒度 Git Commit。

## 哪些事不能做
- **严禁**逆向、解密或自动读取本机微信/QQ 数据库，不做客户端注入；只用合成数据，不放真实姓名/手机号/学号。
- 不做账号登录与重型数据库部署；不引入前端打包框架（Vite/Webpack）或重型后端运行时依赖，保持 `npm start` 10 秒零安装复现。
- 严禁把任何 API Key 写进代码、仓库或导出文件（只存本机 `.env` 或浏览器 `localStorage`）。AI 请求失败、无 Key 或超限时必须自动回退本地规则；不做假演示回放。
- 没实现的功能，不写进 README 说成已实现。