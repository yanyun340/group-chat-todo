// 日期解析与计算工具（前后端共用，纯 ESM）
// 相对日期以「消息发送日期（如有）或条目导入时间」为锚点，刷新后不漂移；认不出的留空进「未排期」。
import {
  COLLECTIVE_WORDS,
  IMPERATIVE_RE,
  LABEL_RE,
  NAME_RE
} from './constants.js';

export const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 紧跟裸「几号」后表示楼栋/房号/线路/编号而非公历日期的后缀（供 dates.js 与 extractor.js 共用，单一权威源）
// 刻意不加前导 \s*、且对高歧义词使用精确复合名词/负向前瞻，避免误杀「15号班会」「15号排练」「15号组会」「15号室内体测」「15号门票」「15号 报告厅」
export const NON_DATE_DAY_FOLLOW_RE = /^(?:教学楼|教学区|实验楼|实验室|宿舍楼|宿舍|寝室|会议室|报告厅|体育馆|考场|教室|窗口|窗台|车厢|站台|站点|机房|机柜|货架|书架|座位|展台|展区|园区|校区|院楼|[线楼房馆床桌椅柜架栋座]|室(?![内外])|厅|门(?![票前])|车(?![票站])|窗)/;
const RELATIVE_DAY_FOLLOW_RE = /^\s*(?:之后|以后|后|以内|之内|内)/;

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function dayKey(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

export function todayKey(now) {
  const d = now == null ? new Date() : new Date(now);
  return dayKey(isNaN(d.getTime()) ? new Date() : d);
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

// 聊天历史时间分割条专用：微信/QQ 仅对已过去的日期显示「星期X」，严格向过去回溯 1~7 天
export function pastWeekdayOccurrence(base, target) {
  const cur = (base.getDay() + 6) % 7;
  let delta = target - cur;
  if (delta >= 0) delta -= 7;
  return addDays(base, delta);
}

export function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

const CHAT_CLOCK_PART = '(?:(?:上午|下午|中午|晚上|凌晨|傍晚|早上|夜里|清晨)\\s*)?(\\d{1,2})[:：](\\d{2})(?::(\\d{2}))?';
const CHAT_TIME_ONLY_RE = new RegExp(`^${CHAT_CLOCK_PART}$`);
const CHAT_YMD_BANNER_RE = new RegExp(`^(\\d{4})\\s*[-/年.]\\s*(\\d{1,2})\\s*[-/月.]\\s*(\\d{1,2})\\s*[日号]?(?:\\s+${CHAT_CLOCK_PART})$`);
const CHAT_MD_BANNER_RE = new RegExp(`^(1[0-2]|0?[1-9])\\s*[-/月]\\s*(3[01]|[12]\\d|0?[1-9])\\s*[日号]?(?:\\s+${CHAT_CLOCK_PART})$`);
const CHAT_REL_BANNER_RE = new RegExp(`^(今天|今日|昨天|昨日|前天)\\s+${CHAT_CLOCK_PART}$`);
const CHAT_WEEKDAY_BANNER_RE = new RegExp(`^(?:星期|周|礼拜)([一二三四五六日天])\\s+${CHAT_CLOCK_PART}$`);

const BARE_TIME_SPEAKER_RE = /^(?:今天|今日|昨天|昨日|前天|(?:星期|周|礼拜)[一二三四五六日天]|上午|下午|中午|晚上|凌晨|傍晚|早上|夜里|清晨)$/;
const SPEAKER_ROLE_SUFFIX_RE = /(?:干事|委员|班长|老师|教授|辅导员|助教|组长|队长|部长|会长|社长|主席|负责人|同学|学委|团支书|管理员|秘书|代表)$/;
const SPEAKER_EVENT_OR_ACTION_RE = /(?:考试|开会|讲座|报告|作业|通知|活动|实验|答辩|体测|普查|游园会|班会|例会|比赛|课程|志愿|提交|报名|完成|签到|打卡|缴费|领取|报到|汇总|审核|排练|训练|打球|聚餐|选修课|截止|提醒)/;
const SPEAKER_LABEL_DECOR_RE = /^[\s\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D•·▪▫▶►◆◇■□★☆※\-—–_【】\[\]()（）①-⑩\d.、]+/u;

const HEADER_DATE_ANCHOR_RE = new RegExp(
  `^([^，。！？；、,;!?：:]{1,18})\\s+` +
  `(\\d{4}[-/年.]\\d{1,2}[-/月.]\\d{1,2}[日号]?|(?:1[0-2]|0?[1-9])[-/月](?:3[01]|[12]\\d|0?[1-9])[日号]?|今天|今日|昨天|昨日|前天|(?:星期|周|礼拜)[一二三四五六日天])` +
  `\\s+${CHAT_CLOCK_PART}(?:[:：]?$|\\s+.+$)`
);

export function isValidClock(hStr, mStr, sStr) {
  const h = Number(hStr);
  const m = Number(mStr);
  const sec = sStr == null ? 0 : Number(sStr);
  return Number.isInteger(h) && h >= 0 && h <= 23
    && Number.isInteger(m) && m >= 0 && m <= 59
    && Number.isInteger(sec) && sec >= 0 && sec <= 59;
}

/**
 * 判断候选前缀是否像真实的群聊发言人昵称（供头行、单行消息与 AI 校验共用）。
 * 排除时间分割条、裸时间/星期词、字段标签（如「活动时间」）、祈使/集体称呼（如「请大家」）及明显业务事件名（如「高数考试」）。
 */
export function isPlausibleChatSpeaker(head) {
  const s = String(head || '').trim();
  if (!s || !NAME_RE.test(s)) return false;
  if (/^\d+$/.test(s) || /^https?$/i.test(s) || /@/.test(s)) return false;
  if (BARE_TIME_SPEAKER_RE.test(s)) return false;
  const cleanedLabel = s.replace(SPEAKER_LABEL_DECOR_RE, '').trim();
  if (!cleanedLabel || LABEL_RE.test(cleanedLabel)) return false;
  if (IMPERATIVE_RE.test(s)) return false;
  for (const w of COLLECTIVE_WORDS) {
    if (s.includes(w)) return false;
  }
  if (parseChatTimestampLine(s)) return false;
  if (!SPEAKER_ROLE_SUFFIX_RE.test(s) && SPEAKER_EVENT_OR_ACTION_RE.test(s)) return false;
  return true;
}

function resolvePastMonthDay(base, mo, da) {
  let d = validDate(base.getFullYear(), mo, da);
  if (!d && mo === 2 && da === 29) {
    for (let step = 1; step <= 4; step++) {
      d = validDate(base.getFullYear() - step, 2, 29);
      if (d) break;
    }
  }
  if (!d) return null;
  // 聊天发送记录不可能在未来：若今年该月日晚于当天，回退至上一年（闰年 2/29 回退到上一闰年）
  if (d.getTime() > base.getTime()) {
    if (mo === 2 && da === 29) {
      let prevLeap = null;
      for (let step = 1; step <= 4; step++) {
        const cand = validDate(base.getFullYear() - step, 2, 29);
        if (cand && cand.getTime() <= base.getTime()) {
          prevLeap = cand;
          break;
        }
      }
      return prevLeap;
    }
    const prevY = validDate(base.getFullYear() - 1, mo, da);
    if (!prevY || prevY.getTime() > base.getTime()) return null;
    d = prevY;
  }
  return d;
}

function resolveChatDateToken(token, base) {
  const t = String(token || '').trim();
  if (!t) return null;
  if (t === '今天' || t === '今日') return base;
  if (t === '昨天' || t === '昨日') return addDays(base, -1);
  if (t === '前天') return addDays(base, -2);
  let m = t.match(/^(?:星期|周|礼拜)([一二三四五六日天])$/);
  if (m) {
    const idx = weekdayIndex(m[1]);
    return idx == null ? null : pastWeekdayOccurrence(base, idx);
  }
  m = t.match(/^(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})[日号]?$/);
  if (m) {
    const d = validDate(Number(m[1]), Number(m[2]), Number(m[3]));
    // 聊天发送记录不可能在未来：拒绝把未来活动时间当成聊天发送时间
    if (!d || d.getTime() > base.getTime()) return null;
    return d;
  }
  m = t.match(/^(1[0-2]|0?[1-9])[-/月](3[01]|[12]\d|0?[1-9])[日号]?$/);
  if (m) return resolvePastMonthDay(base, Number(m[1]), Number(m[2]));
  return null;
}

/**
 * 解析微信/QQ 聊天记录中的独立时间分割条（如「星期二 08:39」「昨天 18:20」「12月15日 08:39」「08:45」）。
 * 严格整行锚定且要求带合法时钟，拒绝未来日期与裸词回复，绝不误伤正文句子。
 */
export function parseChatTimestampLine(line, anchorTs) {
  const s = String(line || '').trim().replace(/\s+/g, ' ');
  if (!s || s.length > 40) return null;
  const anchor = new Date(anchorTs == null ? Date.now() : anchorTs);
  if (isNaN(anchor.getTime())) return null;
  const base = startOfDay(anchor);

  let m = s.match(CHAT_TIME_ONLY_RE);
  if (m) {
    if (!isValidClock(m[1], m[2], m[3])) return null;
    return { kind: 'time-only', date: null, raw: s };
  }

  m = s.match(CHAT_YMD_BANNER_RE);
  if (m) {
    if (!isValidClock(m[4], m[5], m[6])) return null;
    const d = validDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (!d || d.getTime() > base.getTime()) return null;
    return { kind: 'date', date: dayKey(d), raw: s };
  }

  m = s.match(CHAT_MD_BANNER_RE);
  if (m) {
    if (!isValidClock(m[3], m[4], m[5])) return null;
    const d = resolvePastMonthDay(base, Number(m[1]), Number(m[2]));
    return d ? { kind: 'date', date: dayKey(d), raw: s } : null;
  }

  m = s.match(CHAT_REL_BANNER_RE);
  if (m) {
    if (!isValidClock(m[2], m[3], m[4])) return null;
    const d = resolveChatDateToken(m[1], base);
    return d ? { kind: 'date', date: dayKey(d), raw: s } : null;
  }

  m = s.match(CHAT_WEEKDAY_BANNER_RE);
  if (m) {
    if (!isValidClock(m[2], m[3], m[4])) return null;
    const d = resolveChatDateToken('星期' + m[1], base);
    return d ? { kind: 'date', date: dayKey(d), raw: s } : null;
  }

  return null;
}

/**
 * 解析微信/QQ 复制头行里附带的消息日期（如「班长 2026-12-06 09:15」「班长 星期二 08:39 ...」）。
 */
export function extractHeaderDateAnchor(line, anchorTs) {
  const s = String(line || '').trim();
  if (!s || /^https?:\/\//i.test(s) || /^\d{1,2}:[0-5]\d/.test(s)) return null;
  const m = s.match(HEADER_DATE_ANCHOR_RE);
  if (!m) return null;
  const speaker = m[1].trim();
  if (!isPlausibleChatSpeaker(speaker)) return null;
  if (!isValidClock(m[3], m[4], m[5])) return null;
  const anchor = new Date(anchorTs == null ? Date.now() : anchorTs);
  if (isNaN(anchor.getTime())) return null;
  const base = startOfDay(anchor);
  const d = resolveChatDateToken(m[2], base);
  if (!d) return null;
  const clockText = `${m[3]}:${m[4]}`;
  return {
    speaker,
    date: dayKey(d),
    raw: `${m[2]} ${clockText}`
  };
}

/**
 * 单次扫描整段群聊文本，返回每行生效的消息发送日期锚点与独立时间分割条行号集合。
 * - 空行不重置日期锚点；
 * - 显式历史日期分割条/头行激活锚点（仅 date < today），纯时刻行（08:45）延续当前锚点不漂回今天；
 * - 「今天 HH:MM」把锚点切回今天（null）。
 */
export function scanChatDateAnchors(chat, anchorTs) {
  const anchor = new Date(anchorTs == null ? Date.now() : anchorTs);
  const validAnchor = !isNaN(anchor.getTime()) ? anchor : new Date();
  const today = dayKey(startOfDay(validAnchor));
  const lines = String(chat || '').split(/\r?\n/);
  const bannerLines = new Set();
  const bannerTexts = new Map();
  const lineAnchors = new Array(lines.length + 1).fill(null);
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    if (!trimmed) {
      lineAnchors[lineNo] = current;
      continue;
    }
    const banner = parseChatTimestampLine(trimmed, validAnchor.getTime());
    if (banner) {
      bannerLines.add(lineNo);
      bannerTexts.set(lineNo, trimmed);
      if (banner.kind === 'date') {
        current = banner.date && banner.date < today
          ? { messageDate: banner.date, messageTimeLabel: banner.raw }
          : null;
      }
      lineAnchors[lineNo] = current;
      continue;
    }
    const hdr = extractHeaderDateAnchor(trimmed, validAnchor.getTime());
    if (hdr && hdr.date) {
      current = hdr.date < today
        ? { messageDate: hdr.date, messageTimeLabel: hdr.raw }
        : null;
    }
    lineAnchors[lineNo] = current;
  }

  return { bannerLines, bannerTexts, lineAnchors, today };
}

/**
 * 判断时间文本是否已包含明确的公历月日（排除「下午2-4点」「第1-2节」「3.5点」「2.5版」等非日期区间）。
 */
export function hasExplicitMonthDay(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/\d{4}\s*[年./-]\s*\d{1,2}\s*[月./-]\s*\d{1,2}/.test(s)) return true;
  const mdRe = /(?<![\d:])(1[0-2]|0?[1-9])\s*([.月/-])\s*(3[01]|[12]\d|0?[1-9])(?![\d:])\s*([日号])?/g;
  let m;
  while ((m = mdRe.exec(s))) {
    const sep = m[2];
    const beforeCh = m.index > 0 ? s.charAt(m.index - 1) : '';
    const afterTail = s.slice(m.index + m[0].length);
    const afterCh = afterTail.charAt(0);
    const looksLikeNonDateRange = sep !== '月' && !m[4] && (
      beforeCh === '第' ||
      (afterCh && /[点时分节组人层楼章页题排次倍折元块米斤克升个岁%版度条项]/.test(afterCh)) ||
      /^(?:小时|分钟|版本)/.test(afterTail)
    );
    if (!looksLikeNonDateRange) return true;
    if (m.index === mdRe.lastIndex) mdRe.lastIndex++;
  }
  return false;
}

