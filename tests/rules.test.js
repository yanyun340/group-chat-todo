import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractAll, displayText, parseLine, parseHeaderLine } from '../src/rules/extractor.js';
import {
  resolveDeadline,
  ensureDueDates,
  parseChatTimestampLine,
  extractHeaderDateAnchor,
  scanChatDateAnchors,
  resolveClientAnchorNow
} from '../src/rules/dates.js';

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

test('群聊顶部历史时间分割条（星期二 08:39）向过去锚定，相对时间不再误算成今天中午', () => {
  // 2026-12-20 16:56 星期日：微信顶部「星期二 08:39」必指刚过去的 2026-12-15
  const sunNow = new Date(2026, 11, 20, 16, 56, 0).getTime();
  const chat = [
    '星期二 08:39',
    '班长',
    '请大家在中午11点半之前完成报名，并按时签到签退',
    '今晚完成报名喔，方便审核',
    '开始时间: 2026年12月15日 16:00'
  ].join('\n');

  const res = extractAll(chat, { now: sunNow });
  ensureDueDates(res.items, sunNow);

  assert.ok(res.items.length >= 1, '应提取出报名待办');
  // 独立时间分割条绝不被抽成待办，也不被误认成发言人
  assert.equal(res.items.some((i) => i.text.includes('星期二 08:39')), false);
  assert.equal(parseHeaderLine('星期二 08:39'), null);

  const signup = res.items.find((i) => i.text.includes('中午11点半'));
  assert.ok(signup, '应提取中午11点半报名条目');
  assert.equal(signup.messageDate, '2026-12-15');
  assert.equal(signup.messageTimeLabel, '星期二 08:39');
  assert.equal(signup.dueDate, '2026-12-15', '应锚定到过去周二 12-15，绝不能落成今天 12-20');
  assert.equal(signup.state, 'confirm', '提取时已过期的历史消息应归入待确认');
  assert.ok(signup.reasons.some((r) => r.includes('星期二 08:39') && r.includes('已过期')));
  assert.notEqual(signup.source, '星期二');
});

test('聊天时间分割条全边界：同星期回溯7天、纯时刻延续不漂移、跨年无年份与正文未来周二互不干扰', () => {
  // 1. 周二看「星期二 08:39」→ 上周二（-7天）
  const tue = new Date(2026, 11, 15, 10, 0, 0).getTime();
  assert.equal(parseChatTimestampLine('星期二 08:39', tue)?.date, '2026-12-08');
  // 周三看「星期二 08:39」→ 昨天（-1天）
  const wed = new Date(2026, 11, 16, 10, 0, 0).getTime();
  assert.equal(parseChatTimestampLine('星期二 08:39', wed)?.date, '2026-12-15');
  // 周一看「星期日 22:00」→ 昨天（-1天）
  const mon = new Date(2026, 11, 14, 10, 0, 0).getTime();
  assert.equal(parseChatTimestampLine('星期日 22:00', mon)?.date, '2026-12-13');

  // 2. 跨年无年份日期：2027-01-03 看「12月28日 10:00」→ 2026-12-28
  const jan = new Date(2027, 0, 3, 9, 0, 0).getTime();
  assert.equal(parseChatTimestampLine('12月28日 10:00', jan)?.date, '2026-12-28');

  // 3. 活动卡片字段与业务正文不被误判为聊天时间分割条或发言头行
  assert.equal(parseChatTimestampLine('开始时间: 2026年12月15日 16:00', tue), null);
  assert.equal(extractHeaderDateAnchor('开始时间: 2026年12月15日 16:00', tue), null);
  assert.equal(parseChatTimestampLine('星期二 08:39前交作业', tue), null);
  assert.equal(parseChatTimestampLine('25:99', tue), null);

  // 4. 多时间条连续切换：星期二 -> 纯时刻 08:45(保持周二) -> 空行 -> 昨天 -> 今天
  const sun = new Date(2026, 11, 20, 16, 56, 0).getTime();
  const multiChat = [
    '星期二 08:39',
    '班长: 中午11点半前提交表一',
    '08:45',
    '',
    '班长: 今晚提交表二',
    '昨天 18:20',
    '班长: 明天上午10点前提交表三',
    '今天 09:00',
    '班长: 下午5点前提交表四'
  ].join('\n');
  const scan = scanChatDateAnchors(multiChat, sun);
  assert.equal(scan.lineAnchors[2]?.messageDate, '2026-12-15');
  assert.equal(scan.lineAnchors[5]?.messageDate, '2026-12-15', '纯时刻行 08:45 与空行不应把周二锚点重置回今天');
  assert.equal(scan.lineAnchors[7]?.messageDate, '2026-12-19');
  assert.equal(scan.lineAnchors[9], null, '今天 09:00 应切回今天');

  const multiRes = extractAll(multiChat, { now: sun });
  ensureDueDates(multiRes.items, sun);
  const byText = (kw) => multiRes.items.find((i) => i.text.includes(kw));
  assert.equal(byText('表一')?.dueDate, '2026-12-15');
  assert.equal(byText('表二')?.dueDate, '2026-12-15');
  assert.equal(byText('表三')?.dueDate, '2026-12-20', '昨天(12-19)说的明天应精准锚定为今天 12-20');
  assert.equal(byText('表三')?.state, 'todo', '锚定到今天的未过期任务仍保持 todo');
  assert.equal(byText('表四')?.dueDate, '2026-12-20');
  assert.equal(byText('表四')?.state, 'todo');

  // 5. 无历史时间条时，正文「周二前交报告」依然向未来找最近周二
  assert.equal(resolveDeadline('周二前', sun)?.date, '2026-12-22');
});

