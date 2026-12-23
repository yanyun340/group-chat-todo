import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createAppServer } from '../server/index.js';
import { createRateLimiter } from '../server/ratelimit.js';

test('限流器按单 IP 与全局上限硬熔断', () => {
  const limiter = createRateLimiter({ dailyIpLimit: 2, dailyGlobalLimit: 3 });
  assert.equal(limiter.consume('1.1.1.1').allowed, true);
  assert.equal(limiter.consume('1.1.1.1').allowed, true);
  const blockedIp = limiter.consume('1.1.1.1');
  assert.equal(blockedIp.allowed, false);
  assert.equal(blockedIp.status, 429);

  assert.equal(limiter.consume('2.2.2.2').allowed, true);
  const blockedGlobal = limiter.consume('3.3.3.3');
  assert.equal(blockedGlobal.allowed, false);
  assert.equal(blockedGlobal.status, 429);
});

test('Node.js 轻量后端 API：/api/health、/api/workspaces 持久化与静态安全隔离', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-test-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({
    dataFile,
    config: { deepseekApiKey: '', aiModel: 'deepseek-flash', dailyIpLimit: 8, dailyGlobalLimit: 100 }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. /api/health（GET 与监控探活 HEAD 均返回 200）
    const hHead = await fetch(`${base}/api/health`, { method: 'HEAD' });
    assert.equal(hHead.status, 200);
    assert.equal(await hHead.text(), '');
    const hRes = await fetch(`${base}/api/health`);
    assert.equal(hRes.status, 200);
    const health = await hRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.defaultModel, 'deepseek-flash');
    assert.equal(health.quota.ipLimit, 8);

    // 2. GET /api/workspaces 默认空库
    const g1 = await (await fetch(`${base}/api/workspaces`)).json();
    assert.equal(g1.groups.length, 1);
    assert.equal(g1.groups[0].id, 'default');

    // 3. PUT /api/workspaces 写入多群并重启读取验证
    const payload = {
      activeGroupId: 'club',
      groups: [
        { id: 'default', name: '默认群聊', tag: '班级群', rawChat: '班长 09:15 交作业' },
        { id: 'club', name: '社团干事群', tag: '社团群', rawChat: '社长 20:00 周五前报活动预算' }
      ],
      items: [
        { id: 'it1', text: '周五前报活动预算', groupId: 'club', state: 'todo', done: false }
      ],
      importedAt: Date.now()
    };
    const putRes = await fetch(`${base}/api/workspaces`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(putRes.status, 200);

    const g2 = await (await fetch(`${base}/api/workspaces`)).json();
    assert.equal(g2.groups.length, 2);
    assert.equal(g2.activeGroupId, 'club');
    assert.equal(g2.items.length, 1);
    assert.equal(g2.items[0].groupId, 'club');

    // 4. 静态资源正常返回且 MIME 正确
    const jsRes = await fetch(`${base}/src/main.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /application\/javascript/);

    // 5. 敏感文件/目录必须拦截（403）
    for (const forbidden of ['/.env', '/server/index.js', '/package.json', '/data/store.json']) {
      const r = await fetch(`${base}${forbidden}`);
      assert.equal(r.status, 403, `敏感路径未被拦截: ${forbidden}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('M4 路由：/api/export/ics、/api/digest 与 /api/ingest（含 INGEST_TOKEN 鉴权与去重）', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-m4-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({
    dataFile,
    config: {
      deepseekApiKey: '',
      aiModel: 'deepseek-flash',
      ingestToken: 'secret-demo-token'
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. /api/ingest 缺少或错误 Token 必须 401
    const unauth = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '班长 09:00 明天下午5点前交高数作业' })
    });
    assert.equal(unauth.status, 401);

    // 2. /api/ingest 携带正确 Bearer Token 入库
    const okIngest = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-demo-token'
      },
      body: JSON.stringify({
        text: '班长 09:00 2026-12-10前交高数作业\n学委 09:05 2026-12-10前交物理实验报告\n体委 09:10 2026-12-10前报名冬季运动会',
        groupId: 'default'
      })
    });
    assert.equal(okIngest.status, 200);
    const ingestData = await okIngest.json();
    assert.equal(ingestData.ok, true);
    assert.equal(ingestData.added, 3);
    assert.equal(ingestData.total, 3);

    // 重复推送同一批消息应自动去重跳过
    const dupIngest = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-demo-token'
      },
      body: JSON.stringify({
        text: '班长 09:00 2026-12-10前交高数作业',
        groupId: 'default'
      })
    });
    const dupData = await dupIngest.json();
    assert.equal(dupData.added, 0);
    assert.equal(dupData.skipped, 1);

    // 3. /api/export/ics 返回合法 text/calendar
    const icsRes = await fetch(`${base}/api/export/ics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId: 'default' })
    });
    assert.equal(icsRes.status, 200);
    assert.match(icsRes.headers.get('content-type') || '', /text\/calendar/);
    const icsText = await icsRes.text();
    assert.ok(icsText.includes('BEGIN:VCALENDAR\r\n'));
    assert.ok(icsText.includes('DTSTART;VALUE=DATE:20261210\r\n'));
    assert.ok(icsText.includes('DTEND;VALUE=DATE:20261211\r\n'));

    // 4. /api/digest 返回行动简报与同日扎堆冲突统计
    const digRes = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'week', groupId: 'default', now: '2026-12-06T08:00:00Z' })
    });
    assert.equal(digRes.status, 200);
    const dig = await digRes.json();
    assert.equal(dig.ok, true);
    assert.equal(dig.stats.total, 3);
    assert.equal(dig.stats.conflicts, 1);
    assert.ok(dig.markdown.includes('同日扎堆冲突提醒'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('M5 路由集成：/api/eval/run、/api/assistant/chat (SSE) 与 /api/mcp (JSON-RPC 2.0)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-m5-api-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({
    dataFile,
    config: { deepseekApiKey: '' }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. POST /api/eval/run (rule 模式)
    const evalRes = await fetch(`${base}/api/eval/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'rule' })
    });
    assert.equal(evalRes.status, 200);
    const evalJson = await evalRes.json();
    assert.equal(evalJson.ok, true);
    assert.equal(evalJson.data.totalCases, 46);
    assert.ok(evalJson.data.ruleMetrics.f1 >= 0.7);

    // 2. POST /api/mcp (initialize + extract_from_text + generate_digest 联调 M4)
    const initRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    });
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json();
    assert.equal(initJson.result.serverInfo.name, 'group-chat-todo-mcp');

    const extRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'extract_from_text',
          arguments: { text: '班长 09:15 明天下午5点前交高数作业，别忘' }
        }
      })
    });
    const extJson = await extRes.json();
    assert.equal(extJson.result.structuredContent.addedCount, 1);

    const digRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'generate_digest', arguments: { scope: 'all' } }
      })
    });
    const digJson = await digRes.json();
    assert.ok(digJson.result.structuredContent.markdown.includes('高数作业'));

    // 3. POST /api/assistant/chat (SSE 流式回答 + 本地规则兜底)
    const chatRes = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '今天最紧急的是什么？', groupId: 'all' })
    });
    assert.equal(chatRes.status, 200);
    assert.match(chatRes.headers.get('content-type') || '', /text\/event-stream/);
    const sseText = await chatRes.text();
    assert.ok(sseText.includes('event: delta'));
    assert.ok(sseText.includes('event: refs'));
    assert.ok(sseText.includes('event: done'));
    assert.ok(sseText.includes('高数作业'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('公网多访客隔离：不同 X-Workspace-Id 互不可见且拦截非法路径 ID', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-ws-iso-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({ dataFile, config: { deepseekApiKey: '' } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 访客 A 写入一条私有待办
    const putA = await fetch(`${base}/api/workspaces`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_visitor_alpha_001' },
      body: JSON.stringify({
        groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: 'A 的群聊' }],
        activeGroupId: 'default',
        items: [{ id: 'a1', groupId: 'default', text: '访客 A 专属待办', state: 'todo', done: false }]
      })
    });
    assert.equal(putA.status, 200);

    // 访客 B 读取应为空，不串到 A 的待办
    const getB = await fetch(`${base}/api/workspaces`, {
      headers: { 'X-Workspace-Id': 'ws_visitor_beta_002' }
    });
    assert.equal(getB.status, 200);
    const dataB = await getB.json();
    assert.equal(dataB.items.length, 0);

    // 访客 A 自己读取可完整恢复
    const getA = await fetch(`${base}/api/workspaces`, {
      headers: { 'X-Workspace-Id': 'ws_visitor_alpha_001' }
    });
    const dataA = await getA.json();
    assert.equal(dataA.items.length, 1);
    assert.equal(dataA.items[0].text, '访客 A 专属待办');

    // 默认空间（本地 / MCP / Webhook）不受访客 A 污染
    const getDef = await fetch(`${base}/api/workspaces`);
    const dataDef = await getDef.json();
    assert.equal(dataDef.items.length, 0);

    // 非法路径穿越 ID 返回 400
    const badRes = await fetch(`${base}/api/workspaces`, {
      headers: { 'X-Workspace-Id': '../etc/passwd' }
    });
    assert.equal(badRes.status, 400);

    // /api/digest 不带 items 时按 X-Workspace-Id 隔离读取
    const digA = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_visitor_alpha_001' },
      body: JSON.stringify({ scope: 'all' })
    });
    const digAJson = await digA.json();
    assert.ok(digAJson.markdown.includes('访客 A 专属待办'));

    const digB = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_visitor_beta_002' },
      body: JSON.stringify({ scope: 'all' })
    });
    const digBJson = await digB.json();
    assert.ok(!digBJson.markdown.includes('访客 A 专属待办'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('公网多访客磁盘上限防护：GET 不建文件且 PUT 超限时淘汰最旧访客文件', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-ws-cap-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({ dataFile, maxWorkspaces: 2, config: { deepseekApiKey: '' } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // GET 不存在的访客 ID 不应创建磁盘文件
    const g = await fetch(`${base}/api/workspaces`, {
      headers: { 'X-Workspace-Id': 'ws_ghost_visitor_001' }
    });
    assert.equal(g.status, 200);
    const wsDir = path.join(tmpDir, 'workspaces');
    const dirExists = await fs.access(wsDir).then(() => true, () => false);
    assert.equal(dirExists, false);

    // 连续写入 3 个不同访客空间，磁盘上限 maxWorkspaces=2，最旧的应被淘汰
    for (const id of ['ws_cap_user_0001', 'ws_cap_user_0002', 'ws_cap_user_0003']) {
      const r = await fetch(`${base}/api/workspaces`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': id },
        body: JSON.stringify({
          groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '' }],
          activeGroupId: 'default',
          items: [{ id: `item_${id}`, groupId: 'default', text: `待办 ${id}`, state: 'todo', done: false }]
        })
      });
      assert.equal(r.status, 200);
      await new Promise((res) => setTimeout(res, 20));
    }
    const files = (await fs.readdir(wsDir)).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 2);
    assert.ok(!files.includes('ws_cap_user_0001.json'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('公网安全加固：/api/mcp 鉴权、X-Workspace-Id 隔离与 text 长度限制', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-mcp-sec-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({
    dataFile,
    config: { deepseekApiKey: '', trustProxy: true, maxTextChars: 60 }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. 公网 IP 不带 X-Workspace-Id 访问全局默认空间 -> 403
    const blocked = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.7'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_todos', arguments: {} }
      })
    });
    assert.equal(blocked.status, 403);

    // 2. 公网访客带 X-Workspace-Id 只读 list_todos -> 允许且不建磁盘文件
    const roRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.7',
        'X-Workspace-Id': 'ws_mcp_readonly_01'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_todos', arguments: {} }
      })
    });
    assert.equal(roRes.status, 200);
    const roJson = await roRes.json();
    assert.equal(roJson.result.structuredContent.total, 0);
    const wsDir = path.join(tmpDir, 'workspaces');
    assert.equal(await fs.access(wsDir).then(() => true, () => false), false);

    // 3. 公网访客带 X-Workspace-Id 写入待办，不污染默认空间和其他访客
    const wrRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.7',
        'X-Workspace-Id': 'ws_mcp_writer_001'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'extract_from_text', arguments: { text: '班长：明天前提交实验报告' } }
      })
    });
    assert.equal(wrRes.status, 200);
    const wrJson = await wrRes.json();
    assert.ok(wrJson.result.structuredContent.addedCount >= 1);

    // 默认空间依然为空（本机 loopback 查询）
    const defRes = await fetch(`${base}/api/workspaces`);
    const defJson = await defRes.json();
    assert.equal(defJson.items.length, 0);

    // 4. 超长文本触发 -32602 长度限制
    const longRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.7',
        'X-Workspace-Id': 'ws_mcp_writer_001'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'extract_from_text', arguments: { text: '交作业'.repeat(40) } }
      })
    });
    const longJson = await longRes.json();
    assert.equal(longJson.error.code, -32602);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('反代 IP 防伪造与并发工作区上限保护', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-xff-cap-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({
    dataFile,
    maxWorkspaces: 2,
    config: {
      deepseekApiKey: 'test-key-for-quota',
      trustProxy: true,
      trustProxyHops: 1,
      dailyIpLimit: 1,
      dailyGlobalLimit: 10
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{"items":[]}' } }] })
    })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 两次请求伪造不同 XFF 首段，但尾部真实 IP 相同（203.0.113.9）-> 第二次应命中同一 IP 额度耗尽
    const r1 = await fetch(`${base}/api/extract/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.1, 203.0.113.9' },
      body: JSON.stringify({ text: '班长：明天提交实验报告' })
    });
    assert.equal(r1.status, 200);
    await r1.text();

    const h2 = await fetch(`${base}/api/health`, {
      headers: { 'X-Forwarded-For': '10.0.0.99, 203.0.113.9' }
    });
    const h2Json = await h2.json();
    assert.equal(h2Json.quota.ipRemaining, 0);

    // 4 个不同工作区并发 PUT，写完后磁盘数量仍严格 <= maxWorkspaces(2)
    await Promise.all(
      ['ws_conc_alpha_01', 'ws_conc_beta_002', 'ws_conc_gamma_03', 'ws_conc_delta_04'].map((id) =>
        fetch(`${base}/api/workspaces`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': id },
          body: JSON.stringify({
            groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '' }],
            activeGroupId: 'default',
            items: [{ id: `it_${id}`, groupId: 'default', text: `并发待办 ${id}`, state: 'todo', done: false }]
          })
        })
      )
    );
    const wsDir = path.join(tmpDir, 'workspaces');
    const files = (await fs.readdir(wsDir)).filter((f) => f.endsWith('.json'));
    assert.ok(files.length <= 2, `期望 <= 2，实际 ${files.length}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('PWA 契约校验：manifest 图标规范且 sw.js 预缓存覆盖全部 src 模块并均可访问', async () => {
  const rootDir = path.resolve(process.cwd());
  const manifest = JSON.parse(await fs.readFile(path.join(rootDir, 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
  for (const icon of manifest.icons) {
    assert.notEqual(icon.purpose, 'any maskable', '不应混用 any maskable');
    const rel = String(icon.src || '').replace(/^\/+/, '');
    await fs.access(path.join(rootDir, rel));
  }

  const swSrc = await fs.readFile(path.join(rootDir, 'sw.js'), 'utf8');
  const m = swSrc.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(m, 'sw.js 应定义 SHELL_ASSETS');
  const assets = Array.from(m[1].matchAll(/'([^']+)'/g)).map((x) => x[1]);

  // 递归列出 src/ 下全部 .js 模块，确认零遗漏
  async function walkJs(dir) {
    const out = [];
    for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...await walkJs(full));
      else if (ent.name.endsWith('.js')) {
        out.push('/' + path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
    return out;
  }
  const srcModules = await walkJs(path.join(rootDir, 'src'));
  for (const mod of srcModules) {
    assert.ok(assets.includes(mod), `sw.js 预缓存遗漏模块: ${mod}`);
  }
  assert.ok(swSrc.includes('ignoreSearch: true'), 'sw.js 离线导航回退需支持 ignoreSearch');

  // 通过静态服务校验每个预缓存资源均返回 200
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-pwa-'));
  const { server } = createAppServer({ dataFile: path.join(tmpDir, 'store.json'), config: { deepseekApiKey: '' } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const asset of assets) {
      const r = await fetch(`${base}${asset}`);
      assert.equal(r.status, 200, `预缓存路径应返回 200: ${asset}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('公网全局默认空间读写鉴权闭环：拦截匿名全局读写，放行本机与独立访客空间', async () => {
  // 场景 A：公网未配 INGEST_TOKEN -> 全局空间 GET/PUT 与无内联数据的 digest/ics 一律 403，访客空间与内联请求放行
  const tmpDirA = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-global-auth-a-'));
  const { server: srvA } = createAppServer({
    dataFile: path.join(tmpDirA, 'store.json'),
    config: { deepseekApiKey: '', trustProxy: true, ingestToken: '' }
  });
  await new Promise((resolve) => srvA.listen(0, '127.0.0.1', resolve));
  const baseA = `http://127.0.0.1:${srvA.address().port}`;
  try {
    const pubHeaders = { 'X-Forwarded-For': '198.51.100.12' };
    assert.equal((await fetch(`${baseA}/api/workspaces`, { headers: pubHeaders })).status, 403);
    assert.equal((await fetch(`${baseA}/api/workspaces`, {
      method: 'PUT',
      headers: { ...pubHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ groups: [], items: [] })
    })).status, 403);
    assert.equal((await fetch(`${baseA}/api/digest`, {
      method: 'POST',
      headers: { ...pubHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'week' })
    })).status, 403);
    assert.equal((await fetch(`${baseA}/api/export/ics`, {
      method: 'POST',
      headers: { ...pubHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId: 'all' })
    })).status, 403);

    // 公网访客带 X-Workspace-Id 读写独立空间正常放行
    const guestHeaders = { ...pubHeaders, 'X-Workspace-Id': 'ws_public_guest_01', 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseA}/api/workspaces`, {
      method: 'PUT',
      headers: guestHeaders,
      body: JSON.stringify({
        groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '' }],
        items: [{ id: 'g1', text: '访客独立待办', groupId: 'default' }]
      })
    })).status, 200);
    assert.equal((await fetch(`${baseA}/api/workspaces`, { headers: guestHeaders })).status, 200);

    // 公网无状态内联请求（不读全局存储）正常放行
    assert.equal((await fetch(`${baseA}/api/digest`, {
      method: 'POST',
      headers: { ...pubHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', items: [], groups: [] })
    })).status, 200);
  } finally {
    await new Promise((resolve) => srvA.close(resolve));
    await fs.rm(tmpDirA, { recursive: true, force: true });
  }

  // 场景 B：配置 INGEST_TOKEN -> 本机 loopback 仍放行（不破坏本地前端），公网全局空间必须校验 Token
  const tmpDirB = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-global-auth-b-'));
  const { server: srvB } = createAppServer({
    dataFile: path.join(tmpDirB, 'store.json'),
    config: { deepseekApiKey: '', trustProxy: true, ingestToken: 'secret-token-2026' }
  });
  await new Promise((resolve) => srvB.listen(0, '127.0.0.1', resolve));
  const baseB = `http://127.0.0.1:${srvB.address().port}`;
  try {
    // 本机 loopback（无 XFF、无 Token、无 X-Workspace-Id）可正常读写
    assert.equal((await fetch(`${baseB}/api/workspaces`)).status, 200);
    assert.equal((await fetch(`${baseB}/api/workspaces`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '' }],
        items: [{ id: 'loc1', text: '本机保存待办', groupId: 'default' }]
      })
    })).status, 200);

    // 公网缺 Token -> 401
    const pubNoTok = { 'X-Forwarded-For': '198.51.100.22', 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseB}/api/workspaces`, { headers: pubNoTok })).status, 401);
    assert.equal((await fetch(`${baseB}/api/workspaces`, {
      method: 'PUT',
      headers: pubNoTok,
      body: JSON.stringify({ groups: [], items: [] })
    })).status, 401);

    // 公网带正确 Bearer Token -> 200
    const pubWithTok = { ...pubNoTok, Authorization: 'Bearer secret-token-2026' };
    const authedGet = await fetch(`${baseB}/api/workspaces`, { headers: pubWithTok });
    assert.equal(authedGet.status, 200);
    const authedData = await authedGet.json();
    assert.equal(authedData.items[0].text, '本机保存待办');
  } finally {
    await new Promise((resolve) => srvB.close(resolve));
    await fs.rm(tmpDirB, { recursive: true, force: true });
  }
});

test('P1-3 终审回归：/api/digest 与 /api/assistant/chat 采纳 ±1 天合法 clientDate 且忽略非法日期篡改', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlgs-client-date-'));
  const { server } = createAppServer({
    dataFile: path.join(tmpDir, 'store.json'),
    config: { deepseekApiKey: '' }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const tomorrowDate = new Date(Date.now() + 86400_000);
    const tomorrowStr = `${tomorrowDate.getFullYear()}-${String(tomorrowDate.getMonth() + 1).padStart(2, '0')}-${String(tomorrowDate.getDate()).padStart(2, '0')}`;
    const dayAfter = new Date(Date.now() + 2 * 86400_000);
    const dayAfterStr = `${dayAfter.getFullYear()}-${String(dayAfter.getMonth() + 1).padStart(2, '0')}-${String(dayAfter.getDate()).padStart(2, '0')}`;

    // 1. /api/digest 采纳合法 +1 天 clientDate，使 tomorrowStr 的任务归为今日到期
    const dRes = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'today',
        clientDate: tomorrowStr,
        items: [{ id: 't1', text: '提交实验报告', dueDate: tomorrowStr, state: 'todo', done: false, groupId: 'default' }],
        groups: [{ id: 'default', name: '默认群聊' }]
      })
    });
    assert.equal(dRes.status, 200);
    const dJson = await dRes.json();
    assert.equal(dJson.stats.today, 1, '采纳 clientDate 后次日条目应被计为今日到期');

    // 2. /api/assistant/chat 采纳合法 +1 天 clientDate，「明天交实验报告」应落到 dayAfterStr
    const aRes = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '明天下午3点交实验报告，帮我记一下',
        clientDate: tomorrowStr,
        items: [],
        groups: [{ id: 'default', name: '默认群聊' }]
      })
    });
    assert.equal(aRes.status, 200);
    const sseText = await aRes.text();
    assert.ok(sseText.includes(dayAfterStr), `助手应基于 clientDate(${tomorrowStr}) 将「明天」解析为 ${dayAfterStr}`);

    // 3. 超范围篡改 clientDate（如 2020-01-01）应被忽略，不破坏服务端当前日
    const badRes = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'today',
        clientDate: '2020-01-01',
        items: [{ id: 't2', text: '旧年任务', dueDate: '2020-01-01', state: 'todo', done: false, groupId: 'default' }],
        groups: [{ id: 'default', name: '默认群聊' }]
      })
    });
    const badJson = await badRes.json();
    assert.equal(badJson.stats.today, 0, '超 ±1 天范围的 clientDate 应被忽略');

    // 4. 非法 now (false / "invalid-date") 不得退化到 1970-01-01 且应优雅回退到合法 clientDate
    const falseNowRes = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'today',
        now: false,
        clientDate: tomorrowStr,
        items: [{ id: 't3', text: '核对实验数据', dueDate: tomorrowStr, state: 'todo', done: false, groupId: 'default' }],
        groups: [{ id: 'default', name: '默认群聊' }]
      })
    });
    const falseNowJson = await falseNowRes.json();
    assert.equal(falseNowJson.stats.today, 1);
    assert.equal(falseNowJson.markdown.includes('1970-01-01'), false);

    const invalidNowRes = await fetch(`${base}/api/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'today',
        now: 'invalid-date',
        clientDate: tomorrowStr,
        items: [{ id: 't4', text: '核对实验报告', dueDate: tomorrowStr, state: 'todo', done: false, groupId: 'default' }],
        groups: [{ id: 'default', name: '默认群聊' }]
      })
    });
    const invalidNowJson = await invalidNowRes.json();
    assert.equal(invalidNowJson.stats.today, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
