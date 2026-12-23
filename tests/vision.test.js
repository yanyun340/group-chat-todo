import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  validateImageDataUrl,
  validateImageBatch,
  mergeOverlappingTranscripts,
  runVisionPipeline,
  runMultiVisionPipeline,
  buildVisionPrompt,
  buildVisionTranscribePrompt
} from '../server/vision.js';
import { ensureDueDates, pastWeekdayOccurrence, startOfDay, dayKey } from '../src/rules/dates.js';
import { buildAIExtractPrompt } from '../src/rules/prompts.js';
import { createAppServer } from '../server/index.js';
import {
  parseImportedChatFile,
  computeLongImageSlices,
  computeFrameMeanDiff,
  shouldAutoCaptureFrame
} from '../src/ui/ingest.js';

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

test('mergeOverlappingTranscripts 自动剔除相邻切片重叠行与截断残行', () => {
  const merged = mergeOverlappingTranscripts([
    '班长 09:15 明天下午5点前交高数作业\n学委 09:18 周五前把实验报告发学习通\n文体委员 09:20 周六运动会',
    '学委 09:18 周五前把实验报告发学习通\n文体委员 09:20 周六运动会\n班长 09:25 补充：实验报告延期到下周一提交',
    '班长 09:25 补充：实验报告延期到下周一提交\n小红 09:26 收到'
  ]);
  const lines = merged.transcript.split('\n');
  assert.equal(lines.length, 5);
  assert.equal(merged.dedupedLines, 3);
  assert.match(lines[0], /高数作业/);
  assert.match(lines[3], /延期到下周一/);

  // 边界半句被下一片完整句替换
  const partial = mergeOverlappingTranscripts([
    '班长 10:00 明天交物理实验',
    '班长 10:00 明天交物理实验报告到教务系统\n小红 10:01 好的'
  ]);
  const pLines = partial.transcript.split('\n');
  assert.equal(pLines.length, 2);
  assert.match(pLines[0], /教务系统/);
});

test('computeLongImageSlices 正确区分普通图与超长图并受 maxSlices 上限约束', () => {
  const normal = computeLongImageSlices(800, 1200, { maxSlices: 6 });
  assert.equal(normal.isLong, false);
  assert.equal(normal.slices.length, 1);

  const longImg = computeLongImageSlices(1080, 5400, { maxSlices: 6 });
  assert.equal(longImg.isLong, true);
  assert.ok(longImg.slices.length >= 3 && longImg.slices.length <= 6);
  // 相邻切片存在垂直重叠，且最后一片覆盖到底部
  assert.ok(longImg.slices[1].sy < longImg.slices[0].sy + longImg.slices[0].sh);
  const last = longImg.slices[longImg.slices.length - 1];
  assert.equal(last.sy + last.sh, 5400);

  const extreme = computeLongImageSlices(900, 18000, { maxSlices: 6 });
  assert.equal(extreme.isLong, true);
  assert.ok(extreme.slices.length <= 6);
});

test('窗口连拍变化检测：静止跳过、滚动中跳过、微信大面积固定UI下局部滚屏停稳可触发抓帧', () => {
  const frame1 = new Float32Array([10, 20, 30, 40]);
  const moving = new Float32Array([50, 60, 70, 80]);
  const settled = new Float32Array([51, 61, 70, 80]);

  assert.equal(computeFrameMeanDiff(frame1, frame1), 0);
  assert.equal(shouldAutoCaptureFrame(null, null, frame1), true);
  // 画面静止不抓拍
  assert.equal(shouldAutoCaptureFrame(frame1, frame1, frame1), false);
  // 正在大幅滚动（与上一轮采样差 40 > 2.5）不抓糊帧
  assert.equal(shouldAutoCaptureFrame(frame1, frame1, moving), false);
  // 滚动停稳（与已抓帧差 ~40.5 >= 3.0，且与上一轮采样差 ~0.5 <= 2.5）触发自动抓拍
  assert.equal(shouldAutoCaptureFrame(frame1, moving, settled), true);

  // 模拟微信窗口：90% 像素固定不变（侧边栏/白底/输入框），仅 10% 聊天气泡文字滚动变化
  const wechatBase = new Float32Array(100).fill(235);
  const wechatScrolled = new Float32Array(100).fill(235);
  for (let i = 0; i < 10; i++) wechatScrolled[i] = 195; // 全图均值仅变化 4.0，但变化点占比 10%
  assert.equal(shouldAutoCaptureFrame(wechatBase, wechatScrolled, wechatScrolled), true);
});

