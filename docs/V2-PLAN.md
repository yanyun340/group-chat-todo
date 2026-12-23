# 「话里有事」国赛 v2 实施计划（多会话共享活文档）

> **所有 AI 会话必读**：本文件是「话里有事」参加第九届传智杯 AI 创新应用挑战赛（国赛，截止 **2026-12-27 15:00**）的**唯一实时执行蓝图**。
> 任意新会话开始工作前，请先阅读本文件的 **§1 里程碑看板**、**§2 多会话防冲突协议** 和 **§4 共享接口契约**；完成本轮工作后，必须更新看板状态与 **§7 会话交接日志**。

---

## 1. 实时里程碑看板（Live Status）

| 里程碑 | 目标范围 | 计划周期 | 归属目录/主要文件 | 当前状态 | 负责会话 / Commit |
|---|---|---|---|---|---|
| **阶段 0** | 落盘 `docs/V2-PLAN.md`，更新 `PRD.md` / `AGENTS.md` | 12/06 | `docs/V2-PLAN.md`, `PRD.md`, `AGENTS.md` | `done` | 初始化会话 |
| **M1** | 前端 ES Modules 拆解（拆 `app.js`）+ 零依赖 Node.js 后端骨架 + 多群持久化 + 回归测试 | 12/06 – 12/07 | `package.json`, `.env.example`, `src/**`, `server/index.js`, `server/storage.js`, `server/ratelimit.js`, `tests/rules.test.js` | `done` | M1 执行会话 |
| **M2** | 三步流式 Agent 管线（规则预筛 → SSE 思考流 → 逐字证据校验与幻觉拦截）+ 前端流式管线 UI | 12/08 – 12/10 | `server/agent.js`, `src/rules/evidence.js`, `src/ui/pipeline.js`, `tests/agent.test.js` | `done` | 会话 A |
| **M3** | 多模态群聊截图识别（`deepseek-flash` Vision `Ctrl+V`/拖拽）+ `.txt`/`.json` 文件拖入 | 12/11 – 12/12 | `server/vision.js`, `src/ui/ingest.js`, `tests/vision.test.js` | `done` | 会话 A |
| **M4** | 日程闭环：`.ics` 导出 + 冲突扎堆提醒 + 一键行动简报 Markdown + `POST /api/ingest` Webhook | 12/13 – 12/14 | `server/ics.js`, `server/digest.js`, `src/ui/calendar.js`, `tests/server-api.test.js` | `done` | 会话 B |
| **M5** | 自然语言日程助手 + 轻量 MCP Server（`server/mcp.js`）+ 规则 vs AI 自动化评测面板 | 12/15 – 12/17 | `server/assistant.js`, `server/mcp.js`, `server/eval.js`, `eval/benchmark.json`, `src/ui/assistant.js`, `src/ui/eval.js`, `tests/mcp.test.js` | `done` | 会话 C |
| **Phase 2** | 云端部署（Render，10 元封顶子 Key + 限流 + 多访客隔离）+ Editorial UI / 墨夜三主题 / 语音 ASR / PWA / PiP + 全栈深度除虫 + 群聊变更检测 + 可控 Action Agent + 40 样本消融评测 + 9 条 Prompt 链 + PDF 重建 | 12/18 – 12/22 | `render.yaml`, `manifest.json`, `sw.js`, `server/*`, `src/*`, `eval/benchmark.json`, `scripts/run-eval.mjs`, `README.md`, `docs/prompt-log/*`, `submission/*` | `done` | `2946205` → `9b40d4a` |
| **Phase 3** | 录剪 5–8 分钟 1080p 演示视频（含 ≥2 分钟真实 AI 协同录屏）+ 全量终验 + 提前 1 天提交 | 12/23 – 12/26 | 视频成片与提交包 | `pending` | — |

> **状态约定**：`pending`（待开始） / `in_progress`（进行中，必须写明当前会话标识防止重复开发） / `blocked`（阻塞，需在交接日志说明原因） / `done`（已完成并通过验证）。

---

## 2. 多会话协作与防冲突协议（Multi-Session Protocol）

> **并行派单专用手册**：A / B / C 三槽位文件白名单、函数导出契约与直接可复制的开场派单指令，见 [docs/PARALLEL-PLAN.md](PARALLEL-PLAN.md)。

1. **接单先占坑**：开始执行某个里程碑前，先将 §1 看板对应行状态改为 `in_progress`，避免其他会话重复修改同一模块。
2. **目录所有权隔离**：
   - M1 必须最先串行完成（它是后续 M2–M5 的公共底座）。
   - M1 完成后，可按以下安全边界**多会话并行**：
     - 并发槽 A：`server/agent.js` + `src/ui/pipeline.js`（M2）
     - 并发槽 B：`server/ics.js` + `server/digest.js`（M4 纯后端逻辑）
     - 并发槽 C：`eval/benchmark.json` + `tests/`（M5 评测集）
   - 共享入口文件（`index.html`、`styles.css`、`src/main.js`、`server/index.js`）同一时间只能由**一个会话**修改，改完立刻提交 Git。
