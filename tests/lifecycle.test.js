import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  HISTORY_MAX_ITEMS,
  normalizeStoreData,
  sanitizeHistoryEvent,
  sanitizeItem,
  trimHistoryList
} from '../src/rules/normalizer.js';
import {
  CONFLICT_THRESHOLD,
  analyzeItemEvidence,
  applyCancel,
  applyComplete,
  applyDueDateChange,
  applyPromote,
  applyReopen,
  applyReschedule,
  applyRestore,
  applyTitleEdit,
  applyToggleDone,
  buildTimelineEntries,
  deriveScheduleStatus,
  ensureCreatedHistory,
  formatEffectiveDeadline,
  getItemStatusLabel,
  isItemActive
} from '../src/rules/lifecycle.js';
import { createAppServer } from '../server/index.js';
import { createStorage } from '../server/storage.js';
import { handleMcpRequest } from '../server/mcp.js';
import { generateICS } from '../server/ics.js';
import { generateDigest } from '../server/digest.js';
import { buildContextSummary } from '../server/assistant-actions.js';
import { mergeWorkspaceWithServer } from '../server/http-utils.js';
import { detectChatChanges } from '../src/rules/changes.js';
import { renderStreamItemHTML } from '../src/ui/pipeline.js';

function makeBaseItem(overrides = {}) {
  return {
    id: 'todo_1',
    text: '周五17:00前把高数作业电子版发群文件',
    deadline: '周五17:00前',
    dueDate: '2026-12-25',
    dueDateSource: 'auto',
    source: '班长',
    relevant: true,
    type: 'task',
    state: 'todo',
    done: false,
    conditions: [],
    reasons: ['命中动作词'],
    highlights: ['周五17:00前', '发群文件'],
    evidence: '这周五17:00前把高数作业电子版发群文件',
    raw: '班长 14:20 @全体成员 这周五17:00前把高数作业电子版发群文件',
    line: 1,
    aiExtracted: true,
    groupId: 'default',
    importedAt: 1766200000000,
    ...overrides
  };
}

test('normalizer 白名单拦截非法 history 事件与整对象污染', () => {
  assert.equal(sanitizeHistoryEvent({ action: 'hacked', source: 'user', detail: 'x' }), null);
  assert.equal(sanitizeHistoryEvent(null), null);

  const dirty = sanitizeItem({
    id: 'it_1',
    text: '交实验报告',
    cancelled: true,
    done: false, // 非法组合：已取消却 done=false，必须自动兜底为 done=true
    history: [
      { action: 'invalid_action', source: 'chat', detail: '应被丢弃' },
      {
        at: 1766200001000,
        action: 'edited',
        source: 'unknown_source', // 未知来源自动收敛为 system
        from: { text: '旧标题', raw: '整条聊天记录不应进入diff', secretKey: 'sk-xxx', dueDate: 'not-a-date' },
        to: { text: '新标题', dueDate: '2026-12-26', nested: { a: 1 } },
        detail: 'x'.repeat(300),
        evidence: 'y'.repeat(400)
      }
    ]
  });

  assert.equal(dirty.cancelled, true);
  assert.equal(dirty.done, true);
  assert.equal(dirty.history.length, 1);
  const ev = dirty.history[0];
  assert.equal(ev.source, 'system');
  assert.deepEqual(ev.from, { text: '旧标题' });
  assert.deepEqual(ev.to, { text: '新标题', dueDate: '2026-12-26' });
  assert.equal(ev.detail.length, 160);
  assert.equal(ev.evidence.length, 200);
});

test('history 上限截断策略：固定保留首条 created + 最近 19 条，且导入超长旧数据不报错', () => {
  const events = [
    { at: 1000, action: 'created', source: 'chat', detail: '最初创建' }
  ];
  for (let i = 1; i <= 30; i++) {
    events.push({
      at: 1000 + i * 1000,
      action: 'rescheduled',
      source: 'chat',
      detail: `第 ${i} 次改期`
    });
  }

  const trimmed = trimHistoryList(events, HISTORY_MAX_ITEMS);
  assert.equal(trimmed.length, 20);
  assert.equal(trimmed[0].action, 'created');
  assert.equal(trimmed[0].detail, '最初创建');
  assert.equal(trimmed[1].detail, '第 12 次改期');
  assert.equal(trimmed[19].detail, '第 30 次改期');

  // 通过 normalizeStoreData 导入超长旧数据，不报错且当前态不受影响
  const store = normalizeStoreData({
    items: [{ id: 'a', text: '测试超长历史', dueDate: '2026-12-28', history: events }]
  });
  assert.equal(store.items.length, 1);
  assert.equal(store.items[0].dueDate, '2026-12-28');
  assert.equal(store.items[0].history.length, 20);
  assert.equal(store.items[0].history[0].action, 'created');
});

