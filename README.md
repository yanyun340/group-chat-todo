# 话里有事 · 群聊待办提取器

> 轻量全栈 · 零外部依赖 · 原生支持 PWA 独立桌面窗口安装

**把群聊文字、微信/QQ 截图或聊天记录导出文件放进来**，系统通过「**本地规则预筛 + `deepseek-flash` SSE 流式思考推理 + 逐字原文证据防幻觉校验**」自动抽出待办与截止时间，并提供**多群空间管理、月历扎堆冲突预警、RFC 5545 `.ics` 日历导出、行动简报、自然语言流式日程助手、轻量 MCP 接口与 36 样本基准评测**。

- **在线体验**：<https://group-chat-todo.onrender.com>
  > 公网按浏览器自动隔离工作空间（互不串待办），支持 Chrome / Edge 地址栏一键安装为独立桌面应用（PWA）；内置每日单 IP 8 次免费 AI 体验额度，超限自动平滑降级本地规则，也可在「⚙ AI」填入自有 Key 或本地 Ollama 无限制使用。
- **零外部依赖轻量全栈**：前端原生 ES Modules 零构建 + 后端纯原生 Node.js（零 `npm install`），克隆仓库后 `npm start` **10 秒本地运行**；断网或未配 Key 时自动降级本地规则引擎离线可用。

![话里有事 v2.0 编辑部工作台与三步流式推理界面](demo.png)

---

## v1.0 → v2.0 演进一览

| 维度 | v1.0（纯前端单页） | v2.0（轻量全栈 · 零外部依赖） |
|---|---|---|
| **架构与工程化** | 单文件 `app.js`（3,469 行）+ `localStorage` | `src/` 19 个原生 ES Modules + `server/` 12 个零依赖 Node.js 模块 + `data/store.json` 事务化持久化 + 公网多访客隔离 + **54 项 `node --test` 自动化测试** |
| **提取与意图控制** | 规则引擎 + 一次性阻塞式可选 AI | **三步 SSE 流式 Agent 管线**（规则预筛 → `deepseek-flash` 实时思考流 → 逐字原文证据确定性校验，100% 拦截捏造幻觉），断网/超限自动降级本地规则 |
| **输入形态** | 仅纯文本粘贴 | 新增 **`Ctrl+V` 微信/QQ 截图 Vision 多模态识图**（Canvas 压缩 + 识别原文自动回填核对）+ **`.txt` / `.json` 拖入解析** + `POST /api/ingest` Webhook |
| **多群与日程闭环** | 单清单 + 基础月历 | **多群空间切换**（全部群/自定义群）+ **同日 ≥3 条扎堆冲突高亮预警** + **RFC 5545 `.ics` 导出** + **Markdown 行动简报** + **Document PiP 今明待办置顶悬浮窗** |
| **智能交互与生态** | 无 | **流式自然语言日程助手**（带可点击原文引用芯片）+ **JSON-RPC 2.0 MCP Server**（stdio + HTTP `/api/mcp`，4 个工具） |
| **量化评测** | 人工抽查 | **内置 36 条纯合成标注基准集**（9 大场景）与可视化「规则 vs AI 评测面板」，量化 Precision / Recall / F1 / 幻觉拦截率 |

---

## 十分钟极速复现指南

**零构建、零 `npm install`、零外部数据库**。只需本机装有 Node.js `>=18`（推荐 Node 20/22），不配 API Key 也能完整跑完离线功能与 54 项自动化测试。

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

预期：`54/54` 项测试全部通过（覆盖提取规则、原文证据防幻觉校验、SSE 流式 Agent、Vision 多模态校验、`.ics` 与行动简报、MCP 协议与隔离鉴权、Document PiP 悬浮窗联动、PWA 离线壳契约、多群并发存储、公网多访客与全局空间读写鉴权、条目白名单清洗、反代 IP 防伪造、安全 SSRF/密钥隔离与限流）。

