import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { validateImageDataUrl, runVisionPipeline, buildVisionPrompt } from '../server/vision.js';
import { buildAIExtractPrompt } from '../src/rules/prompts.js';
import { createAppServer } from '../server/index.js';
import { parseImportedChatFile } from '../src/ui/ingest.js';

// 1x1 合成测试 PNG（纯像素，无隐私数据）
const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

function createMockSSEResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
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

test('validateImageDataUrl 校验合法图片并拦截非图片格式与超大体积', () => {
  const ok = validateImageDataUrl(TINY_PNG_DATA_URL, 1024);
  assert.equal(ok.ok, true);
  assert.equal(ok.mime, 'image/png');
  assert.ok(ok.bytes > 0);

  const badMime = validateImageDataUrl('data:text/plain;base64,aGVsbG8=');
  assert.equal(badMime.ok, false);

  const tooBig = validateImageDataUrl(TINY_PNG_DATA_URL, 10);
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /体积过大/);
});

test('parseImportedChatFile 支持 .txt 与多种 .json 聊天记录格式并拦截非法内容', () => {
  const txt = parseImportedChatFile('chat.txt', '班长 09:15 明天下午5点前交高数作业\r\n小红 09:16 收到');
  assert.equal(txt.format, 'txt');
  assert.equal(txt.lineCount, 2);
  assert.match(txt.text, /高数作业/);

  const arrJson = parseImportedChatFile('export.json', JSON.stringify([
    { sender: '学委', time: '10:00', content: '周五前把实验报告发到邮箱' },
    { speaker: '班长', text: '周三晚上7点开班会' }
  ]));
  assert.equal(arrJson.format, 'json');
  assert.equal(arrJson.lineCount, 2);
  assert.match(arrJson.text, /学委 10:00 周五前把实验报告发到邮箱/);
  assert.match(arrJson.text, /班长: 周三晚上7点开班会/);

  const objJson = parseImportedChatFile('qq.json', JSON.stringify({
    messages: [{ name: '文体委员', timestamp: '14:20', message: '周六前报名运动会' }]
  }));
  assert.equal(objJson.lineCount, 1);

  assert.throws(() => parseImportedChatFile('broken.json', '{not-json'), /格式不合法/);
  assert.throws(() => parseImportedChatFile('empty.txt', '   '), /为空/);
});

test('runVisionPipeline 多模态识图输出 transcript、放行逐字证据并拦截幻觉', async () => {
  const visionJson = JSON.stringify({
    transcript: '班长 09:15 @全体成员 明天下午5点前交高数作业\n文体委员 09:20 周五之前报名运动会',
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
        text: '下周一交化学报告',
        deadline: '下周一',
        source: '学委',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '下周一提交化学实验报告',
        reasons: ['截图外捏造']
      }
    ]
  });

  const events = [];
  let sentImageUrl = '';
  const res = await runVisionPipeline({
    imageDataUrl: TINY_PNG_DATA_URL,
    groupId: 'course-1',
    config: { deepseekApiKey: 'mock-key', aiModel: 'deepseek-flash' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentImageUrl = body.messages[1].content[1].image_url.url;
      return createMockSSEResponse([
        makeDeltaChunk({ reasoning_content: '正在识别截图里的群聊文字。' }),
        makeDeltaChunk({ content: visionJson }),
        'data: [DONE]\n\n'
      ]);
    },
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(sentImageUrl, TINY_PNG_DATA_URL);
  assert.equal(res.fallback, false);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].origin, 'ai-vision');
  assert.equal(res.items[0].groupId, 'course-1');
  assert.equal(res.dropped, 1);
  assert.match(res.transcript, /明天下午5点前交高数作业/);

  assert.ok(events.some((e) => e.event === 'transcript' && e.data.text.includes('高数作业')));
  assert.ok(events.some((e) => e.event === 'hallucination' && e.data.dropped === 1));
});

test('runVisionPipeline 无 API Key 时优雅推送 fallback 不崩溃', async () => {
  const events = [];
  const res = await runVisionPipeline({
    imageDataUrl: TINY_PNG_DATA_URL,
    config: { deepseekApiKey: '' },
    onEvent: (event, data) => events.push({ event, data })
  });
  assert.equal(res.fallback, true);
  assert.equal(res.items.length, 0);
  assert.ok(events.some((e) => e.event === 'fallback' && e.data.reason.includes('视觉模型 API Key')));
});

test('POST /api/extract/vision 端到端 SSE 推送与限流硬熔断', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-vision-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const visionJson = JSON.stringify({
    transcript: '班长 09:15 明天下午5点前交高数作业',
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
      deepseekApiKey: 'mock-key',
      aiBaseUrl: 'https://mock.local/v1',
      aiModel: 'deepseek-flash',
      dailyIpLimit: 1,
      dailyGlobalLimit: 10
    },
    fetchImpl: async () => createMockSSEResponse([
      makeDeltaChunk({ content: visionJson }),
      'data: [DONE]\n\n'
    ])
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const r1 = await fetch(`${base}/api/extract/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: TINY_PNG_DATA_URL, groupId: 'default' })
    });
    assert.equal(r1.status, 200);
    const ev1 = parseSSEText(await r1.text());
    assert.ok(ev1.some((e) => e.event === 'transcript'));
    assert.ok(ev1.some((e) => e.event === 'item' && e.data.item.origin === 'ai-vision'));
    const done1 = ev1.find((e) => e.event === 'done');
    assert.equal(done1.data.fallback, false);
    assert.equal(done1.data.quotaRemaining, 0);

    // 第 2 次触发单 IP 限流
    const r2 = await fetch(`${base}/api/extract/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: TINY_PNG_DATA_URL, groupId: 'default' })
    });
    assert.equal(r2.status, 200);
    const ev2 = parseSSEText(await r2.text());
    assert.ok(ev2.some((e) => e.event === 'fallback' && e.data.reason.includes('免费体验额度已用完')));
    const done2 = ev2.find((e) => e.event === 'done');
    assert.equal(done2.data.fallback, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('文本与识图 Prompt 均明确将自愿/宣传类开放活动归入 confirm', () => {
  const textPrompt = buildAIExtractPrompt('测试').system;
  const visionPrompt = buildVisionPrompt();
  for (const [label, prompt] of [['文本 Prompt', textPrompt], ['识图 Prompt', visionPrompt]]) {
    assert.match(prompt, /游园会/, `${label} 应包含游园会等自愿宣传活动示例`);
    assert.match(prompt, /面向全体师生.*confirm|confirm.*面向全体师生/s, `${label} 应明确面向全体师生的非强制活动归入 confirm`);
  }
});
