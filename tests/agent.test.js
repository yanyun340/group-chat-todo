import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { runExtractPipeline, sendSSE } from '../server/agent.js';
import { createAppServer } from '../server/index.js';

const SAMPLE_CHAT = [
  '班长 09:12 大家早上好，今天降温注意保暖',
  '班长 09:15 @全体成员 明天下午5点前交高数作业，别忘了',
  '文体委员 09:20 周五之前报名运动会，找我填表',
  '小红 09:22 收到'
].join('\n');

function createMockSSEResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  });
}

function makeDeltaChunk(delta) {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

function parseSSEText(raw) {
  const events = [];
  for (const block of String(raw || '').split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    events.push({ event, data: JSON.parse(dataLines.join('\n')) });
  }
  return events;
}

test('sendSSE 按标准 SSE 帧格式写入并在流结束时安全跳过', () => {
  const written = [];
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    write(chunk) { written.push(chunk); }
  };
  assert.equal(sendSSE(fakeRes, 'step', { stage: 'prefilter', status: 'done' }), true);
  assert.equal(written.length, 1);
  assert.match(written[0], /^event: step\ndata: \{"stage":"prefilter","status":"done"\}\n\n$/);

  fakeRes.writableEnded = true;
  assert.equal(sendSSE(fakeRes, 'done', { total: 1 }), false);
  assert.equal(written.length, 1);
});

test('runExtractPipeline 正常三步流式输出（思考流 + 增量条目 + 证据校验通过）', async () => {
  const aiPayload = JSON.stringify({
    items: [
      {
        text: '明天下午5点前交高数作业',
        deadline: '明天下午5点前',
        source: '班长',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '明天下午5点前交高数作业',
        reasons: ['时间「明天下午5点前」', '面向全班「@全体成员」'],
        reasoning: '班长@全体成员布置了明确截止时间的高数作业'
      },
      {
        text: '周五之前报名运动会',
        deadline: '周五之前',
        source: '文体委员',
        type: 'task',
        state: 'todo',
        relevant: false,
        evidence: '周五之前报名运动会',
        reasons: ['时间「周五之前」', '关键词「报名」']
      }
    ]
  });

  const chunks = [
    makeDeltaChunk({ reasoning_content: '正在分析班长和文体委员的群聊通知。' }),
    makeDeltaChunk({ reasoning_content: '发现两条带明确截止时间的待办。' }),
    makeDeltaChunk({ content: aiPayload.slice(0, 120) }),
    makeDeltaChunk({ content: aiPayload.slice(120, 260) }),
    makeDeltaChunk({ content: aiPayload.slice(260) }),
    'data: [DONE]\n\n'
  ];

  const events = [];
  const res = await runExtractPipeline({
    text: SAMPLE_CHAT,
    groupId: 'class-1',
    config: { deepseekApiKey: 'test-key-mock', aiBaseUrl: 'https://mock.local/v1', aiModel: 'deepseek-flash' },
    fetchImpl: async () => createMockSSEResponse(chunks),
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(res.fallback, false);
  assert.equal(res.usedModel, 'deepseek-flash');
  assert.equal(res.dropped, 0);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].groupId, 'class-1');
  assert.equal(res.items[0].origin, 'ai-text');

  const stageDone = events.filter((e) => e.event === 'step' && e.data.status === 'done').map((e) => e.data.stage);
  assert.deepEqual(stageDone, ['prefilter', 'llm', 'verify']);
  assert.ok(events.some((e) => e.event === 'thought' && e.data.delta.includes('班长')));
  assert.equal(events.filter((e) => e.event === 'item').length, 2);
  assert.equal(events.some((e) => e.event === 'hallucination'), false);
});

