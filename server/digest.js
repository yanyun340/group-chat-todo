// 行动简报 Markdown 生成器（零外部依赖，供 /api/digest 与 M5 MCP generate_digest 共用）
import { WEEKDAY_CN, addDays, dayKey, fmtDayCN, keyToDate, resolveDeadline, startOfDay } from '../src/rules/dates.js';
import { isItemActive } from '../src/rules/lifecycle.js';

const CONFLICT_THRESHOLD = 3;

const SCOPE_LABELS = {
  today: '今日行动',
  week: '本周行动',
  all: '全部待办'
};

function normalizeNow(input) {
  if (input instanceof Date && !Number.isNaN(input.getTime())) return input;
  if (input != null) {
    const parsed = new Date(input);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function resolveItemDueDate(item, fallbackAnchorTs) {
  if (typeof item.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate)) {
    const parsed = keyToDate(item.dueDate);
    if (parsed && dayKey(parsed) === item.dueDate) return item.dueDate;
  }
  if (typeof item.deadline === 'string' && item.deadline.trim()) {
    const anchor = typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)
      ? item.importedAt
      : fallbackAnchorTs;
    const res = resolveDeadline(item.deadline, anchor);
    if (res && res.date) return res.date;
  }
  return null;
}

function diffDays(fromYmd, toYmd) {
  const a = keyToDate(fromYmd);
  const b = keyToDate(toYmd);
  if (!a || !b) return 0;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function weekdayOf(ymd) {
  const d = keyToDate(ymd);
  return d ? WEEKDAY_CN[d.getDay()] : '';
}

function formatItemLine(entry, { todayStr, showGroupTag, groupMap }) {
  const { item, dueDate } = entry;
  const parts = [];

  if (dueDate) {
    if (dueDate < todayStr) {
      const overdue = diffDays(dueDate, todayStr);
      parts.push(`【已逾期 ${overdue} 天 · ${fmtDayCN(dueDate)}】`);
    } else if (dueDate === todayStr) {
      parts.push(`【今日截止 · ${fmtDayCN(dueDate)}】`);
    } else {
      parts.push(`【${fmtDayCN(dueDate)} ${weekdayOf(dueDate)}】`);
    }
  } else {
    parts.push('【未排期】');
  }

  parts.push(item.text.trim());

  const meta = [];
  if (typeof item.deadline === 'string' && item.deadline.trim()) {
    meta.push(item.deadline.trim());
  }
  if (typeof item.source === 'string' && item.source.trim()) {
    meta.push('来源：' + item.source.trim());
  }
  if (meta.length) {
    parts.push(`（${meta.join(' · ')}）`);
  }

  if (showGroupTag) {
    const gid = item.groupId || 'default';
    const g = groupMap.get(gid);
    if (g && g.name) {
      parts.push(` [${g.name}]`);
    }
  }

  return '- [ ] ' + parts.join('');
}

function sortByDueAsc(a, b) {
  if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
    return a.dueDate < b.dueDate ? -1 : 1;
  }
  if (a.dueDate && !b.dueDate) return -1;
  if (!a.dueDate && b.dueDate) return 1;
  return (a.item.importedAt || 0) - (b.item.importedAt || 0);
}

/**
 * 生成 Markdown 行动简报（适合直接粘贴发给微信文件传输助手）
 * @param {Array<object>} items 待办条目列表
 * @param {{ scope?: 'today'|'week'|'all', groupId?: string, groups?: Array<object>, now?: Date|number|string }} [options]
 * @returns {{ markdown: string, stats: { total: number, urgent: number, today: number, week: number, confirm: number, conflicts: number } }}
 */