3. **契约优先**：严格遵守 §4 接口契约与数据结构；如需扩展字段或接口，先更新本文件 §4 并通知/记录，再改代码。
4. **交付闭环**：每个里程碑结束前必须：
   - 运行 `npm test` 全部通过；
   - 启动 `npm start` 在浏览器里实际打开截图验收（含纸白/牛皮纸双主题检查）；
   - 做细粒度 Git Commit（禁止把多个里程碑压成一次提交，保留国赛 25% 演进链路证据）；
   - 更新 §1 看板与 §7 会话交接日志；
   - 关键里程碑（M1 拆解、M2 流式幻觉拦截、M3 多模态）顺手沉淀完整 Prompt 链至 `docs/prompt-log/`。

---

## 3. 核心架构与不可逾越的红线

### 3.1 轻量全栈架构
- **前端**：纯原生 ES Modules（`src/`），零构建步骤，100% 保留 Neo-brutalism 视觉、双主题、`bg-shader.js` WebGL 着色器与全部微交互。
- **后端**：**零外部 npm 运行时依赖**的 Node.js 服务（本机 Node `v24.21.0`，仅用 `node:http`、`node:fs/promises`、`node:path`、`node:crypto`、原生 `fetch`、`node:test`）。评委 `git clone` 后无需 `npm install`，直接 `npm start` 10 秒复现。
- **离线降级**：不配置 Key、断网或线上限额用尽时，无缝降级为本地规则引擎，绝不报错瘫痪。

### 3.2 合规与安全红线
- **严禁**逆向/读取/解密本机微信数据库；所有样本与评测集坚持 **100% 合成数据**。
- **严禁**把任何 API Key 写进代码、仓库或导出文件（提交前自检 `git grep -n "sk-"` 为空）。
- **不做假回放**：线上免费体验依靠后端独立预付费 10 元封顶子 Key + 硬熔断限流实现；本地无 Key 时诚实走本地规则。

---

## 4. 跨会话共享接口契约（Contract Locks）

### 4.1 数据结构（向下兼容省赛 v1）

**GroupWorkspace（多群空间）**
```json
{
  "id": "default",
  "name": "默认群聊",
  "tag": "班级群",
  "rawChat": "",
  "createdAt": 1765000000000,
  "updatedAt": 1765000000000
}
```

**TodoItem（在省赛字段基础上增量扩展）**
- 保留省赛全量字段：`id`, `text`, `deadline`, `source`, `relevant`, `type`（`'task'|'reminder'|'request'|'note'`）, `state`（`'todo'|'confirm'`）, `done`, `conditions`, `reasons`, `highlights`, `evidence`, `aiExtracted`, `line`, `raw`, `importedAt`, `dueDate`, `dueDateSource`（`'auto'|'manual'|null`，向下兼容 `manualDue`）。
- v2 新增字段（均有默认值以兼容旧备份）：
  - `groupId`: `string`（默认 `"default"`）
  - `origin`: `"rule" | "ai-text" | "ai-vision" | "manual" | "ingest" | "mcp"`
  - `reasoning`: `string`（可选，AI 简短判定说明）
  - `messageDate`: `string`（可选，`YYYY-MM-DD`，由群聊历史时间分割条/带日期头行确定性回溯解析的消息发送日锚点）
  - `messageTimeLabel`: `string`（可选，≤32 字，原文时间分割条标签如 `"星期二 08:39"`，用于详情与证据拆解展示）

### 4.2 后端 REST & SSE 端点契约

