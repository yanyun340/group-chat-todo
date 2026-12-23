import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { validateBaseUrl, assertSafeRemoteHost, resolveLLMProvider } from '../server/llm.js';
import { createStorage, normalizeStore } from '../server/storage.js';
import { sanitizeItem } from '../src/rules/normalizer.js';
import { createAppServer } from '../server/index.js';
import { runExtractPipeline } from '../server/agent.js';
import { runAssistantStream } from '../server/assistant.js';
import { handleMcpRequest } from '../server/mcp.js';
import { scoreCase } from '../server/eval.js';
import { createAppState, createPersistence } from '../src/store/state.js';

test('P0-1 安全回归：customAI（如 Ollama 留空 Key）绝不泄露服务端 DEEPSEEK_API_KEY', async () => {
  const resolved = resolveLLMProvider(
    { provider: 'ollama', baseUrl: 'https://attacker.example/v1', model: 'qwen', key: '' },
    { deepseekApiKey: 'server-secret-value', aiBaseUrl: 'https://api.deepseek.com/v1', aiModel: 'deepseek-flash' },
    { allowLoopback: true }
  );
  assert.equal(resolved.ok, true);
  assert.equal(resolved.provider.key, '');
  assert.equal(resolved.provider.endpoint, 'https://attacker.example/v1/chat/completions');

  let capturedHeaders = null;
  await runAssistantStream({
    message: '今天先做什么？',
    items: [{ id: 't1', text: '提交高数作业', dueDate: '2026-12-06', state: 'todo', done: false }],
    groups: [{ id: 'default', name: '班级群' }],
    customAI: { provider: 'ollama', baseUrl: 'https://attacker.example/v1', model: 'qwen', key: '' },
    config: { deepseekApiKey: 'server-secret-value' },
    fetchImpl: async (_url, init) => {
      capturedHeaders = init.headers;
      return new Response(JSON.stringify({ choices: [{ message: { content: '先做 #1 高数作业' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });
  assert.ok(capturedHeaders);
  assert.equal(capturedHeaders.Authorization, undefined, '绝不能把服务端 Key 发给 customAI 地址');
});

test('P0-4 安全回归：validateBaseUrl 拦截云元数据、非法协议及远端私网 SSRF', () => {
  assert.equal(validateBaseUrl('http://169.254.169.254/latest/meta-data', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('file:///etc/passwd', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://0.0.0.0:3000/v1', { allowLoopback: true }).ok, false);

  // 本地模式允许 Ollama
  assert.equal(validateBaseUrl('http://localhost:11434/v1', { allowLoopback: true }).ok, true);
  assert.equal(validateBaseUrl('http://[::ffff:127.0.0.1]:11434/v1', { allowLoopback: true }).ok, true);
  // IPv4-mapped IPv6 云元数据与 0.0.0.0（WHATWG URL 会规范化为 ::ffff:xxxx:xxxx）必须拦截
  assert.equal(validateBaseUrl('http://[::ffff:169.254.169.254]/latest/meta-data', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://[::ffff:100.100.100.200]/v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://[::ffff:0.0.0.0]:3000/v1', { allowLoopback: true }).ok, false);
  // 云端远端访问拦截回环与内网（含 IPv4-mapped IPv6）
  assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[::ffff:127.0.0.1]:11434/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[::ffff:10.0.0.8]/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://10.0.0.8/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('https://api.deepseek.com/v1', { allowLoopback: false }).ok, true);
});

test('安全与数据契约回归：上游 3xx 重定向不自动跟随，且共享清洗强制字段白名单与长度裁剪', async () => {
  // 1. /api/ai/test 传 redirect: manual 并拦截 302 重定向
  let capturedInit = null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-redir-audit-'));
  const { server } = createAppServer({
    dataFile: path.join(dir, 'store.json'),
    config: { deepseekApiKey: '' },
    fetchImpl: async (_url, init) => {
      capturedInit = init;
      return new Response('', {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data' }
      });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/ai/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customAI: { provider: 'custom', baseUrl: 'https://proxy.example/v1', model: 'deepseek-flash', key: 'k' }
      })
    });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.match(json.error, /重定向/);
    assert.equal(capturedInit?.redirect, 'manual');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }

  // 2. 共享清洗器显式白名单：剥离未知字段并裁剪超长文本/数组，同时保留全部合法业务字段
  const dirtyItem = {
    id: 'it_1',
    text: 'A'.repeat(2500),
    deadline: '明天 18:00',
    source: '班长',
    relevant: true,
    type: 'invalid_type',
    state: 'confirm',
    done: true,
    doneAt: 1733600000000,
    groupId: 'nonexistent-group',
    reasons: Array.from({ length: 15 }, (_, i) => `理由${i}_${'x'.repeat(250)}`),
    conditions: Array.from({ length: 15 }, (_, i) => ({ when: `条件${i}`, then: `动作${i}`, extra: 'drop' })),
    evidence: '原文证据',
    reasoning: 'AI判定说明',
    aiExtracted: true,
    origin: 'ai-text',
    dueDate: '2026-12-20',
    manualDue: true,
    evilField: 'should-be-dropped',
    __proto_pollute__: { hacked: true }
  };
  const cleanedStore = normalizeStore({
    groups: [{ id: 'default', name: '默认群聊', tag: '班级群' }],
    items: [dirtyItem, { id: 'bad', text: '   ' }]
  });
  assert.equal(cleanedStore.items.length, 1);
  const it = cleanedStore.items[0];
  assert.equal(it.text.length, 2000);
  assert.equal(it.type, 'task');
  assert.equal(it.groupId, 'default');
  assert.equal(it.reasons.length, 10);
  assert.equal(it.reasons[0].length, 200);
  assert.equal(it.conditions.length, 10);
  assert.equal('extra' in it.conditions[0], false);
  assert.equal(it.doneAt, 1733600000000);
  assert.equal(it.dueDateSource, 'manual');
  assert.equal(it.manualDue, true);
  assert.equal(it.evidence, '原文证据');
  assert.equal(it.reasoning, 'AI判定说明');
  assert.equal('evilField' in it, false);
  assert.equal('__proto_pollute__' in it, false);
  assert.equal(sanitizeItem({ text: '' }), null);
});

test('P0-5 存储回归：写队列单次失败后自动恢复，且并发 update 串行不丢更新', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-store-audit-'));
  const dataFile = path.join(dir, 'store.json');
  const storage = createStorage(dataFile);

  try {
    await assert.rejects(
      () => storage.update(() => { throw new Error('模拟瞬时异常'); }),
      /模拟瞬时异常/
    );

    // 队列未毒化：后续并发写入全部成功且无丢更新
    await Promise.all([
      storage.update((s) => { s.items.push({ id: 'a1', text: '任务A', groupId: 'default' }); return s; }),
      storage.update((s) => { s.items.push({ id: 'a2', text: '任务B', groupId: 'default' }); return s; }),
      storage.update((s) => { s.items.push({ id: 'a3', text: '任务C', groupId: 'default' }); return s; })
    ]);

    const finalStore = await storage.read();
    assert.equal(finalStore.items.length, 3);
    assert.equal(finalStore.revision, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('P0-2 & P1-1 & P1-4 路由回归：MCP 限流、方案 A 评测抽样控额、双写版本合并与 /api/ai/test 代理', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-api-audit-'));
  const dataFile = path.join(dir, 'store.json');
  let upstreamCalls = 0;

  const { server } = createAppServer({
    dataFile,
    config: {
      deepseekApiKey: 'mock-server-key',
      aiBaseUrl: 'https://mock.upstream.test/v1',
      aiModel: 'deepseek-flash',
      dailyIpLimit: 3,
      dailyGlobalLimit: 10,
      evalServerSampleSize: 2
    },
    fetchImpl: async (url, init) => {
      upstreamCalls += 1;
      const body = JSON.parse(init.body || '{}');
      const isTest = String(body.messages?.[0]?.content || '').includes('连通性测试');
      if (isTest) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ items: [] }) } }]
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. /api/health 返回 limits 字段
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.limits.maxTextChars, 6000);
    assert.equal(health.limits.evalServerSampleSize, 2);

    // 2. /api/eval/run（方案 A）：服务端免费体验最多抽样 2 条，只消耗 2 次上游调用（绝非 36 次！）
    const evalRes = await fetch(`${base}/api/eval/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'both' })
    });
    assert.equal(evalRes.status, 200);
    const evalJson = await evalRes.json();
    assert.equal(evalJson.data.sampled, true);
    assert.equal(evalJson.data.sampledCount, 2);
    assert.equal(upstreamCalls, 2, '服务端免费体验评测不应超过抽样上限');

    // 3. /api/mcp 消耗第 3 次额度后，第 4 次触发限流自动降级本地规则（不再打上游）
    const callMcpExtract = (id, text) => fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'extract_from_text', arguments: { text } }
      })
    }).then((r) => r.json());

    await callMcpExtract(1, '班长 09:00 明天交高数作业');
    assert.equal(upstreamCalls, 3);
    const mcpLimited = await callMcpExtract(2, '学委 09:05 周五交实验报告');
    assert.equal(upstreamCalls, 3, 'MCP 超出限额后必须降级本地规则，不能继续消耗上游额度');
    assert.equal(mcpLimited.result.structuredContent.usedModel, 'local-rules');

    // 4. P1-1 双写合并：外部 /api/ingest 写入后，前端带旧 baseRevision PUT 不会抹除新条目
    const beforeIngest = await (await fetch(`${base}/api/workspaces`)).json();
    const oldRev = beforeIngest.revision;
    const oldSyncedAt = beforeIngest.updatedAt;

    const ingRes = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '辅导员 10:00 12月20日前提交社会实践总结' })
    });
    assert.equal(ingRes.status, 200);

    const putRes = await fetch(`${base}/api/workspaces`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...beforeIngest,
        baseRevision: oldRev,
        syncedAt: oldSyncedAt
      })
    });
    const putJson = await putRes.json();
    assert.equal(putJson.ok, true);
    assert.equal(putJson.mergedExternal, 1, '带旧 baseRevision 的全量 PUT 必须自动保留外部 Webhook 新增条目');
    assert.ok(putJson.data.items.some((it) => it.text.includes('社会实践总结')));

    // 5. P1-4 /api/ai/test 代理连通性测试且拦截 SSRF
    const testBad = await fetch(`${base}/api/ai/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customAI: { provider: 'custom', baseUrl: 'http://169.254.169.254/v1', model: 'm', key: 'k' }
      })
    });
    assert.equal(testBad.status, 400);

    const testOk = await fetch(`${base}/api/ai/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customAI: { provider: 'custom', baseUrl: 'https://custom.ok.test/v1', model: 'deepseek-flash', key: 'k' }
      })
    });
    assert.equal(testOk.status, 200);
    const testOkJson = await testOk.json();
    assert.equal(testOkJson.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('P1-2 & P1-8 MCP 契约回归：update_todo 同步写 dueDateSource 且 extract_from_text 写入 rawChat', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-mcp-audit-'));
  const storage = createStorage(path.join(dir, 'store.json'));

  try {
    const ext = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'extract_from_text',
        arguments: { text: '班长 09:15 明天下午5点前交高数作业，别忘' }
      }
    }, { storage });
    const itemId = ext.result.structuredContent.items[0].id;

    const storeAfterExt = await storage.read();
    assert.ok(storeAfterExt.groups[0].rawChat.includes('高数作业'), 'MCP 提取应同步追加原文到 rawChat');

    const upd = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'update_todo',
        arguments: { id: itemId, dueDate: '2026-12-18' }
      }
    }, { storage });
    const updatedItem = upd.result.structuredContent.item;
    assert.equal(updatedItem.dueDate, '2026-12-18');
    assert.equal(updatedItem.dueDateSource, 'manual', '必须与前端 dueDateSource 契约一致');
    assert.equal(updatedItem.manualDue, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('P2-1 & P2-4 回归：助手超过 80 条已完成待办仍能命中活跃待办；评测不靠 raw 误判命中', async () => {
  const manyDone = Array.from({ length: 90 }, (_, i) => ({
    id: `done-${i}`,
    text: `历史已完成任务 ${i}`,
    dueDate: '2026-11-01',
    state: 'todo',
    done: true,
    groupId: 'default'
  }));
  manyDone.push({
    id: 'active-1',
    text: '提交深度学习课程大作业',
    dueDate: '2026-12-06',
    state: 'todo',
    done: false,
    groupId: 'default'
  });

  const assistRes = await runAssistantStream({
    message: '今天最紧急的是什么？',
    items: manyDone,
    groups: [{ id: 'default', name: '课程群' }],
    config: {},
    now: new Date(2026, 11, 6, 10, 0, 0)
  });
  assert.ok(assistRes.reply.includes('深度学习课程大作业'));
  assert.equal(assistRes.refs[0].id, 'active-1');

  // 单条未拆分的预测，text 仅含任务1，raw 含任务1+任务2，不应靠 raw 误命中任务2
  const score = scoreCase(
    [{ text: '提交综合测评表', evidence: '提交综合测评表', raw: '1.周三前提交综合测评表；2.周五参加安全讲座', deadline: '周三', state: 'confirm' }],
    [
      { keywords: ['综合测评表'], deadline: '周三', state: 'todo' },
      { keywords: ['安全讲座'], deadline: '周五', state: 'todo' }
    ]
  );
  assert.equal(score.tp, 1);
  assert.equal(score.fn, 1);
  assert.equal(score.stateHit, 0);
  assert.equal(score.stateTotal, 1);
});

test('Batch1 P0-1/P0-2 安全回归：伪造 CF-Connecting-IP 无法绕过公网鉴权/SSRF/限流，且拦截尾随点与 DNS 私网解析', async () => {
  // 1. validateBaseUrl 拦截 FQDN 尾随点、特殊 IPv4/IPv6 段与 AWS IPv6 IMDS
  assert.equal(validateBaseUrl('http://metadata.google.internal./v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://metadata.goog./v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://[fd00:ec2::254]/latest', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://[fe81::1]/v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://localhost./v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://sub.localhost./v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://0.0.0.1/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://100.64.0.1/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[::ffff:0:127.0.0.1]/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[::127.0.0.1]/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[::169.254.169.254]/v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://[64:ff9b::127.0.0.1]/v1', { allowLoopback: false }).ok, false);

  // 2. assertSafeRemoteHost 校验 DNS 解析 IP，拦截 nip.io 等指向私网/云元数据
  await assert.rejects(
    () => assertSafeRemoteHost('https://evil.example/v1', {
      allowLoopback: false,
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }]
    }),
    /内网地址|拦截/
  );
  await assert.rejects(
    () => assertSafeRemoteHost('https://meta.example/v1', {
      allowLoopback: true,
      lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }]
    }),
    /云元数据|拦截/
  );
  const okUrl = await assertSafeRemoteHost('https://api.deepseek.com/v1', {
    allowLoopback: false,
    lookupImpl: async () => [{ address: '104.18.26.90', family: 4 }]
  });
  assert.equal(okUrl, 'https://api.deepseek.com/v1');

  // 3. TRUST_PROXY=1 未显式配置 TRUST_PROXY_HEADER 时，伪造 CF-Connecting-IP: 127.0.0.1 无法绕过公网鉴权与 SSRF
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-cf-spoof-'));
  const { server } = createAppServer({
    dataFile: path.join(dir, 'store.json'),
    config: { deepseekApiKey: '', trustProxy: true, ingestToken: '' }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const spoofHeaders = {
      'X-Forwarded-For': '203.0.113.9',
      'CF-Connecting-IP': '127.0.0.1',
      'Content-Type': 'application/json'
    };
    assert.equal((await fetch(`${base}/api/workspaces`, { headers: spoofHeaders })).status, 403);
    const ssrfRes = await fetch(`${base}/api/ai/test`, {
      method: 'POST',
      headers: spoofHeaders,
      body: JSON.stringify({
        customAI: { provider: 'custom', baseUrl: 'http://10.0.0.1:8080/v1', model: 'm', key: 'k' }
      })
    });
    assert.equal(ssrfRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch1 P0-3/P0-4/P1-1/P1-5/P1-6 回归：损坏备份、防驱逐DoS、SSE断连中止、降级resetStream、MCP校验与先检后扣', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-b1-reg-'));
  try {
    // 1. 损坏存储文件在 update() 中拒绝用空空间覆写并生成 .corrupt 备份
    const corruptFile = path.join(dir, 'corrupt.json');
    await fs.writeFile(corruptFile, '{broken-json', 'utf8');
    const badStorage = createStorage(corruptFile);
    await assert.rejects(
      () => badStorage.update((s) => s),
      /已损坏/
    );
    const filesAfter = await fs.readdir(dir);
    assert.ok(filesAfter.some((f) => f.startsWith('corrupt.json.corrupt.')), '应生成损坏备份文件');
    assert.equal(await fs.readFile(corruptFile, 'utf8'), '{broken-json', '原损坏文件不应被空空间覆写');

    // 2. 流式提取中途推送条目后发生 JSON 截断，fallback 必须带 resetStream: true
    const events = [];
    const encoder = new TextEncoder();
    const res = await runExtractPipeline({
      text: '班长 09:15 明天下午5点前交高数作业，别忘',
      config: { deepseekApiKey: 'k', aiBaseUrl: 'https://mock.test/v1', aiModel: 'deepseek-flash' },
      onEvent: (event, data) => events.push({ event, data }),
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          const part = JSON.stringify({
            choices: [{
              delta: {
                content: '{"items":[{"text":"提交高数作业","deadline":"明天下午5点","source":"班长","type":"task","state":"todo","relevant":false,"evidence":"明天下午5点前交高数作业"}'
              }
            }]
          });
          controller.enqueue(encoder.encode(`data: ${part}\n\n`));
          controller.close();
        }
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    });
    assert.equal(res.fallback, true);
    assert.equal(res.resetStream, true);
    const fbEv = events.find((e) => e.event === 'fallback');
    assert.equal(fbEv?.data?.resetStream, true);

    // 3. MCP update_todo 拒绝 2026-02-31 且 extract_from_text 走 AI 时仍保留 origin: 'mcp'
    const mcpStorage = createStorage(path.join(dir, 'mcp.json'));
    const extRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'extract_from_text', arguments: { text: '班长 09:15 明天下午5点前交高数作业' } }
    }, {
      storage: mcpStorage,
      extractFn: async () => ({
        items: [{ id: 'ai1', text: '提交高数作业', state: 'todo', done: false, aiExtracted: true, origin: 'ai-text' }],
        dupes: 0,
        dropped: 0,
        usedModel: 'deepseek-flash'
      })
    });
    assert.equal(extRes.result.structuredContent.items[0].origin, 'mcp');
    const badDateRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'update_todo', arguments: { id: 'ai1', dueDate: '2026-02-31' } }
    }, { storage: mcpStorage });
    assert.equal(badDateRes.error.code, -32602);

    // 4. 服务端集成：先校验再驱逐工作区、SSE 客户端断连中止上游、vision 先检后扣、assistant 超额下发 fallback
    let upstreamAborted = false;
    const { server } = createAppServer({
      dataFile: path.join(dir, 'srv.json'),
      maxWorkspaces: 1,
      config: { deepseekApiKey: 'k', aiBaseUrl: 'https://mock.test/v1', aiModel: 'deepseek-flash', dailyIpLimit: 1, dailyGlobalLimit: 10 },
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          upstreamAborted = true;
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      })
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // 4a. 合法工作区写入 1 个文件后，发送非法 JSON 不得驱逐该访客文件
      assert.equal((await fetch(`${base}/api/workspaces`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_victim_0001' },
        body: JSON.stringify({ groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '' }], items: [{ id: 'v1', text: '受害者待办', groupId: 'default' }] })
      })).status, 200);
      assert.equal((await fetch(`${base}/api/workspaces`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_attacker_01' },
        body: '{invalid-json'
      })).status, 400);
      const victimCheck = await (await fetch(`${base}/api/workspaces`, {
        headers: { 'X-Workspace-Id': 'ws_victim_0001' }
      })).json();
      assert.equal(victimCheck.items.length, 1, '非法 JSON 请求绝不能驱逐已有访客工作区文件');

      // 4b. /api/extract/vision 非法图片不扣免费额度
      const badImgRes = await fetch(`${base}/api/extract/vision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: 'not-a-valid-image' })
      });
      await badImgRes.text();
      const healthAfterBadImg = await (await fetch(`${base}/api/health`)).json();
      assert.equal(healthAfterBadImg.quota.ipRemaining, 1, '非法图片不应消耗免费额度');

      // 4c. /api/extract/stream 客户端主动断开，后端必须通过 res.on(close) 中止上游请求
      const clientAbort = new AbortController();
      const streamPromise = fetch(`${base}/api/extract/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '班长 09:15 明天下午5点前交高数作业' }),
        signal: clientAbort.signal
      }).then(async (r) => {
        const reader = r.body.getReader();
        await reader.read();
        clientAbort.abort();
      }).catch(() => {});
      await streamPromise;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(upstreamAborted, true, 'Node 24 下客户端断开 SSE 必须中止上游 LLM 请求');

      // 4d. 额度已用尽后调用 /api/assistant/chat 必须下发 fallback 事件
      const assistRes = await fetch(`${base}/api/assistant/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '今天做什么？', items: [], groups: [{ id: 'default', name: '默认群聊' }] })
      });
      const assistText = await assistRes.text();
      assert.ok(assistText.includes('event: fallback'), '助手额度耗尽时必须下发 fallback 事件提示用户');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Batch6 冷启动盲审回归：IPv6 RFC8215/fec0/URL走私、MCP 防误删访客空间、损坏单次备份与 Split-Brain 防覆写', async () => {
  // 1. P0-2: IPv6 RFC 8215 NAT64 / fec0::/10 / ::0.0.x.y / URL fragment & userinfo 走私全拦截
  assert.equal(validateBaseUrl('http://[64:ff9b:1::169.254.169.254]/v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://[64:ff9b:1::127.0.0.1]/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[fec0::1]/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('http://[::0.0.1.1]/v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('https://api.example.com/v1#smuggle', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('https://api.example.com/v1?x=1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('https://user:pass@api.example.com/v1', { allowLoopback: true }).ok, false);
  assert.equal(validateBaseUrl('http://198.18.0.1/v1', { allowLoopback: false }).ok, false);
  assert.equal(validateBaseUrl('https://api.deepseek.com/v1/', { allowLoopback: false }).url, 'https://api.deepseek.com/v1');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-b6-audit-'));
  try {
    // 2. P2-3: 损坏 JSON 多次 read() 只生成 1 份 .corrupt.* 备份，不膨胀磁盘
    const badPath = path.join(dir, 'bad.json');
    await fs.writeFile(badPath, '{broken json', 'utf8');
    const badStore = createStorage(badPath);
    await badStore.read();
    await badStore.read();
    await badStore.read();
    const backups = (await fs.readdir(dir)).filter((n) => n.startsWith('bad.json.corrupt.'));
    assert.equal(backups.length, 1, '同一损坏文件重复 read 只能生成 1 份备份');

    // 3. P0-3: MCP 对不存在的 X-Workspace-Id 调用 update_todo 或零新增 extract_from_text 绝不驱逐磁盘上合法访客文件
    const wsDir = path.join(dir, 'workspaces');
    const { server } = createAppServer({
      dataFile: path.join(dir, 'store.json'),
      maxWorkspaces: 2,
      config: { deepseekApiKey: '' }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const wid of ['ws_victim_0001', 'ws_victim_0002']) {
        const putRes = await fetch(`${base}/api/workspaces`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': wid },
          body: JSON.stringify({
            activeGroupId: 'default',
            groups: [{ id: 'default', name: '默认群聊', rawChat: '' }],
            items: [{ id: `it-${wid}`, text: '周五前交报告', dueDate: '2026-12-18', state: 'todo', done: false, groupId: 'default' }]
          })
        });
        assert.equal(putRes.status, 200);
      }

      const updRes = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_attacker_9991' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'update_todo', arguments: { id: 'not-exist', done: true } }
        })
      });
      assert.equal(updRes.status, 200);

      const idleRes = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_attacker_9992' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'extract_from_text', arguments: { text: '同学甲 09:00 大家早上好哈哈哈' } }
        })
      });
      assert.equal(idleRes.status, 200);

      const remainFiles = (await fs.readdir(wsDir)).filter((n) => n.endsWith('.json')).sort();
      assert.deepEqual(remainFiles, ['ws_victim_0001.json', 'ws_victim_0002.json'], '不得因无效 MCP 调用误删合法访客工作区');

      // 4. P0-1: Split-Brain 回归——前端仅在 chatEl 输入触发 localDirty，MCP 更新 item，
      //    前端 syncFromServer + save() 绝不能把 MCP 的 done/dueDate 覆盖回旧值
      const origLocation = globalThis.location;
      const origLocalStorage = globalThis.localStorage;
      const origFetch = globalThis.fetch;
      const origWindow = globalThis.window;
      const memLS = new Map();
      globalThis.location = { protocol: 'http:', hostname: '127.0.0.1' };
      globalThis.localStorage = {
        getItem: (k) => (memLS.has(k) ? memLS.get(k) : null),
        setItem: (k, v) => { memLS.set(k, String(v)); },
        removeItem: (k) => { memLS.delete(k); }
      };
      globalThis.window = {
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {}
      };
      globalThis.fetch = (u, opts) => origFetch(typeof u === 'string' && u.startsWith('/') ? `${base}${u}` : u, opts);

      try {
        const t0 = Date.now() - 5000;
        await origFetch(`${base}/api/workspaces`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            activeGroupId: 'default',
            groups: [{ id: 'default', name: '默认群聊', rawChat: '' }],
            items: [{
              id: 'sb-item-1',
              text: '提交高数作业',
              dueDate: '2026-12-15',
              state: 'todo',
              done: false,
              groupId: 'default',
              updatedAt: t0
            }]
          })
        });

        const listeners = {};
        const fakeChatEl = {
          value: '',
          addEventListener: (ev, fn) => { listeners[ev] = fn; }
        };
        const st = createAppState();
        const persistence = createPersistence(st, fakeChatEl);
        await persistence.hydrateFromServer();
        assert.equal(st.items[0].done, false);

        fakeChatEl.value = '正在粘贴的新群聊…';
        listeners.input();
        assert.equal(st.localDirty, true);

        const mcpUpd = await origFetch(`${base}/api/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'update_todo', arguments: { id: 'sb-item-1', done: true, dueDate: '2026-12-20' } }
          })
        });
        assert.equal(mcpUpd.status, 200);

        await persistence.syncFromServer();
        persistence.save();
        await new Promise((r) => setTimeout(r, 80));

        const finalSrv = await (await origFetch(`${base}/api/workspaces`)).json();
        const finalItem = finalSrv.items.find((x) => x.id === 'sb-item-1');
        assert.equal(finalItem.done, true, 'MCP 标记的 done=true 绝不能被 localDirty 客户端旧快照覆写');
        assert.equal(finalItem.dueDate, '2026-12-20', 'MCP 修改的 dueDate 绝不能被 localDirty 客户端旧快照覆写');
      } finally {
        globalThis.location = origLocation;
        globalThis.localStorage = origLocalStorage;
        globalThis.fetch = origFetch;
        globalThis.window = origWindow;
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('P1 盲审回归：POST /api/eval/run 拦截 SSRF customAI 返回 400 且合法 customAI 不扣服务端配额', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-p1-eval-'));
  let mockCalls = 0;
  const mockFetch = async () => {
    mockCalls += 1;
    const sse = 'data: {"choices":[{"delta":{"content":"{\\"items\\":[]}"}}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { server } = createAppServer({
    dataFile: path.join(dir, 'store.json'),
    config: { deepseekApiKey: 'sk-server-dummy', dailyIpLimit: 2, dailyGlobalLimit: 2 },
    fetchImpl: mockFetch
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. 传入云元数据 SSRF customAI，必须返回 400（而非 ReferenceError 500）
    const ssrfRes = await fetch(`${base}/api/eval/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'ai',
        customAI: { provider: 'custom', baseUrl: 'http://169.254.169.254/v1', key: 'sk-user', model: 'test' }
      })
    });
    assert.equal(ssrfRes.status, 400);

    // 2. 传入合法 customAI（ai 模式传 limit=1 走 mockFetch，绝不扣减服务端体验配额）
    const okRes = await fetch(`${base}/api/eval/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'ai',
        limit: 1,
        customAI: { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', key: 'sk-user-own', model: 'deepseek-flash' }
      })
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.ok(mockCalls >= 1, '合法 customAI 应真实走到上游 fetchImpl');

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.quota.ipRemaining, 2, '自有 Key 评测绝不能扣减服务端免费体验配额');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('终审安全回归：拦截 RFC 3056 6to4 / Teredo / TEST-NET SSRF，且双维度限流按 globalCost 严格封顶', async () => {
  const { createRateLimiter } = await import('../server/ratelimit.js');

  // 1. IPv6 过渡段 6to4 / Teredo 与 IPv4 TEST-NET 拦截
  assert.equal(validateBaseUrl('http://[2002:a9fe:a9fe::1]/v1', { allowLoopback: true }).ok, false, '6to4 内嵌云元数据应无论本机/远端一律拦截');
  assert.equal(validateBaseUrl('http://[2002:7f00:0001::1]/v1', { allowLoopback: false }).ok, false, '6to4 内嵌回环地址应远端拦截');
  assert.equal(validateBaseUrl('http://[2002:0a00:0001::1]/v1', { allowLoopback: false }).ok, false, '6to4 内嵌 10.0.0.1 应远端拦截');
  assert.equal(validateBaseUrl('http://[2001:0000::1]/v1', { allowLoopback: false }).ok, false, 'Teredo 段应远端拦截');
  assert.equal(validateBaseUrl('http://[2001:0000::1]/v1', { allowLoopback: true }).ok, false, 'Teredo 段可编码云元数据，本机模式也一律拦截');
  assert.equal(validateBaseUrl('http://192.0.2.1/v1', { allowLoopback: false }).ok, false, 'TEST-NET-1 应远端拦截');
  assert.equal(validateBaseUrl('http://198.51.100.1/v1', { allowLoopback: false }).ok, false, 'TEST-NET-2 应远端拦截');
  assert.equal(validateBaseUrl('http://203.0.113.1/v1', { allowLoopback: false }).ok, false, 'TEST-NET-3 应远端拦截');

  // 2. 双维度限流（单 IP 扣 1，全局扣 N）
  const lim = createRateLimiter({ dailyIpLimit: 5, dailyGlobalLimit: 6 });
  const c1 = lim.consume('1.2.3.4', { ipCost: 1, globalCost: 4 });
  assert.equal(c1.allowed, true);
  assert.equal(c1.quota.ipUsed, 1);
  assert.equal(c1.quota.globalUsed, 4);
  const c2 = lim.consume('1.2.3.4', { ipCost: 1, globalCost: 4 });
  assert.equal(c2.allowed, false, '全局剩余 2 < 4 时必须拒绝');
  assert.equal(c2.quota.ipUsed, 1, '被拒请求不得扣减 IP 配额');
  assert.equal(c2.quota.globalUsed, 4, '被拒请求不得扣减全局配额');

  // 3. P2-2: 删除 default 后再重置最后非默认群时，重建的 default 不应留在 deletedGroupIds 中导致并发合并吞掉外部写入
  const { mergeWorkspaceWithServer } = await import('../server/http-utils.js');
  const currentServer = {
    revision: 5,
    updatedAt: 2000,
    groups: [
      { id: 'default', name: '默认群聊', tag: '班级群', rawChat: '外部新推送：明天交实验报告', createdAt: 1000, updatedAt: 2000 }
    ],
    items: []
  };
  const clientAfterReset = {
    groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '', createdAt: 1900, updatedAt: 1900 }],
    items: [],
    syncedAt: 1500,
    deletedGroupIds: ['demo-class'] // 修复后不再残留 'default'
  };
  const merged = mergeWorkspaceWithServer(currentServer, clientAfterReset);
  assert.equal(merged.merged.groups[0].rawChat, '外部新推送：明天交实验报告');
});
