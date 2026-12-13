// 日期解析与计算工具（前后端共用，纯 ESM）
// 相对日期以「该条目自己的导入时间」为锚点，刷新后不漂移；认不出的留空进「未排期」。

export const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function dayKey(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

export function todayKey() {
  return dayKey(new Date());
}

export function monthKey(y, m) {
  return y + '-' + pad2(m + 1);
}

export function fmtDayCN(key) {
  const d = keyToDate(key);
  return d ? (d.getMonth() + 1) + '月' + d.getDate() + '日' : String(key || '');
}

export function keyToDate(key) {
  const p = String(key || '').split('-').map(Number);
  if (p.length !== 3) return null;
  const d = new Date(p[0], p[1] - 1, p[2]);
  return isNaN(d.getTime()) ? null : d;
}

export function validDate(y, m, d) {
  if (!y || !m || !d) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}

export function isValidDateKey(key) {
  if (typeof key !== 'string') return false;
  const m = key.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  return Boolean(validDate(Number(m[1]), Number(m[2]), Number(m[3])));
}

export function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

export function addMonths(d, n) {
  const x = new Date(d);
  const day = x.getDate();
  x.setDate(1);
  x.setMonth(x.getMonth() + n);
  x.setDate(Math.min(day, new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate()));
  return x;
}

export function addWorkdays(d, n) {
  const x = new Date(d);
  let left = n;
  while (left > 0) {
    x.setDate(x.getDate() + 1);
    const w = x.getDay();
    if (w !== 0 && w !== 6) left--;
  }
  return x;
}

export function cnNum(s) {
  s = String(s || '').trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (s.length === 1) return map[s] || null;
  const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? map[m[1]] : 1) * 10 + (m[2] ? map[m[2]] : 0);
  return null;
}

// 周一 = 0 … 周日 = 6
export function weekdayIndex(ch) {
  const map = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };
  return map[ch] == null ? null : map[ch];
}

export function weekdayOccurrence(base, target) {
  const cur = (base.getDay() + 6) % 7;
  let delta = target - cur;
  if (delta < 0) delta += 7;
  return addDays(base, delta);
}