| 端点 | 方法 | 请求 / 响应约定 |
|---|---|---|
| `/api/health` | `GET` | `{ ok, version, hasServerKey, defaultModel, quota: { ipRemaining, ipLimit, globalRemaining, globalLimit }, limits: { maxTextChars, maxImageBytes, evalServerSampleSize } }` |
| `/api/workspaces` | `GET` | `{ revision, updatedAt, activeGroupId, groups: GroupWorkspace[], items: TodoItem[] }` |
| `/api/workspaces` | `PUT` | 携带 `baseRevision`/`syncedAt`/`deletedIds` 同步保存到 `data/store.json`，若服务端已被 `/api/ingest` 或 `/api/mcp` 推进版本则自动无损合并外部新条目 |
| `/api/ai/test` | `POST` | 请求 `{ customAI }`；服务端代理测试自定义模型连通性（含 SSRF 校验，绝不借用服务端 Key） |
| `/api/extract/stream` | `POST` (SSE) | 请求 `{ text, groupId, existingItems?, customAI? }`；SSE 事件：`step` / `thought` / `item` / `changes` / `hallucination` / `done` / `fallback` |
| `/api/extract/vision` | `POST` (SSE) | 请求 `{ imageDataUrl?, images?, groupId, existingItems?, customAI? }`；单图走直出，多图/超长图切片走两阶段「逐片忠实转写 + 重叠行去重 + 三步文本提取与跨屏变更检测」（免费上限 6 片整批扣 1 额，自有 Key 上限 12 片） |
| `/api/assistant/chat` | `POST` (SSE) | 请求 `{ message, groupId?, items?, groups?, history?, customAI? }`；推送 `delta` / `refs` / `drafts` / `actions` / `done` |
| `/api/assistant/transcribe` | `POST` | 请求 `{ audioBase64, mimeType, customAI? }`；云端 ASR（硅基流动 SenseVoiceSmall / OpenAI Whisper）语音转写 |
| `/api/digest` | `POST` | 请求 `{ scope: "today"|"week"|"all", groupId? }`；返回 `{ markdown, stats }` |
| `/api/export/ics` | `POST` | 请求 `{ itemIds?, groupId? }`；返回 `text/calendar; charset=utf-8` 附件 |
| `/api/ingest` | `POST` | Header `Authorization: Bearer <INGEST_TOKEN>`（本地可免）；Body `{ text?, images?, imageDataUrl?, groupId?, source?, customAI? }`；支持文本或长截屏多帧推送提取入库并返回摘要 |
| `/api/eval/run` | `POST` | 请求 `{ mode: "rule"|"ai"|"both", customAI? }`；跑 `eval/benchmark.json` 返回对比指标 |
| `/api/mcp` | `POST` | HTTP JSON-RPC 2.0 MCP 入口（与 `server/mcp.js` stdio 共用工具实现）；带 `X-Workspace-Id` 走访客独立空间（读不建文件、写走上限淘汰），公网访问全局默认空间需 `INGEST_TOKEN` 鉴权 |

### 4.3 SSE 事件载荷标准（M2 / M3 统一格式）
```text
event: step
data: {"stage":"prefilter","status":"done","summary":"扫描 14 行 → 筛除 5 条闲聊/取消，保留 9 条候选"}

event: thought
data: {"delta":"正在分析「明天下午5点前交高数作业」…"}

event: item
data: {"item":{...TodoItem}}

event: hallucination
data: {"dropped":1,"samples":["AI编造但原文不存在的片段"]}

event: done
data: {"total":8,"dropped":1,"usedModel":"deepseek-flash","quotaRemaining":7}

event: fallback
data: {"reason":"未配置 API Key / 今日免费体验额度已用完，已自动切回本地规则引擎"}
```

### 4.4 轻量 MCP 工具契约（`server/mcp.js`）
- `list_todos({ groupId?, status?, fromDate?, toDate? })`
- `extract_from_text({ text, groupId? })`
- `update_todo({ id, done?, dueDate? })`
- `generate_digest({ scope?, groupId? })`

### 4.5 模型与环境变量契约（`.env.example`）
```env
PORT=3000
DEEPSEEK_API_KEY=
AI_BASE_URL=https://api.deepseek.com/v1
AI_MODEL=deepseek-flash
DAILY_IP_LIMIT=8
DAILY_GLOBAL_LIMIT=100
MAX_TEXT_CHARS=6000
MAX_IMAGE_BYTES=1572864
INGEST_TOKEN=
```

---

## 5. 目标目录结构