test('runExtractPipeline 100% 拦截无原文依据幻觉并推送 hallucination 事件', async () => {
  const aiPayload = JSON.stringify({
    items: [
      {
        text: '明天下午5点前交高数作业',
        deadline: '明天下午5点前',
        source: '班长',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '明天下午5点前交高数作业',
        reasons: ['时间「明天下午5点前」']
      },
      {
        text: '后天交物理实验报告',
        deadline: '后天',
        source: '学委',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '后天晚上提交物理实验报告',
        reasons: ['捏造内容']
      },
      {
        text: '周末聚餐AA缴费',
        deadline: '周末',
        source: '班长',
        type: 'reminder',
        state: 'confirm',
        relevant: false,
        evidence: '本周末聚餐每人50元',
        reasons: ['改写幻觉']
      }
    ]
  });

  const events = [];
  const res = await runExtractPipeline({
    text: SAMPLE_CHAT,
    config: { deepseekApiKey: 'test-key-mock', aiModel: 'deepseek-flash' },
    fetchImpl: async () => createMockSSEResponse([makeDeltaChunk({ content: aiPayload }), 'data: [DONE]\n\n']),
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(res.fallback, false);
  assert.equal(res.items.length, 1);
  assert.equal(res.dropped, 2);
  assert.equal(res.droppedSamples.length, 2);

  const hallu = events.find((e) => e.event === 'hallucination');
  assert.ok(hallu, '应发出 hallucination 事件');
  assert.equal(hallu.data.dropped, 2);
  assert.ok(hallu.data.samples.some((s) => s.includes('物理实验报告')));
});

test('runExtractPipeline 无 API Key 时自动触发 fallback 降级为本地规则', async () => {
  const events = [];
  const res = await runExtractPipeline({
    text: SAMPLE_CHAT,
    groupId: 'default',
    config: { deepseekApiKey: '' },
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(res.fallback, true);
  assert.equal(res.usedModel, 'local-rules');
  assert.ok(res.items.length >= 2);
  assert.ok(events.some((e) => e.event === 'fallback' && e.data.reason.includes('未配置 API Key')));
});

test('runExtractPipeline 上游 500 或超时时自动降级本地规则', async () => {
  // 1. HTTP 500 降级
  const errEvents = [];
  const res500 = await runExtractPipeline({
    text: SAMPLE_CHAT,
    config: { deepseekApiKey: 'test-key-mock', aiModel: 'deepseek-flash' },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 500 }),
    onEvent: (event, data) => errEvents.push({ event, data })
  });
  assert.equal(res500.fallback, true);
  assert.ok(res500.items.length >= 2);
  assert.ok(errEvents.some((e) => e.event === 'fallback' && e.data.reason.includes('HTTP 500')));

  // 2. 超时降级
  const timeoutEvents = [];
  const resTimeout = await runExtractPipeline({
    text: SAMPLE_CHAT,
    config: { deepseekApiKey: 'test-key-mock', aiModel: 'deepseek-flash' },
    timeoutMs: 25,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    }),
    onEvent: (event, data) => timeoutEvents.push({ event, data })
  });
  assert.equal(resTimeout.fallback, true);
  assert.ok(resTimeout.items.length >= 2);
  assert.ok(timeoutEvents.some((e) => e.event === 'fallback' && e.data.reason.includes('超时')));
});

test('POST /api/extract/stream 端到端 SSE 推送与限流硬熔断降级', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-agent-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const aiPayload = JSON.stringify({
    items: [
      {
        text: '明天下午5点前交高数作业',
        deadline: '明天下午5点前',
        source: '班长',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '明天下午5点前交高数作业',
        reasons: ['时间「明天下午5点前」']
      }
    ]
  });

  const { server } = createAppServer({
    dataFile,
    config: {
      deepseekApiKey: 'test-key-mock',
      aiBaseUrl: 'https://mock.local/v1',
      aiModel: 'deepseek-flash',
      dailyIpLimit: 1,
      dailyGlobalLimit: 10
    },
    fetchImpl: async () => createMockSSEResponse([
      makeDeltaChunk({ reasoning_content: '扫描到 1 条作业通知。' }),
      makeDeltaChunk({ content: aiPayload }),
      'data: [DONE]\n\n'
    ])
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 第 1 次请求：正常流式 SSE，消耗 1 次额度
    const r1 = await fetch(`${base}/api/extract/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: SAMPLE_CHAT, groupId: 'default' })
    });
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get('content-type') || '', /text\/event-stream/);
    const ev1 = parseSSEText(await r1.text());
    assert.ok(ev1.some((e) => e.event === 'thought'));
    assert.ok(ev1.some((e) => e.event === 'item' && e.data.item.text === '明天下午5点前交高数作业'));
    const done1 = ev1.find((e) => e.event === 'done');
    assert.ok(done1);
    assert.equal(done1.data.fallback, false);
    assert.equal(done1.data.quotaRemaining, 0);

    // 第 2 次请求：单 IP 限额已满，自动返回 fallback 事件并降级本地规则
    const r2 = await fetch(`${base}/api/extract/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: SAMPLE_CHAT, groupId: 'default' })
    });
    assert.equal(r2.status, 200);
    const ev2 = parseSSEText(await r2.text());
    assert.ok(ev2.some((e) => e.event === 'fallback' && e.data.reason.includes('免费体验额度已用完')));
    assert.ok(ev2.some((e) => e.event === 'item'));
    const done2 = ev2.find((e) => e.event === 'done');
    assert.equal(done2.data.fallback, true);
    assert.equal(done2.data.quotaRemaining, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runExtractPipeline：给足思考+JSON 预算(>=8192)且在思考耗尽 finish_reason=length 时给出明确降级原因', async () => {
  let seenMaxTokens = 0;
  const events = [];
  const res = await runExtractPipeline({
    text: SAMPLE_CHAT,
    config: { deepseekApiKey: 'test-key-mock', aiModel: 'deepseek-flash' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenMaxTokens = body.max_tokens;
      return createMockSSEResponse([
        makeDeltaChunk({ reasoning_content: '正在反复比较候选条目 E 和 F 是否合并……' }),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`,
        'data: [DONE]\n\n'
      ]);
    },
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.ok(seenMaxTokens >= 8192, `max_tokens 应至少 8192，避免思考过程占满预算，实际 ${seenMaxTokens}`);
  assert.equal(res.fallback, true);
  const fb = events.find((e) => e.event === 'fallback');
  assert.ok(fb && fb.data.reason.includes('思考过程过长触发输出上限'), `应提示思考超限而非笼统空内容，实际: ${fb?.data?.reason}`);
});