test('取消态禁止直接标完成；支持恢复与改期重新激活，且不覆盖历史 cancelled 事件', () => {
  const item = makeBaseItem();
  ensureCreatedHistory(item, { now: 1000 });

  const c = applyCancel(item, { source: 'chat', evidence: '体测取消了不用去了', now: 2000 });
  assert.equal(c.changed, true);
  assert.equal(item.done, true);
  assert.equal(item.cancelled, true);
  assert.equal(isItemActive(item), false);
  assert.equal(getItemStatusLabel(item), '已取消');

  // 已取消任务不能直接标记完成
  const blocked = applyComplete(item, { source: 'user', now: 3000 });
  assert.equal(blocked.changed, false);
  assert.equal(blocked.blocked, 'cancelled');

  // 已取消任务不能走普通 reopen
  const blockedReopen = applyReopen(item, { source: 'user', now: 3100 });
  assert.equal(blockedReopen.changed, false);
  assert.equal(blockedReopen.blocked, 'cancelled');

  // 取消勾选（toggle false）对已取消任务走 applyRestore，记录 restored
  const restored = applyToggleDone(item, false, { source: 'user', now: 4000 });
  assert.equal(restored.changed, true);
  assert.equal(restored.event.action, 'restored');
  assert.equal(item.done, false);
  assert.equal(item.cancelled, false);
  assert.equal(item.doneAt, null);
  assert.equal(isItemActive(item), true);

  // 恢复后可以正常完成，然后再取消勾选记录 reopened（与 restored 正交）
  const doneRes = applyComplete(item, { source: 'user', now: 5000 });
  assert.equal(doneRes.changed, true);
  assert.equal(doneRes.event.action, 'completed');
  const reopenRes = applyToggleDone(item, false, { source: 'user', now: 6000 });
  assert.equal(reopenRes.changed, true);
  assert.equal(reopenRes.event.action, 'reopened');

  // 再次取消后，收到新改期通知可重新激活
  applyCancel(item, { source: 'chat', evidence: '活动暂停', now: 7000 });
  const resched = applyReschedule(item, {
    dueDate: '2026-12-30',
    deadline: '12月30日',
    source: 'chat',
    evidence: '活动改到12月30日照常举行',
    now: 8000
  });
  assert.equal(resched.changed, true);
  assert.equal(item.cancelled, false);
  assert.equal(item.done, false);
  assert.equal(item.dueDate, '2026-12-30');

  // 历史中最初的 created 与两次 cancelled 全部完整保留
  const actions = item.history.map((h) => h.action);
  assert.deepEqual(actions, [
    'created',
    'cancelled',
    'restored',
    'completed',
    'reopened',
    'cancelled',
    'rescheduled'
  ]);
});

test('重复延期追加事件不覆盖旧记录；助手错峰标记 staggered 且不改原发言人与原文', () => {
  const item = makeBaseItem();
  ensureCreatedHistory(item, { now: 1000 });

  applyReschedule(item, {
    dueDate: '2026-12-27',
    deadline: '周日',
    source: 'chat',
    evidence: '高数作业延期到周日',
    now: 2000
  });
  applyReschedule(item, {
    dueDate: '2026-12-29',
    deadline: '下周二',
    source: 'chat',
    evidence: '再宽限到下周二交',
    now: 3000
  });
  const stag = applyReschedule(item, {
    dueDate: '2026-12-28',
    source: 'assistant',
    staggered: true,
    detail: '避开12月29日冲突，错峰至12月28日',
    now: 4000
  });

  assert.equal(stag.changed, true);
  assert.equal(stag.event.action, 'staggered');
  assert.equal(item.source, '班长');
  assert.equal(item.evidence, '这周五17:00前把高数作业电子版发群文件');
  assert.equal(item.history.length, 4);
  assert.deepEqual(item.history[1].from, { dueDate: '2026-12-25', deadline: '周五17:00前' });
  assert.deepEqual(item.history[1].to, { dueDate: '2026-12-27', deadline: '周日' });
  assert.deepEqual(item.history[3].from, { dueDate: '2026-12-29' });
  assert.deepEqual(item.history[3].to, { dueDate: '2026-12-28' });
});