### 1:00 – 2:00｜启动轻量全栈服务

```bash
# （可选）如需启用服务端默认 AI，复制模板并填入 Key；跳过此步则以本地规则模式启动
cp .env.example .env

npm start
```

浏览器打开 <http://localhost:3000>（如需跳过首日开屏动画，可访问 `http://localhost:3000/?intro=0`）。

### 2:00 – 7:00｜核心功能验收路径

1. **核心待办流程**：点击「填入示例并提取」（加载 `sample-chat.txt` 14 行合成群聊）→ 检查提取与右侧「解析」原文依据、高数作业重复合并、勾选完成与 Tab 筛选、刷新持久化保留、空输入/纯闲聊提示、追加提取、日历落点、手动排期、顶栏「备份」导出恢复。
2. **多群与流式管线（M1 & M2）**：点击顶部「＋ 新建群」切换空间；配置 Key 后点「AI 提取」，实时观看 `01 规则预筛 → 02 流式推理（思考流） → 03 证据校验` 三步进度卡及右侧「AI 判定说明」。故意填错 Key 或断网时，应自动平滑降级本地规则。
3. **多模态截图与文件导入（M3）**：在输入台按 `Ctrl+V` 粘贴群聊截图或点「截图/文件」上传图片 / `.txt` / `.json`，体验 Vision 识图与识别原文自动回填。
4. **日历闭环（M4）**：切到「▦ 日历」查看同日 ≥3 条扎堆红框预警 → 点「导出 `.ics`」下载标准日历文件 → 点「简报」生成并复制 Markdown 行动简报。
5. **日程助手与评测面板（M5）**：点顶栏「✦ 日程助手」体验流式问答与引用芯片定位；在「⚙ AI」设置弹窗底部或页面底部点「基准评测」运行 36 条合成样本评测（本地规则实测 **Precision 79.4% / Recall 93.1% / F1 85.7% / 100% 原文证据 / 0.1 ms**；配置 Key 后可运行「规则 vs AI 管线对比」）。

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
| `EVAL_SERVER_SAMPLE_SIZE` | `6` | 使用服务端免费体验 Key 跑 AI 对比评测时的抽样条数（自有 Key 为全量 36 条） |
| `INGEST_TOKEN` | 空 | 全局默认空间公网访问口令（覆盖 `POST /api/ingest`、公网全局 `POST /api/mcp` 与公网全局 `/api/workspaces` 读写；支持 `Authorization: Bearer` / `X-Ingest-Token`，未设置时公网仅允许带 `X-Workspace-Id` 的独立访客空间，本机环回始终放行） |

> 仓库内置 [`render.yaml`](render.yaml) Blueprint 配置，在 Render 控制台选择 **New + → Blueprint** 关联仓库并填写 `DEEPSEEK_API_KEY` 与 `INGEST_TOKEN` 即可一键上线。

---

## 目录结构

