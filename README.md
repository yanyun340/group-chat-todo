# 话里有事 · 群聊待办提取器

> 轻量全栈 · 零外部依赖 · 原生支持 PWA 独立桌面窗口安装

**「话里有事」是一个带原文证据校验的群聊任务追踪工具**：聚焦**两条核心主线**——① **带字段级确定性证据拆解的防幻觉提取**（本地规则预筛 + 三道防提示词注入 + `deepseek-flash` SSE 流式推理 + 逐字原文证据校验，同时收编 `Ctrl+V` 微信/QQ 截图识图与文件导入）；② **群聊任务状态演化与日程闭环**（延期/取消自动关联变更提醒卡 + 结构化状态变更时间线与已取消一键恢复 + 月历冲突预警与 `✦ 助手错峰` + 对话直发标准 `.ics` 与行动简报）。外围补充多群空间、3 群动态演示包、双轨语音可控 Action Agent、Document PiP 悬浮窗、纸白/牛皮纸/墨夜三主题、JSON-RPC 2.0 MCP Server 与 46 样本 11 场景消融评测。

- **在线体验**：<https://group-chat-todo.onrender.com>
  > 公网按浏览器自动隔离工作空间（互不串待办），支持 Chrome / Edge 地址栏一键安装为独立桌面应用（PWA）；内置每日单 IP 20 次免费 AI 体验额度（Render 配置），超限自动平滑降级本地规则，也可在「⚙ AI」填入自有 Key 或本地 Ollama 无限制使用。
- **零外部依赖轻量全栈**：前端原生 ES Modules 零构建 + 后端纯原生 Node.js（零 `npm install`），克隆仓库后 `npm start` **10 秒本地运行**；断网或未配 Key 时自动降级本地规则引擎离线可用。

![话里有事多群工作台、群聊变更提醒与三步流式界面](demo.png)

---

## 核心能力

| 维度 | 核心实现 |
|---|---|
| **证据化防幻觉提取** | **三步 SSE 流式 Agent 管线**（本地规则预筛 + 三道防提示词注入 + `deepseek-flash` 流式思考 + 逐字原文校验）+ **详情字段级确定性证据拆解**，无依据幻觉 100% 拦截 |
| **状态演化与日程闭环** | **群聊延期/改期/取消变更确认卡** + **结构化任务状态时间线（`history`）与已取消一键恢复** + **月历扎堆冲突预警 & `✦ 助手错峰`** + 标准 **`.ics` 导出**与 **Markdown 行动简报** |
| **多模态输入与零门槛体验** | **`Ctrl+V` 微信/QQ 截图 Vision 识图**（支持超长图无损分片、窗口连拍与 Canvas 零依赖「试例图」）+ **`.txt`/`.json` 拖入** + **3 群 9 条动态演示包** + `POST /api/ingest` Webhook |
| **多群工作台与桌面形态** | **多群空间 + 统计卡快捷筛选 + 关键词搜索 + 详情就地改标题保原文** + **Document PiP 今明待办悬浮窗** + **纸白 / 牛皮纸 / 墨夜三主题** + **PWA 独立桌面应用安装** |
| **可控 Agent 与 MCP 生态** | **双轨语音可控日程 Action Agent**（Web Speech + 硅基流动/OpenAI 云端 ASR；支持 `create`/`complete`/`reschedule`/`promote`/`export_ics` 确认卡片）+ **JSON-RPC 2.0 MCP Server**（stdio + HTTP `/api/mcp`，4 个工具） |
| **工程架构与量化评测** | `src/` **24 个**原生 ES Modules + `server/` **18 个**零依赖 Node.js 模块 + 事务化防脑裂持久化与公网多访客隔离；内置 **46 条 11 场景合成基准评测集**、**137 项 `node --test` 自动化测试**与全段 IPv6（含 6to4/Teredo）SSRF/DNS 防护 |

---