```text
group-chat-todo/
├── index.html                  # 主页面（ESM 入口）
├── styles.css                  # Neo-brutalism 语义色层与组件样式
├── bg-shader.js                # WebGL 背景着色器
├── package.json                # 零外部依赖，start / test / mcp 脚本
├── .env.example                # 环境变量模板（真实 .env 不入库）
├── sample-chat.txt             # 合成群聊样本
├── PRD.md                      # 需求边界与验收标准（v2）
├── AGENTS.md                   # AI 协作者规则
├── src/                        # 前端原生 ES Modules（24 个模块，零构建）
│   ├── main.js                 # 应用启动、事件装配与 3 群动态演示包装载
│   ├── rules/
│   │   ├── constants.js        # 词表、正则、标签规则与多服务商 AI 预设
│   │   ├── dates.js            # 日期解析与锚定（支持闰年/时刻区间排除）
│   │   ├── extractor.js        # 行解析、拆条、规则提取与整行级防注入
│   │   ├── lifecycle.js        # 共享任务生命周期状态机、只读日程派生与字段级确定性证据拆解
│   │   ├── changes.js          # 群聊延期/改期/取消状态演化检测与语义去重
│   │   ├── demo-pack.js        # 3 群 9 条纯合成动态演示包
│   │   ├── normalizer.js       # 前后端唯一字段白名单（含 cancelled / history 保底截断）与长度清洗源
│   │   ├── prompts.js          # 前后端共享提取 Prompt 唯一源
│   │   └── evidence.js         # 逐字原文证据校验、幻觉与注入拦截（前后端共用）
│   ├── store/
│   │   └── state.js            # 多群状态管理、X-Workspace-Id 透传、防脑裂版本合并与 localStorage 兜底
│   ├── ai/
│   │   └── client.js           # SSE 流式消费、自定义模型配置与直连回退
│   └── ui/
│       ├── list.js             # 待办台、统计卡快捷筛选、关键词搜索、多选、拖拽与撤销
│       ├── detail.js           # 解析面板、字段级证据拆解、状态变更时间线、就地改标题保原文、排期/转正/取消恢复
│       ├── calendar.js         # 月历、冲突提醒与「✦ 助手错峰」、.ics 导出与行动简报
│       ├── changes.js          # 群聊变更提醒卡片（Human-in-the-Loop 一键确认）
│       ├── groups.js           # 多群空间切换、新建/重命名/删除群聊
│       ├── floating.js         # Document PiP 今明待办置顶悬浮窗（与主页面双向同步）
│       ├── pipeline.js         # 三步流式 Agent 进度与思考可视化卡片
│       ├── ingest.js           # 截图 Ctrl+V 压缩/长图分片、纯 Web 窗口连拍、Canvas「试例图」与 .txt/.json 拖入
│       ├── assistant.js        # 日程 Action Agent 抽屉（新建/完成/改期/转正/直发 .ics 卡片与跨群跳转）
│       ├── voice.js            # 双轨语音输入控制器（Web Speech + 云端 MediaRecorder ASR）
│       ├── eval.js             # 46 样本 11 场景规则 vs AI 评测与 3 路消融面板
│       └── theme.js            # 纸白 / 牛皮纸 / 墨夜三主题切换与开屏控制
├── server/                     # 零外部依赖 Node.js 后端（18 个模块）
│   ├── index.js                # 轻量装配入口（303 行）：工作区解析、安全头、路由分发与静态隔离
│   ├── http-utils.js           # HTTP 响应、代理 IP、鉴权、请求体读取、静态安全白名单与双写合并
│   ├── routes/                 # 按领域拆分的 3 组路由（workspace.js / extract.js / tools.js）
│   ├── env.js                  # 零依赖 .env 解析与配置加载
│   ├── llm.js                  # 统一上游模型网关、密钥隔离、IPv6 全段 SSRF 与 DNS 防护
│   ├── storage.js              # 多群 JSON 持久化（串行事务锁 + 单次损坏备份）
│   ├── ratelimit.js            # 单 IP / 全局每日额度熔断
│   ├── agent.js                # 三步流式 Agent 编排 + 变更事件推送 + 防注入清洗
│   ├── vision.js               # deepseek-flash 多模态识图与多片转写合并
│   ├── asr.js                  # 云端 ASR 语音转写服务（SenseVoiceSmall / Whisper）
│   ├── assistant.js            # 自然语言流式日程助手编排与本地兜底回复
│   ├── assistant-actions.js    # 纯本地上下文摘要、草案拆条、错峰与 .ics 动作规划引擎
│   ├── ics.js                  # RFC 5545 .ics 生成器（支持 STATUS:CANCELLED）
│   ├── digest.js               # 行动简报 Markdown 生成器
│   ├── eval.js                 # 46 样本 11 场景评测与 3 路消融运行器
│   └── mcp.js                  # 轻量 JSON-RPC 2.0 MCP Server（接入 lifecycle 状态机）
├── scripts/run-eval.mjs        # 离线基准评测与 3 路消融 CLI（npm run eval:benchmark）
├── manifest.json / sw.js       # 零依赖 PWA 桌面独立窗口清单与离线预缓存 Service Worker（v33）
├── icons/                      # 品牌应用图标（SVG / 192px / 512px）
├── render.yaml                 # Render 一键部署配置
├── eval/
│   └── benchmark.json          # 46 条纯合成标注评测集（11 大场景，含防提示词注入与口语隐含语义）
├── tests/                      # 137 项 node --test 自动化测试套件（16 个测试文件）
└── docs/
    ├── V2-PLAN.md              # 本文件（多会话共享活文档）
    └── prompt-log/             # 省赛 4 条 + 国赛新增 6 条（共 10 条）完整 Prompt 链
```

---

## 6. 验收清单（每里程碑核验）