/**
 * 校验并采纳客户端传入的本地日期基准（YYYY-MM-DD），防止云端 UTC 部署与东八区客户端跨日偏差。
 * 仅允许与服务端当前日期相差 <= 1 天（±24h 合法时区范围），防任意日期篡改。
 */
export function resolveClientAnchorNow(clientDate, serverNow = Date.now()) {
  const fallback = typeof serverNow === 'number' && Number.isFinite(serverNow) ? serverNow : Date.now();
  if (typeof clientDate !== 'string' || !isValidDateKey(clientDate.trim())) return fallback;
  const parsed = keyToDate(clientDate.trim());
  if (!parsed) return fallback;
  const srvDay = startOfDay(new Date(fallback));
  const diffDays = Math.abs(Math.round((parsed.getTime() - srvDay.getTime()) / 86400000));
  if (diffDays > 1) return fallback;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 12, 0, 0).getTime();
}

export function getItemAnchorTs(item, fallbackAnchorTs = null) {
  if (item && typeof item.messageDate === 'string' && isValidDateKey(item.messageDate)) {
    const d = keyToDate(item.messageDate);
    if (d) return d.getTime();
  }
  if (item && typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)) {
    return item.importedAt;
  }
  return fallbackAnchorTs;
}

/**
 * 为提取出的待办挂载消息发送日锚点（messageDate / messageTimeLabel）；
 * 若按该历史发送日折算出的截止日期在提取当时已过期，自动归入「待确认」并附明晰依据。
 */
