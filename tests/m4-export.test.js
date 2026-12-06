import test from 'node:test';
import assert from 'node:assert/strict';
import { generateICS, escapeICSText, foldICSLine } from '../server/ics.js';
import { generateDigest } from '../server/digest.js';

function unfoldICS(ics) {
  return ics.replace(/\r\n /g, '');
}

test('generateICS 生成标准 RFC 5545 结构、CRLF 换行与全天跨年边界', () => {
  const now = new Date('2026-12-06T03:00:00Z');
  const ics = generateICS(
    [
      {
        id: 'todo-ny-1',
        text: '提交期末课程总结',
        dueDate: '2026-12-31',
        deadline: '12月31日前',
        source: '班长',
        type: 'task',
        state: 'todo',
        evidence: '请大家在12月31日前提交期末课程总结',
        reasons: ['包含截止时间', '包含动作词「提交」']
      }
    ],
    { calendarName: '班级群待办', now }
  );

  // 严格 CRLF，不允许出现裸 LF
  assert.equal(ics.endsWith('\r\n'), true);
  const withoutCRLF = ics.replace(/\r\n/g, '');
  assert.equal(withoutCRLF.includes('\n'), false, '不应存在裸 LF');
  assert.equal(withoutCRLF.includes('\r'), false, '不应存在裸 CR');

  const unfolded = unfoldICS(ics);
  assert.ok(unfolded.includes('BEGIN:VCALENDAR\r\n'));
  assert.ok(unfolded.includes('VERSION:2.0\r\n'));
  assert.ok(unfolded.includes('X-WR-CALNAME:班级群待办\r\n'));
  assert.ok(unfolded.includes('BEGIN:VEVENT\r\n'));
  assert.ok(unfolded.includes('DTSTAMP:20261206T030000Z\r\n'));
  assert.ok(unfolded.includes('DTSTART;VALUE=DATE:20261231\r\n'));
  assert.ok(unfolded.includes('DTEND;VALUE=DATE:20270101\r\n'));
  assert.ok(unfolded.includes('SUMMARY:提交期末课程总结\r\n'));
  assert.ok(unfolded.includes('STATUS:CONFIRMED\r\n'));
  assert.ok(unfolded.includes('CATEGORIES:待办\r\n'));
  assert.ok(unfolded.includes('原文依据：请大家在12月31日前提交期末课程总结'));
  assert.ok(unfolded.includes('END:VEVENT\r\n'));
  assert.ok(unfolded.includes('END:VCALENDAR\r\n'));
});

test('generateICS 正确转义特殊字符并对超长中文行进行 UTF-8 安全折行', () => {
  assert.equal(escapeICSText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');

  const longText = '关于软件工程实训项目答辩材料提交、分组汇报顺序确认；请各组组长务必核对附件清单并在截止前上传至教务平台\\系统';
  const folded = foldICSLine('SUMMARY:' + escapeICSText(longText));
  const rawLines = folded.split('\r\n');
  assert.ok(rawLines.length >= 2, '超 75 字节的长中文行应被折行');
  for (const line of rawLines) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `单行字节数超标: ${Buffer.byteLength(line, 'utf8')}`);
    assert.equal(line.includes('\uFFFD'), false, '折行不应破坏 UTF-8 多字节字符');
  }
  assert.equal(unfoldICS(folded), 'SUMMARY:' + escapeICSText(longText));

  const ics = generateICS([
    {
      id: 'escape-1',
      text: '核对名单,确认分组;上传至\\平台',
      dueDate: '2026-12-08',
      state: 'confirm',
      type: 'reminder',
      raw: '第一行通知\n第二行补充,请留意;不要漏掉'
    }
  ]);
  const unfolded = unfoldICS(ics);
  assert.ok(unfolded.includes('SUMMARY:[待确认] 核对名单\\,确认分组\\;上传至\\\\平台\r\n'));
  assert.ok(unfolded.includes('STATUS:TENTATIVE\r\n'));
  assert.ok(unfolded.includes('CATEGORIES:提醒,待确认\r\n'));
  assert.ok(unfolded.includes('原文依据：第一行通知\\n第二行补充\\,请留意\\;不要漏掉'));
});

test('generateICS 生成稳定 UID，并正确处理空列表、已完成项与无日期项', () => {
  const emptyIcs = generateICS([]);
  assert.ok(emptyIcs.includes('BEGIN:VCALENDAR\r\n'));
  assert.ok(emptyIcs.includes('END:VCALENDAR\r\n'));
  assert.equal(emptyIcs.includes('BEGIN:VEVENT'), false);

  const anchor = new Date(2026, 11, 6, 10, 0, 0).getTime();
  const sampleItems = [
    { id: 'stable-1', text: '交高数作业', deadline: '明天下午5点前', importedAt: anchor },
    { id: 'done-1', text: '已完成的任务', dueDate: '2026-12-07', done: true },
    { id: 'nodate-1', text: '未排期任务', dueDate: null, deadline: '放学前', importedAt: anchor }
  ];

  const ics1 = generateICS(sampleItems);
  const ics2 = generateICS(sampleItems);
  const uid1 = unfoldICS(ics1).match(/UID:([^\r\n]+)/)?.[1];
  const uid2 = unfoldICS(ics2).match(/UID:([^\r\n]+)/)?.[1];
  assert.ok(uid1 && uid1.endsWith('@hualiyoushi.local'));
  assert.equal(uid1, uid2, '同一条目重复导出应生成相同 UID');
  assert.ok(unfoldICS(ics1).includes('DTSTART;VALUE=DATE:20261207\r\n'));
  assert.equal(unfoldICS(ics1).includes('已完成的任务'), false, '默认应跳过已完成项');
  assert.equal(unfoldICS(ics1).includes('未排期任务'), false, '无有效日期项应跳过');

  const withDone = generateICS(sampleItems, { includeDone: true });
  assert.ok(unfoldICS(withDone).includes('SUMMARY:[已完成] 已完成的任务\r\n'));
});

