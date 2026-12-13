import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLocalActions, extractLocalDrafts, runAssistantStream } from '../server/assistant.js';
import { AI_PRESETS } from '../src/rules/constants.js';
import { createVoiceController, mapVoiceError } from '../src/ui/assistant.js';

const FIXED_NOW = new Date('2026-12-13T10:00:00+08:00'); // 周日
const SAMPLE_GROUPS = [
  { id: 'default', name: '默认群聊', tag: '班级群' },
  { id: 'course', name: '高数课程群', tag: '课程群' },
  { id: 'club', name: '社团干事群', tag: '社团群' }
];

test('AI_PRESETS 包含常用中国大模型预设且保持 DeepSeek 默认模型不变', () => {
  assert.equal(AI_PRESETS.deepseek.model, 'deepseek-flash');
  for (const key of ['deepseek', 'qwen', 'zhipu', 'kimi', 'doubao', 'siliconflow', 'openai', 'ollama']) {
    assert.ok(AI_PRESETS[key], `缺少预设: ${key}`);
    assert.match(AI_PRESETS[key].baseUrl, /^https?:\/\//, `${key} 接口地址不合法`);
    assert.ok(AI_PRESETS[key].model.length > 0, `${key} 缺少默认模型`);
    assert.ok(AI_PRESETS[key].hint.length > 0, `${key} 缺少接入提示`);
  }
  assert.ok(AI_PRESETS.custom && AI_PRESETS.custom.hint.length > 0);
});

test('extractLocalDrafts：单条自然语言陈述解析出日期与事项', () => {
  const drafts = extractLocalDrafts('我周三下午3点要交实验报告', SAMPLE_GROUPS, 'default', FIXED_NOW);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].dueDate, '2026-12-16');
  assert.match(drafts[0].text, /交实验报告/);
  assert.equal(drafts[0].groupId, 'default');
});

test('extractLocalDrafts：多条待办自动拆分并匹配群聊名称', () => {
  const drafts = extractLocalDrafts(
    '帮我记一下：高数课程群周三交作业，周五下午开社团干事群例会，明天去图书馆还书',
    SAMPLE_GROUPS,
    'all',
    FIXED_NOW
  );
  assert.equal(drafts.length, 3);
  assert.equal(drafts[0].groupId, 'course');
  assert.equal(drafts[0].dueDate, '2026-12-16');
  assert.equal(drafts[1].groupId, 'club');
  assert.equal(drafts[1].dueDate, '2026-12-18');
  assert.equal(drafts[2].dueDate, '2026-12-14');
  assert.equal(drafts[2].groupId, 'default', '未指定群名的子句不应被前一条子句的群名污染');
});

test('extractLocalDrafts：普通查询与提问不会误触发待办草案', () => {
  for (const q of [
    '今天最紧急的是什么？',
    '本周有哪些截止冲突？',
    '我周五有什么安排吗？',
    '帮我排个执行优先级',
    '有哪些待确认事项？',
    '今天要交的作业帮我列一下'
  ]) {
    const drafts = extractLocalDrafts(q, SAMPLE_GROUPS, 'default', FIXED_NOW);
    assert.equal(drafts.length, 0, `普通查询不应生成草案: ${q}`);
  }
});

test('runAssistantStream：无 Key 且空待办清单时仍可通过本地规则生成待办确认卡片', async () => {
  const events = [];
  const res = await runAssistantStream({
    message: '我周五下午要参加答辩',
    items: [],
    groups: SAMPLE_GROUPS,
    activeGroupId: 'course',
    config: { deepseekApiKey: '' },
    now: FIXED_NOW,
    onEvent: (event, data) => events.push({ event, data })
  });
  assert.equal(res.fallback, true);
  assert.equal(res.drafts.length, 1);
  assert.equal(res.drafts[0].dueDate, '2026-12-18');
  assert.equal(res.drafts[0].groupId, 'course');
  assert.ok(events.some((e) => e.event === 'drafts' && e.data.drafts.length === 1));
});

