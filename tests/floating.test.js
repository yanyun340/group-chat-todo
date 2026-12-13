import test from 'node:test';
import assert from 'node:assert/strict';
import { selectUpcomingItems, applyFloatingItemAction, copyStylesToDocument } from '../src/ui/floating.js';
import { nextThemeName } from '../src/ui/theme.js';
import { getWorkspaceHeaders } from '../src/store/state.js';

const SAMPLE = [
  { id: '1', text: '昨天未交的实验报告', dueDate: '2026-12-06', state: 'todo', done: false, relevant: false, groupId: 'g1' },
  { id: '2', text: '昨天已完成的旧任务', dueDate: '2026-12-06', state: 'todo', done: true, relevant: true, groupId: 'g1' },
  { id: '3', text: '今天普通待办', dueDate: '2026-12-07', state: 'todo', done: false, relevant: false, groupId: 'g1' },
  { id: '4', text: '今天与我相关的待办', dueDate: '2026-12-07', state: 'todo', done: false, relevant: true, groupId: 'g2' },
  { id: '5', text: '今天待确认', dueDate: '2026-12-07', state: 'confirm', done: false, relevant: true, groupId: 'g1' },
  { id: '6', text: '今天已完成', dueDate: '2026-12-07', state: 'todo', done: true, relevant: false, groupId: 'g1' },
  { id: '7', text: '明天上午开会', dueDate: '2026-12-08', state: 'todo', done: false, relevant: true, groupId: 'g2' },
  { id: '8', text: '后天截止', dueDate: '2026-12-09', state: 'todo', done: false, relevant: true, groupId: 'g1' },
  { id: '9', text: '未排期条目', dueDate: null, state: 'todo', done: false, relevant: false, groupId: 'g1' },
  { id: '10', text: '更早逾期的作业', dueDate: '2026-12-04', state: 'todo', done: false, relevant: false, groupId: 'g2' }
];

test('selectUpcomingItems 按已逾期/今天/明天正确分组并排序', () => {
  const res = selectUpcomingItems(SAMPLE, {
    today: '2026-12-07',
    tomorrow: '2026-12-08',
    groupId: 'all',
    showDone: false
  });

  assert.equal(res.today, '2026-12-07');
  assert.equal(res.tomorrow, '2026-12-08');
  // 逾期仅保留未完成，且按日期从早到晚
  assert.deepEqual(res.overdue.map((i) => i.id), ['10', '1']);
  // 今天：todo 且 relevant 优先于普通 todo，再优先于 confirm；不含已完成
  assert.deepEqual(res.todayItems.map((i) => i.id), ['4', '3', '5']);
  // 明天：仅包含 12-08，排除后天与未排期
  assert.deepEqual(res.tomorrowItems.map((i) => i.id), ['7']);
  assert.equal(res.totalOpen, 6);
  assert.equal(res.totalCount, 6);
});

test('selectUpcomingItems 支持 showDone 与按群过滤', () => {
  const res = selectUpcomingItems(SAMPLE, {
    today: '2026-12-07',
    groupId: 'g1',
    showDone: true
  });

  // g1 逾期仍不包含已完成旧任务(id=2)
  assert.deepEqual(res.overdue.map((i) => i.id), ['1']);
  // g1 今天包含已完成(id=6)且排在末尾
  assert.deepEqual(res.todayItems.map((i) => i.id), ['3', '5', '6']);
  // g1 明天无待办
  assert.deepEqual(res.tomorrowItems.map((i) => i.id), []);
  assert.equal(res.totalOpen, 3);
  assert.equal(res.totalCount, 4);
});

test('selectUpcomingItems 空输入容错', () => {
  const res = selectUpcomingItems([], { today: '2026-12-07' });
  assert.equal(res.tomorrow, '2026-12-08');
  assert.equal(res.totalOpen, 0);
  assert.equal(res.totalCount, 0);
});

test('applyFloatingItemAction 勾选完成同步刷新群组与详情，点击条目通过 focusItem 不直接改写 activeGroupId', () => {
  const item = { id: 'it-1', text: '提交作业', groupId: 'g2', state: 'todo', done: false };
  const state = { activeGroupId: 'g1', selectedId: 'it-1', items: [item] };
  const calls = [];

  applyFloatingItemAction('toggle', item, {
    state,
    save: () => calls.push('save'),
    renderGroups: () => calls.push('renderGroups'),
    renderAll: () => calls.push('renderAll'),
    renderDetail: (it) => calls.push('renderDetail:' + it.id),
    announce: () => calls.push('announce')
  });

  assert.equal(item.done, true);
  assert.ok(typeof item.doneAt === 'number');
  assert.ok(typeof item.updatedAt === 'number');
  assert.deepEqual(calls, ['save', 'renderGroups', 'renderAll', 'renderDetail:it-1', 'announce']);

  // 点击跨群条目应委托给 focusItem，而不是绕过 switchGroup 直接修改 activeGroupId
  const focused = [];
  applyFloatingItemAction('focus', item, {
    state,
    focusItem: (id) => focused.push(id),
    selectItem: () => focused.push('raw-select')
  });
  assert.deepEqual(focused, ['it-1']);
  assert.equal(state.activeGroupId, 'g1');
});

test('getWorkspaceHeaders 保留基础请求头并在无浏览器 location 环境下安全降级', () => {
  const hdrs = getWorkspaceHeaders({ 'Content-Type': 'application/json' });
  assert.equal(hdrs['Content-Type'], 'application/json');
});

test('copyStylesToDocument 同步内联同源样式规则并仅对跨域样式表回退 link（消除悬浮窗 FOUC）', () => {
  const appended = [];
  const targetDoc = {
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tag, rel: '', href: '', textContent: '' })
  };
  const sourceDoc = {
    styleSheets: [
      {
        href: 'https://example.com/styles.css',
        cssRules: [{ cssText: '.pip-body { background: var(--bg); }' }]
      },
      {
        href: 'https://fonts.googleapis.com/css2?family=Noto',
        get cssRules() { throw new Error('SecurityError'); }
      }
    ],
    querySelectorAll: () => [
      { href: 'https://example.com/styles.css' },
      { href: 'https://fonts.googleapis.com/css2?family=Noto' }
    ]
  };

  const res = copyStylesToDocument(targetDoc, sourceDoc);
  assert.equal(res.inlined, 1);
  assert.equal(res.linked, 1);
  assert.equal(appended.length, 2);
  assert.equal(appended[0].tag, 'style');
  assert.match(appended[0].textContent, /\.pip-body/);
  assert.equal(appended[1].tag, 'link');
  assert.equal(appended[1].href, 'https://fonts.googleapis.com/css2?family=Noto');
});

test('nextThemeName 按 paper -> kraft -> ink -> paper 稳定循环切换', () => {
  assert.equal(nextThemeName('paper'), 'kraft');
  assert.equal(nextThemeName('kraft'), 'ink');
  assert.equal(nextThemeName('ink'), 'paper');
  assert.equal(nextThemeName('unknown'), 'paper');
});
