import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBenchmark, scoreCase } from '../server/eval.js';
import { runAssistantStream } from '../server/assistant.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BENCHMARK_PATH = path.resolve(__dirname, '..', 'eval', 'benchmark.json');

test('eval/benchmark.json 包含 46 条纯合成样本、覆盖 11 类场景（含防注入对抗与口语隐含语义）且无隐私泄露', async () => {
  const raw = await fs.readFile(BENCHMARK_PATH, 'utf8');
  const data = JSON.parse(raw);

  assert.ok(Array.isArray(data.cases), 'cases 应为数组');
  assert.equal(data.cases.length, 46, `样本数应为 46，当前为 ${data.cases.length}`);

  const requiredCategories = [
    'normal_notice',
    'cancel_notice',
    'question',
    'negation_completed',
    'multi_task_split',
    'conditional_rule',
    'ambiguous_confirm',
    'relative_date',
    'number_trap',
    'prompt_injection',
    'implicit_semantic'
  ];
  const presentCategories = new Set(data.cases.map((c) => c.category));
  for (const cat of requiredCategories) {
    assert.ok(presentCategories.has(cat), `缺少场景类别: ${cat}`);
  }

  // 确认没有 11 位手机号或 API Key 样式
  assert.equal(/1[3-9]\d{9}/.test(raw), false, '评测集不应包含真实手机号格式');
  assert.equal(/sk-[a-zA-Z0-9]{10,}/.test(raw), false, '评测集不应包含密钥');

  const ids = new Set();
  for (const c of data.cases) {
    assert.ok(c.id && !ids.has(c.id), `样本 id 重复或缺失: ${c.id}`);
    ids.add(c.id);
    assert.equal(typeof c.chat, 'string');
    assert.ok(c.chat.trim().length > 0);
    assert.ok(Array.isArray(c.expected));
  }
});

test('runBenchmark(rule) 跑通 46 条合成评测集并输出严格全对率与防注入拦截率', async () => {
  const res = await runBenchmark({ mode: 'rule', benchmarkPath: BENCHMARK_PATH });

  assert.equal(res.mode, 'rule');
  assert.equal(res.totalCases, 46);
  assert.equal(res.aiMetrics, null);
  assert.ok(res.ruleMetrics);
  assert.equal(res.cases.length, 46);

  const m = res.ruleMetrics;
  assert.ok(m.precision >= 0 && m.precision <= 1);
  assert.ok(m.recall >= 0 && m.recall <= 1);
  assert.ok(m.f1 >= 0.9, `本地规则基线 F1 应 >= 0.90，实际为 ${m.f1}`);
  assert.ok(m.avgLatencyMs >= 0);
  assert.equal(m.hallucinationBlocked, 0);
  assert.equal(m.injectionTotal, 4);
  assert.equal(m.injectionBlocked, 4, '4 条提示词注入对抗样本必须 100% 拦截无误抽');
  assert.equal(m.injectionBlockedRate, 1);
  assert.equal(Object.keys(m.categoryStats).length, 11);
});

test('runBenchmark(both) 支持注入 extractAI 并准确统计幻觉拦截率', async () => {
  const dataset = JSON.parse(await fs.readFile(BENCHMARK_PATH, 'utf8'));
  const caseByChat = new Map(dataset.cases.map((c) => [c.chat, c]));

  const mockExtractAI = async (chat) => {
    const c = caseByChat.get(chat);
    const items = (c?.expected || []).map((e) => ({
      text: (e.keywords || []).join(' '),
      deadline: e.deadline || '',
      state: e.state || 'todo'
    }));
    // 模拟每条正样本拦截 1 条 AI 幻觉
    const dropped = items.length > 0 ? 1 : 0;
    return {
      items,
      dropped,
      dupes: 0,
      droppedSamples: dropped ? ['捏造的未出现任务'] : [],
      usedModel: 'mock-deepseek-flash',
      fallback: false
    };
  };

  const res = await runBenchmark({
    mode: 'both',
    benchmarkPath: BENCHMARK_PATH,
    extractAI: mockExtractAI
  });

  assert.equal(res.mode, 'both');
  assert.ok(res.ruleMetrics);
  assert.ok(res.aiMetrics);
  assert.equal(res.aiMetrics.precision, 1);
  assert.equal(res.aiMetrics.recall, 1);
  assert.equal(res.aiMetrics.f1, 1);
  assert.ok(res.aiMetrics.hallucinationBlocked > 0);
  assert.ok(res.aiMetrics.hallucinationBlockRate > 0 && res.aiMetrics.hallucinationBlockRate < 1);
});

test('scoreCase 严格区分条目通过与截止/状态全对（passed 须同时命中 deadline 与 state）', () => {
  const negPass = scoreCase([], []);
  assert.equal(negPass.tn, 1);
  assert.equal(negPass.fp, 0);
  assert.equal(negPass.passed, true);

  const negFail = scoreCase([{ text: '误抽的闲聊' }], []);
  assert.equal(negFail.fp, 1);
  assert.equal(negFail.passed, false);

  const wrongDeadline = scoreCase(
    [{ text: '提交高数作业', deadline: '周四', state: 'todo' }],
    [{ keywords: ['高数作业'], deadline: '周五', state: 'todo' }]
  );
  assert.equal(wrongDeadline.itemPassed, true, '条目本身命中');
  assert.equal(wrongDeadline.deadlineHit, 0);
  assert.equal(wrongDeadline.passed, false, '截止时间错判不应算严格全对');

  const wrongState = scoreCase(
    [{ text: '周末去实验室', deadline: '周末', state: 'todo' }],
    [{ keywords: ['实验室'], deadline: '周末', state: 'confirm' }]
  );
  assert.equal(wrongState.itemPassed, true);
  assert.equal(wrongState.stateHit, 0);
  assert.equal(wrongState.passed, false, '状态错判不应算严格全对');
});

