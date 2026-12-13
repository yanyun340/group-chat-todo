import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractAll, displayText, parseLine } from '../src/rules/extractor.js';
import { resolveDeadline, ensureDueDates } from '../src/rules/dates.js';

const samplePath = path.resolve(process.cwd(), 'sample-chat.txt');
const sampleText = fs.readFileSync(samplePath, 'utf8');

test('sample-chat.txt 提取 7 条待办并合并 1 条重复高数作业（排除闲聊借笔记与取消通知）', () => {
  const res = extractAll(sampleText);
  assert.equal(res.items.length, 7);
  assert.equal(res.deduped, 1);

  for (const item of res.items) {
    assert.ok(item.reasons.length >= 1, `缺少依据: ${item.text}`);
    assert.ok(item.line >= 1, `缺少行号: ${item.text}`);
    assert.ok(item.raw && item.raw.length > 0, `缺少原始行: ${item.text}`);
  }

  // 取消通知、闲聊疑问句与纯借笔记均不应被提取
  assert.equal(res.items.some((i) => i.text.includes('选修课取消')), false);
  assert.equal(res.items.some((i) => i.text.includes('中午一起吃饭吗')), false);
  assert.equal(res.items.some((i) => i.text.includes('谁有上学期的高数笔记')), false);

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

test('Batch2A 边界回归：parseLine 不误切时刻/URL/含冒号正文，两行头多行通知保留发言人', () => {
  assert.equal(parseLine('15:00 开会，请大家准时参加').speaker, '');
  assert.equal(parseLine('https://example.com 明天下午5点前记得填表').speaker, '');
  assert.equal(parseLine('明天下午3点前提交：高数作业').speaker, '');
  assert.equal(parseLine('班长 2026年12月6日 09:15 明天下午5点前交高数作业').speaker, '班长');

  const colonTodo = extractAll('明天下午3点前提交：高数作业');
  assert.equal(colonTodo.items.length, 1);
  assert.ok(colonTodo.items[0].text.includes('高数作业'));

  const multiLine = extractAll([
    '班长 2026-12-06 09:15',
    '各位同学注意：',
    '1. 周三前交实验报告',
    '2. 周五前交高数作业'
  ].join('\n'));
  assert.equal(multiLine.items.length, 2);
  assert.equal(multiLine.items[0].source, '班长');
  assert.equal(multiLine.items[1].source, '班长');
});

test('Batch2A 日期解析边界回归：闰年/下周末/星期区间/带前缀下下周/下月/明年/MM-DD/小数排除', () => {
  const thu = new Date(2026, 11, 10, 10, 0, 0).getTime(); // 2026-12-10 周四
  const mon = new Date(2026, 11, 7, 10, 0, 0).getTime();  // 2026-12-07 周一
  const dec27 = new Date(2027, 11, 20, 10, 0, 0).getTime(); // 2027-12-20（平年跨闰年）
  const aug = new Date(2026, 7, 15, 10, 0, 0).getTime();  // 2026-08-15
  const dec03 = new Date(2026, 11, 3, 10, 0, 0).getTime(); // 2026-12-03

  assert.equal(resolveDeadline('2月29日', dec27)?.date, '2028-02-29');
  assert.equal(resolveDeadline('下周末', thu)?.date, '2026-12-19');
  assert.equal(resolveDeadline('上周末', thu)?.date, '2026-12-05');
  assert.equal(resolveDeadline('下周一到周五', mon)?.date, '2026-12-18');
  assert.equal(resolveDeadline('下周六周日', mon)?.date, '2026-12-20');
  assert.equal(resolveDeadline('请于下下周三', thu)?.date, '2026-12-23');
  assert.equal(resolveDeadline('下月15号', dec03)?.date, '2027-01-15');
  assert.equal(resolveDeadline('下个月5日', dec03)?.date, '2027-01-05');
  assert.equal(resolveDeadline('明年10月1日', aug)?.date, '2027-10-01');
  assert.equal(resolveDeadline('12-20', thu)?.date, '2026-12-20');
  assert.equal(resolveDeadline('下午3.5点', thu)?.date, '2026-12-10');
  assert.equal(resolveDeadline('2026-12-10', thu)?.date, '2026-12-10');
  assert.equal(extractAll('同学甲 19:05 我这次模拟考拿了88.5分，离90分还差1.5分').items.length, 0);
});

test('displayText 保留手动添加或手动微调标题中的括号备注，不误剥用户手写文本', () => {
  assert.equal(
    displayText({ text: '核对综合测评加分表并签字（已微调）', reasons: ['已手动微调标题'] }),
    '核对综合测评加分表并签字（已微调）'
  );
  assert.equal(
    displayText({ text: '提交实验报告（双面打印）', manual: true }),
    '提交实验报告（双面打印）'
  );
  assert.equal(
    displayText({ text: '注：周五前交报告（若已交忽略）', manual: false, reasons: [] }),
    '周五前交报告'
  );
});

test('Batch6 P2-1 回归：时刻区间（2-4点/8-10点/7-9点）与课节（第1-2节）不误判为公历月日', () => {
  const sun = new Date(2026, 11, 13, 10, 0, 0).getTime(); // 2026-12-13 周日
  assert.equal(resolveDeadline('周五下午2-4点', sun)?.date, '2026-12-18');
  assert.equal(resolveDeadline('周三 8-10点', sun)?.date, '2026-12-16');
  assert.equal(resolveDeadline('明天 1-2点开会', sun)?.date, '2026-12-14');
  assert.equal(resolveDeadline('周五晚上7-9点', sun)?.date, '2026-12-18');
  const cls = extractAll('老师 11:00 第1-2节到实验室报到');
  assert.equal(cls.items.length, 1);
  assert.equal(cls.items[0].deadline, null, '第1-2节不应误识别为 1月2日');
});

test('自愿/宣传类校园活动（游园会/打卡体验/领礼品）归入待确认，不误伤强制通知', () => {
  const promo = extractAll([
    '社团通知 18:30',
    '12月16号15:00-18:00心理游园会，欢迎同学们前来打卡体验，集章兑换精美礼品！',
    '学委 18:35 12月16号前务必提交实验报告，面向全体同学'
  ].join('\n'));
  const garden = promo.items.find((i) => i.text.includes('心理游园会') || i.text.includes('打卡体验'));
  assert.ok(garden, '应提取出游园会条目');
  assert.equal(garden.state, 'confirm', '自愿宣传类活动应进入待确认');
  assert.ok(garden.reasons.some((r) => r.includes('自愿/宣传类活动')));

  const report = promo.items.find((i) => i.text.includes('实验报告'));
  assert.ok(report, '应提取出实验报告条目');
  assert.equal(report.state, 'todo', '强制提交作业仍应保持 todo');
});