test('generateDigest 按逾期/今日/本周/待确认/冲突日精准分组与统计', () => {
  const now = new Date(2026, 11, 6, 9, 30, 0); // 2026-12-06 周日
  const groups = [
    { id: 'class', name: '高数班级群', tag: '班级群' },
    { id: 'club', name: '辩论社团群', tag: '社团群' }
  ];
  const items = [
    { id: '1', text: '补交实验报告', dueDate: '2026-12-04', deadline: '12月4日前', source: '助教', state: 'todo', groupId: 'class' },
    { id: '2', text: '今晚提交高数作业', dueDate: '2026-12-06', deadline: '今晚10点前', source: '班长', state: 'todo', groupId: 'class' },
    { id: '3', text: '报名冬季运动会', dueDate: '2026-12-08', deadline: '周二前', source: '体委', state: 'todo', groupId: 'class' },
    { id: '4', text: '提交辩论赛一辩稿', dueDate: '2026-12-08', deadline: '周二晚', source: '社长', state: 'todo', groupId: 'club' },
    { id: '5', text: '确认周二例会教室', dueDate: '2026-12-08', deadline: '周二', source: '秘书', state: 'confirm', groupId: 'club' },
    { id: '6', text: '下月末提交寒假社会实践表', dueDate: '2026-12-25', state: 'todo', groupId: 'class' },
    { id: '7', text: '抽空整理笔记', dueDate: null, state: 'todo', groupId: 'class' },
    { id: '8', text: '已打卡签到', dueDate: '2026-12-06', done: true, state: 'todo', groupId: 'class' }
  ];

  const weekRes = generateDigest(items, { scope: 'week', groupId: 'all', groups, now });
  assert.deepEqual(weekRes.stats, {
    total: 7,
    urgent: 2,    // 12-04 逾期 + 12-06 今日
    today: 1,     // 12-06 今日
    week: 3,      // 今日(1) + 本周后续非待确认(2: id 3, 4)
    confirm: 1,   // id 5
    conflicts: 1  // 12-08 扎堆 3 条 (id 3, 4, 5)
  });

  assert.ok(weekRes.markdown.includes('2026-12-06 周日'));
  assert.ok(weekRes.markdown.includes('已逾期 2 天'));
  assert.ok(weekRes.markdown.includes('今日截止'));
  assert.ok(weekRes.markdown.includes('## 🔥 已过期 / 今日紧急（2）'));
  assert.ok(weekRes.markdown.includes('## 📅 本周待办（2）'));
  assert.ok(weekRes.markdown.includes('## ❓ 待确认事项（1）'));
  assert.ok(weekRes.markdown.includes('## ⚡ 同日扎堆冲突提醒（1 天）'));
  assert.ok(weekRes.markdown.includes('12月8日（周二）** 共 **3** 条截止'));
  assert.ok(weekRes.markdown.includes('[高数班级群]'));
  assert.ok(weekRes.markdown.includes('[辩论社团群]'));
  assert.equal(weekRes.markdown.includes('下月末提交寒假社会实践表'), false, 'week 范围不应输出下月末条目');
  assert.equal(weekRes.markdown.includes('已打卡签到'), false, '已完成条目不应进入简报');

  // scope: 'all' 应包含后续排期与未排期
  const allRes = generateDigest(items, { scope: 'all', groupId: 'all', groups, now });
  assert.ok(allRes.markdown.includes('## 🗓️ 后续排期与未排期（2）'));
  assert.ok(allRes.markdown.includes('下月末提交寒假社会实践表'));
  assert.ok(allRes.markdown.includes('抽空整理笔记'));

  // scope: 'today' 不应包含本周待办区
  const todayRes = generateDigest(items, { scope: 'today', groupId: 'all', groups, now });
  assert.equal(todayRes.markdown.includes('## 📅 本周待办'), false);
  assert.ok(todayRes.markdown.includes('今晚提交高数作业'));

  // 按单群过滤：仅看 club 时 12-08 只有 2 条，不触发 >=3 冲突
  const clubRes = generateDigest(items, { scope: 'week', groupId: 'club', groups, now });
  assert.equal(clubRes.stats.total, 2);
  assert.equal(clubRes.stats.conflicts, 0);
  assert.ok(clubRes.markdown.includes('群聊：辩论社团群'));
  assert.equal(clubRes.markdown.includes('同日扎堆冲突提醒'), false);
});

test('generateDigest 优雅处理空列表与非法入参', () => {
  const res = generateDigest([], { scope: 'week', now: new Date(2026, 11, 6) });
  assert.deepEqual(res.stats, {
    total: 0,
    urgent: 0,
    today: 0,
    week: 0,
    confirm: 0,
    conflicts: 0
  });
  assert.ok(res.markdown.includes('暂无未完成的群聊待办'));

  const resNull = generateDigest(null);
  assert.equal(resNull.stats.total, 0);
});