test('promoted 转正与 edited（标题/排期）前后值白名单校验', () => {
  const item = makeBaseItem({ state: 'confirm', evidence: undefined });
  const p = applyPromote(item, { source: 'user', now: 2000 });
  assert.equal(p.changed, true);
  assert.equal(item.state, 'todo');
  assert.deepEqual(p.event.from, { state: 'confirm' });
  assert.deepEqual(p.event.to, { state: 'todo' });
  assert.equal(item.dueDate, '2026-12-25'); // 不改原排期

  // 重复转正幂等拒绝
  assert.equal(applyPromote(item, { source: 'assistant', now: 2100 }).changed, false);

  // 首次改标题前自动冻结原文 evidence，仅记录 text 前后值
  const prevText = item.text;
  const t = applyTitleEdit(item, '提交高数第五章作业', { now: 3000 });
  assert.equal(t.changed, true);
  assert.equal(item.evidence, prevText);
  assert.deepEqual(t.event.from, { text: prevText });
  assert.deepEqual(t.event.to, { text: '提交高数第五章作业' });

  // 手动清排期，仅记录 dueDate 前后值
  const d = applyDueDateChange(item, null, { now: 4000 });
  assert.equal(d.changed, true);
  assert.equal(item.dueDate, null);
  assert.deepEqual(d.event.from, { dueDate: '2026-12-25' });
  assert.deepEqual(d.event.to, { dueDate: null });
});

test('deriveScheduleStatus 只读派生 4 态：与日历统一 >=3 冲突阈值、排除已完成/已取消、错峰改期不永久粘滞', () => {
  const a = makeBaseItem({ id: 'a', dueDate: '2026-12-25' });
  const b = makeBaseItem({ id: 'b', dueDate: '2026-12-25' });
  const c3 = makeBaseItem({ id: 'c3', dueDate: '2026-12-25' });
  const doneItem = makeBaseItem({ id: 'c', dueDate: '2026-12-26', done: true });
  const cancelledItem = makeBaseItem({ id: 'd', dueDate: '2026-12-26', done: true, cancelled: true });
  const solo = makeBaseItem({ id: 'e', dueDate: '2026-12-26' });
  const unsch = makeBaseItem({ id: 'f', dueDate: null });
  const all = [a, b, c3, doneItem, cancelledItem, solo, unsch];

  assert.equal(CONFLICT_THRESHOLD, 3);
  assert.equal(deriveScheduleStatus(a, all).code, 'conflict');
  assert.equal(deriveScheduleStatus(a, all).conflictCount, 3);
  // 12-26 虽然有 3 条，但 done 与 cancelled 被排除，solo 无冲突
  assert.equal(deriveScheduleStatus(solo, all).code, 'scheduled');
  assert.equal(deriveScheduleStatus(unsch, all).code, 'unscheduled');
  assert.equal(deriveScheduleStatus(cancelledItem, all).code, 'closed');

  // 把 b 错峰到 12-27，12-25 剩余 2 条冲突解除，b 派生为 staggered，a 派生回 scheduled
  applyReschedule(b, { dueDate: '2026-12-27', source: 'assistant', staggered: true, now: 5000 });
  assert.equal(deriveScheduleStatus(a, all).code, 'scheduled');
  assert.equal(deriveScheduleStatus(b, all).code, 'staggered');

  // 若用户后续又手动改期 b，staggered 不应永久粘滞，应回到 scheduled
  applyDueDateChange(b, '2026-12-28', { source: 'user', now: 5500 });
  assert.equal(deriveScheduleStatus(b, all).code, 'scheduled');

  // 恢复无 dueDate 的已取消任务，派生回 unscheduled
  const cancelledNoDate = makeBaseItem({ id: 'g', dueDate: null, done: true, cancelled: true });
  applyRestore(cancelledNoDate, { now: 6000 });
  assert.equal(deriveScheduleStatus(cancelledNoDate, [cancelledNoDate]).code, 'unscheduled');
});