- [x] **省赛 10 条核心回归**：正常提取与依据、重复合并、标记完成与筛选、刷新保留、空输入、无待办、追加提取、日历落点、手动排期、备份恢复。
- [x] **M1**：`npm start` 零 `npm install` 启动；`app.js` 拆解完毕且 `npm test` 通过；多群切换与服务端持久化生效。
- [x] **M2**：三步流式 SSE 思考过程实时可见；造假幻觉被确定性拦截并计数；断网/无 Key/超限自动平滑降级本地规则。
- [x] **M3**：`Ctrl+V` 粘贴合成群聊截图可识别提取并校验原文证据；拖入 `.txt`/`.json` 正常解析。
- [x] **M4**：`.ics` 文件可导入系统日历；同日扎堆冲突高亮；一键生成行动简报 Markdown 可复制；`/api/ingest` Webhook 实测可用。
- [x] **M5**：日程助手基于当前待办流式回答；`server/mcp.js` 通过 JSON-RPC 2.0 工具调用测试；评测面板输出规则 vs AI 量化指标。
- [ ] **Phase 2 & 3**：线上 HTTPS 可用且 10 元封顶子 Key + 限流生效；`git grep -n "sk-"` 为空；PDF ≤30 页；视频 5–8 分钟 1080p 含 ≥2 分钟真实 AI 协同录屏。

---

## 7. 会话交接日志（Handoff Log）

