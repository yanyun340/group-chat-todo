import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStreamSlots, renderStreamItemHTML, initPipeline } from '../src/ui/pipeline.js';

function createMockElement(extra = {}) {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    hidden: false,
    textContent: '',
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c)
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    trigger(type, event = {}) {
      const fn = listeners.get(type);
      if (fn) fn(event);
    },
    querySelector(sel) {
      return extra.children?.[sel] || null;
    },
    ...extra
  };
  return el;
}

function createStepEl(num) {
  const badge = createMockElement({ textContent: num });
  const desc = createMockElement({ textContent: '' });
  return {
    el: createMockElement({
      dataset: { state: 'pending', num },
      children: {
        '.pipeline__step-badge': badge,
        '.pipeline__step-desc': desc
      }
    }),
    badge,
    desc
  };
}

function createPipelineHarness(opts = {}) {
  const step1 = createStepEl('01');
  const step2 = createStepEl('02');
  const step3 = createStepEl('03');
  const focusedIds = [];

  const dom = {
    pipelineEl: createMockElement({ hidden: true }),
    pipelineStatusEl: createMockElement(),
    pipelineCountEl: createMockElement(),
    pipelineModelEl: createMockElement(),
    pipelineQuotaEl: createMockElement({ hidden: true }),
    pipelineCloseBtn: createMockElement(),
    pipelineStepPrefilterEl: step1.el,
    pipelineStepLlmEl: step2.el,
    pipelineStepVerifyEl: step3.el,
    pipelineThoughtEl: createMockElement({ hidden: true }),
    pipelineThoughtBodyEl: createMockElement(),
    pipelineHallucinationEl: createMockElement({ hidden: true }),
    pipelineFallbackEl: createMockElement({ hidden: true }),
    pipelineStreamEl: createMockElement({ hidden: true }),
    pipelineStreamSubEl: createMockElement(),
    pipelineStreamCloseBtn: createMockElement(),
    pipelineStreamListEl: createMockElement(),
    pipelineStreamMoreEl: createMockElement({ hidden: true })
  };

  const state = {
    groups: [
      { id: 'g1', name: '计科2401班群' }
    ]
  };

  const ctrl = initPipeline({
    dom,
    state,
    focusItem: (id) => focusedIds.push(id),
    pipelineCollapseFadeMs: opts.collapseFadeMs ?? 10
  });

  return { ctrl, dom, steps: { step1, step2, step3 }, focusedIds };
}

