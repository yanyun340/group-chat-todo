import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractAll, displayText } from '../src/rules/extractor.js';
import { resolveDeadline, ensureDueDates } from '../src/rules/dates.js';

const samplePath = path.resolve(process.cwd(), 'sample-chat.txt');
const sampleText = fs.readFileSync(samplePath, 'utf8');

test('sample-chat.txt 提取 8 条待办并合并 1 条重复高数作业', () => {
  const res = extractAll(sampleText);
  assert.equal(res.items.length, 8);
  assert.equal(res.deduped, 1);

  for (const item of res.items) {
    assert.ok(item.reasons.length >= 1, `缺少依据: ${item.text}`);
    assert.ok(item.line >= 1, `缺少行号: ${item.text}`);
    assert.ok(item.raw && item.raw.length > 0, `缺少原始行: ${item.text}`);
  }

  // 取消通知与闲聊疑问句不应被提取
  assert.equal(res.items.some((i) => i.text.includes('选修课取消')), false);
  assert.equal(res.items.some((i) => i.text.includes('中午一起吃饭吗')), false);

  // 含糊措辞应进入待确认
  const lab = res.items.find((i) => i.text.includes('实验室'));
  assert.ok(lab);
  assert.equal(lab.state, 'confirm');
});

test('长通知拆条与条件规则骨架提取', () => {
  const msg = '老师 10:00 @所有人，请大家在本周六周日尽快完成考试，并且在提交之后24小时后查询成绩填入表格。注：每人3次成绩（如果参加了3次，就填报3次，如果只参加了1次，就填报1次）';
  const res = extractAll(msg);
  assert.ok(res.items.length >= 3, `期望拆出至少 3 条，实际 ${res.items.length}`);
  const note = res.items.find((i) => i.type === 'note');
  assert.ok(note, '应识别出说明类条目');
  assert.equal(note.conditions.length, 2);
  assert.equal(displayText(note), '每人3次成绩');
});

test('微信多选复制两行格式（昵称+时间独立头行）解析', () => {
  const wechatCopy = [
    '班长 2026-12-06 09:15',
    '明天下午5点前交高数作业，别忘',
    '文体委员 09:20',
    '周五之前报名运动会，@全体成员'
  ].join('\n');
  const res = extractAll(wechatCopy);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].source, '班长');
  assert.equal(res.items[1].source, '文体委员');
});

test('相对日期以导入时间为锚点稳定解析，相对事件留空进未排期', () => {
  const anchor = new Date(2026, 11, 6, 10, 0, 0).getTime(); // 2026-12-06（周日）
  assert.equal(resolveDeadline('明天下午5点前', anchor)?.date, '2026-12-07');
  assert.equal(resolveDeadline('后天', anchor)?.date, '2026-12-08');
  assert.equal(resolveDeadline('2026-12-27', anchor)?.date, '2026-12-27');
  assert.equal(resolveDeadline('放学前', anchor), null);

  const items = [
    { text: '交作业', deadline: '明天下午5点前', importedAt: anchor },
    { text: '交作业本', deadline: '下课后', importedAt: anchor }
  ];
  ensureDueDates(items, anchor);
  assert.equal(items[0].dueDate, '2026-12-07');
  assert.equal(items[1].dueDate, null);
});