export function applyMessageDateContext(item, anchorInfo, todayStr) {
  if (!item || !anchorInfo || !anchorInfo.messageDate) return item;
  item.messageDate = anchorInfo.messageDate;
  if (anchorInfo.messageTimeLabel) {
    item.messageTimeLabel = String(anchorInfo.messageTimeLabel).trim().slice(0, 32);
  }
  if (item.deadline && todayStr) {
    const anchorDate = keyToDate(anchorInfo.messageDate);
    const resolved = anchorDate ? resolveDeadline(item.deadline, anchorDate.getTime()) : null;
    if (resolved && resolved.date && resolved.date < todayStr) {
      if (item.state === 'todo') {
        item.state = 'confirm';
      }
      const label = item.messageTimeLabel || item.messageDate;
      const note = `按群聊时间「${label}」推算已过期（${fmtDayCN(resolved.date)}），请确认是否仍需处理`;
      if (!Array.isArray(item.reasons)) item.reasons = [];
      if (!item.reasons.includes(note)) {
        item.reasons.push(note);
      }
    }
  }
  return item;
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

  // 具体几日 / 几号（如「28日（星期一）14:40」「15号」「21日」）：
  // 必须优先于泛星期匹配，避免「28日（星期一）」被括号里的「星期一」抢先解析为最近周一；
  // 同时排除「3日后/3日内」「第3日」「1号线/3号楼/10号教室/8号考场」等非公历几号表达（保留「15号后」）。
  const dayOnlyRe = /(?<![\d第])(3[01]|[12]\d|0?[1-9])\s*[日号]/g;
  while ((m = dayOnlyRe.exec(s))) {
    const afterMatch = s.slice(m.index + m[0].length);
    if (/日$/.test(m[0]) && RELATIVE_DAY_FOLLOW_RE.test(afterMatch)) continue;
    if (/号$/.test(m[0]) && NON_DATE_DAY_FOLLOW_RE.test(afterMatch)) continue;
    const day = +m[1];
    if (day < 1 || day > 31) continue;
    let y = base.getFullYear();
    let mo = base.getMonth();
    if (day < base.getDate()) {
      mo++;
      if (mo > 11) { mo = 0; y++; }
    }
    let d = validDate(y, mo + 1, day);
    for (let step = 0; !d && step < 3; step++) {
      mo++;
      if (mo > 11) { mo = 0; y++; }
      d = validDate(y, mo + 1, day);
    }
    if (d) return out(d, true);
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

  return null;
}

export function ensureDueDates(list, anchor) {
  (list || []).forEach((item) => {
    if (item.dueDate !== undefined) return;
    const at = getItemAnchorTs(item, anchor);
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