## 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="submission/images/v2-01-pipeline.png" alt="三步 SSE 流式提取与原文证据解析" />
      <br /><sub><b>三步 SSE 流式提取与解析面板</b>：规则预筛 → 思考流 → 逐字原文校验</sub>
    </td>
    <td width="50%" align="center">
      <img src="submission/images/v2-02-vision.png" alt="多模态群聊截图 Vision 识图" />
      <br /><sub><b>多模态截图 Vision 识图</b>：<code>Ctrl+V</code> 粘贴识图并自动回填原文</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="submission/images/v2-03-calendar.png" alt="墨夜主题月历扎堆冲突预警" />
      <br /><sub><b>墨夜主题 · 月历冲突预警</b>：单日 ≥3 条红框高亮与 <code>✦ 助手错峰</code></sub>
    </td>
    <td width="50%" align="center">
      <img src="submission/images/v2-10-action-agent.png" alt="可控语音日程 Action Agent 错峰改期卡片" />
      <br /><sub><b>可控日程 Action Agent</b>：生成可微调日期的错峰确认卡，确认后解除冲突</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="submission/images/v2-07-kraft.png" alt="牛皮纸主题、Canvas 试例图与快捷筛选" />
      <br /><sub><b>牛皮纸主题 · 试例图与多群筛选</b>：现场合成微信示例图、搜索与统计筛选</sub>
    </td>
    <td width="50%" align="center">
      <img src="submission/images/v2-04-digest.png" alt="Markdown 行动简报与 .ics 导出" />
      <br /><sub><b>Markdown 行动简报与 <code>.ics</code> 导出</b>：按紧急度/冲突分组，一键复制转发</sub>
    </td>
  </tr>
</table>

---

## 十分钟极速复现指南

**零构建、零 `npm install`、零外部数据库**。只需本机装有 Node.js `>=18`（推荐 Node 20/22），不配 API Key 也能完整跑完离线功能、46 样本基准评测与 137 项自动化测试。

### 环境要求

| 项 | 要求 |
|---|---|
| Node.js | `>= 18.0.0`（原生 `node --test` + 原生 `fetch` + ESM） |
| 第三方 npm 依赖 | **0 个**（无需 `npm install`） |
| 浏览器 | Chrome / Edge / Firefox 任一现代版本 |
| API Key | **可选**（无 Key 时自动运行本地规则引擎；配 `DEEPSEEK_API_KEY` 或前端自填 Key / Ollama 启用流式 AI 与截图识图） |

### 0:00 – 1:00｜拉取代码并跑自动化测试

```bash
git clone https://github.com/yanyun340/group-chat-todo.git
cd group-chat-todo
npm test
```

预期：`137/137` 项测试全部通过（覆盖提取规则、群聊历史时间分割条向过去锚定、校园房号与时刻区间排除、原文证据防幻觉/防时间戳误判与防注入闸门、结构化状态生命周期 `history` / `cancelled` 流转与字段级证据拆解、群聊延期/取消状态演化检测、可控语音日程 Action Agent 与直发 `.ics` 下载卡、云端 ASR 转写、SSE 流式 Agent、单/多图 Vision 多模态变更检测与双维度预算封顶、3 群动态演示包、46 样本 11 场景评测与 3 路消融、`.ics` 与跨日时区对齐行动简报、MCP 协议与隔离防误删、Document PiP 悬浮窗联动、PWA 24/24 模块离线壳契约、多群防脑裂合并同步、IPv6 全段含 6to4/Teredo SSRF/DNS 防护、反代 IP 防伪造与限流）。

也可一键运行离线基准评测 CLI：

```bash
npm run eval:benchmark
```

### 1:00 – 2:00｜启动轻量全栈服务

```bash
# （可选）如需启用服务端默认 AI，复制模板并填入 Key；跳过此步则以本地规则模式启动
cp .env.example .env

npm start
```

浏览器打开 <http://localhost:3000>（如需跳过首日开屏动画，可访问 `http://localhost:3000/?intro=0`）。

### 2:00 – 7:00｜核心功能验收路径（含 2 分钟极速体验动线）