test('buildStreamSlots：正确计算 0/1/2/3/5 条时的实卡与虚线占位槽', () => {
  const s0 = buildStreamSlots([]);
  assert.deepEqual(s0.visibleItems, []);
  assert.deepEqual(s0.placeholders, [1, 2]);
  assert.equal(s0.overflowCount, 0);

  const s1 = buildStreamSlots([{ id: 'a' }]);
  assert.equal(s1.visibleItems.length, 1);
  assert.deepEqual(s1.placeholders, [2, 3]);
  assert.equal(s1.overflowCount, 0);

  const s2 = buildStreamSlots([{ id: 'a' }, { id: 'b' }]);
  assert.equal(s2.visibleItems.length, 2);
  assert.deepEqual(s2.placeholders, [3]);
  assert.equal(s2.overflowCount, 0);

  const s3 = buildStreamSlots([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.equal(s3.visibleItems.length, 3);
  assert.deepEqual(s3.placeholders, []);
  assert.equal(s3.overflowCount, 0);

  const s5 = buildStreamSlots([{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }, { id: '5' }]);
  assert.deepEqual(s5.visibleItems.map((i) => i.id), ['1', '2', '3', '4', '5']);
  assert.deepEqual(s5.placeholders, []);
  assert.equal(s5.overflowCount, 2);
  assert.equal(s5.scrollable, true);
  assert.equal(s5.total, 5);
});

test('renderStreamItemHTML：动态属性与文案严格转义防止 XSS', () => {
  const html = renderStreamItemHTML({
    id: 'id" onclick="alert(1)',
    text: '<img src=x onerror=alert(1)> 交报告',
    type: 'task',
    state: 'todo',
    deadline: '明天<script>x</script>',
    evidence: '<b>明天交</b>',
    line: 3,
    source: '班长"A'
  }, { groupName: '计科<1>群' });

  assert.doesNotMatch(html, /<img /);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /data-id="id&quot; onclick=&quot;alert\(1\)"/);
  assert.match(html, /原文第 3 行：「&lt;b&gt;明天交&lt;\/b&gt;」/);
  assert.match(html, /班长&quot;A · 计科&lt;1&gt;群/);
});

test('initPipeline：完整流式提取状态机、预览写入、完成后保留清单并由用户点 × 关闭', async () => {
  const { ctrl, dom, steps, focusedIds } = createPipelineHarness({
    collapseFadeMs: 15
  });

  ctrl.start({ modelLabel: 'deepseek-flash' });
  assert.equal(dom.pipelineEl.hidden, false);
  assert.equal(dom.pipelineEl.dataset.status, 'running');
  assert.equal(dom.pipelineStatusEl.textContent, '正在边看边梳理…');
  assert.equal(dom.pipelineStreamEl.hidden, false);
  assert.match(dom.pipelineStreamListEl.innerHTML, /等待 AI 写入第 1 条待办…/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /等待 AI 写入第 2 条待办…/);

  ctrl.onStep({ stage: 'prefilter', status: 'done', summary: '已跳过 6 条闲聊' });
  assert.equal(steps.step1.el.dataset.state, 'done');
  assert.equal(steps.step1.badge.textContent, '✓');
  assert.equal(steps.step1.desc.textContent, '已跳过 6 条闲聊');

  ctrl.onStep({ stage: 'llm', status: 'running', summary: '正在理解口语时间…' });
  assert.equal(steps.step2.el.dataset.state, 'running');
  assert.equal(steps.step2.badge.textContent, '02');

  ctrl.onThought('正在通读群聊消息…');
  assert.equal(dom.pipelineThoughtEl.hidden, false);
  assert.equal(dom.pipelineThoughtBodyEl.textContent, '正在通读群聊消息…');

  ctrl.onItem({
    id: 'todo-1',
    text: '交高数作业（第 6 章）',
    type: 'task',
    state: 'todo',
    deadline: '明天下午5点',
    evidence: '明天下午5点前交高数作业，别忘',
    line: 3,
    source: '班长',
    groupId: 'g1'
  });
  assert.match(dom.pipelineCountEl.innerHTML, /<strong>1<\/strong>/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /交高数作业/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /班长 · 计科2401班群/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /等待 AI 写入第 2 条待办…/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /等待 AI 写入第 3 条待办…/);

  // 模拟点击预览卡触发 focusItem
  dom.pipelineStreamListEl.trigger('click', {
    target: {
      closest: (sel) => (sel === '.pipeline__stream-item' ? { dataset: { id: 'todo-1' } } : null)
    }
  });
  assert.deepEqual(focusedIds, ['todo-1']);

  // 完成提取后，移除虚线等待槽但保持清单常驻不自动消失
  ctrl.onDone({ total: 1, usedModel: 'deepseek-flash', quotaRemaining: 8, fallback: false });
  assert.equal(dom.pipelineEl.dataset.status, 'done');
  assert.equal(dom.pipelineStatusEl.textContent, '梳理完成');
  assert.equal(dom.pipelineQuotaEl.hidden, false);
  assert.equal(dom.pipelineStreamEl.hidden, false);
  assert.doesNotMatch(dom.pipelineStreamListEl.innerHTML, /等待 AI 写入/);
  assert.match(dom.pipelineStreamSubEl.textContent, /本次整理 1 条（新增 1 条）/);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(dom.pipelineStreamEl.hidden, false);

  // 点击 × 手动关闭本次写入清单（顶部梳理卡仍保留）
  dom.pipelineStreamCloseBtn.trigger('click');
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(dom.pipelineStreamEl.hidden, true);
  assert.equal(dom.pipelineEl.hidden, false);
});

test('initPipeline：降级回滚清零与再次 start 可打断手动关闭动画', async () => {
  const { ctrl, dom, steps } = createPipelineHarness({
    collapseFadeMs: 30
  });

  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onItem({ id: 'a', text: '临时项', type: 'task', state: 'todo' });
  ctrl.resetStream();
  assert.match(dom.pipelineCountEl.innerHTML, /<strong>0<\/strong>/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /等待 AI 写入第 1 条待办…/);

  ctrl.onStep({ stage: 'llm', status: 'skipped', summary: '已切换本地规则引擎' });
  assert.equal(steps.step2.badge.textContent, '–');

  ctrl.onFallback({ reason: '未配置 API Key' });
  assert.equal(dom.pipelineStatusEl.textContent, '本地规则梳理');
  assert.equal(dom.pipelineStreamEl.hidden, true);

  // 点 × 触发淡出定时器 -> 立刻再次 start 必须打断旧关闭定时器
  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onItem({ id: 'b', text: '提交实验报告', type: 'task', state: 'todo' });
  ctrl.onDone({ total: 1, usedModel: 'deepseek-flash', fallback: false });
  dom.pipelineStreamCloseBtn.trigger('click');

  ctrl.start({ modelLabel: 'deepseek-flash' });
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(dom.pipelineStreamEl.hidden, false);
  assert.equal(dom.pipelineEl.dataset.status, 'running');
});

test('initPipeline 盲审回归：仅新条目挂 --enter、重复 id 不重复计数、0 条/降级/hide 安全收口与减弱动效立即关闭', async () => {
  const { ctrl, dom } = createPipelineHarness({
    collapseFadeMs: 40
  });

  // R1：第 1 条首次进入带 --enter；第 2 条到达时第 1 条不再带 --enter，仅第 2 条带 --enter
  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onItem({ id: 'first-1', text: '提交作业', type: 'task', state: 'todo' });
  assert.match(dom.pipelineStreamListEl.innerHTML, /pipeline__stream-item--enter" data-id="first-1"/);

  ctrl.onItem({ id: 'second-2', text: '参加答辩', type: 'task', state: 'todo' });
  assert.doesNotMatch(dom.pipelineStreamListEl.innerHTML, /pipeline__stream-item--enter" data-id="first-1"/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /pipeline__stream-item--enter" data-id="second-2"/);

  // 重复 id 原地更新不累加计数
  ctrl.onItem({ id: 'second-2', text: '参加答辩（更新）', type: 'task', state: 'todo' });
  assert.match(dom.pipelineCountEl.innerHTML, /<strong>2<\/strong>/);

  // 0 条 onDone 立即隐藏流式预览区
  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onDone({ total: 0, usedModel: 'deepseek-flash', fallback: false });
  assert.equal(dom.pipelineStreamEl.hidden, true);

  // R3：hide() 立即隐藏整卡与预览区并清理关闭定时器
  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onItem({ id: 'x1', text: '待办A', type: 'task', state: 'todo' });
  ctrl.onDone({ total: 1, usedModel: 'deepseek-flash', fallback: false });
  ctrl.hide();
  assert.equal(dom.pipelineEl.hidden, true);
  assert.equal(dom.pipelineStreamEl.hidden, true);

  // prefers-reduced-motion: reduce 下点击 × 立即隐藏预览区（无延迟）
  const origMatchMedia = globalThis.matchMedia;
  try {
    globalThis.matchMedia = () => ({ matches: true });
    ctrl.start({ modelLabel: 'deepseek-flash' });
    ctrl.onItem({ id: 'rm-1', text: '减弱动效条目', type: 'task', state: 'todo' });
    ctrl.onDone({ total: 1, usedModel: 'deepseek-flash', fallback: false });
    assert.equal(dom.pipelineStreamEl.hidden, false);
    dom.pipelineStreamCloseBtn.trigger('click');
    assert.equal(dom.pipelineStreamEl.hidden, true);
  } finally {
    globalThis.matchMedia = origMatchMedia;
  }

  // 重复条目与转正条目状态徽章 + 多于 3 条全量保留可滚动提示
  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onItem({ id: 'm1', text: '事项1', type: 'task', state: 'todo' }, { status: 'added' });
  ctrl.onItem({ id: 'm2', text: '事项2', type: 'task', state: 'todo' }, { status: 'duplicate' });
  ctrl.onItem({ id: 'm3', text: '事项3', type: 'task', state: 'todo' }, { status: 'upgraded' });
  ctrl.onItem({ id: 'm4', text: '事项4', type: 'task', state: 'todo' }, { status: 'added' });
  ctrl.onDone({ total: 4, usedModel: 'deepseek-flash', fallback: false });

  assert.match(dom.pipelineStreamListEl.innerHTML, /data-id="m1"/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /data-id="m4"/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /清单已有 · 已跳过/);
  assert.match(dom.pipelineStreamListEl.innerHTML, /已转待办/);
  assert.match(dom.pipelineStreamSubEl.textContent, /新增 2 条 · 1 条转待办 · 1 条清单已有已跳过/);
  assert.equal(dom.pipelineStreamMoreEl.hidden, false);
  assert.match(dom.pipelineStreamMoreEl.textContent, /共 4 条待办，可在上方列表上下滑动查看全部/);

  // 批内重复命中本次刚新增的同一 id 时，不得降级覆写为「清单已有」且总数与列表一致
  ctrl.start({ modelLabel: 'deepseek-flash' });
  ctrl.onItem({ id: 'same-batch-1', text: '提交设计方案', type: 'task', state: 'todo' }, { status: 'added' });
  ctrl.onItem({ id: 'same-batch-1', text: '把设计方案提交上去', type: 'task', state: 'todo' }, { status: 'duplicate' });
  ctrl.onDone({ total: 2, usedModel: 'deepseek-flash', fallback: false });
  assert.doesNotMatch(dom.pipelineStreamListEl.innerHTML, /清单已有 · 已跳过/);
  assert.match(dom.pipelineCountEl.innerHTML, /<strong>1<\/strong>/);
  assert.match(dom.pipelineStreamSubEl.textContent, /新增 1 条/);

  // 防御性校验：缺失 pipelineFallbackEl 时 onFallback 仍正常更新状态并收起预览区
  const domNoFallback = {
    pipelineEl: createMockElement({ hidden: true }),
    pipelineStatusEl: createMockElement(),
    pipelineModelEl: createMockElement(),
    pipelineStreamEl: createMockElement({ hidden: true }),
    pipelineStreamListEl: createMockElement()
  };
  const ctrl2 = initPipeline({ dom: domNoFallback });
  ctrl2.start({ modelLabel: 'deepseek-flash' });
  ctrl2.onFallback({ reason: '无 Key' });
  assert.equal(domNoFallback.pipelineStatusEl.textContent, '本地规则梳理');
  assert.equal(domNoFallback.pipelineStreamEl.hidden, true);
});

