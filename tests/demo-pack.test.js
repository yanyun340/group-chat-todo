import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMultiGroupDemoPack, DEMO_GROUP_IDS } from '../src/rules/demo-pack.js';
import { detectChatChanges } from '../src/rules/changes.js';
import { extractLocalActions } from '../server/assistant.js';

test('buildMultiGroupDemoPack 生成 3 群 9 条纯合成动态日程，自带冲突日与变更通知闭环', () => {
  const fixedNow = new Date('2026-12-14T09:00:00+08:00').getTime();
  const pack = buildMultiGroupDemoPack(fixedNow);

  assert.equal(pack.groups.length, 3);
  assert.equal(pack.items.length, 9);
  assert.equal(pack.groups.some((g) => g.id === 'default'), false, '演示包不应覆盖用户的 default 默认群');

  // 文本内容无真实手机号/密钥等隐私格式泄露（排除 13 位毫秒时间戳字段）
  const textBlob = [
    pack.followUpChat,
    ...pack.groups.map((g) => `${g.name} ${g.rawChat}`),
    ...pack.items.map((it) => `${it.text} ${it.evidence} ${it.raw}`)
  ].join('\n');
  assert.equal(/\b1[3-9]\d{9}\b/.test(textBlob), false, '演示包文本不应含手机号格式');
  assert.equal(/sk-[a-zA-Z0-9]{10,}/.test(textBlob), false, '演示包不应含 API Key');

  // 验证存在单日 >= 3 条扎堆冲突日
  const onConflict = pack.items.filter((it) => !it.done && it.dueDate === pack.conflictDay);
  assert.ok(onConflict.length >= 3, `冲突日 ${pack.conflictDay} 应至少有 3 条未完成待办`);

  // 验证预置的 followUpChat 对班级群现有待办能立即触发 2 条变更建议（延期 + 取消）
  const changes = detectChatChanges(pack.followUpChat, pack.items, { now: fixedNow, groupId: DEMO_GROUP_IDS.classGroup });
  assert.equal(changes.length, 2, '预置后续群消息应稳定触发 1 条延期 + 1 条取消变更卡');
  assert.ok(changes.some((c) => c.kind === 'reschedule' && c.targetItemId === 'demo-conflict-sport'));
  assert.ok(changes.some((c) => c.kind === 'cancel' && c.targetItemId === 'demo-today-pe'));

  // 验证助手一键错峰可直接对演示包冲突日生成改期动作卡
  const stagger = extractLocalActions(
    `帮我把 ${pack.conflictDay} 扎堆的 ${onConflict.length} 项任务错峰安排`,
    pack.items,
    pack.groups,
    'all',
    new Date(fixedNow)
  );
  assert.equal(stagger.length, 1);
  assert.equal(stagger[0].type, 'reschedule');
  assert.equal(stagger[0].oldDueDate, pack.conflictDay);
  assert.notEqual(stagger[0].newDueDate, pack.conflictDay);
});