export function generateDigest(items, { scope = 'week', groupId = 'all', groups = [], now = new Date() } = {}) {
  const normalizedScope = ['today', 'week', 'all'].includes(scope) ? scope : 'week';
  const nowDate = normalizeNow(now);
  const todayBase = startOfDay(nowDate);
  const todayStr = dayKey(todayBase);
  const weekEndStr = dayKey(addDays(todayBase, 6));
  const nowTs = nowDate.getTime();

  const groupMap = new Map();
  if (Array.isArray(groups)) {
    for (const g of groups) {
      if (g && typeof g === 'object' && g.id) {
        groupMap.set(String(g.id), { name: String(g.name || g.id), tag: String(g.tag || '') });
      }
    }
  }

  const targetGroup = typeof groupId === 'string' && groupId.trim() ? groupId.trim() : 'all';
  const showGroupTag = targetGroup === 'all' && groupMap.size > 1;

  const activeEntries = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    if (!isItemActive(item)) continue;
    if (typeof item.text !== 'string' || !item.text.trim()) continue;
    const itemGroupId = item.groupId || 'default';
    if (targetGroup !== 'all' && itemGroupId !== targetGroup) continue;
    activeEntries.push({
      item,
      dueDate: resolveItemDueDate(item, nowTs)
    });
  }

  const urgentList = [];
  const weekList = [];
  const confirmList = [];
  const laterList = [];
  const unscheduledList = [];
  let todayCount = 0;

  // 同日扎堆聚合（统计所有未完成且有明确日期的条目）
  const byDate = new Map();

  for (const entry of activeEntries) {
    const { item, dueDate } = entry;
    if (dueDate) {
      if (!byDate.has(dueDate)) byDate.set(dueDate, []);
      byDate.get(dueDate).push(entry);
    }

    if (item.state === 'confirm') {
      confirmList.push(entry);
      continue;
    }

    if (dueDate && dueDate <= todayStr) {
      urgentList.push(entry);
      if (dueDate === todayStr) todayCount++;
    } else if (dueDate && dueDate <= weekEndStr) {
      weekList.push(entry);
    } else if (dueDate) {
      laterList.push(entry);
    } else {
      unscheduledList.push(entry);
    }
  }

  urgentList.sort(sortByDueAsc);
  weekList.sort(sortByDueAsc);
  confirmList.sort(sortByDueAsc);
  laterList.sort(sortByDueAsc);

  const conflictDays = [];
  for (const [dateStr, list] of byDate.entries()) {
    if (list.length >= CONFLICT_THRESHOLD) {
      conflictDays.push({ date: dateStr, count: list.length, entries: list });
    }
  }
  conflictDays.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const stats = {
    total: activeEntries.length,
    urgent: urgentList.length,
    today: todayCount,
    week: todayCount + weekList.length,
    confirm: confirmList.length,
    conflicts: conflictDays.length
  };

  const groupLabel = targetGroup === 'all'
    ? '跨群总览'
    : (groupMap.get(targetGroup)?.name || targetGroup);
  const scopeLabel = SCOPE_LABELS[normalizedScope];
  const fmtOpts = { todayStr, showGroupTag, groupMap };

  const md = [
    `# 话里有事 · 行动简报（${todayStr} ${WEEKDAY_CN[todayBase.getDay()]}）`,
    '',
    `> 范围：${scopeLabel} ｜ 群聊：${groupLabel} ｜ 待处理 **${stats.total}** 条（紧急 ${stats.urgent} · 本周 ${stats.week} · 待确认 ${stats.confirm} · 冲突日 ${stats.conflicts}）`
  ];

  if (stats.total === 0) {
    md.push('', '当前暂无未完成的群聊待办，可以安心推进手头事务。');
    return { markdown: md.join('\n'), stats };
  }

  let hasSection = false;

  if (urgentList.length) {
    hasSection = true;
    md.push('', `## 🔥 已过期 / 今日紧急（${urgentList.length}）`, '');
    for (const entry of urgentList) {
      md.push(formatItemLine(entry, fmtOpts));
    }
  }

  if (normalizedScope !== 'today' && weekList.length) {
    hasSection = true;
    md.push('', `## 📅 本周待办（${weekList.length}）`, '');
    for (const entry of weekList) {
      md.push(formatItemLine(entry, fmtOpts));
    }
  }

  if (confirmList.length) {
    hasSection = true;
    md.push('', `## ❓ 待确认事项（${confirmList.length}）`, '');
    for (const entry of confirmList) {
      md.push(formatItemLine(entry, fmtOpts));
    }
  }

  if (normalizedScope === 'all' && (laterList.length || unscheduledList.length)) {
    hasSection = true;
    const rest = [...laterList, ...unscheduledList];
    md.push('', `## 🗓️ 后续排期与未排期（${rest.length}）`, '');
    for (const entry of rest) {
      md.push(formatItemLine(entry, fmtOpts));
    }
  }

  if (conflictDays.length) {
    hasSection = true;
    md.push('', `## ⚡ 同日扎堆冲突提醒（${conflictDays.length} 天）`, '');
    for (const day of conflictDays) {
      const titles = day.entries.map((e) => e.item.text.trim()).join(' / ');
      md.push(`- **${fmtDayCN(day.date)}（${weekdayOf(day.date)}）** 共 **${day.count}** 条截止：${titles}`);
    }
  }

  if (!hasSection) {
    md.push('', `${scopeLabel}范围内暂无需要立刻处理的事项，其余条目位于后续排期。`);
  }

  return {
    markdown: md.join('\n'),
    stats
  };
}