test('runAssistantStream：AI 流式响应跨 chunk 剥离 [[TODO_DRAFTS]] 标记且不泄露原始 JSON', async () => {
  const chunks = [
    '好的，已为你整理好周三的日程，请确认下方卡片：\n[[TODO_',
    'DRAFTS]][{"text":"下午3点交实验报告","deadline":"周三下午3点","dueDate":"2026-12-16","groupName":"高数课程群"}]',
    '[[/TODO_DRAFTS]]'
  ];

  const mockFetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) {
          const line = `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`;
          controller.enqueue(encoder.encode(line));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  let streamedText = '';
  const draftEvents = [];
  const res = await runAssistantStream({
    message: '我周三下午3点要在高数课程群交实验报告',
    items: [],
    groups: SAMPLE_GROUPS,
    activeGroupId: 'default',
    config: { deepseekApiKey: 'sk-test-fake', aiModel: 'deepseek-flash' },
    fetchImpl: mockFetch,
    now: FIXED_NOW,
    onEvent: (event, data) => {
      if (event === 'delta') streamedText += data.delta;
      if (event === 'drafts') draftEvents.push(data.drafts);
    }
  });

  assert.equal(res.fallback, false);
  assert.ok(!streamedText.includes('TODO_DRAFTS'), '流式气泡文本不应泄露标记');
  assert.ok(!streamedText.includes('dueDate'), '流式气泡文本不应泄露原始 JSON');
  assert.equal(res.drafts.length, 1);
  assert.equal(res.drafts[0].text, '下午3点交实验报告');
  assert.equal(res.drafts[0].dueDate, '2026-12-16');
  assert.equal(res.drafts[0].groupId, 'course');
  assert.equal(draftEvents.length, 1);
});

test('runAssistantStream：拦截上游模型返回的非法日历日期（如 2026-02-30）并回退解析', async () => {
  const payload =
    '好的，已整理：\n[[TODO_DRAFTS]]' +
    JSON.stringify([
      { text: '交实验报告', deadline: '周三', dueDate: '2026-02-30', groupName: null },
      { text: '无有效日期事项', deadline: null, dueDate: '2026-13-45', groupName: null }
    ]) +
    '[[/TODO_DRAFTS]]';

  const mockFetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const res = await runAssistantStream({
    message: '帮我记一下周三交实验报告',
    items: [],
    groups: SAMPLE_GROUPS,
    activeGroupId: 'default',
    config: { deepseekApiKey: 'sk-test-fake', aiModel: 'deepseek-flash' },
    fetchImpl: mockFetch,
    now: FIXED_NOW
  });

  assert.equal(res.drafts.length, 2);
  assert.equal(res.drafts[0].dueDate, '2026-12-16', '非法日期应回退 deadline 解析出真实周三日期');
  assert.equal(res.drafts[1].dueDate, null, '无 deadline 的非法日期应置 null 而非透传');
});

test('mapVoiceError 将常见 Web Speech 错误码映射为友好中文提示', () => {
  assert.match(mapVoiceError('not-allowed'), /麦克风权限/);
  assert.match(mapVoiceError('service-not-allowed'), /麦克风权限/);
  assert.match(mapVoiceError('no-speech'), /没有听到/);
  assert.match(mapVoiceError('audio-capture'), /麦克风设备/);
  assert.match(mapVoiceError('network'), /ASR_API_KEY|Win\+H/);
  assert.equal(mapVoiceError('aborted'), '');
  assert.match(mapVoiceError('unknown-code'), /重试/);
});

test('createVoiceController：不支持环境安全降级且不抛错', () => {
  const voice = createVoiceController({ RecognitionCtor: null });
  assert.equal(voice.supported, false);
  assert.equal(voice.start(), false);
  assert.equal(voice.isRecording(), false);
  voice.stop();
});

