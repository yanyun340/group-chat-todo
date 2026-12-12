import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLocalDrafts, runAssistantStream } from '../server/assistant.js';
import { AI_PRESETS } from '../src/rules/constants.js';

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