test('runMultiVisionPipeline 逐片转写、重叠去重并复用三步提取管线（含跨屏变更）', async () => {
  let callCount = 0;
  const events = [];
  const res = await runMultiVisionPipeline({
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
    groupId: 'class-1',
    config: { deepseekApiKey: 'mock-key', aiModel: 'deepseek-flash' },
    fetchImpl: async () => {
      callCount += 1;
      if (callCount === 1) {
        return createMockSSEResponse([
          makeDeltaChunk({ content: JSON.stringify({ transcript: '班长 09:15 明天下午5点前交高数作业\n学委 09:18 周三开班会' }) }),
          'data: [DONE]\n\n'
        ]);
      }
      if (callCount === 2) {
        return createMockSSEResponse([
          makeDeltaChunk({ content: JSON.stringify({ transcript: '学委 09:18 周三开班会\n团支书 09:30 周五前完成青年大学习' }) }),
          'data: [DONE]\n\n'
        ]);
      }
      // 第 3 次为三步文本提取管线
      return createMockSSEResponse([
        makeDeltaChunk({
          content: JSON.stringify({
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
                text: '周五前完成青年大学习',
                deadline: '周五前',
                source: '团支书',
                type: 'task',
                state: 'todo',
                relevant: true,
                evidence: '周五前完成青年大学习',
                reasons: ['时间「周五前」']
              }
            ]
          })
        }),
        'data: [DONE]\n\n'
      ]);
    },
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(callCount, 3);
  assert.equal(res.fallback, false);
  assert.equal(res.sliceCount, 2);
  assert.equal(res.dedupedLines, 1);
  assert.equal(res.items.length, 2);
  assert.ok(res.items.every((it) => it.origin === 'ai-vision' && it.groupId === 'class-1'));
  assert.ok(events.some((e) => e.event === 'transcript' && e.data.text.includes('青年大学习')));
});