1. **2 分钟极速多场景体验**：打开首页点击「**载入多群演示包**」（动态生成 3 群 9 条纯合成日程，自带过期、今明、待确认与 3 项扎堆冲突日）→ 直接点右侧「**提取待办**」触发 **群聊变更提醒卡**（延期改期 + 取消归档，核对原文一键应用）→ 点顶部统计卡「与你相关」或搜索框体验即时过滤，点任意条目在右侧「解析」就地微调标题（原文证据保持不变）。
2. **日历冲突 + 可控 Action Agent 错峰闭环**：切到「▦ 日历」查看同日 ≥3 条扎堆红框预警 → 点 **`✦ 助手错峰`** 自动拉起语音日程助手并生成可调日期的 `↻ 调整排期` 确认卡片 → 点「确认改期」后日历冲突自动解除；亦可切换「纸白 / 牛皮纸 / 墨夜」三主题、导出 `.ics`、生成 Markdown 行动简报或弹出「⧉ 悬浮窗」。
3. **多模态截图与文件导入**：点击输入台右下角「**试例图**」（浏览器 Canvas 现场合成微信群截图）或按 `Ctrl+V` 贴入截图、拖入 `.txt` / `.json`，体验 Vision 识图与识别原文自动回填。
4. **三步流式管线与降级**：配置 Key 后点「AI 提取」，实时观看 `01 规则预筛 → 02 流式推理（思考流） → 03 证据校验` 三步进度卡及右侧「AI 判定说明」。故意填错 Key 或断网时，自动平滑降级本地规则。
5. **46 样本 11 场景量化评测（可复现口径）**：在页面底部点「**46 样本基准评测**」或运行 `npm run eval:benchmark`。
   - **评测条件**：样本集 `eval/benchmark.json`（46 条纯合成标注样本，11 类场景含防提示词注入对抗与口语隐含语义）、模型 `deepseek-flash`、基准记录提示词版本 `AI_PROMPT_VERSION = '5'`（当前生产版已演进至 `'7'`，增强历史时间分割条锚定与思考长度约束）、全量模式（自有 Key 全量 46 条；服务端免费体验按方案 A 抽样控额）。
   - **真实实测结果**：**本地规则引擎**在 10 类显式通知上 `40/40 (100%)`、防注入 `100%`、平均耗时 `0.2 ms`，整体 **F1 = 93.0%（41/46，口语隐含类 1/6）**；**三步 AI 管线**攻克口语隐含语义与跨行指代盲区，实测 **Precision 100.0% / Recall 100.0% / F1 100.0% / 严格全对 45/46 / 截止命中 97.1% / 状态准确 100.0% / 防注入 100.0%**（唯一未全对的 1 条为口语时间边界歧义样本，评测明细展开可见，不隐藏失败案例）。

<p align="center">
  <img src="submission/images/v2-06-eval.png" alt="46 样本 11 场景规则 vs AI 管线实测对比" width="820" />
</p>

### 7:00 – 9:00｜Cursor / Claude Desktop 3 行接入 MCP Server

本项目内置标准 **JSON-RPC 2.0 MCP Server**，暴露 4 个工具：`extract_from_text`、`list_todos`、`update_todo`、`generate_digest`。

**方式 A：本地 stdio 接入（Cursor / Claude Desktop `mcpServers` 配置）**

```json
{
  "mcpServers": {
    "group-chat-todo": {
      "command": "node",
      "args": ["<你的项目绝对路径>/server/mcp.js"]
    }
  }
}
```

**方式 B：HTTP JSON-RPC 接入**

向 `POST http://localhost:3000/api/mcp`（或线上 `https://group-chat-todo.onrender.com/api/mcp`）发送标准 JSON-RPC 2.0 请求（如 `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`）。公网部署环境下，带 `X-Workspace-Id` 请求头将自动路由到独立访客空间；访问全局默认空间需携带 `Authorization: Bearer <INGEST_TOKEN>` 或 `X-Ingest-Token`。

---

## 环境变量与部署说明