test('createVoiceController：实时拼接保留原文本，停止后忽略迟到回调并释放会话', () => {
  let latestInstance = null;
  class FakeRecognition {
    constructor() {
      this.started = false;
      this.stopped = false;
      latestInstance = this;
    }
    start() { this.started = true; }
    stop() { this.stopped = true; }
  }

  const transcripts = [];
  const states = [];
  const errors = [];
  const voice = createVoiceController({
    RecognitionCtor: FakeRecognition,
    getBaseText: () => '帮我记一下：',
    onTranscript: (t) => transcripts.push(t),
    onStateChange: (rec, meta) => states.push({ rec, hadError: Boolean(meta?.hadError) }),
    onError: (msg) => errors.push(msg)
  });

  assert.equal(voice.supported, true);
  assert.equal(voice.start(), true);
  assert.equal(voice.isRecording(), true);
  assert.equal(latestInstance.lang, 'zh-CN');
  assert.equal(latestInstance.interimResults, true);
  assert.equal(latestInstance.continuous, true);

  // 中间结果 + 最终结果全量重建不重复叠加
  latestInstance.onresult({
    results: [
      { isFinal: false, 0: { transcript: '周三下午' } }
    ]
  });
  latestInstance.onresult({
    results: [
      { isFinal: true, 0: { transcript: '周三下午3点' } },
      { isFinal: false, 0: { transcript: '交实验报告' } }
    ]
  });
  assert.deepEqual(transcripts, [
    '帮我记一下：周三下午',
    '帮我记一下：周三下午3点交实验报告'
  ]);

  // 主动停止后释放麦克风、解绑回调，且即使外部持有旧回调引用也不会覆盖文本
  const savedOnResult = latestInstance.onresult;
  voice.stop();
  assert.equal(voice.isRecording(), false);
  assert.equal(latestInstance.stopped, true);
  assert.equal(latestInstance.onresult, null);
  savedOnResult({
    results: [{ isFinal: true, 0: { transcript: '迟到内容' } }]
  });
  assert.equal(transcripts.length, 2);

  // 再次启动并触发权限错误：应立即收敛状态，无需等待 onend 即可直接重录
  assert.equal(voice.start(), true);
  latestInstance.onerror({ error: 'not-allowed' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /麦克风权限/);
  assert.equal(voice.isRecording(), false);
  assert.equal(states[states.length - 1].rec, false);
  assert.equal(states[states.length - 1].hadError, true);
  // 立即再次 start 应直接成功（无需点两次）
  assert.equal(voice.start(), true);
  assert.equal(voice.isRecording(), true);
  voice.stop();
});

test('createVoiceController：覆盖 maxLength 截断、重复 start 幂等、toggle、aborted 静默与抛错回滚', () => {
  let shouldThrowStart = false;
  let lastInst = null;
  class FlakyRecognition {
    constructor() {
      this.aborted = false;
      lastInst = this;
    }
    start() {
      if (shouldThrowStart) throw new Error('boom');
    }
    abort() { this.aborted = true; }
  }

  const transcripts = [];
  const errors = [];
  const voice = createVoiceController({
    RecognitionCtor: FlakyRecognition,
    getBaseText: () => '前缀',
    onTranscript: (t) => transcripts.push(t),
    onError: (msg) => errors.push(msg),
    maxLength: 8
  });

  // toggle 开始 + 重复 start 幂等拦截
  assert.equal(voice.toggle(), true);
  assert.equal(voice.start(), false);

  // maxLength 截断
  lastInst.onresult({ results: [{ isFinal: true, 0: { transcript: '一二三四五六七八九十' } }] });
  assert.equal(transcripts[0], '前缀一二三四五六');

  // aborted 错误码静默不报错
  lastInst.onerror({ error: 'aborted' });
  assert.equal(errors.length, 0);
  assert.equal(voice.isRecording(), true);

  // toggle 停止优先调用 abort
  assert.equal(voice.toggle(), false);
  assert.equal(lastInst.aborted, true);

  // start() 抛错回滚后仍可再次正常启动
  shouldThrowStart = true;
  assert.equal(voice.start(), false);
  assert.equal(voice.isRecording(), false);
  assert.equal(errors.length, 1);

  shouldThrowStart = false;
  assert.equal(voice.start(), true);
  assert.equal(voice.isRecording(), true);
  voice.stop();
});

const ACTION_ITEMS = [
  { id: 't-math', text: '提交高数作业第三章', dueDate: '2026-12-16', deadline: '周三下午5点', state: 'todo', done: false, groupId: 'course' },
  { id: 't-sport', text: '运动会项目报名', dueDate: '2026-12-16', deadline: '周三', state: 'todo', done: false, groupId: 'default' },
  { id: 't-psych', text: '心理普查问卷填写', dueDate: '2026-12-16', deadline: '周三', state: 'confirm', done: false, groupId: 'default' },
  { id: 't-lab', text: '大物实验预习报告', dueDate: '2026-12-17', deadline: '周四', state: 'todo', done: false, groupId: 'course' }
];

test('extractLocalActions：支持冲突日一键错峰、标记完成、单条改期与待确认转正', () => {
  // 1. 冲突日错峰（2026-12-16 有 3 条扎堆，2026-12-17 已有 1 条，应优先挪 1 条至最空闲日 2026-12-18）
  const stagger = extractLocalActions('帮我把 2026-12-16 扎堆的 3 项任务错峰安排', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(stagger.length, 1, '3 项扎堆只需挪 1 条即可解除 ≥3 冲突');
  assert.equal(stagger[0].type, 'reschedule');
  assert.equal(stagger[0].oldDueDate, '2026-12-16');
  assert.equal(stagger[0].newDueDate, '2026-12-18', '应跳过已有 1 条的 12-17，优先选 0 负载的 12-18');
  assert.equal(stagger[0].targetId, 't-psych', '待确认项优先被错峰挪出，保留有具体时刻的正式项');

  // 2. 标记完成
  const comp1 = extractLocalActions('把高数作业标为已完成', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(comp1.length, 1);
  assert.equal(comp1[0].type, 'complete');
  assert.equal(comp1[0].targetId, 't-math');

  const comp2 = extractLocalActions('我交完高数作业了', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(comp2.length, 1);
  assert.equal(comp2[0].type, 'complete');
  assert.equal(comp2[0].targetId, 't-math');

  // 3. 单条改期（FIXED_NOW 为周日 2026-12-13，下周一即次日 2026-12-14）
  const resched = extractLocalActions('把运动会报名改到下周一', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(resched.length, 1);
  assert.equal(resched[0].type, 'reschedule');
  assert.equal(resched[0].targetId, 't-sport');
  assert.equal(resched[0].newDueDate, '2026-12-14');

  // 4. 待确认转正（单条 + 全部）
  const prom = extractLocalActions('把心理普查确认为正式待办', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(prom.length, 1);
  assert.equal(prom[0].type, 'promote');
  assert.equal(prom[0].targetId, 't-psych');

  const promAll = extractLocalActions('把所有待确认转为正式待办', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(promAll.length, 1);
  assert.equal(promAll[0].targetId, 't-psych');

  // 5. 普通疑问句不误触发任何动作
  assert.equal(extractLocalActions('高数作业改期了吗？', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW).length, 0);
  assert.equal(extractLocalActions('2026-12-16有哪些冲突？', ACTION_ITEMS, SAMPLE_GROUPS, 'all', FIXED_NOW).length, 0);
});

test('runAssistantStream：AI 流式跨 chunk 剥离 [[TODO_ACTIONS]] 并校验真实 targetId 与日期合法性', async () => {
  const chunks = [
    '已为你生成操作卡片，请逐条核对：\n[[TODO_',
    'ACTIONS]]' + JSON.stringify([
      { type: 'complete', refTag: '#1', reason: '已完成提交' },
      { type: 'reschedule', refTag: '#2', newDueDate: '2026-12-19', reason: '错峰至周六' },
      { type: 'promote', refTag: '#3', reason: '核实后转正' },
      { type: 'promote', refTag: '#1', reason: '已是正式待办应被过滤' },
      { type: 'complete', targetId: 'fake-not-exist', reason: '伪造ID必须拦截' },
      { type: 'reschedule', refTag: '#4', newDueDate: '2026-02-30', reason: '非法日历日期必须拦截' }
    ]),
    '[[/TODO_ACTIONS]]'
  ];

  const mockFetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  let streamedText = '';
  const actionEvents = [];
  const res = await runAssistantStream({
    message: '帮我处理一下这些任务',
    items: ACTION_ITEMS,
    groups: SAMPLE_GROUPS,
    activeGroupId: 'all',
    config: { deepseekApiKey: 'demo-test-token', aiModel: 'deepseek-flash' },
    fetchImpl: mockFetch,
    now: FIXED_NOW,
    onEvent: (event, data) => {
      if (event === 'delta') streamedText += data.delta;
      if (event === 'actions') actionEvents.push(data.actions);
    }
  });

  assert.equal(res.fallback, false);
  assert.ok(!streamedText.includes('TODO_ACTIONS'), '流式气泡文本绝不应泄露 [[TODO_ACTIONS]] 标记');
  assert.ok(!streamedText.includes('newDueDate'), '流式气泡文本绝不应泄露 JSON 字段');
  assert.equal(actionEvents.length, 1);
  assert.equal(res.actions.length, 3, '应精确放行 3 条合法操作并拦截 3 条非法/伪造操作');
  assert.deepEqual(res.actions.map((a) => a.type), ['complete', 'reschedule', 'promote']);
  assert.equal(res.actions[0].targetId, 't-math');
  assert.equal(res.actions[1].newDueDate, '2026-12-19');
  assert.equal(res.actions[2].targetId, 't-psych');
});

test('runAssistantStream：无 Key 本地兜底响应错峰排期并推送 event: actions', async () => {
  const events = [];
  const res = await runAssistantStream({
    message: '帮我把 2026-12-16 扎堆的 3 项任务错峰安排',
    items: ACTION_ITEMS,
    groups: SAMPLE_GROUPS,
    activeGroupId: 'all',
    config: { deepseekApiKey: '' },
    now: FIXED_NOW,
    onEvent: (event, data) => events.push({ event, data })
  });

  assert.equal(res.fallback, true);
  assert.equal(res.actions.length, 1);
  assert.equal(res.actions[0].type, 'reschedule');
  assert.ok(!/#\d+/.test(res.reply), '面向用户展示的本地回复不应暴露 #N 内部编号');
  assert.ok(res.refs.length >= 1, '去掉 #N 后仍应保留可跳转的 refs 列表');
  assert.ok(events.some((e) => e.event === 'actions' && e.data.actions.length === 1));
});

test('extractLocalActions：识别导出今日/本周/全部 .ics 意图并精准计算条数与文件名', () => {
  const icsItems = [
    ...ACTION_ITEMS,
    { id: 't-today-1', text: '参加800米体测', state: 'todo', done: false, dueDate: '2026-12-13', groupId: 'default' },
    { id: 't-today-2', text: '下午5点交实验预习报告', state: 'todo', done: false, dueDate: '2026-12-13', groupId: 'course' }
  ];

  const todayActs = extractLocalActions('帮我导出一下今日的ICS。', icsItems, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(todayActs.length, 1);
  assert.equal(todayActs[0].type, 'export_ics');
  assert.equal(todayActs[0].scope, 'today');
  assert.equal(todayActs[0].itemCount, 2);
  assert.deepEqual(todayActs[0].itemIds.sort(), ['t-today-1', 't-today-2']);
  assert.equal(todayActs[0].filename, '话里有事-2026-12-13.ics');

  const weekActs = extractLocalActions('把本周待办导出成日历文件发给我', icsItems, SAMPLE_GROUPS, 'all', FIXED_NOW);
  assert.equal(weekActs.length, 1);
  assert.equal(weekActs[0].scope, 'week');
  assert.ok(weekActs[0].itemCount >= 5);
  assert.ok(weekActs[0].filename.endsWith('.ics'));
});

test('runAssistantStream：支持 AI 流式 [[TODO_ACTIONS]] export_ics 且模型漏发标记时服务端兜底补发', async () => {
  const icsItems = [
    { id: 't-today-1', text: '参加800米体测', state: 'todo', done: false, dueDate: '2026-12-13', groupId: 'default' },
    { id: 't-future', text: '提交大物报告', state: 'todo', done: false, dueDate: '2026-12-25', groupId: 'course' }
  ];

  // 场景 A：模型按规范输出 export_ics 动作块
  const mockStreamA = async () => {
    const encoder = new TextEncoder();
    const chunks = [
      '今天有 1 项待办（#1 参加800米体测），点击下方卡片即可下载标准 .ics 文件。\n[[TODO_ACTIONS]]',
      JSON.stringify([{ type: 'export_ics', scope: 'today', reason: '今日日程导出' }]),
      '[[/TODO_ACTIONS]]'
    ];
    const stream = new ReadableStream({
      start(c) {
        for (const s of chunks) c.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`));
        c.enqueue(encoder.encode('data: [DONE]\n\n'));
        c.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const resA = await runAssistantStream({
    message: '帮我导出今日的ICS',
    items: icsItems,
    groups: SAMPLE_GROUPS,
    activeGroupId: 'all',
    config: { deepseekApiKey: 'demo-test-token', aiModel: 'deepseek-flash' },
    fetchImpl: mockStreamA,
    now: FIXED_NOW
  });
  assert.equal(resA.actions.length, 1);
  assert.equal(resA.actions[0].type, 'export_ics');
  assert.deepEqual(resA.actions[0].itemIds, ['t-today-1']);
  assert.equal(resA.actions[0].filename, '话里有事-2026-12-13.ics');

  // 场景 B：模型漏发 [[TODO_ACTIONS]] 却在正文手写 VCALENDAR，服务端自动兜底补发标准下载卡
  const mockStreamB = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'BEGIN:VCALENDAR\nEND:VCALENDAR' } }] })}\n\n`));
        c.enqueue(encoder.encode('data: [DONE]\n\n'));
        c.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const resB = await runAssistantStream({
    message: '帮我导出今日的ICS',
    items: icsItems,
    groups: SAMPLE_GROUPS,
    activeGroupId: 'all',
    config: { deepseekApiKey: 'demo-test-token', aiModel: 'deepseek-flash' },
    fetchImpl: mockStreamB,
    now: FIXED_NOW
  });
  assert.equal(resB.actions.length, 1);
  assert.equal(resB.actions[0].type, 'export_ics');
  assert.deepEqual(resB.actions[0].itemIds, ['t-today-1']);
});