test('盲审回归：业务正文+时间不被误当头行、裸星期回复与未来日期不毒化锚点、闰年2/29回溯与跨天批内不去重', () => {
  const sun = new Date(2026, 11, 20, 16, 56, 0).getTime(); // 2026-12-20 周日
  const dec14 = new Date(2026, 11, 14, 10, 0, 0).getTime(); // 2026-12-14 周一

  // P1-1: 正文「高数考试 周三 14:00 在教三201」「请大家 下午 15:00 交高数作业」「心理游园会 12月16日 15:00」均不得被头行正则吞掉或毒化锚点
  const examRes = extractAll('高数考试 周三 14:00 在教三201', { now: sun });
  assert.equal(examRes.items.length, 1);
  assert.ok(examRes.items[0].text.includes('高数考试'));

  const pleaseRes = extractAll('请大家 下午 15:00 交高数作业', { now: sun });
  assert.equal(pleaseRes.items.length, 1);
  assert.equal(pleaseRes.items[0].relevant, true);
  assert.ok(pleaseRes.items[0].deadline && pleaseRes.items[0].deadline.includes('15:00'));

  const promoChat = [
    '心理游园会 12月16日 15:00 欢迎大家前来参加',
    '班长 10:05 今晚提交作业'
  ].join('\n');
  const promoRes = extractAll(promoChat, { now: dec14 });
  const hw = promoRes.items.find((i) => i.text.includes('提交作业'));
  assert.ok(hw);
  assert.equal(hw.messageDate, undefined, '未来的活动行不得把后续今日消息毒化为 2025-12-16');

  // P1-2: 两行格式下群友裸词回复「周二」不得被当成时间分割条；未来 YYYY-MM-DD HH:MM 不得建立未来锚点
  const replyChat = [
    '同学甲 10:00 作业什么时候交啊？',
    '班长 10:01',
    '周二',
    '同学乙 10:02 收到，今晚前提交实验报告'
  ].join('\n');
  const replyRes = extractAll(replyChat, { now: sun });
  const lab = replyRes.items.find((i) => i.text.includes('实验报告'));
  assert.ok(lab);
  assert.equal(lab.messageDate, undefined, '群友裸词回复「周二」不应触发历史时间锚点');
  assert.equal(lab.state, 'todo');

  assert.equal(parseChatTimestampLine('2026年12月25日 14:00', sun), null, '未来日期不是聊天发送时间条');
  const futureChat = '2026年12月25日 14:00 期末考试在教三201\n班长 10:00 今晚提交作业';
  const futureRes = extractAll(futureChat, { now: sun });
  assert.ok(futureRes.items.some((i) => i.text.includes('期末考试')));
  const todayHw = futureRes.items.find((i) => i.text.includes('提交作业'));
  assert.equal(todayHw?.messageDate, undefined, '未来考试行不得污染后续锚点');

  // P2-2: 闰年 2 月 29 日前遇到「2月29日 08:30」应回退至上一个闰年 2024-02-29
  const jan2028 = new Date(2028, 0, 10, 9, 0, 0).getTime();
  assert.equal(parseChatTimestampLine('2月29日 08:30', jan2028)?.date, '2024-02-29');

  // P2-4: 批内去重纳入 messageDate，不同日期同名相对待办不被误合并
  const twoDays = [
    '星期二 08:39',
    '班长: 中午11点半前提交签到表',
    '昨天 08:39',
    '班长: 中午11点半前提交签到表'
  ].join('\n');
  const twoRes = extractAll(twoDays, { now: sun });
  assert.equal(twoRes.items.length, 2, '跨天同名相对待办不应批内误去重');
  assert.equal(twoRes.items[0].messageDate, '2026-12-15');
  assert.equal(twoRes.items[1].messageDate, '2026-12-19');

  // P2-6: resolveClientAnchorNow 接受 ±1 天合法本地日期，拦截跨度过大的篡改日期
  const utcEarly = Date.UTC(2026, 11, 19, 18, 0, 0); // UTC 12-19 18:00 = 东八区 12-20 02:00
  const adjusted = resolveClientAnchorNow('2026-12-20', utcEarly);
  assert.equal(parseChatTimestampLine('昨天 18:20', adjusted)?.date, '2026-12-19');
  assert.equal(resolveClientAnchorNow('2020-01-01', utcEarly), utcEarly, '超 ±1 天的日期应被安全忽略');
});