test('analyzeItemEvidence 字段级确定性拆解与证据不足诚实降级', () => {
  const solid = makeBaseItem({
    evidence: '这周五17:00前提交高数作业电子版到学习通'
  });
  const r1 = analyzeItemEvidence(solid);
  assert.equal(r1.speaker.missing, false);
  assert.equal(r1.speaker.value, '班长');
  assert.equal(r1.deadline.missing, false);
  assert.equal(r1.basis.uncertain, false);
  assert.ok(!r1.basis.value.includes('[object Object]'), '动作词必须正确解包为中文字符串');
  assert.ok(r1.basis.value.includes('提交'), '应包含命中的中文动作词');
  assert.equal(r1.verification.code, 'verified');
  assert.equal(r1.gaps.length, 0);

  const weak = makeBaseItem({
    source: '',
    deadline: null,
    dueDate: null,
    state: 'confirm',
    text: '大概有空可以去听一下讲座',
    evidence: '大概有空可以去听一下讲座',
    aiExtracted: false
  });
  const r2 = analyzeItemEvidence(weak);
  assert.equal(r2.speaker.missing, true);
  assert.equal(r2.deadline.missing, true);
  assert.equal(r2.basis.uncertain, true);
  assert.ok(r2.gaps.length >= 2);
});

test('buildTimelineEntries 对无 history 旧数据及缺 created 起点历史均只读兼容，不污染原对象', () => {
  const legacy = makeBaseItem({
    reasons: ['命中动作词', '群聊变更：已改期至 12月28日（原文「改到下周一」）']
  });
  delete legacy.history;

  const view = buildTimelineEntries(legacy);
  assert.equal(view.legacy, true);
  assert.equal(view.entries.length, 2);
  assert.equal(view.entries[0].action, 'created');
  assert.equal(view.entries[1].action, 'rescheduled');
  assert.equal(legacy.history, undefined);

  // 旧条目首次取消后 history 仅有 1 条 cancelled，展示层自动补齐只读 created 起点
  applyCancel(legacy, { source: 'chat', evidence: '取消了', now: 9000 });
  const viewAfter = buildTimelineEntries(legacy);
  assert.equal(viewAfter.entries[0].action, 'created');
  assert.equal(viewAfter.entries[1].action, 'cancelled');
  assert.equal(legacy.history.length, 1);
});