完整模板见 [`.env.example`](.env.example)，**切勿将 `.env` 或真实 Key 提交至仓库**（可随时运行 `git grep -n "sk-"` 自检）。

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | 服务监听端口 |
| `DEEPSEEK_API_KEY` | 空 | 可选，服务端默认大模型 Key；留空则仅用本地规则或前端自填 Key |
| `AI_BASE_URL` | `https://api.deepseek.com/v1` | OpenAI 兼容接口地址（带 SSRF 安全校验） |
| `AI_MODEL` | `deepseek-flash` | 默认模型（DeepSeek-V4.1-Flash，原生支持文本 + Vision 多模态） |
| `TRUST_PROXY` | `0` | 部署在 Render / Zeabur / Nginx 反代后设为 `1`，以读取真实客户端 IP |
| `TRUST_PROXY_HOPS` | `1` | 反代跳数；开启 `TRUST_PROXY` 时从 `X-Forwarded-For` 尾部取真实来源 IP，防止伪造首段绕过限流 |
| `DAILY_IP_LIMIT` | `8` | 服务端体验 Key 单 IP 每日硬限流次数 |
| `DAILY_GLOBAL_LIMIT` | `100` | 服务端体验 Key 全局每日硬限流次数 |
| `MAX_TEXT_CHARS` | `6000` | 单次 AI 提取文本字符上限 |
| `MAX_IMAGE_BYTES` | `1572864` | 单次 Vision 截图体积上限（1.5 MB） |
| `EVAL_SERVER_SAMPLE_SIZE` | `6` | 使用服务端免费体验 Key 跑 AI 对比评测时的抽样条数（自有 Key 为全量 46 条） |
| `TRUST_PROXY_HEADER` | 空 | 可选，云端反代边缘单值 IP 头白名单（如 `cf-connecting-ip`），未配置时不信任伪造边缘头 |
| `ASR_API_KEY` | 空 | 可选，云端语音转写 Key（默认硅基流动 SenseVoiceSmall 免费额度），未配置自动回退浏览器语音 |
| `INGEST_TOKEN` | 空 | 全局默认空间公网访问口令（覆盖 `POST /api/ingest`、公网全局 `POST /api/mcp` 与公网全局 `/api/workspaces` 读写；支持 `Authorization: Bearer` / `X-Ingest-Token`，未设置时公网仅允许带 `X-Workspace-Id` 的独立访客空间，本机环回始终放行） |

> 仓库内置 [`render.yaml`](render.yaml) Blueprint 配置，在 Render 控制台选择 **New + → Blueprint** 关联仓库并填写 `DEEPSEEK_API_KEY` 与 `INGEST_TOKEN` 即可一键上线。

---

## 目录结构

```text
group-chat-todo/
├── index.html              # 页面骨架（多群栏 / 流式管线 / 日历 / 助手抽屉 / 评测弹窗）
├── styles.css              # Neo-brutalism 语义色层与纸白 / 牛皮纸 / 墨夜三主题
├── bg-shader.js            # 原生 WebGL 纸面晕染着色器（随三主题同步换色，支持上下文恢复）
├── src/                    # 前端原生 ES Modules（24 个模块，零构建）
│   ├── main.js             # 入口、跨模块状态协调与多群演示包装载
│   ├── rules/              # 规则/日期/变更检测/生命周期状态机与证据拆解(lifecycle.js)/演示包/唯一 Prompt 与证据校验/共享字段白名单
│   ├── store/              # 状态、localStorage 与服务端防脑裂 revision 合并同步
│   ├── ai/                 # SSE 流消费器与 AI 配置管理
│   └── ui/                 # 列表/筛选搜索/拖拽、详情证据拆解与时间线、日历错峰、变更提醒卡、悬浮窗、管线、多模态试例图、多群、日程助手、双轨语音控制器(voice.js)、评测
├── server/                 # 纯原生 Node.js 后端（18 个模块，零外部依赖）
│   ├── index.js            # 轻量装配入口（303 行）：工作区解析、安全头、路由分发与静态隔离
│   ├── http-utils.js       # HTTP 响应、代理 IP、鉴权、请求体读取、静态安全白名单与双写合并
│   ├── routes/             # 按领域拆分的 3 组路由（workspace.js / extract.js / tools.js）
│   ├── llm.js              # 统一上游模型网关、密钥隔离、IPv6 全段 SSRF/DNS 防护与超时控制
│   ├── agent.js            # 三步流式提取管线、防注入预筛与变更事件推送
│   ├── vision.js / asr.js  # 多模态截图/长图分片 Vision 识图与云端 ASR 语音转写
│   ├── ics.js / digest.js  # RFC 5545 .ics 日历生成（含 STATUS:CANCELLED）与 Markdown 行动简报
│   ├── assistant.js        # 自然语言流式日程助手编排与本地兜底回复
│   ├── assistant-actions.js# 纯本地上下文摘要、草案拆条、错峰与 .ics 动作规划引擎
│   ├── mcp.js              # JSON-RPC 2.0 MCP Server（stdio + HTTP 复用，接入 lifecycle 状态机）
│   ├── eval.js             # 46 样本 11 场景评测与 3 路消融引擎
│   ├── storage.js          # data/store.json 串行事务锁与单次损坏备份
│   ├── ratelimit.js        # 单 IP + 全局每日硬熔断限流器
│   └── env.js              # 零依赖 .env 解析与配置加载
├── scripts/run-eval.mjs    # 离线 46 样本基准与 3 路消融评测 CLI
├── manifest.json / sw.js   # 零依赖 PWA 独立桌面窗口配置与静态壳 Service Worker（v33，覆盖 24/24 模块）
├── icons/                  # 品牌应用图标（SVG / 192px / 512px）
├── eval/benchmark.json     # 46 条 100% 纯合成校园群聊标注评测集（11 大场景，含防注入与口语隐含语义）
├── tests/                  # 137 项原生 node --test 自动化测试（16 个测试文件）
├── docs/
│   ├── V2-PLAN.md          # 架构演进活文档、接口契约与迭代日志
│   └── prompt-log/         # AI 协作完整 Prompt 链（共 10 条）
├── render.yaml             # Render 一键部署配置
├── sample-chat.txt         # 合成群聊验收样本
├── PRD.md                  # 需求边界与验收标准
└── AGENTS.md / CLAUDE.md   # AI 协作者工程护栏
```