export function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function resolveDeadline(text, anchorTs) {
  const s = String(text || '').trim();
  if (!s) return null;
  const anchor = new Date(anchorTs == null ? Date.now() : anchorTs);
  if (isNaN(anchor.getTime())) return null;
  const base = startOfDay(anchor);
  const out = (d, inferred) => (d && !isNaN(d.getTime()) ? { date: dayKey(d), inferred: !!inferred } : null);
  let m;

  // 2026年10月21日 / 2026-10-21 / 2026/10/21
  m = s.match(/(\d{4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*[日号]?/);
  if (m) return out(validDate(+m[1], +m[2], +m[3]), false);

  // （明年/后年）10.21 / 10月21日 / 10/21 / 12-20（排除时刻区间 2-4点 / 课节 第1-2节 / 小数 3.5点 / 版本 2.5版）
  const mdRe = /(明年|后年)?(?<![\d:])(1[0-2]|0?[1-9])\s*([.月/-])\s*(3[01]|[12]\d|0?[1-9])(?![\d:])\s*([日号])?/g;
  while ((m = mdRe.exec(s))) {
    const sep = m[3];
    const beforeCh = m.index > 0 ? s.charAt(m.index - 1) : '';
    const afterIdx = m.index + m[0].length;
    const afterTail = s.slice(afterIdx);
    const afterCh = afterTail.charAt(0);
    const looksLikeNonDateRange = sep !== '月' && !m[5] && (
      beforeCh === '第' ||
      (afterCh && /[点时分节组人层楼章页题排次倍折元块米斤克升个岁%版度条项]/.test(afterCh)) ||
      /^(?:小时|分钟|版本)/.test(afterTail)
    );
    if (looksLikeNonDateRange) {
      if (m.index === mdRe.lastIndex) mdRe.lastIndex++;
      continue;
    }
    const yearHint = m[1] || '';
    const mo = +m[2];
    const da = +m[4];
    const baseYear = base.getFullYear() + (yearHint === '明年' ? 1 : yearHint === '后年' ? 2 : 0);
    let d = validDate(baseYear, mo, da);
    if (!d && mo === 2 && da === 29 && !yearHint) {
      // 平年写「2月29日」时自动寻找最近闰年
      for (let step = 1; step <= 4; step++) {
        d = validDate(baseYear + step, 2, 29);
        if (d) break;
      }
    }
    if (!d) return null;
    if (!yearHint && d.getTime() < base.getTime() - 180 * 86400000) {
      const nextY = validDate(baseYear + 1, mo, da);
      if (nextY) d = nextY;
    }
    return out(d, !yearHint);
  }

  // 今天 / 明天 / 后天
  if (/大后天/.test(s)) return out(addDays(base, 3), true);
  if (/后天/.test(s)) return out(addDays(base, 2), true);
  if (/明天|明日|明早|明晚|明儿/.test(s)) return out(addDays(base, 1), true);
  if (/今天|今日|今晚|今早/.test(s)) return out(base, true);

  // 只有时段 + 钟点（晚上7点 / 下午两点半 / 下午3.5点）：默认指今天。
  if (/^(?:上午|下午|中午|晚上|凌晨|傍晚|早上|夜里)\s*(?:\d{1,2}[:：]\d{2}|(?:\d{1,2}(?:\.\d)?|[一二三四五六七八九十两]{1,3})\s*点)/.test(s)) {
    return out(base, true);
  }

  // 下月15号 / 下个月5日 / 上个月20号 / 本月10日
  m = s.match(/(这|本|下|上)个?月\s*(\d{1,2})\s*[日号]/);
  if (m) {
    const prefix = m[1];
    const day = +m[2];
    if (day < 1 || day > 31) return null;
    let y = base.getFullYear();
    let mo = base.getMonth() + (prefix === '下' ? 1 : prefix === '上' ? -1 : 0);
    while (mo > 11) { mo -= 12; y++; }
    while (mo < 0) { mo += 12; y--; }
    return out(validDate(y, mo + 1, day), true);
  }

  // 月底 / 月初 / 本月底 / 下月底
  m = s.match(/(这|本|下|上)?个?月(底|末|初)/);
  if (m) {
    const prefix = m[1] || '';
    const kind = m[2];
    let mo = base.getMonth();
    if (prefix === '下') mo += 1;
    else if (prefix === '上') mo -= 1;
    if (kind === '初') {
      if (!prefix && base.getDate() > 1) mo += 1;
      return out(new Date(base.getFullYear(), mo, 1), true);
    }
    return out(new Date(base.getFullYear(), mo + 1, 0), true);
  }

  // 周末 / 下周末 / 上周末 / 下下周末
  m = s.match(/(下下|这|本|下|上)?周末/);
  if (m) {
    const prefix = m[1] || '';
    const w = base.getDay();
    const cur = (w + 6) % 7;
    if (prefix === '下下') return out(addDays(base, 14 + 5 - cur), true);
    if (prefix === '下') return out(addDays(base, 7 + 5 - cur), true);
    if (prefix === '上') return out(addDays(base, -7 + 5 - cur), true);
    const delta = (w === 0 || w === 6) ? 0 : (6 - w);
    return out(addDays(base, delta), true);
  }

  // 周一到周五 / 下周一到周五 / 下周六周日：区间取最后一天作为截止日
  m = s.match(/(下下|这|本|下|上)?(?:周|星期|礼拜)([一二三四五六日天])\s*[、和到至~-]?\s*(?:周|星期|礼拜)?([一二三四五六日天])/);
  if (m) {
    const prefix = m[1] || '';
    const a = weekdayIndex(m[2]);
    const b = weekdayIndex(m[3]);
    if (a == null || b == null) return null;
    const cur = (base.getDay() + 6) % 7;
    let start;
    if (prefix === '下下') start = addDays(base, 14 + a - cur);
    else if (prefix === '下') start = addDays(base, 7 + a - cur);
    else if (prefix === '上') start = addDays(base, -7 + a - cur);
    else if (prefix === '这' || prefix === '本') start = addDays(base, a - cur);
    else start = weekdayOccurrence(base, a);
    return out(addDays(start, (b - a + 7) % 7), true);
  }

  // 下下周 / 下下周三（不要求 ^ 锚点，兼容「请于下下周三前」）
  m = s.match(/下下(?:周|星期|礼拜)([一二三四五六日天])/);
  if (m) {
    const idx = weekdayIndex(m[1]);
    if (idx == null) return null;
    const cur = (base.getDay() + 6) % 7;
    return out(addDays(base, 14 + idx - cur), true);
  }
  m = s.match(/下下(?:周|星期|礼拜)(?:内|以内|之内)?(?:之前|前|截止)?(?=$|[^\u4e00-\u9fa5])/);
  if (m) {
    const cur = (base.getDay() + 6) % 7;
    return out(addDays(base, 14 + 6 - cur), true);
  }

  // 这周内 / 下周前 / 上周
  m = s.match(/^(这|本|下|上)?(?:周|星期|礼拜)(?:内|以内|之内)?(?:之前|前|截止)?$/);
  if (m) {
    const cur = (base.getDay() + 6) % 7;
    const offset = m[1] === '下' ? 7 : m[1] === '上' ? -7 : 0;
    return out(addDays(base, offset + 6 - cur), true);
  }

  // 周五 / 下周一 / 本周日
  m = s.match(/(这|本|下|上)?(?:周|星期|礼拜)([一二三四五六日天])/);
  if (m) {
    const idx = weekdayIndex(m[2]);
    if (idx == null) return null;
    const prefix = m[1] || '';
    const cur = (base.getDay() + 6) % 7;
    let d;
    if (prefix === '下') d = addDays(base, 7 + idx - cur);
    else if (prefix === '上') d = addDays(base, -7 + idx - cur);
    else if (prefix === '这' || prefix === '本') d = addDays(base, idx - cur);
    else d = weekdayOccurrence(base, idx);
    return out(d, true);
  }

  // 3天后 / 两周内 / 24小时后 / 3个工作日内
  m = s.match(/([一二三四五六七八九十两\d]{1,3})\s*个?(小时|分钟|天|日|周|星期|个月|月|年|工作日)\s*(?:之后|以后|后|以内|之内|内)/);
  if (m) {
    const n = cnNum(m[1]);
    if (n == null) return null;
    const unit = m[2];
    if (unit === '小时') return out(new Date(anchor.getTime() + n * 3600000), true);
    if (unit === '分钟') return out(new Date(anchor.getTime() + n * 60000), true);
    if (unit === '天' || unit === '日') return out(addDays(base, n), true);
    if (unit === '周' || unit === '星期') return out(addDays(base, n * 7), true);
    if (unit === '月') return out(addMonths(base, n), true);
    if (unit === '年') return out(addMonths(base, n * 12), true);
    if (unit === '工作日') return out(addWorkdays(base, n), true);
  }

  // 15号 / 21日
  m = s.match(/(?:^|[^\d])(\d{1,2})\s*[日号]/);
  if (m) {
    const day = +m[1];
    if (day < 1 || day > 31) return null;
    let y = base.getFullYear();
    let mo = base.getMonth();
    if (day < base.getDate()) {
      mo++;
      if (mo > 11) { mo = 0; y++; }
    }
    return out(validDate(y, mo + 1, day), true);
  }

  return null;
}

export function ensureDueDates(list, anchor) {
  (list || []).forEach((item) => {
    if (item.dueDate !== undefined) return;
    const at = item.importedAt != null ? item.importedAt : anchor;
    if (at == null) {
      item.dueDate = null;
      item.dueDateSource = null;
      return;
    }
    const r = resolveDeadline(item.deadline, at);
    item.dueDate = r ? r.date : null;
    item.dueDateSource = r ? 'auto' : null;
    item.dueDateInferred = r ? r.inferred : false;
  });
  return list;
}
