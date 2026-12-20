// 3 群动态演示包（100% 纯合成校园群聊数据，动态相对当前日期，零隐私，纯 ESM）
import { addDays, dayKey, fmtDayCN, startOfDay } from './dates.js';

export const DEMO_GROUP_IDS = {
  classGroup: 'demo-class',
  courseGroup: 'demo-course',
  clubGroup: 'demo-club'
};

/**
 * 构建 3 群 9 条动态演示数据，保证评委无论哪天打开都能立即看到：
 * - 已过期 / 今日 / 明日待办（用于悬浮窗、行动简报与 .ics 导出）
 * - 单日 ≥3 条扎堆冲突日（进入日历立见红色冲突预警与「✦ 助手错峰」）
 * - 待确认模糊项（用于详情转正与日程助手操作）
 * - 班级群输入框预置后续「延期 + 取消」群聊消息（点「提取待办」立现群聊变更提醒卡）
 */
export function buildMultiGroupDemoPack(now = Date.now()) {
  const baseDate = startOfDay(new Date(now));
  const yesterday = dayKey(addDays(baseDate, -1));
  const today = dayKey(baseDate);
  const tomorrow = dayKey(addDays(baseDate, 1));
  const conflictDay = dayKey(addDays(baseDate, 2));
  const dayPlus4 = dayKey(addDays(baseDate, 4));
  const dayPlus6 = dayKey(addDays(baseDate, 6));

  const conflictLabel = fmtDayCN(conflictDay);
  const dayPlus6Label = fmtDayCN(dayPlus6);

  const followUpChat = [
    `班长 10:15 最新通知：运动会接力名单延期到${dayPlus6Label}中午12点前提交`,
    '体委 10:18 今天的800米体测因下雨取消了，大家不用去操场',
    '生活委员 10:22 明天晚上8点前填写宿舍安全自查表，@全体成员 别漏了'
  ].join('\n');

  const courseRawChat = [
    '助教 09:10 @全体成员 今天下午5点前交高数作业第三章，拍照上传到学习通',
    `实验老师 10:05 请在${conflictLabel}前提交大物实验预习报告，纸质版带进实验室`,
    '课程代表 14:20 本周内把数据结构实验代码提交到评测平台'
  ].join('\n');

  const clubRawChat = [
    `社长 11:30 科创路演PPT初稿请于${conflictLabel}晚上9点前发群里汇总`,
    '队长 15:10 明天下午3点在活动室302开创新赛分工例会，请准时参加'
  ].join('\n');

  const groups = [
    {
      id: DEMO_GROUP_IDS.classGroup,
      name: '计科2401班群',
      tag: '班级群',
      rawChat: followUpChat,
      createdAt: now - 3600_000,
      updatedAt: now
    },
    {
      id: DEMO_GROUP_IDS.courseGroup,
      name: '高数与实验课程群',
      tag: '课程群',
      rawChat: courseRawChat,
      createdAt: now - 3500_000,
      updatedAt: now
    },
    {
      id: DEMO_GROUP_IDS.clubGroup,
      name: '科创社团干事群',
      tag: '社团群',
      rawChat: clubRawChat,
      createdAt: now - 3400_000,
      updatedAt: now
    }
  ];

  const items = [
    {
      id: 'demo-overdue-scholarship',
      text: '核对综合测评加分表并签字确认',
      state: 'todo',
      done: false,
      type: 'task',
      deadline: '昨天下午6点',
      dueDate: yesterday,
      dueDateSource: 'auto',
      dueDateInferred: true,
      source: '辅导员',
      relevant: true,
      conditions: [],
      reasons: ['面向全班 / 全体成员', '带截止时间（已过期）', '演示数据（100% 合成）'],
      highlights: ['昨天下午6点', '签字确认'],
      evidence: '昨天下午6点前核对综合测评加分表并签字确认',
      raw: '辅导员 08:40 @全体成员 昨天下午6点前核对综合测评加分表并签字确认',
      line: 1,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.classGroup,
      importedAt: now - 86400_000,
      updatedAt: now
    },
    {
      id: 'demo-today-pe',
      text: '今天下午参加800米体测',
      state: 'todo',
      done: false,
      type: 'reminder',
      deadline: '今天下午4点',
      dueDate: today,
      dueDateSource: 'auto',
      dueDateInferred: true,
      source: '体委',
      relevant: true,
      conditions: [],
      reasons: ['带明确时间', '可在输入框点「提取待办」体验取消变更检测'],
      highlights: ['今天下午4点', '800米体测'],
      evidence: '今天下午4点在操场参加800米体测',
      raw: '体委 09:00 @全体成员 今天下午4点在操场参加800米体测，穿运动鞋',
      line: 2,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.classGroup,
      importedAt: now - 7200_000,
      updatedAt: now
    },
    {
      id: 'demo-conflict-sport',
      text: '提交运动会接力名单',
      state: 'todo',
      done: false,
      type: 'task',
      deadline: `${conflictLabel}前`,
      dueDate: conflictDay,
      dueDateSource: 'auto',
      dueDateInferred: false,
      source: '班长',
      relevant: true,
      conditions: [],
      reasons: ['带明确截止日期', '可在输入框点「提取待办」体验延期变更检测'],
      highlights: [conflictLabel, '运动会接力名单'],
      evidence: `${conflictLabel}前提交运动会接力名单`,
      raw: `班长 09:15 请在${conflictLabel}前提交运动会接力名单`,
      line: 3,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.classGroup,
      importedAt: now - 7000_000,
      updatedAt: now
    },
    {
      id: 'demo-confirm-psych',
      text: '心理普查问卷是否需要补填',
      state: 'confirm',
      done: false,
      type: 'reminder',
      deadline: `${dayPlus4.slice(5)}前`,
      dueDate: dayPlus4,
      dueDateSource: 'auto',
      dueDateInferred: true,
      source: '心委',
      relevant: false,
      conditions: [{ when: '还没填过新生普查的同学', then: '登录学工系统补填心理问卷' }],
      reasons: ['条件触发 / 语气待确认，建议核实后一键转正'],
      highlights: ['心理普查问卷'],
      evidence: '还没填过新生普查的同学可能要补填心理普查问卷',
      raw: '心委 09:30 还没填过新生普查的同学可能要补填心理普查问卷，具体等通知',
      line: 4,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.classGroup,
      importedAt: now - 6800_000,
      updatedAt: now
    },
    {
      id: 'demo-today-math',
      text: '下午5点前交高数作业第三章',
      state: 'todo',
      done: false,
      type: 'task',
      deadline: '今天下午5点',
      dueDate: today,
      dueDateSource: 'auto',
      dueDateInferred: true,
      source: '助教',
      relevant: true,
      conditions: [],
      reasons: ['面向全体成员', '带具体时刻截止'],
      highlights: ['今天下午5点', '交高数作业第三章'],
      evidence: '今天下午5点前交高数作业第三章',
      raw: '助教 09:10 @全体成员 今天下午5点前交高数作业第三章，拍照上传到学习通',
      line: 1,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.courseGroup,
      importedAt: now - 6000_000,
      updatedAt: now
    },
    {
      id: 'demo-conflict-physics',
      text: '提交大物实验预习报告',
      state: 'todo',
      done: false,
      type: 'task',
      deadline: `${conflictLabel}前`,
      dueDate: conflictDay,
      dueDateSource: 'auto',
      dueDateInferred: false,
      source: '实验老师',
      relevant: false,
      conditions: [],
      reasons: ['带明确截止日期', `与 ${conflictLabel} 其他任务同日扎堆`],
      highlights: [conflictLabel, '大物实验预习报告'],
      evidence: `请在${conflictLabel}前提交大物实验预习报告`,
      raw: `实验老师 10:05 请在${conflictLabel}前提交大物实验预习报告，纸质版带进实验室`,
      line: 2,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.courseGroup,
      importedAt: now - 5800_000,
      updatedAt: now
    },
    {
      id: 'demo-week-ds',
      text: '提交数据结构实验代码到评测平台',
      state: 'todo',
      done: false,
      type: 'task',
      deadline: '本周内',
      dueDate: dayPlus4,
      dueDateSource: 'auto',
      dueDateInferred: true,
      source: '课程代表',
      relevant: false,
      conditions: [],
      reasons: ['带动作词与相对截止时间'],
      highlights: ['数据结构实验代码'],
      evidence: '本周内把数据结构实验代码提交到评测平台',
      raw: '课程代表 14:20 本周内把数据结构实验代码提交到评测平台',
      line: 3,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.courseGroup,
      importedAt: now - 5600_000,
      updatedAt: now
    },
    {
      id: 'demo-conflict-ppt',
      text: '提交科创路演PPT初稿',
      state: 'todo',
      done: false,
      type: 'task',
      deadline: `${conflictLabel}晚上9点`,
      dueDate: conflictDay,
      dueDateSource: 'auto',
      dueDateInferred: false,
      source: '社长',
      relevant: true,
      conditions: [],
      reasons: ['带明确截止日期', `与 ${conflictLabel} 其他任务同日扎堆`],
      highlights: [conflictLabel, '科创路演PPT初稿'],
      evidence: `科创路演PPT初稿请于${conflictLabel}晚上9点前发群里汇总`,
      raw: `社长 11:30 科创路演PPT初稿请于${conflictLabel}晚上9点前发群里汇总`,
      line: 1,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.clubGroup,
      importedAt: now - 5200_000,
      updatedAt: now
    },
    {
      id: 'demo-tomorrow-meeting',
      text: '下午3点在活动室302开创新赛分工例会',
      state: 'todo',
      done: false,
      type: 'reminder',
      deadline: '明天下午3点',
      dueDate: tomorrow,
      dueDateSource: 'auto',
      dueDateInferred: true,
      source: '队长',
      relevant: true,
      conditions: [],
      reasons: ['带明确时间与地点'],
      highlights: ['明天下午3点', '创新赛分工例会'],
      evidence: '明天下午3点在活动室302开创新赛分工例会',
      raw: '队长 15:10 明天下午3点在活动室302开创新赛分工例会，请准时参加',
      line: 2,
      origin: 'rule',
      groupId: DEMO_GROUP_IDS.clubGroup,
      importedAt: now - 5000_000,
      updatedAt: now
    }
  ];

  return {
    groups,
    items,
    conflictDay,
    followUpChat,
    summary: {
      groupCount: groups.length,
      itemCount: items.length,
      conflictDay
    }
  };
}