---

## AI 协作演进记录（Prompt 链）

完整记录见 [`docs/prompt-log/`](docs/prompt-log/README.md)，包含 **10 条**可复现的完整 Prompt 链，记录如何通过「反例驱动、契约先行与冷启动独立审计」控制 AI 产出质量：

- **视觉与规则打磨**：`01-界面重设计`、`02-删除动效消失`、`03-缩放背景变黑`、`04-长通知拆条`
- **全栈架构与可信管线**：`05-单体拆解与零依赖全栈化`、`06-三步流式思考与逐字防幻觉`
- **安全审计、日程闭环与赛前终审**：`07-全栈安全与并发同步深度审计`、`08-全栈深度Bug清零与三主题对比度治理`、`09-群聊状态演化与可控语音ActionAgent`、`10-状态时间线重构与赛前冷启动全栈终审`

---

## 合规与隐私边界声明

- **绝不触碰微信/QQ 本地数据库**：不做逆向、解密或客户端注入；输入严格限定为用户主动复制粘贴、截图粘贴（`Ctrl+V`）、拖入聊天导出文件或主动推送的合规 Webhook。
- **100% 合成数据**：仓库内置样本（`sample-chat.txt`、`eval/benchmark.json`、`src/rules/demo-pack.js`）及演示截图全部为虚构合成数据，不含任何真实姓名、手机号或学号。
- **密钥零泄露**：不硬编码 API Key；用户前端自填 Key 仅保存在本机浏览器 `localStorage` 且与服务端 Key 严格隔离（传入自定义配置或本地 Ollama 时绝不回落借用服务端 Key）。
- **已知设计取舍与限制**：
  - `POST /api/ingest` 定位为服务端持有人推送至全局默认空间的 Webhook（强制 `INGEST_TOKEN` 或本机环回校验），不面向匿名公网访客隔离空间开放。
  - 免费体验额度限流为进程内存态（单实例演示场景适用，重启后计数清零）。
  - 自定义模型接口已做全段 IPv4/IPv6（含 RFC 8215 NAT64 / RFC 3056 6to4 / Teredo / `fec0::/10` / TEST-NET / URL 走私）与 `dns.lookup` 预校验并禁止跟随 3xx 重定向（极短 TTL 的并发 DNS 重绑定需配合网关层代理完全根治）。
  - 零账号体系下，前端自定义 API Key 按浏览器常规模式明文保存在本机 `localStorage`，渲染层已对所有动态文本执行 HTML 转义防护。