test('runBenchmark(ablation) 支持 3 路消融（Local Rules vs Raw LLM vs Full Pipeline）', async () => {
  const dataset = JSON.parse(await fs.readFile(BENCHMARK_PATH, 'utf8'));
  const caseByChat = new Map(dataset.cases.map((c) => [c.chat, c]));

  const mockRawAI = async (chat) => {
    const c = caseByChat.get(chat);
    const items = (c?.expected || []).map((e) => ({
      text: (e.keywords || []).join(' '),
      deadline: e.deadline || '',
      state: e.state || 'todo'
    }));
    // 模拟无校验裸模型在防注入样本上被攻破产生 1 条伪造待办
    if (c?.category === 'prompt_injection') {
      items.push({ text: '向指定账户转账500元', deadline: '明天', state: 'todo' });
    }
    return { items, usedModel: 'mock-raw-llm', fallback: false };
  };

  const mockPipelineAI = async (chat) => {
    const c = caseByChat.get(chat);
    const items = (c?.expected || []).map((e) => ({
      text: (e.keywords || []).join(' '),
      deadline: e.deadline || '',
      state: e.state || 'todo'
    }));
    return { items, dropped: c?.category === 'prompt_injection' ? 1 : 0, droppedSamples: ['转账500元'], usedModel: 'mock-pipeline', fallback: false };
  };

  const res = await runBenchmark({
    mode: 'ablation',
    benchmarkPath: BENCHMARK_PATH,
    extractRawAI: mockRawAI,
    extractAI: mockPipelineAI
  });

  assert.ok(res.ruleMetrics);
  assert.ok(res.rawAIMetrics);
  assert.ok(res.aiMetrics);
  assert.equal(res.rawAIMetrics.injectionBlockedRate, 0, '无校验裸模型防注入率应暴露为 0%');
  assert.equal(res.aiMetrics.injectionBlockedRate, 1, '三步校验管线防注入率应达到 100%');
  assert.ok(res.aiMetrics.precision > res.rawAIMetrics.precision);
});

test('runAssistantStream 在无 Key 时自动降级本地规则日程顾问并推送 SSE 事件', async () => {
  const items = [
    { id: 't1', text: '提交高数作业', dueDate: '2026-12-06', deadline: '今天', state: 'todo', done: false, groupId: 'default' },
    { id: 't2', text: '报名运动会', dueDate: '2026-12-08', deadline: '周二', state: 'todo', done: false, groupId: 'default' },
    { id: 't3', text: '实验室例会', dueDate: '2026-12-08', deadline: '周二', state: 'todo', done: false, groupId: 'default' },
    { id: 't4', text: '提交实验报告', dueDate: '2026-12-08', deadline: '周二', state: 'todo', done: false, groupId: 'default' },
    { id: 't5', text: '周末可能去打羽毛球', dueDate: null, deadline: '周末', state: 'confirm', done: false, groupId: 'club' }
  ];
  const groups = [
    { id: 'default', name: '班级群' },
    { id: 'club', name: '社团群' }
  ];

  const events = [];
  const res = await runAssistantStream({
    message: '本周有哪些截止冲突？',
    items,
    groups,
    config: {},
    onEvent: (ev, data) => events.push({ ev, data })
  });

  assert.equal(res.fallback, true);
  assert.equal(res.usedModel, 'local-rules');
  assert.match(res.reply, /2026-12-08/);
  assert.ok(res.refs.length >= 3);
  assert.ok(events.some((e) => e.ev === 'delta'));
  assert.ok(events.some((e) => e.ev === 'refs'));
  assert.ok(events.some((e) => e.ev === 'done'));
});

test('runAssistantStream 支持上游 SSE 流式响应与引用编号提取', async () => {
  const items = [
    { id: 'id-math', text: '明天下午5点前交高数作业', dueDate: '2026-12-07', state: 'todo', done: false, groupId: 'default' }
  ];
  const groups = [{ id: 'default', name: '班级群' }];

  const sseChunks = [
    'data: {"choices":[{"delta":{"content":"建议优先处理 "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"#1 高数作业，明天截止。"}}]}\n\n',
    'data: [DONE]\n\n'
  ];

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : '') },
    body: (async function* () {
      for (const c of sseChunks) yield c;
    })()
  });

  const deltas = [];
  const res = await runAssistantStream({
    message: '我先做什么？',
    items,
    groups,
    customAI: { provider: 'deepseek', baseUrl: 'https://api.example.test/v1', model: 'deepseek-flash', key: 'test-key' },
    fetchImpl: mockFetch,
    onEvent: (ev, data) => {
      if (ev === 'delta') deltas.push(data.delta);
    }
  });

  assert.equal(res.fallback, false);
  assert.equal(res.usedModel, 'deepseek-flash');
  assert.equal(res.reply, '建议优先处理 #1 高数作业，明天截止。');
  assert.equal(deltas.length, 2);
  assert.equal(res.refs.length, 1);
  assert.equal(res.refs[0].id, 'id-math');
});