test('跨层盲审回归：MCP update_todo 遵守取消态流转且返回与落盘一致，ICS/Digest 正确处理 cancelled', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-lc-mcp-'));
  try {
    const storeFile = path.join(tmpDir, 'store.json');
    const storage = createStorage(storeFile);
    const seed = makeBaseItem({ id: 'mcp_1', done: true, cancelled: true });
    await storage.update((s) => {
      s.items.push(seed);
      return s;
    });

    // 1. 已取消条目经 MCP 传 done: true 必须被拦截
    const blockResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'update_todo', arguments: { id: 'mcp_1', done: true } }
    }, { storage });
    assert.equal(blockResp.result.isError, true);

    // 2. 已取消条目经 MCP 传 done: false 必须正确恢复并清除 cancelled，且磁盘与返回值一致
    const restoreResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'update_todo', arguments: { id: 'mcp_1', done: false } }
    }, { storage });
    assert.equal(restoreResp.result.isError, undefined);
    const payload = JSON.parse(restoreResp.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.item.done, false);
    assert.equal(payload.item.cancelled, undefined);
    assert.equal(payload.item.history[0].action, 'restored');

    const persisted = await storage.read();
    const savedItem = persisted.items.find((i) => i.id === 'mcp_1');
    assert.equal(savedItem.done, false);
    assert.equal(savedItem.cancelled, undefined);

    // 3. ICS 与 Digest 对 cancelled 的语义处理
    const cancelledSample = makeBaseItem({ id: 'c_ics', done: true, cancelled: true, dueDate: '2026-12-25' });
    const weirdPayload = makeBaseItem({ id: 'c_weird', done: false, cancelled: true, dueDate: '2026-12-25' });
    const icsDefault = generateICS([cancelledSample, weirdPayload]);
    assert.equal(icsDefault.includes('BEGIN:VEVENT'), false);

    const icsInclude = generateICS([cancelledSample], { includeDone: true });
    assert.ok(icsInclude.includes('[已取消]'));
    assert.ok(icsInclude.includes('STATUS:CANCELLED'));

    const digest = generateDigest([cancelledSample, weirdPayload], { now: new Date('2026-12-20T12:00:00+08:00') });
    assert.equal(digest.stats.total, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('跨层盲审回归：服务端 PUT /api/workspaces 旧快照合并保留远端恢复与取消语义，不回滚状态', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-lc-merge-'));
  const app = createAppServer({ dataFile: path.join(tmpDir, 'store.json'), config: { port: 0 } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const t0 = 1766200000000;
    const t1 = t0 + 5000;
    // 客户端 B 已在服务端将条目从取消态恢复为活跃（revision=1）
    const restoredItem = makeBaseItem({ id: 'sync_1', done: false, updatedAt: t1 });
    ensureCreatedHistory(restoredItem, { now: t0 });
    restoredItem.history.push({ at: t1, action: 'restored', source: 'user', detail: '恢复为待办' });
    await app.storage.update((s) => {
      s.items.push(restoredItem);
      return s;
    });

    // 客户端 A 持旧快照（baseRevision=0，syncedAt=t0，条目标记 cancelled:true, done:true）发起 PUT
    const staleCancelled = makeBaseItem({ id: 'sync_1', done: true, cancelled: true, updatedAt: t0 });
    const res = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseRevision: 0,
        syncedAt: t0,
        activeGroupId: 'default',
        groups: [{ id: 'default', name: '默认群聊', tag: '班级群', rawChat: '' }],
        items: [staleCancelled]
      })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const persisted = await app.storage.read();
    const merged = persisted.items.find((i) => i.id === 'sync_1');
    assert.equal(merged.done, false, '不得把远端恢复的条目静默回滚为 done:true');
    assert.equal(merged.cancelled, undefined, '必须清除旧快照残留的 cancelled:true');
    assert.ok(Array.isArray(merged.history) && merged.history.some((h) => h.action === 'restored'));
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('formatEffectiveDeadline：改期后优先显示最新排期，保留原文证据且正确处理清除与同日边界', () => {
  // 1. 日程助手改期：原文 12月20日中午12点 -> 新排期 2026-12-25
  const item = makeBaseItem({
    deadline: '12月20日中午12点',
    dueDate: '2026-12-20',
    dueDateSource: 'auto'
  });
  const before = formatEffectiveDeadline(item);
  assert.equal(before.text, '12月20日中午12点');
  assert.equal(before.isManual, false);
  assert.equal(before.changed, false);

  applyReschedule(item, { dueDate: '2026-12-25', source: 'assistant', detail: '改至12月25日' });
  assert.equal(item.deadline, '12月20日中午12点', '改期不得破坏原文 deadline 证据');
  const after = formatEffectiveDeadline(item);
  assert.equal(after.text, '12月25日');
  assert.equal(after.isManual, true);
  assert.equal(after.changed, true);
  assert.equal(after.original, '12月20日中午12点');
  assert.ok(after.title.includes('12月20日中午12点'));

  // 2. 群聊变更同日改期（deadline 已同步到 12月26日中午12点）：保留具体时分
  const synced = makeBaseItem({
    deadline: '12月26日中午12点',
    dueDate: '2026-12-26',
    dueDateSource: 'manual'
  });
  const syncedRes = formatEffectiveDeadline(synced);
  assert.equal(syncedRes.text, '12月26日中午12点');
  assert.equal(syncedRes.changed, false);

  // 3. 月日正则边界防误匹配：12月2日 不应匹配 02-02，1月25日 不应匹配 01-02
  const edge1 = formatEffectiveDeadline(makeBaseItem({
    deadline: '12月2日下午',
    dueDate: '2026-02-02',
    dueDateSource: 'manual'
  }));
  assert.equal(edge1.text, '2月2日');
  assert.equal(edge1.changed, true);

  const edge2 = formatEffectiveDeadline(makeBaseItem({
    deadline: '1月25日前',
    dueDate: '2026-01-02',
    dueDateSource: 'manual'
  }));
  assert.equal(edge2.text, '1月2日');
  assert.equal(edge2.changed, true);

  // 4. 原文无时间词，手动排期后应展示新日期
  const noOrig = formatEffectiveDeadline(makeBaseItem({
    deadline: null,
    dueDate: '2026-12-25',
    dueDateSource: 'manual'
  }));
  assert.equal(noOrig.text, '12月25日');
  assert.equal(noOrig.changed, false);

  // 5. 手动清除排期后，不应把旧原文截止日挂成生效排期，且证据拆解不误报「时间词较模糊」
  applyDueDateChange(item, null, { source: 'user' });
  const cleared = formatEffectiveDeadline(item);
  assert.equal(cleared.text, '');
  assert.equal(cleared.cleared, true);
  assert.ok(cleared.title.includes('12月20日中午12点'));
  const clearedEv = analyzeItemEvidence(item);
  assert.equal(clearedEv.deadline.missing, false);
  assert.ok(clearedEv.deadline.note.includes('清除日历排期'));

  // 6. 老数据仅有 manualDue: true 兼容
  const legacyManual = formatEffectiveDeadline(makeBaseItem({
    deadline: '明天晚上8点',
    dueDate: '2026-12-28',
    dueDateSource: undefined,
    manualDue: true
  }));
  assert.equal(legacyManual.text, '12月28日');
  assert.equal(legacyManual.isManual, true);
  assert.equal(legacyManual.changed, true);

  // 7. 历史群聊时间条锚定（星期二 08:39 -> 2026-12-15）：相对时间补全月日并标 overdue，且不重复拼月日
  const histItem = makeBaseItem({
    text: '中午11点半之前完成报名',
    deadline: '中午11点半',
    dueDate: '2026-12-15',
    dueDateSource: 'auto',
    dueDateInferred: true,
    messageDate: '2026-12-15',
    messageTimeLabel: '星期二 08:39',
    state: 'confirm'
  });
  const histEff = formatEffectiveDeadline(histItem, { today: '2026-12-20' });
  assert.equal(histEff.text, '12月15日 中午11点半');
  assert.equal(histEff.overdue, true);
  assert.equal(histEff.original, '中午11点半');
  assert.ok(histEff.title.includes('星期二 08:39') && histEff.title.includes('已过期'));

  const explicitDateItem = makeBaseItem({
    deadline: '12月15日 16:00',
    dueDate: '2026-12-15',
    dueDateSource: 'auto',
    messageDate: '2026-12-15',
    messageTimeLabel: '星期二 08:39'
  });
  const explicitEff = formatEffectiveDeadline(explicitDateItem, { today: '2026-12-20' });
  assert.equal(explicitEff.text, '12月15日 16:00', '已含月日的截止词不应重复拼接日期前缀');
  assert.equal(explicitEff.overdue, true);

  // 8. 证据拆解、持久化白名单、简报与 ICS 导出均一致遵循 messageDate 锚点
  const histEv = analyzeItemEvidence({
    ...histItem,
    reasons: ['时间「中午11点半」', '按群聊时间「星期二 08:39」推算已过期（12月15日），请确认是否仍需处理']
  }, { today: '2026-12-20' });
  assert.ok(histEv.deadline.note.includes('星期二 08:39'));
  assert.ok(histEv.basis.value.includes('推算已过期'), '待确认态动作判定应优先展示历史过期原因而非普通时间词');

  const sanitized = sanitizeItem({
    ...histItem,
    messageDate: '2026-12-15',
    messageTimeLabel: '星期二 08:39'
  });
  assert.equal(sanitized.messageDate, '2026-12-15');
  assert.equal(sanitized.messageTimeLabel, '星期二 08:39');
  const badDateSanitized = sanitizeItem({ ...histItem, messageDate: '2026-02-30' });
  assert.equal(badDateSanitized.messageDate, undefined);

  const noDueDateHist = {
    id: 'hist_ics_1',
    text: '完成讲座志愿报名',
    deadline: '中午11点半',
    messageDate: '2026-12-15',
    messageTimeLabel: '星期二 08:39',
    importedAt: new Date('2026-12-20T16:56:00+08:00').getTime(),
    state: 'todo',
    done: false
  };
  const ics = generateICS([noDueDateHist]);
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261215'), 'ICS 导出回退解析应使用 messageDate 而非 importedAt');
  const digest = generateDigest([noDueDateHist], { scope: 'all', now: new Date('2026-12-20T16:56:00+08:00') });
  assert.ok(digest.markdown.includes('已逾期 5 天 · 12月15日'), '简报回退解析应使用 messageDate 而非 importedAt');

  // 9. 盲审回归：昨天说的明天（今日截止）补全日期前缀、下午2-4点不误判月日、脱耦流式渲染、助手/合并/变更一致透传
  const yestTomorrow = makeBaseItem({
    deadline: '明天上午10点',
    dueDate: '2026-12-20',
    dueDateSource: 'auto',
    messageDate: '2026-12-19',
    messageTimeLabel: '昨天 18:20'
  });
  const yestEff = formatEffectiveDeadline(yestTomorrow, { today: '2026-12-20' });
  assert.equal(yestEff.text, '12月20日 明天上午10点', '昨天说的明天在今日查看必须补全日期前缀防误读');
  assert.equal(yestEff.overdue, false);
  assert.ok(yestEff.title.includes('昨天 18:20'));

  const rangeHist = makeBaseItem({
    deadline: '下午2-4点',
    dueDate: '2026-12-15',
    dueDateSource: 'auto',
    messageDate: '2026-12-15',
    messageTimeLabel: '星期二 08:39'
  });
  assert.equal(formatEffectiveDeadline(rangeHist, { today: '2026-12-20' }).text, '12月15日 下午2-4点', '时刻区间不应误判为已含月日');

  // 未执行 ensureDueDates 的原始流式条目也能稳定渲染日期前缀与过期标签
  const rawStreamHtml = renderStreamItemHTML({
    id: 'raw_stream_1',
    text: '中午11点半前完成报名',
    deadline: '中午11点半',
    messageDate: '2026-12-15',
    messageTimeLabel: '星期二 08:39',
    state: 'confirm',
    type: 'task',
    done: false
  });
  assert.ok(rawStreamHtml.includes('12月15日 中午11点半'), '流式预览脱耦调用也应补全月日前缀');
  assert.ok(rawStreamHtml.includes('已过期'));

  // assistant-actions.js buildContextSummary 一致使用 messageDate 锚点
  const ctxSummary = buildContextSummary([noDueDateHist], [{ id: 'default', name: '默认群聊' }], new Date('2026-12-20T16:56:00+08:00'));
  assert.equal(ctxSummary.open[0].dueDate, '2026-12-15');

  // mergeWorkspaceWithServer 合并远端更新时保留 messageDate / messageTimeLabel
  const merged = mergeWorkspaceWithServer(
    {
      groups: [{ id: 'default', name: '默认群聊' }],
      items: [{ id: 'm1', text: '旧标题', updatedAt: 1000 }]
    },
    {
      groups: [{ id: 'default', name: '默认群聊' }],
      items: [{ id: 'm1', text: '新标题', messageDate: '2026-12-15', messageTimeLabel: '星期二 08:39', updatedAt: 2000 }]
    },
    1500
  );
  assert.equal(merged.merged.items[0].messageDate, '2026-12-15');
  assert.equal(merged.merged.items[0].messageTimeLabel, '星期二 08:39');

  // detectChatChanges 在历史时间条下按消息日折算延期目标日
  const sunNow = new Date(2026, 11, 20, 16, 56, 0).getTime();
  const changes = detectChatChanges(
    '昨天 18:20\n班长: 数据结构实验报告延期到明天提交',
    [{ id: 'exp_1', text: '提交数据结构实验报告', deadline: '周五', dueDate: '2026-12-18', groupId: 'default', done: false }],
    { groupId: 'default', now: sunNow }
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0].newDueDate, '2026-12-20', '昨天(12-19)发出的延期到明天应折算为 2026-12-20');
});