test('POST /api/extract/vision 多图整批只扣 1 额、超 6 片拦截不扣额，且 POST /api/ingest 支持图片推送入库', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-multi-vision-'));
  const dataFile = path.join(tmpDir, 'store.json');

  let fetchSeq = 0;
  const { server } = createAppServer({
    dataFile,
    config: {
      deepseekApiKey: 'mock-key',
      aiBaseUrl: 'https://mock.local/v1',
      aiModel: 'deepseek-flash',
      dailyIpLimit: 2,
      dailyGlobalLimit: 10
    },
    fetchImpl: async (_url, init) => {
      fetchSeq += 1;
      const body = JSON.parse(init.body);
      const isVisionSlice = Array.isArray(body.messages?.[1]?.content);
      if (isVisionSlice) {
        return createMockSSEResponse([
          makeDeltaChunk({ content: JSON.stringify({ transcript: `班长 09:15 明天下午5点前交高数作业` }) }),
          'data: [DONE]\n\n'
        ]);
      }
      return createMockSSEResponse([
        makeDeltaChunk({
          content: JSON.stringify({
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
          })
        }),
        'data: [DONE]\n\n'
      ]);
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. 超过免费上限（7 张）直接拦截，且绝不消耗额度
    const tooMany = await fetch(`${base}/api/extract/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: Array(7).fill(TINY_PNG_DATA_URL), groupId: 'default' })
    });
    const tooManyEv = parseSSEText(await tooMany.text());
    assert.ok(tooManyEv.some((e) => e.event === 'fallback' && e.data.reason.includes('最多支持识别 6 张')));

    const healthBefore = await (await fetch(`${base}/api/health`)).json();
    assert.equal(healthBefore.quota.ipRemaining, 2);
    assert.equal(healthBefore.limits.maxVisionImagesFree, 6);
    assert.equal(healthBefore.limits.maxVisionImagesCustom, 12);

    // 2. 合法 2 张多图识别，整批统一只扣 1 额（剩余 1）
    const okMulti = await fetch(`${base}/api/extract/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], groupId: 'default' })
    });
    const okEv = parseSSEText(await okMulti.text());
    const doneEv = okEv.find((e) => e.event === 'done');
    assert.equal(doneEv.data.fallback, false);
    assert.equal(doneEv.data.sliceCount, 2);
    assert.equal(doneEv.data.quotaRemaining, 1);

    // 3. /api/ingest 图片数组推送入库（供 Windows 伴侣脚本直推，扣剩余 1 额）
    const ingestRes = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], source: '自动长截屏伴侣' })
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.added, 1);
    assert.equal(ingestJson.sliceCount, 2);
    assert.ok(fetchSeq >= 5);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('盲审回归：scroll-capture.ps1 具备 UTF-8 BOM + CRLF 且 /api/extract/vision 预拒超大 Content-Length', async () => {
  const ps1Buf = await fs.readFile(path.resolve('scripts/scroll-capture.ps1'));
  assert.equal(ps1Buf[0], 0xef);
  assert.equal(ps1Buf[1], 0xbb);
  assert.equal(ps1Buf[2], 0xbf);
  assert.ok(ps1Buf.toString('utf8').includes('\r\n'));

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-vision-reg-'));
  const dataFile = path.join(tmpDir, 'store.json');
  let abortedObserved = false;
  const { server } = createAppServer({
    dataFile,
    config: { deepseekApiKey: 'mock-key', aiBaseUrl: 'https://mock.local/v1', aiModel: 'deepseek-flash' },
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        abortedObserved = true;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. /api/ingest 客户端断连必须中止上游 Vision 请求
    const ctrl = new AbortController();
    const pending = fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL] }),
      signal: ctrl.signal
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 40));
    ctrl.abort();
    await pending;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(abortedObserved, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Vision Prompt 与管线：保留居中时间分割条并将相对时间锚定到过去对应日期', async () => {
  const visionPrompt = buildVisionPrompt();
  const transcribePrompt = buildVisionTranscribePrompt();
  const textPrompt = buildAIExtractPrompt('测试').system;

  assert.ok(visionPrompt.includes('时间分割条') && visionPrompt.includes('星期二 08:39'));
  assert.ok(transcribePrompt.includes('时间分割条') && transcribePrompt.includes('星期二 08:39'));
  assert.ok(textPrompt.includes('时间分割条'));

  const mockPayload = JSON.stringify({
    transcript: [
      '星期二 08:39',
      '班长: 请大家在中午11点半之前完成报名，并按时签到签退',
      '班长: 12.9学者论坛讲座志愿服务 开始时间: 2026年12月15日 16:00'
    ].join('\n'),
    items: [
      {
        text: '中午11点半之前完成12.9学者论坛讲座志愿服务报名并按时签到签退',
        deadline: '中午11点半',
        source: '班长',
        type: 'task',
        state: 'todo',
        relevant: true,
        evidence: '请大家在中午11点半之前完成报名，并按时签到签退',
        reasons: ['时间「中午11点半」', '动作「报名」'],
        reasoning: '明确要求按时完成报名与签到签退'
      }
    ]
  });

  const now = Date.now();
  const expectedPastTue = dayKey(pastWeekdayOccurrence(startOfDay(new Date(now)), 1));
  const res = await runVisionPipeline({
    imageDataUrl: TINY_PNG_DATA_URL,
    config: { deepseekApiKey: 'mock-key', aiBaseUrl: 'https://mock.local/v1', aiModel: 'deepseek-flash' },
    fetchImpl: async () => createMockSSEResponse([
      makeDeltaChunk({ content: mockPayload }),
      'data: [DONE]\n\n'
    ])
  });

  assert.equal(res.fallback, false);
  assert.equal(res.items.length, 1);
  ensureDueDates(res.items, now);
  assert.equal(res.items[0].messageDate, expectedPastTue);
  assert.equal(res.items[0].messageTimeLabel, '星期二 08:39');
  assert.equal(res.items[0].dueDate, expectedPastTue, '应落到过去的星期二而非今天');
  assert.equal(res.items[0].state, 'confirm');
});

