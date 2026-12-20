// RFC 5545 标准 .ics 日历文件生成器（零外部依赖，CRLF 换行，UTF-8 安全折行）
import { createHash } from 'node:crypto';
import { addDays, dayKey, keyToDate, pad2, resolveDeadline } from '../src/rules/dates.js';

const TYPE_LABELS = {
  task: '待办',
  reminder: '提醒',
  request: '请求',
  note: '说明'
};

/**
 * RFC 5545 §3.3.11 文本转义
 */
export function escapeICSText(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * RFC 5545 §3.1 内容行折行：单行不超过 75 UTF-8 octets，不截断多字节字符，续行以 CRLF + 空格连接
 */
export function foldICSLine(line) {
  const str = String(line == null ? '' : line);
  if (Buffer.byteLength(str, 'utf8') <= 75) return str;

  const chunks = [];
  let current = '';
  let currentBytes = 0;
  let maxBytes = 75;

  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (current && currentBytes + chBytes > maxBytes) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      maxBytes = 74; // 续行包含前导单空格（1 byte），总计 <= 75 bytes
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) chunks.push(current);

  return chunks.join('\r\n ');
}

function formatUTCStamp(input) {
  const d = input instanceof Date ? input : new Date(input);
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  return (
    valid.getUTCFullYear() +
    pad2(valid.getUTCMonth() + 1) +
    pad2(valid.getUTCDate()) +
    'T' +
    pad2(valid.getUTCHours()) +
    pad2(valid.getUTCMinutes()) +
    pad2(valid.getUTCSeconds()) +
    'Z'
  );
}

function resolveItemDueDate(item) {
  if (typeof item.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate)) {
    const parsed = keyToDate(item.dueDate);
    if (parsed && dayKey(parsed) === item.dueDate) return item.dueDate;
  }
  if (typeof item.deadline === 'string' && item.deadline.trim()) {
    const anchor = typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)
      ? item.importedAt
      : Date.now();
    const res = resolveDeadline(item.deadline, anchor);
    if (res && res.date) return res.date;
  }
  return null;
}

function formatDateCompact(ymd) {
  return String(ymd).replace(/-/g, '');
}

function buildStableUid(item, dueDate) {
  const seed = item.id && String(item.id).trim()
    ? 'id:' + String(item.id).trim()
    : 'item:' + String(item.groupId || 'default') + '|' + String(item.text || '').trim() + '|' + dueDate;
  const hash = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
  return `${hash}@hualiyoushi.local`;
}

function buildDescription(item) {
  const lines = [];
  if (typeof item.deadline === 'string' && item.deadline.trim()) {
    lines.push('截止：' + item.deadline.trim());
  }
  if (typeof item.source === 'string' && item.source.trim()) {
    lines.push('来源：' + item.source.trim());
  }
  const evidence = typeof item.evidence === 'string' && item.evidence.trim()
    ? item.evidence.trim()
    : (typeof item.raw === 'string' && item.raw.trim() ? item.raw.trim() : '');
  if (evidence) {
    lines.push('原文依据：' + evidence);
  }
  if (Array.isArray(item.reasons) && item.reasons.length) {
    const cleanReasons = item.reasons.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim());
    if (cleanReasons.length) lines.push('提取依据：' + cleanReasons.join('；'));
  }
  if (Array.isArray(item.conditions) && item.conditions.length) {
    const conds = item.conditions
      .filter((c) => c && typeof c.when === 'string' && typeof c.then === 'string' && c.when.trim() && c.then.trim())
      .map((c) => `${c.when.trim()} → ${c.then.trim()}`);
    if (conds.length) lines.push('条件规则：' + conds.join('；'));
  }
  return lines.join('\n');
}

/**
 * 生成 RFC 5545 标准 .ics 文本（CRLF 换行，UTF-8）
 * @param {Array<object>} items 待办条目数组
 * @param {{ calendarName?: string, includeDone?: boolean, now?: Date|number|string }} [options]
 * @returns {string}
 */
export function generateICS(items, { calendarName = '话里有事 · 群聊待办', includeDone = false, now = new Date() } = {}) {
  const list = Array.isArray(items) ? items : [];
  const dtstamp = formatUTCStamp(now);
  const calTitle = typeof calendarName === 'string' && calendarName.trim()
    ? calendarName.trim()
    : '话里有事 · 群聊待办';

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//HuaLiYouShi//Group Chat Todo v2//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:' + escapeICSText(calTitle)
  ];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    if ((item.done === true || item.cancelled === true) && !includeDone) continue;

    const dueDate = resolveItemDueDate(item);
    if (!dueDate) continue;

    const startDate = keyToDate(dueDate);
    if (!startDate) continue;
    const endDate = addDays(startDate, 1);

    const prefix = [
      item.cancelled === true ? '[已取消]' : (item.done === true ? '[已完成]' : ''),
      item.state === 'confirm' && item.cancelled !== true ? '[待确认]' : ''
    ].filter(Boolean).join('');
    const summary = prefix ? `${prefix} ${text}` : text;

    const categories = [];
    const typeLabel = TYPE_LABELS[item.type] || '待办';
    categories.push(typeLabel);
    if (item.state === 'confirm') categories.push('待确认');

    const desc = buildDescription(item);

    lines.push('BEGIN:VEVENT');
    lines.push('UID:' + buildStableUid(item, dueDate));
    lines.push('DTSTAMP:' + dtstamp);
    lines.push('DTSTART;VALUE=DATE:' + formatDateCompact(dueDate));
    lines.push('DTEND;VALUE=DATE:' + formatDateCompact(dayKey(endDate)));
    lines.push('SUMMARY:' + escapeICSText(summary));
    if (desc) {
      lines.push('DESCRIPTION:' + escapeICSText(desc));
    }
    lines.push('CATEGORIES:' + categories.map(escapeICSText).join(','));
    lines.push('STATUS:' + (item.cancelled === true ? 'CANCELLED' : (item.state === 'confirm' ? 'TENTATIVE' : 'CONFIRMED')));
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');

  return lines.map(foldICSLine).join('\r\n') + '\r\n';
}