| 日期时间 | 会话摘要 | 完成内容 | 下一步接力点 | Commit |
|---|---|---|---|---|
| 2026-12-06 10:29 | 初始化规划会话 | 完成 `/grill-me` 决策对齐与 `/plan` 审批，创建 `docs/V2-PLAN.md` 共享活文档 | 启动 **M1**（前端 ES Modules 拆解 + 零依赖 Node.js 后端骨架） | `583934f` |
| 2026-12-06 10:49 | M1 执行会话 | 拆解 3,469 行 `app.js` 为 `src/` 11 个 ES Modules；新增零依赖 Node.js 后端（`server/`）、多群切换与持久化、8 项 `node --test` 自动化测试；浏览器实测并修复切群同步与缓存细节 | **M1 已完成**，后续可多会话并行：**槽 A 做 M2（`server/agent.js` + `src/ui/pipeline.js`）**、**槽 B 做 M4（`server/ics.js` + `server/digest.js`）**、**槽 C 做 M5 评测集（`eval/benchmark.json`）** | `98676fd` |
| 2026-12-06 11:08 | 会话 A（Wave 1 · M2） | 新增 `server/agent.js`（导出 `sendSSE`、`runExtractPipeline`），在 `server/index.js` 挂载 `POST /api/extract/stream` 与限流熔断降级；新增 `src/ui/pipeline.js` Neo-brutalism 三步流式进度卡与思考流/幻觉拦截徽章；升级 `src/ai/client.js` 与 `src/main.js` 实现 SSE 逐条落库；新增 `tests/agent.test.js` 6 项测试并完成纸白/牛皮纸双主题截图验收 | **M2 已完成**；Wave 1 三路合流后可由会话 A 顺接 **Wave 2.1（M3 多模态截图识图 + 文件拖入）** | `a23319d` |
| 2026-12-06 14:58 | 会话 A（Wave 2.1 · M3） | 新增 `server/vision.js`（`validateImageDataUrl`、`runVisionPipeline`）并在 `server/index.js` 挂载 `POST /api/extract/vision`；新增 `src/ui/ingest.js` 支持 `Ctrl+V` 截图 Canvas 压缩预览、图片/`.txt`/`.json` 拖拽与选择；复用 `src/ui/pipeline.js` 展示视觉流式管线与降级提示；新增 `tests/vision.test.js` 5 项测试并通过双主题视觉验收（顺带修复 `[hidden]` 规则覆盖） | **Wave 2.1（M3）已完成**，下一步按序启动 **Wave 2.2 · 会话 B 合流 M4（日程闭环 UI + Webhook）** | `5f1c83c` |
| 2026-12-06 15:08 | 会话 B（Wave 2.2 · M4） | 在 `server/index.js` 挂载 `POST /api/export/ics`、`POST /api/digest`、`POST /api/ingest`（支持 `INGEST_TOKEN` Bearer 校验与去重入库）；在 `src/ui/calendar.js`、`index.html`、`styles.css`、`src/main.js` 接入同日扎堆（≥3 条）冲突提示条与格子高亮、`.ics` 一键导出与行动简报弹窗（双主题语义色自适应）；补充 `tests/server-api.test.js` M4 路由集成测试并通过全量 35 项测试与纸白/牛皮纸双主题浏览器截图验收 | **Wave 2.2（M4）已完成**，下一步按序启动 **Wave 2.3 · 会话 C 合流 M5（评测面板 + 日程助手 + HTTP MCP）** | `250b190` |
| 2026-12-06 15:18 | 会话 C（Wave 2.3 · M5） | 在 `server/index.js` 挂载 `POST /api/eval/run`、`POST /api/assistant/chat`（SSE）与 `POST /api/mcp`（注入 M2 `runExtractPipeline` 与 M4 `generateDigest`）；在 `index.html`、`styles.css`、`src/main.js` 接入顶栏「日程助手」抽屉与「评测」弹窗（全语义色双主题适配）；补充 `tests/server-api.test.js` M5 路由集成测试，通过全量 36 项测试、密钥自检与纸白/牛皮纸双主题截图验收 | **M1–M5 全部开发合流完成**，下一步进入 **M1–M5 全量审核加固** | `166cc7d` |
| 2026-12-06 15:45 | M1–M5 全栈审核加固会话 | 完成 M1–M5 跨层深度代码审计并全量修复 P0–P3：抽离 `server/llm.js` 修复 Ollama 空 Key 外泄服务端 `DEEPSEEK_API_KEY`、SSRF、SSE 响应头崩溃及流超时失效；接入 `/api/mcp` 限流与 `/api/eval/run` 方案 A 抽样控额；加固 `server/storage.js` 版本号事务锁并打通前端 `baseRevision` 合并与切回窗口自动同步（解决 Webhook/MCP 双写覆盖）；统一 `src/rules/prompts.js`、stdio/HTTP MCP 与 `dueDateSource` 契约；新增 `POST /api/ai/test`、详情 `origin`/`reasoning` 展示、助手增量流式与评测预测对比；新增 `tests/audit-fixes.test.js` 6 组专项回归测试 | **M1–M5 审核加固与终验完成**，下一步进入 **Phase 2（云端部署、更新 README、沉淀 Prompt 链与 ≤30 页 PDF）** | `f0a3ffc` / `4248a21` / `f421bc5` |
| 2026-12-06 19:22 | 全量 v2 浏览器终验会话 | 在临时端口 `3088` 通过无头 Chromium 完成省赛 10 条核心回归 + M1–M5 全部交互测试（18/18 通过，控制台 0 JS 报错）与 10 张纸白/牛皮纸/移动端（390px，0px 横向溢出）截图逐张视觉核查 | **浏览器终验全绿**，正式进入 **Phase 2A（云端部署）** 与 **Phase 2B（README / Prompt 链 / 评测数据 / PDF）** | `4ff012b` |
| 2026-12-06 19:46 | Phase 2A 云端部署与公网实测 | 新增 `render.yaml` 部署至 `https://group-chat-todo.onrender.com`（Singapore 节点 + Node 22 + `TRUST_PROXY=1` + `deepseek-flash` + `INGEST_TOKEN`），公网 HTTPS 实测 6/6 全通：`/api/health`、`POST /api/ingest` 未授权 HTTP 401 拦截、三步流式思考提取、多模态微信截图 Vision 识图、日程助手流式问答与超限平滑降级 | **Phase 2A 完成**，下一步进入 **Phase 2B（更新 `README.md`、沉淀 Prompt 链、跑真实规则 vs AI 全量评测数据、升级 ≤30 页 PDF 文档）** | `2946205` |
| 2026-12-06 19:59 | Phase 2B 文档与 PDF 交付 | 优化 `src/ui/assistant.js` 气泡安全富文本渲染；全面升级 `README.md` 为国赛 v2 10 分钟复现指南并更新 `demo.png`；沉淀 3 条国赛 v2 完整 Prompt 链（`05`–`07`，合计 7 条）；升级 `submission/作品介绍文档.html` 并嵌入 8 张 v2 实测截图，生成 11 页 `submission/话里有事-作品介绍文档.pdf`（3,931 KB），经 `pymupdf` 逐页抽查修复架构图与截图裁切；`npm test` 42/42 全通 | **Phase 2B 完成**，继续补充 Editorial UI、PWA 与桌面悬浮窗 | `c78f0cd` |
| 2026-12-07 21:20 | 二次全栈集成与安全深度审核加固 | 针对首次审核后 14 个新提交完成 P0–P3 清零：① `POST /api/mcp` 接入 `X-Workspace-Id` 访客隔离与全局空间 `INGEST_TOKEN` 鉴权 + `maxTextChars` 校验；② `getClientIp` 按边缘头与 `TRUST_PROXY_HOPS` 防 XFF 首段伪造；③ `pruneWorkspaceFilesIfNeeded` 串行化并配合 `storage.flush()` 消除并发竞态；④ 导出并全量透传前端 `X-Workspace-Id` 至 `/api/export/ics`、`/api/digest`、`/api/assistant/chat`；⑤ 统一 `focusItem` 修复 Document PiP 悬浮窗跨群串写原文、双向勾选同步与跨零点刷新；⑥ `sw.js` 升级 `v3` 全量预缓存 18 个 `src/` 模块并支持 `/?source=pwa` 离线导航回退，`manifest.json` 拆分 `any`/`maskable`；同步 `README.md`、`docs/V2-PLAN.md` 与 `.gitignore`，`npm test` 增至 **52/52 全通** | **二次全栈审核与加固完成**，进入 **Phase 3（录剪 5–8 分钟 1080p 演示视频并终验提交）** | `4388ec9` / `2fbd0ce` / `e1a2045` |
| 2026-12-13 17:15 | 国赛冲刺全面升级与冷启动三轮盲审收官 | ① 后端/规则/前端历史 P0–P2 Bug 清零（含 IPv6 8×16-bit 全段 SSRF & DNS 防护、反代伪造头、单次损坏备份、8 项日期边界与时刻区间排除、墨夜主题对比度与 390px 0px 溢出）；② 新增群聊延期/改期/取消状态演化检测（`src/rules/changes.js` + `src/ui/changes.js` + SSE `event: changes`）；③ 语音日程助手升级为可控 Action Agent（`create`/`complete`/`reschedule`/`promote` 确认卡片 + 局部 DOM 刷新）并联动日历 **`✦ 助手错峰`**；④ 新增 3 群 9 条动态「多群演示包」、Canvas 合成「试例图」、统计卡快捷筛选、列表关键词搜索与详情就地改标题保原文；⑤ 评测集扩展至 **40 条 10 类**（新增 4 条防注入对抗 + 严格全对口径 + 三道防注入闭环 + `scripts/run-eval.mjs` 3 路消融 CLI）；⑥ 经冷启动独立只读子智能体全栈盲审，修复 Split-Brain 覆写、RFC 8215 NAT64、MCP 防误删访客文件、Vision 严格模式变量与 4 处次级 UI 时间戳遗漏；⑦ 完成 14/14 真机无头 Chromium 三主题/390px 移动端 E2E（0 报错）、93/93 自动化测试、新增 Prompt 链 `08`/`09`（共 9 条）并同步文档与重建 PDF | **国赛软件与书面文档交付就绪**，剩余 **Phase 3（录剪 5–8 分钟 1080p 演示视频与打包提交）** | `1cf2443` → `9b40d4a` |
| 2026-12-13 20:09 | 超长图无损分片 + 纯 Web 窗口连拍 + 大图 Lightbox + Windows 伴侣 | ① 前端 `src/ui/ingest.js` 新增超长截图 Canvas 垂直无损分片（12% 重叠防腰斩）、多图连续 `Ctrl+V`/批量拖入/多选、纯 Web `getDisplayMedia` 窗口连拍（64×48 复合变化检测 + 停稳自动抓拍 + 尾帧兜底 + 向上翻旧→新反转）、横向缩略图条与高清大图 Lightbox 弹窗（左右切图/键盘方向键/快捷移除），并将「● 窗口连拍」提升至输入台主操作栏；② 后端 `server/vision.js` 与 `server/index.js` 扩展 `/api/extract/vision` 与 `/api/ingest` 支持 `images[]` 两阶段管线（逐片转写 + 重叠行去重 + 复用三步提取与跨屏变更检测，免费上限 6 片整批扣 1 额、自有 Key 上限 12 片），并同步 `sw.js` 缓存至 `v18`；③ 新增纯原生零依赖 Windows 自动滚屏伴侣 `scripts/scroll-capture.ps1`（UTF-8 BOM + CRLF、DPI 感知）与双击入口 `群聊自动长截屏.bat`；④ 通过独立只读冷启动盲审修复 PS 5.1 BOM 编码、12MB 请求体预拒、`/api/ingest` 断连中止与防吞变更、`visionExtract` `resetStream` 回滚与 `.bat` 输入校验，新增 6 项回归测试，`npm test` **104/104 全通**并完成三主题与 390px 移动端实拍验收 | **多图/长截屏与纯 Web 窗口连拍闭环已完成**，可直接用于日常群聊抓取与 Phase 3 演示录屏 | 本次提交 |
| 2026-12-14 19:05 | `#pipeline` 智能梳理进度升级 + 语义去重 + 日历直达定位 | ① 就地升级原站主栏顶部 `#pipeline`（`index.html` / `styles.css` / `src/ui/pipeline.js` / `src/main.js` / `src/ai/client.js`）：采用通俗主文案（`AI 智能梳理进度`、`01 过滤闲聊与废话` / `02 拆解事项与截止时间` / `03 对照原句落进待办`、`AI 思考过程`）并克制保留 `deepseek-flash` 模型标、额度、幻觉拦截与降级提示；② 提取中展示实时写入与虚线占位槽，完成后移除占位槽并保留全量可上下滚动清单（`max-height: 248px`），新增右上角 `×` 手动关闭按钮、去掉易误导的假勾选框，并对去重/转正条目显式标注 `清单已有 · 已跳过` / `已转待办`；③ 在 `src/rules/changes.js` 新增前后端共用 `findDuplicateTodo`（精确文本 + 同源原文证据 + 严格长度比/纯 Dice 主题去重 + 双向数字/中文序号/字母组别/括号备注/同日时段防误杀护栏），统一接入前端与 `/api/ingest`、`/api/mcp`；④ 升级 `focusItem` 在日历视图下直接跳转对应年月/日期格子（或未排期区）并高亮滚动到位、同步刷新统计筛选栏；⑤ 更新 `sw.js` 缓存至 `v24`，完成两轮冷启动独立审查修复全部必改项与建议项，`npm test` **110/110 全通**并完成三主题/390px 移动端/重复零新增/日历跳转实机验收 | 本轮交互升级与安全边界全面闭环，已提交并推送至 `origin/main` | `d081c1c` |
| 2026-12-20 12:30 | P0 状态时间线与证据底座 + P1 千行文件拆分 + P2 叙事对齐 | ① **P0**：新增共享状态机与字段级确定性证据拆解模块 `src/rules/lifecycle.js`，在 `src/rules/normalizer.js` 定死 `cancelled` 与 `history`（上限 20 保底首条 `created`）白名单，全链路接入前端视图、在线 SSE `appendStreamItem`、多群演示包、双写并发合并、`server/mcp.js`、`server/ics.js`（`STATUS:CANCELLED`）、`server/digest.js` 与 `server/assistant.js`；详情面板新增 2×2 字段级证据拆解、证据缺口诚实提示、状态变更时间线与已取消一键恢复；② **P1**：精准拆分 3 个千行文件——`server/assistant.js`（1,380→507 行，拆出 `server/assistant-actions.js`）、`server/index.js`（1,493→303 行，拆出 `server/http-utils.js` + `server/routes/{workspace,extract,tools}.js`）、`src/ui/assistant.js`（1,380→984 行，拆出 `src/ui/voice.js`），同步 `sw.js` 缓存至 `v26`（覆盖 24/24 模块）；③ 两轮冷启动只读独立审查清零全部 Critical/Required 跨层隐患，`npm test` 经后续语义去重与隐式改期回归增至 **124/124 全通**，无头 Chromium 三主题/390px/助手抽屉实机验收 0 报错；④ **P2**：对齐全仓文档、两条主线叙事、可复现评测口径、11 页 PDF 与 v2.0 提交打包脚本 | 已推送至 `origin/main`（103+ 次提交），待完成国赛视频成片上传、文档在线链接与网盘终交 | `6d8fa9b`–`64224d5` |
| 2026-12-20 19:23 | 历史时间分割条锚定 + 思考预算诊断 + 任意群管理 | ① 按群聊顶部历史时间分割条（如 `星期二 08:39`）向过去回溯锚定相对日期并完善过期态展示；② 提升具体几日/几号解析优先级高于括号星期并防校园编号误判；③ 提升思考模型 `max_tokens` 至 8192、收紧冗长推理并精准诊断 `finish_reason=length` 截断；④ 支持删除含 `default` 在内的任意群聊（含仅剩单非空群重置为干净默认群）、重命名群聊且演示包不占用默认群；`sw.js` 升级至 `v32`，`npm test` **131/131 全通** | 已提交推送至 `origin/main`（111 次提交） | `185bc63` → `a6b313e` |
| 2026-12-23 13:30 | 赛前冷启动全栈终审加固与国赛提交包收官 | ① 委派零先验只读子智能体执行全栈代码核验，并逐条核对清零 **3 项 P1 + 4 项 P2 + 2 项 P3**：统一 `dates.js`/`extractor.js` 校园房号排错规则 `NON_DATE_DAY_FOLLOW_RE`；补齐单图 Vision `existingItems` 清洗与变更检测闭环；为 `/api/digest` 与 `/api/assistant/chat` 接入 `clientDate` 消除云端 UTC 跨日偏移；`ratelimit.js` 双维度记账（IP 扣 1 / 全局扣 `slices+1`）锁死多图账单上界；修复删最后群残留 `'default'` 墓碑、离线直连补齐 Step-1 防注入、拦截 IPv6 6to4/Teredo/TEST-NET SSRF、统一 MCP `extract_from_text` 返回 Schema、`sw.js` 升至 `v33`；新增回归测试至 **137/137 全通**；② 对照传智杯国赛官网（`id=10039`）与提交平台（UID `2108736`）更新全仓文档、补录第 10 条 Prompt 链、重建最新 PDF / 国内无裂图在线 MD / 源码 ZIP / Git Bundle 及提交速填与视频分镜清单 | 待录制上传 5–8 分钟 1080p 演示视频至 B 站，并于 12/27 15:00 前完成平台终交 | 本次终审收官提交 |