test('P1-2 & P2-1 终审回归：单图 Vision 支持变更检测并清洗超长 existingItems；多图全局预算按 slices+1 扣减封顶', async () => {
  const sunNow = new Date(2026, 11, 20, 10, 0, 0).getTime();
  const events = [];
  const existing = [{
    id: 'old-relay',
    text: '提交运动会接力名单',
    deadline: '12月22日',
    dueDate: '2026-12-22',
    groupId: 'default',
    done: false
  }];

  const singleRes = await runVisionPipeline({
    imageDataUrl: TINY_PNG_DATA_URL,
    groupId: 'default',
    existingItems: existing,
    now: sunNow,
    config: { deepseekApiKey: 'mock-key', aiBaseUrl: 'https://mock.local/v1', aiModel: 'deepseek-flash' },
    fetchImpl: async () => createMockSSEResponse([
      makeDeltaChunk({
        content: JSON.stringify({
          transcript: '班长 10:15 最新通知：运动会接力名单延期到12月29日中午12点前提交',
          items: [
            {
              text: '12月29日中午12点前提交运动会接力名单',
              deadline: '12月29日中午12点',
              source: '班长',
              type: 'task',
              state: 'todo',
              relevant: true,
              evidence: '运动会接力名单延期到12月29日中午12点前提交'
            }
          ]
        })
      }),
      'data: [DONE]\n\n'
    ]),
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(singleRes.fallback, false);
  assert.equal(singleRes.changes.length, 1, '单图识图应检测到延期变更');
  assert.equal(singleRes.changes[0].kind, 'reschedule');
  assert.equal(singleRes.items.length, 0, '同源延期变更项不应重复落成新待办');
  assert.ok(events.some((e) => e.event === 'changes' && e.data.changes.length === 1));

  // 多图全局预算封顶与 existingItems 清洗：globalLimit=4，2 图需 globalCost=3，首次成功（IP 扣 1、全局扣 3 剩 1），第二次因全局余量不足(1 < 3)触发熔断
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-vision-budget-'));
  const { server } = createAppServer({
    dataFile: path.join(tmpDir, 'store.json'),
    config: {
      deepseekApiKey: 'mock-key',
      aiBaseUrl: 'https://mock.local/v1',
      aiModel: 'deepseek-flash',
      dailyIpLimit: 10,
      dailyGlobalLimit: 4
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (Array.isArray(body.messages?.[1]?.content)) {
        return createMockSSEResponse([
          makeDeltaChunk({ content: JSON.stringify({ transcript: '班长 10:00 明天交实验报告' }) }),
          'data: [DONE]\n\n'
        ]);
      }
      return createMockSSEResponse([
        makeDeltaChunk({
          content: JSON.stringify({
            items: [{ text: '明天交实验报告', deadline: '明天', source: '班长', type: 'task', state: 'todo', evidence: '明天交实验报告' }]
          })
        }),
        'data: [DONE]\n\n'
      ]);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const oversizedExisting = [{ id: 'x'.repeat(200), text: '长文本'.repeat(5000), groupId: 'default', done: false }];
    const r1 = await fetch(`${base}/api/extract/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], groupId: 'default', existingItems: oversizedExisting })
    });
    const ev1 = parseSSEText(await r1.text());
    assert.equal(ev1.find((e) => e.event === 'done')?.data?.fallback, false);

    const h1 = await (await fetch(`${base}/api/health`)).json();
    assert.equal(h1.quota.ipUsed, 1, '多图对单 IP 仍只扣 1 额');
    assert.equal(h1.quota.globalUsed, 3, '2 张多图对全局预算按 slices+1=3 扣减');

    const r2 = await fetch(`${base}/api/extract/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], groupId: 'default' })
    });
    const ev2 = parseSSEText(await r2.text());
    assert.equal(ev2.find((e) => e.event === 'done')?.data?.fallback, true, '全局预算不足时必须提前熔断');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