test('日期解析优先级：「28日（星期一）」等具体几日/几号优先于括号内星期，且不误截 3日后/1号线', () => {
  const sun = new Date(2026, 11, 20, 18, 40, 0).getTime(); // 2026-12-20 周日
  assert.equal(resolveDeadline('28日（星期一）14：40--16：40', sun)?.date, '2026-12-28');
  assert.equal(resolveDeadline('28号(周一)下午', sun)?.date, '2026-12-28');
  assert.equal(resolveDeadline('下周一（28日）交表', sun)?.date, '2026-12-28');
  assert.equal(resolveDeadline('3日后提交报告', sun)?.date, '2026-12-23');
  assert.equal(resolveDeadline('3日内完成核对', sun)?.date, '2026-12-23');
  assert.equal(resolveDeadline('1号线周五试运行', sun)?.date, '2026-12-25');
  assert.equal(resolveDeadline('第3日周五开会', sun)?.date, '2026-12-25');
  assert.equal(resolveDeadline('周五在10号教室考试', sun)?.date, '2026-12-25');
  assert.equal(resolveDeadline('周三去2号宿舍楼检查', sun)?.date, '2026-12-23');
  assert.equal(resolveDeadline('周一在8号考场政治考试', sun)?.date, '2026-12-21');
  // 4月无31日时顺延到有31日的下月（5月31日）
  const apr = new Date(2026, 3, 10, 10, 0, 0).getTime();
  assert.equal(resolveDeadline('31日截止', apr)?.date, '2026-05-31');
});

test('P1-1 终审回归：extractAll 校园房号（8号考场/1号教学楼/2号体育馆/3号报告厅/10号宿舍楼）绝不误抽为截止日', () => {
  const sun = new Date(2026, 11, 20, 10, 0, 0).getTime(); // 2026-12-20 周日
  const cases = [
    { line: '助教 10:00 请在8号考场参加周五上午9点的高数考试', expectDue: '2026-12-25', forbid: '8号' },
    { line: '社长 12:00 请去3号报告厅领物资，周五前截止', expectDue: '2026-12-25', forbid: '3号' },
    { line: '体委 14:00 请到2号体育馆参加明天下午4点的体测', expectDue: '2026-12-21', forbid: '2号' },
    { line: '辅导员 18:00 请到2号会议室开会，下周一上午10点', expectDue: '2026-12-21', forbid: '2号' },
    { line: '班长 19:00 请10号宿舍楼的同学明天前打卡', expectDue: '2026-12-21', forbid: '10号' },
    { line: '学委 15:00 请去1号教学楼交作业', expectDue: null, forbid: '1号' }
  ];
  for (const c of cases) {
    const res = extractAll(c.line, { now: sun });
    assert.equal(res.items.length, 1, `应提取 1 条: ${c.line}`);
    ensureDueDates(res.items, sun);
    assert.notEqual(res.items[0].deadline, c.forbid, `不应将房号「${c.forbid}」抽为 deadline`);
    assert.equal(res.items[0].dueDate, c.expectDue, `dueDate 应准确匹配: ${c.line}`);
  }
  // 正向防误杀：完整公历日期与裸几日/几号紧跟高频校园词（班会/排练/组会/场馆/院运会/号后）绝不被房号规则误杀
  const dec10 = new Date(2026, 11, 10, 10, 0, 0).getTime();
  const positives = [
    { line: '班长 10:00 10月15日班会请准时参加', expectDue: '2026-10-15' },
    { line: '班长 10:00 2026年12月15日班会请准时参加', expectDue: '2026-12-15' },
    { line: '团支书 10:00 12月15号排练请别迟到', expectDue: '2026-12-15' },
    { line: '助教 10:00 12月15日组会请准备PPT', expectDue: '2026-12-15' },
    { line: '场馆办 10:00 12月20日场馆维护请提前提交预约', expectDue: '2026-12-20' },
    { line: '班长 10:00 15日班会请准时参加', expectDue: '2026-12-15' },
    { line: '团支书 10:00 15号排练请准时到场', expectDue: '2026-12-15' },
    { line: '教务 10:00 15号后开放报名请及时填表', expectDue: '2026-12-15' }
  ];
  for (const p of positives) {
    const res = extractAll(p.line, { now: dec10 });
    assert.equal(res.items.length, 1, `正向用例应提取 1 条: ${p.line}`);
    ensureDueDates(res.items, dec10);
    assert.equal(res.items[0].dueDate, p.expectDue, `正向日期不应被房号规则误杀: ${p.line}`);
  }
});