```text
group-chat-todo/
├── index.html              # 页面骨架（多群栏 / 流式管线 / 日历 / 助手抽屉 / 评测弹窗）
├── styles.css              # Neo-brutalism 语义色层与纸白 / 牛皮纸双主题
├── bg-shader.js            # 原生 WebGL 纸面晕染着色器（随主题同步换色）
├── src/                    # 前端原生 ES Modules（零构建）
│   ├── main.js             # 入口与跨模块状态协调
│   ├── rules/              # 本地规则引擎（extractor / date / prompts / sample）
│   ├── store/              # 状态、localStorage 与服务端 revision 版本合并同步
│   ├── ai/                 # SSE 流消费器与 AI 配置管理
│   └── ui/                 # 列表/拖拽、日历、悬浮窗(PiP)、管线、多模态导入、多群、简报、助手、评测
├── server/                 # 纯原生 Node.js 后端（零外部依赖）
│   ├── index.js            # HTTP 服务、静态安全隔离与全部 REST/SSE/MCP 路由
│   ├── llm.js              # 统一上游模型调用、密钥隔离、SSRF 防护与超时控制
│   ├── agent.js            # 三步流式提取管线与逐字原文证据校验
│   ├── vision.js           # 多模态截图校验与 Vision 流式识图
│   ├── ics.js / digest.js  # RFC 5545 .ics 日历生成与 Markdown 行动简报
│   ├── assistant.js        # 自然语言流式日程助手（含离线规则顾问降级）
│   ├── mcp.js              # JSON-RPC 2.0 MCP Server（stdio + HTTP 复用）
│   ├── eval.js             # 规则 vs AI 自动化评测引擎
│   ├── storage.js          # data/store.json 串行事务锁与并发版本合并
│   ├── ratelimit.js        # 单 IP + 全局每日硬熔断限流器
│   └── env.js              # 零依赖 .env 解析与配置加载
├── manifest.json / sw.js   # 零依赖 PWA 独立桌面窗口配置与静态壳 Service Worker
├── icons/                  # 品牌应用图标（SVG / 192px / 512px）
├── eval/benchmark.json     # 36 条 100% 纯合成校园群聊标注评测集（9 大场景）
├── tests/                  # 54 项原生 node --test 自动化测试（10 个测试文件）
├── docs/
│   ├── V2-PLAN.md          # v2.0 架构演进活文档、接口契约与迭代日志
│   └── prompt-log/         # AI 协作完整 Prompt 链（v1.0 4 条 + v2.0 3 条）
├── render.yaml             # Render 一键部署配置
├── sample-chat.txt         # 合成群聊验收样本
├── PRD.md                  # 需求边界与验收标准
└── AGENTS.md / CLAUDE.md   # AI 协作者工程护栏
```

---

## AI 协作演进记录（Prompt 链）

完整记录见 [`docs/prompt-log/`](docs/prompt-log/README.md)，包含 **7 条**可复现的完整 Prompt 链（v1.0 阶段 4 条 + v2.0 阶段 3 条），记录如何通过「反例驱动、契约先行与独立审计」控制 AI 产出质量：

- **v1.0 阶段**：`01-界面重设计`、`02-删除动效消失`、`03-缩放背景变黑`、`04-长通知拆条`
- **v2.0 阶段**：`05-单体拆解与零依赖全栈化`、`06-三步流式思考与逐字防幻觉`、`07-全栈安全与并发同步深度审计`

---

## 合规与隐私边界声明

- **绝不触碰微信/QQ 本地数据库**：不做逆向、解密或客户端注入；输入严格限定为用户主动复制粘贴、截图粘贴（`Ctrl+V`）、拖入聊天导出文件或主动推送的合规 Webhook。
- **100% 合成数据**：仓库内置样本（`sample-chat.txt`、`eval/benchmark.json`）及演示截图全部为虚构合成数据，不含任何真实姓名、手机号或学号。
- **密钥零泄露**：不硬编码 API Key；用户前端自填 Key 仅保存在本机浏览器 `localStorage` 且与服务端 Key 严格隔离（传入自定义配置或本地 Ollama 时绝不回落借用服务端 Key）。
- **已知设计取舍与限制**：
  - `POST /api/ingest` 定位为服务端持有人推送至全局默认空间的 Webhook（强制 `INGEST_TOKEN` 或本机环回校验），不面向匿名公网访客隔离空间开放。
  - 免费体验额度限流为进程内存态（单实例演示场景适用，重启后计数清零）。
  - 自定义模型接口已做协议/云元数据/私网 IP（含 IPv4-mapped IPv6）校验并禁止跟随 3xx 重定向，但未引入自建 DNS 解析器以防御 DNS 重绑定。
  - 零账号体系下，前端自定义 API Key 按浏览器常规模式明文保存在本机 `localStorage`，渲染层已对所有动态文本执行 HTML 转义防护。
