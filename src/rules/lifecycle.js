// 共享任务生命周期状态机、只读日程状态派生与字段级确定性证据拆解（前后端共用，纯 ESM，零外部依赖）
import {
  fmtDayCN,
  getItemAnchorTs,
  hasExplicitMonthDay,
  isValidDateKey,
  resolveDeadline,
  todayKey
} from './dates.js';
import { actionHits, findTime } from './extractor.js';
import { OPTIONAL_PROMO_RE, MANDATORY_RE, WEAK_WORDS } from './constants.js';
import {
  HISTORY_MAX_ITEMS,
  sanitizeHistoryEvent,
  trimHistoryList
} from './normalizer.js';

export const ACTION_LABEL = {
  created: '创建',
  rescheduled: '改期',
  staggered: '错峰',
  cancelled: '取消',
  completed: '完成',
  reopened: '重开',
  restored: '恢复',
  promoted: '转正',
  edited: '编辑'
};

export const SOURCE_LABEL = {
  chat: '群聊原文',
  assistant: '日程助手',
  user: '手动操作',
  system: '系统校验'
};

export function isItemActive(item) {
  return Boolean(item) && !item.done && !item.cancelled;
}

export function getItemStatusLabel(item) {
  if (!item) return '待办';
  if (item.cancelled) return '已取消';
  if (item.done) return '已完成';
  return item.state === 'confirm' ? '待确认' : '待办';
}

function deadlineMatchesDateKey(deadline, dateKey) {
  if (!deadline || !isValidDateKey(dateKey)) return false;
  const [, mmStr, ddStr] = dateKey.split('-');
  const m = Number(mmStr);
  const d = Number(ddStr);
  if (!m || !d) return false;
  const text = String(deadline);
  const cnRe = new RegExp(`(?<!\\d)0?${m}\\s*月\\s*0?${d}\\s*[日号](?!\\d)`);
  if (cnRe.test(text)) return true;
  const sepRe = new RegExp(`(?<!\\d)0?${m}[-/.]0?${d}(?!\\d)`);
  return sepRe.test(text);
}

/**
 * 统一派生条目的「当前生效截止/排期展示」（供主列表、详情顶部胶囊、悬浮窗、流式预览共用）：
 * - 不修改 item.deadline 原文证据字段；
 * - 手动排期 / 助手改期 / 错峰后优先显示最新 dueDate（若原文 deadline 已包含同日更具体时刻则保留之）；
 * - 手动清空排期（dueDate=null 且 dueDateSource='manual'）时不再挂出旧原文截止日；
 * - 历史消息锚定（messageDate !== today）或已过期相对时间（如「中午11点半」「明天上午10点」）自动补全月日前缀，防止误读；
 * - 若调用时 item.dueDate 尚未计算（undefined），只读兜底基于 getItemAnchorTs 推导。
 */
export function formatEffectiveDeadline(item, opts = {}) {
  if (!item || typeof item !== 'object') {
    return { text: '', isManual: false, original: null, changed: false, cleared: false, overdue: false, title: '' };
  }
  const original = typeof item.deadline === 'string' && item.deadline.trim()
    ? item.deadline.trim()
    : null;
  const isManualSchedule = item.dueDateSource === 'manual' || Boolean(item.manualDue);
  let dueDate = typeof item.dueDate === 'string' && isValidDateKey(item.dueDate)
    ? item.dueDate.trim()
    : null;
  if (!dueDate && item.dueDate === undefined && !isManualSchedule && original) {
    const anchorTs = getItemAnchorTs(item, opts.now != null ? opts.now : Date.now());
    const fallbackResolved = anchorTs != null ? resolveDeadline(original, anchorTs) : null;
    if (fallbackResolved && fallbackResolved.date) dueDate = fallbackResolved.date;
  }
  const today = typeof opts.today === 'string' && isValidDateKey(opts.today) ? opts.today : todayKey(opts.now);
  const overdue = Boolean(dueDate && isItemActive(item) && dueDate < today);

  if (isManualSchedule) {
    if (dueDate) {
      const dayLabel = fmtDayCN(dueDate);
      const overdueNote = overdue ? '（已过期）' : '';
      if (original && deadlineMatchesDateKey(original, dueDate)) {
        return {
          text: original,
          isManual: true,
          original,
          changed: false,
          cleared: false,
          overdue,
          title: overdue ? `当前排期：${dayLabel}（已过期）` : ''
        };
      }
      const changed = Boolean(original);
      return {
        text: dayLabel,
        isManual: true,
        original,
        changed,
        cleared: false,
        overdue,
        title: changed ? `已改期${overdueNote} · 原文：${original}` : `当前排期：${dayLabel}${overdueNote}`
      };
    }
    return {
      text: '',
      isManual: true,
      original,
      changed: Boolean(original),
      cleared: true,
      overdue: false,
      title: original ? `已清除排期 · 原文：${original}` : ''
    };
  }

  if (original) {
    const hasHistoricalAnchor = typeof item.messageDate === 'string' && isValidDateKey(item.messageDate);
    if (dueDate && !hasExplicitMonthDay(original) && ((hasHistoricalAnchor && item.messageDate !== today) || overdue)) {
      const dayLabel = fmtDayCN(dueDate);
      const anchorNote = item.messageTimeLabel
        ? `按群聊时间「${item.messageTimeLabel}」推算为 ${dayLabel}`
        : `推算为 ${dayLabel}`;
      return {
        text: `${dayLabel} ${original}`,
        isManual: false,
        original,
        changed: false,
        cleared: false,
        overdue,
        title: `${anchorNote}${overdue ? '（已过期）' : ''} · 原文：${original}`
      };
    }
    return {
      text: original,
      isManual: false,
      original,
      changed: false,
      cleared: false,
      overdue,
      title: overdue && dueDate ? `排期 ${fmtDayCN(dueDate)}（已过期）` : ''
    };
  }
  if (dueDate) {
    return {
      text: fmtDayCN(dueDate),
      isManual: false,
      original: null,
      changed: false,
      cleared: false,
      overdue,
      title: overdue ? `排期 ${fmtDayCN(dueDate)}（已过期）` : ''
    };
  }
  return { text: '', isManual: false, original: null, changed: false, cleared: false, overdue: false, title: '' };
}

export function appendHistory(item, rawEvent, now = Date.now()) {
  if (!item || typeof item !== 'object') return null;
  const clean = sanitizeHistoryEvent(rawEvent, now);
  if (!clean) return null;
  const current = Array.isArray(item.history) ? item.history.slice() : [];
  current.push(clean);
  item.history = trimHistoryList(current, HISTORY_MAX_ITEMS);
  return clean;
}

function appendReasonUnique(item, note) {
  if (!note || typeof note !== 'string') return;
  const trimmed = note.trim().slice(0, 200);
  if (!trimmed) return;
  const arr = Array.isArray(item.reasons) ? item.reasons.slice() : [];
  if (!arr.includes(trimmed)) arr.push(trimmed);
  item.reasons = arr.slice(-10);
}

/**
 * 为新创建待办写入初始 created 事件（若已有 created 事件则跳过）。
 */
export function ensureCreatedHistory(item, opts = {}) {
  if (!item || typeof item !== 'object') return null;
  if (Array.isArray(item.history) && item.history.some((e) => e && e.action === 'created')) {
    return null;
  }
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now)
    ? opts.now
    : (typeof item.importedAt === 'number' && Number.isFinite(item.importedAt) ? item.importedAt : Date.now());
  const source = opts.source
    || (item.origin === 'manual' ? (item.source === '日程助手' ? 'assistant' : 'user') : 'chat');
  const originText = item.origin === 'ai-vision'
    ? 'AI 截图识别提取'
    : (item.origin === 'ingest'
      ? '外部 Webhook 推送'
      : (item.origin === 'mcp'
        ? 'MCP 接口写入'
        : (item.manual
          ? (source === 'assistant' ? '日程助手对话创建' : '手动添加')
          : (item.aiExtracted ? 'AI 管线证据校验提取' : '本地规则提取'))));
  const detail = opts.detail
    || (item.state === 'confirm' ? `${originText}（待确认）` : originText);
  const to = { state: item.state === 'confirm' ? 'confirm' : 'todo' };
  if (item.dueDate && isValidDateKey(item.dueDate)) to.dueDate = item.dueDate;
  if (item.deadline) to.deadline = item.deadline;
  const evidence = typeof opts.evidence === 'string'
    ? opts.evidence
    : (item.evidence || (!item.manual ? item.raw : '') || '');
  return appendHistory(item, {
    at: now,
    action: 'created',
    source,
    to,
    detail,
    evidence
  }, now);
}

/**
 * 标记任务完成：若任务处于 cancelled 取消态则禁止直接完成，必须先恢复或经新改期激活。
 */
export function applyComplete(item, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  if (item.cancelled) {
    return { changed: false, blocked: 'cancelled' };
  }
  if (item.done) return { changed: false };
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'user';
  item.done = true;
  item.doneAt = now;
  item.updatedAt = now;
  const detail = opts.detail || (source === 'assistant' ? '由日程助手标记完成' : '手动勾选标记完成');
  if (opts.reasonNote) appendReasonUnique(item, opts.reasonNote);
  const event = appendHistory(item, {
    at: now,
    action: 'completed',
    source,
    from: { done: false },
    to: { done: true },
    detail
  }, now);
  return { changed: true, event };
}

/**
 * 将普通已完成任务重新打开（与 cancelled 的 applyRestore 正交）。
 */
export function applyReopen(item, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  if (item.cancelled) {
    return { changed: false, blocked: 'cancelled' };
  }
  if (!item.done) return { changed: false };
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'user';
  item.done = false;
  item.doneAt = null;
  item.updatedAt = now;
  const detail = opts.detail || (source === 'assistant' ? '由日程助手重新打开' : '取消勾选，重新打开待办');
  if (opts.reasonNote) appendReasonUnique(item, opts.reasonNote);
  const event = appendHistory(item, {
    at: now,
    action: 'reopened',
    source,
    from: { done: true },
    to: { done: false },
    detail
  }, now);
  return { changed: true, event };
}

/**
 * 将已取消任务恢复为活跃待办（清除 cancelled / done / doneAt，保留历史 cancelled 记录）。
 */
export function applyRestore(item, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  if (!item.cancelled) return { changed: false };
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'user';
  item.done = false;
  item.cancelled = false;
  item.doneAt = null;
  item.updatedAt = now;
  const detail = opts.detail || (source === 'assistant' ? '由日程助手从取消态恢复为待办' : '手动从取消态恢复为待办');
  appendReasonUnique(item, opts.reasonNote || '已从取消状态恢复为待办');
  const event = appendHistory(item, {
    at: now,
    action: 'restored',
    source,
    from: { done: true, cancelled: true },
    to: { done: false, cancelled: false },
    detail
  }, now);
  return { changed: true, event };
}

/**
 * UI 勾选框统一入口：
 * - checked=true → applyComplete（取消态自动拦截）
 * - checked=false → 若已取消走 applyRestore，否则走 applyReopen
 */
export function applyToggleDone(item, checked, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  if (checked) return applyComplete(item, opts);
  if (item.cancelled) return applyRestore(item, opts);
  return applyReopen(item, opts);
}

/**
 * 群聊通知取消任务：设置 done=true + cancelled=true，保留原文证据。
 */
export function applyCancel(item, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'chat';
  const prevDone = Boolean(item.done);
  const prevCancelled = Boolean(item.cancelled);
  if (prevCancelled && prevDone) return { changed: false };
  item.done = true;
  item.cancelled = true;
  item.doneAt = now;
  item.updatedAt = now;
  const evText = typeof opts.evidence === 'string' ? opts.evidence.trim().slice(0, 200) : '';
  const detail = opts.detail || (evText ? `群聊通知已取消` : '标记为已取消');
  const reasonNote = opts.reasonNote
    || (evText ? `群聊变更：已取消归档（原文「${evText.slice(0, 40)}」）` : '群聊变更：已取消归档');
  appendReasonUnique(item, reasonNote);
  const event = appendHistory(item, {
    at: now,
    action: 'cancelled',
    source,
    from: { done: prevDone, cancelled: prevCancelled },
    to: { done: true, cancelled: true },
    detail,
    evidence: evText
  }, now);
  return { changed: true, event };
}

/**
 * 延期 / 改期 / 助手错峰统一入口：
 * - 追加新事件不覆盖历史记录；
 * - 错峰（staggered: true）不修改原始 source（发言人）与原文 evidence；
 * - 若原任务已取消，新改期通知可将其重新激活。
 */
export function applyReschedule(item, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  const nextDueDate = typeof opts.dueDate === 'string' && isValidDateKey(opts.dueDate)
    ? opts.dueDate.trim()
    : null;
  const nextDeadline = typeof opts.deadline === 'string' && opts.deadline.trim()
    ? opts.deadline.trim().slice(0, 40)
    : null;
  if (!nextDueDate && !nextDeadline) return { changed: false };

  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'chat';
  const isStaggered = Boolean(opts.staggered);
  const oldDueDate = item.dueDate || null;
  const oldDeadline = item.deadline || null;
  const wasCancelled = Boolean(item.cancelled);

  const from = {};
  const to = {};
  if (nextDueDate && nextDueDate !== oldDueDate) {
    from.dueDate = oldDueDate;
    to.dueDate = nextDueDate;
    item.dueDate = nextDueDate;
    item.dueDateSource = 'manual';
    item.manualDue = true;
    item.dueDateInferred = false;
  }
  if (nextDeadline && nextDeadline !== oldDeadline) {
    from.deadline = oldDeadline;
    to.deadline = nextDeadline;
    item.deadline = nextDeadline;
  }
  if (wasCancelled) {
    from.cancelled = true;
    from.done = true;
    to.cancelled = false;
    to.done = false;
    item.cancelled = false;
    item.done = false;
    item.doneAt = null;
  }

  if (!Object.keys(to).length) return { changed: false };

  item.updatedAt = now;
  const targetLabel = nextDueDate ? fmtDayCN(nextDueDate) : nextDeadline;
  const evText = typeof opts.evidence === 'string' ? opts.evidence.trim().slice(0, 200) : '';
  const detail = opts.detail
    || (isStaggered
      ? `错峰调整至 ${targetLabel}`
      : (source === 'chat' ? `群聊通知改期至 ${targetLabel}` : `已改期至 ${targetLabel}`));

  if (opts.reasonNote) {
    appendReasonUnique(item, opts.reasonNote);
  } else if (source === 'chat') {
    const snippet = evText ? `（原文「${evText.slice(0, 40)}」）` : '';
    appendReasonUnique(item, `群聊变更：已改期至 ${targetLabel}${snippet}`);
  }

  const event = appendHistory(item, {
    at: now,
    action: isStaggered ? 'staggered' : 'rescheduled',
    source,
    from,
    to,
    detail,
    evidence: evText
  }, now);
  return { changed: true, event };
}

/**
 * 待确认 → 正式待办转正（confirm → todo），不改变 dueDate、发言人与证据。
 */
export function applyPromote(item, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  if (item.state !== 'confirm' || item.done || item.cancelled) return { changed: false };
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'user';
  item.state = 'todo';
  item.updatedAt = now;
  const detail = opts.detail
    || (source === 'assistant'
      ? '由日程助手确认为正式待办'
      : (source === 'system' ? '重新提取时确认为正式待办' : '手动确认为正式待办'));
  appendReasonUnique(item, opts.reasonNote || detail);
  const event = appendHistory(item, {
    at: now,
    action: 'promoted',
    source,
    from: { state: 'confirm' },
    to: { state: 'todo' },
    detail
  }, now);
  return { changed: true, event };
}

/**
 * 手动微调标题：首次编辑前冻结原文本为逐字 evidence，仅记录 text 前后值。
 */
export function applyTitleEdit(item, nextText, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  const clean = typeof nextText === 'string' ? nextText.trim().slice(0, 200) : '';
  if (!clean || clean === item.text) return { changed: false };
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const prevText = item.text;
  if (!item.evidence && typeof prevText === 'string' && prevText.trim()) {
    item.evidence = prevText.trim().slice(0, 400);
  }
  item.text = clean;
  item.updatedAt = now;
  appendReasonUnique(item, '已手动微调标题');
  const event = appendHistory(item, {
    at: now,
    action: 'edited',
    source: opts.source || 'user',
    from: { text: prevText },
    to: { text: clean },
    detail: opts.detail || '微调待办标题（原文证据保持不变）'
  }, now);
  return { changed: true, event };
}

/**
 * 手动修改或清除日历排期：仅记录 dueDate 前后值。
 */
export function applyDueDateChange(item, nextDueDate, opts = {}) {
  if (!item || typeof item !== 'object') return { changed: false };
  const cleanKey = nextDueDate ? String(nextDueDate).trim() : null;
  if (cleanKey && !isValidDateKey(cleanKey)) return { changed: false };
  const prevKey = item.dueDate || null;
  if (cleanKey === prevKey && item.dueDateSource === 'manual') return { changed: false };

  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const source = opts.source || 'user';
  item.dueDate = cleanKey;
  item.dueDateSource = 'manual';
  item.manualDue = Boolean(cleanKey);
  item.dueDateInferred = false;
  item.updatedAt = now;

  const detail = opts.detail
    || (cleanKey
      ? (prevKey ? `手动调整排期至 ${fmtDayCN(cleanKey)}` : `手动排期至 ${fmtDayCN(cleanKey)}`)
      : '手动清除日历排期');
  const event = appendHistory(item, {
    at: now,
    action: 'edited',
    source,
    from: { dueDate: prevKey },
    to: { dueDate: cleanKey },
    detail
  }, now);
  return { changed: true, event };
}

export const CONFLICT_THRESHOLD = 3;

/**
 * 只读派生日程状态（绝不落盘，避免跨任务同日冲突漂移）：
 * - 已完成 / 已取消 → closed
 * - 无 dueDate → unscheduled
 * - 同日存在 >= CONFLICT_THRESHOLD(3) 条活跃任务 → conflict（与日历/简报/助手口径一致）
 * - 非冲突且最近一次排期变更事件为 staggered → staggered（避免手动改期后永久粘滞）
 * - 其余已排期 → scheduled
 */
export function deriveScheduleStatus(item, allItems = []) {
  if (!item) return { code: 'unscheduled', label: '未排期', conflictCount: 0 };
  if (!isItemActive(item)) {
    return {
      code: 'closed',
      label: item.cancelled ? '已取消归档' : '已完成',
      conflictCount: 0
    };
  }
  if (!item.dueDate || !isValidDateKey(item.dueDate)) {
    return { code: 'unscheduled', label: '未排期', conflictCount: 0 };
  }
  const sameDayActive = (Array.isArray(allItems) ? allItems : []).filter(
    (other) => isItemActive(other) && other.dueDate === item.dueDate
  );
  if (sameDayActive.length >= CONFLICT_THRESHOLD) {
    return {
      code: 'conflict',
      label: `同日冲突（${sameDayActive.length} 项）`,
      conflictCount: sameDayActive.length
    };
  }
  let lastDueEvent = null;
  if (Array.isArray(item.history)) {
    for (let i = item.history.length - 1; i >= 0; i--) {
      const ev = item.history[i];
      if (!ev) continue;
      if (
        ev.action === 'staggered'
        || ev.action === 'rescheduled'
        || (ev.action === 'edited' && ((ev.to && 'dueDate' in ev.to) || (ev.from && 'dueDate' in ev.from)))
      ) {
        lastDueEvent = ev;
        break;
      }
    }
  }
  if (lastDueEvent && lastDueEvent.action === 'staggered') {
    return { code: 'staggered', label: '已错峰排期', conflictCount: 0 };
  }
  return { code: 'scheduled', label: '已排期', conflictCount: 0 };
}

/**
 * 字段级确定性证据拆解：
 * 继续复用单段逐字 evidence（零模型 JSON 负担），缺失字段诚实标注，绝不编造结论。
 */
export function analyzeItemEvidence(item, opts = {}) {
  if (!item || typeof item !== 'object') {
    return {
      speaker: { value: '', missing: true, note: '未识别发言人' },
      deadline: { value: '', missing: true, note: '缺少明确截止时间' },
      basis: { value: '', uncertain: true, note: '缺少判定依据' },
      verification: { code: 'none', label: '无原文依据' },
      gaps: ['缺少发言人', '缺少明确截止时间']
    };
  }

  const evidenceText = String(item.evidence || item.raw || item.text || '').trim();
  const gaps = [];

  // 1. 发言人
  const rawSpeaker = String(item.source || '').trim();
  const isManualSource = item.manual || rawSpeaker === '手动添加' || rawSpeaker === '日程助手';
  let speaker;
  if (rawSpeaker) {
    speaker = {
      value: rawSpeaker,
      missing: false,
      note: isManualSource ? '用户/助手录入来源' : '已从群聊头行定位发送人'
    };
  } else {
    speaker = { value: '未识别', missing: true, note: '原文未附带发送人昵称' };
    gaps.push('缺少发送人信息');
  }

  // 2. 截止时间依据
  const timeHit = evidenceText ? findTime(evidenceText) : null;
  const deadlineWord = item.deadline || (timeHit ? timeHit[0] : '');
  const today = typeof opts.today === 'string' && isValidDateKey(opts.today) ? opts.today : todayKey();
  const isOverdue = Boolean(item.dueDate && isValidDateKey(item.dueDate) && isItemActive(item) && item.dueDate < today);
  const overdueSuffix = isOverdue ? '（已过期）' : '';
  let deadline;
  if (deadlineWord && item.dueDate) {
    const autoNote = item.messageTimeLabel
      ? `已按群聊时间「${item.messageTimeLabel}」映射至日历${overdueSuffix}`
      : `已从原文时间词映射至日历${overdueSuffix}`;
    deadline = {
      value: `${deadlineWord} → ${fmtDayCN(item.dueDate)}`,
      missing: false,
      note: item.dueDateSource === 'manual' ? `已手动/变更更新排期${overdueSuffix}` : autoNote
    };
  } else if (deadlineWord) {
    if (item.dueDateSource === 'manual') {
      deadline = {
        value: deadlineWord,
        missing: false,
        note: '原文有截止说法，当前已手动清除日历排期'
      };
    } else {
      deadline = {
        value: deadlineWord,
        missing: true,
        note: '识别到时间词，但未能精确折算为具体日期'
      };
      gaps.push(`时间词「${deadlineWord}」较模糊，建议确认具体日期`);
    }
  } else if (item.dueDate) {
    deadline = {
      value: fmtDayCN(item.dueDate),
      missing: false,
      note: item.dueDateSource === 'manual' ? '原文未写截止时间，已手动排期' : '按上下文推算排期'
    };
  } else {
    deadline = { value: '未提及', missing: true, note: '原文未写明确截止时间' };
    gaps.push('原文缺少明确截止时间，当前处于未排期');
  }

  // 3. 动作与状态判定依据
  const rawActions = evidenceText ? actionHits(evidenceText) : [];
  const sortedWords = Array.from(new Set(
    rawActions
      .map((a) => (typeof a === 'string' ? a : (a && typeof a.word === 'string' ? a.word : '')))
      .filter(Boolean)
  )).sort((a, b) => b.length - a.length);
  // 剔除已被更长动作词包含的冗余子词（如「提交」包含「交」）
  const actions = [];
  for (const w of sortedWords) {
    if (!actions.some((kept) => kept.includes(w))) actions.push(w);
  }
  const weaks = evidenceText ? WEAK_WORDS.filter((w) => evidenceText.includes(w)) : [];
  const isOptionalPromo = evidenceText && OPTIONAL_PROMO_RE.test(evidenceText) && !MANDATORY_RE.test(evidenceText);
  const uncertain = item.state === 'confirm';
  let basisValue = '';
  let basisNote = '';
  if (item.manual) {
    basisValue = item.source === '日程助手' ? '助手对话创建' : '手动录入';
    basisNote = '由用户直接确认创建';
  } else if (uncertain) {
    const cues = [];
    const expiredReason = Array.isArray(item.reasons)
      ? item.reasons.find((r) => typeof r === 'string' && r.includes('推算已过期'))
      : '';
    if (expiredReason) {
      cues.push(expiredReason.replace(/[，,]请确认是否仍需处理$/, ''));
    }
    if (weaks.length) cues.push(`含不确定词「${weaks.slice(0, 2).join(' / ')}」`);
    if (isOptionalPromo) cues.push('属自愿/宣传类活动');
    if (!cues.length && item.reasoning) cues.push(item.reasoning);
    if (!cues.length && Array.isArray(item.reasons) && item.reasons.length) cues.push(item.reasons[0]);
    basisValue = cues.length ? cues.join('；') : '约束条件不明确';
    basisNote = '已诚实降级为「待确认」，需人工核实';
    gaps.push(`处于待确认态：${basisValue}`);
  } else if (actions.length) {
    basisValue = `命中动作「${actions.slice(0, 3).join(' / ')}」`;
    basisNote = item.relevant ? '且命中「与你相关」定向指向' : '明确指向需执行事项';
  } else if (item.reasoning) {
    basisValue = item.reasoning;
    basisNote = '语义归纳并已过逐字原文校验';
  } else if (Array.isArray(item.reasons) && item.reasons.length) {
    basisValue = item.reasons[0];
    basisNote = '按提取规则判定为待办';
  } else {
    basisValue = '上下文关联';
    basisNote = '建议核对原文确认具体要求';
  }
  const basis = { value: basisValue, uncertain, note: basisNote };

  // 4. 证据校验层级
  let verification;
  if (item.manual) {
    verification = { code: 'manual', label: '手动/助手录入' };
  } else if (item.origin === 'ai-vision') {
    verification = {
      code: item.evidence ? 'verified' : 'partial',
      label: item.evidence ? '截图识别 · 原文校验通过' : '截图识别 · 缺少逐字引用'
    };
    if (!item.evidence) gaps.push('缺少逐字原文引用');
  } else if (item.aiExtracted) {
    verification = {
      code: item.evidence ? 'verified' : 'partial',
      label: item.evidence ? '逐字原文校验通过' : 'AI 提取 · 缺少逐字引用'
    };
    if (!item.evidence) gaps.push('缺少逐字原文引用');
  } else if (item.raw || item.evidence) {
    verification = { code: 'rule', label: '规则原文命中' };
  } else {
    verification = { code: 'partial', label: '缺少原始消息上下文' };
    gaps.push('缺少原始消息上下文');
  }

  return { speaker, deadline, basis, verification, gaps };
}

function fmtDiffSummary(ev) {
  if (!ev || (!ev.from && !ev.to)) return '';
  if (ev.action === 'created') {
    const t = ev.to || {};
    if (t.dueDate) return `排期 ${fmtDayCN(t.dueDate)}`;
    if (t.deadline) return `截止 ${t.deadline}`;
    return '';
  }
  const parts = [];
  const f = ev.from || {};
  const t = ev.to || {};
  if ('dueDate' in f || 'dueDate' in t) {
    const a = f.dueDate ? fmtDayCN(f.dueDate) : '未排期';
    const b = t.dueDate ? fmtDayCN(t.dueDate) : '未排期';
    if (a !== b) parts.push(`${a} → ${b}`);
  }
  if ('deadline' in f || 'deadline' in t) {
    const a = f.deadline || '无';
    const b = t.deadline || '无';
    if (a !== b && !parts.length) parts.push(`${a} → ${b}`);
  }
  if ('state' in f && 'state' in t && f.state !== t.state) {
    const map = { todo: '待办', confirm: '待确认' };
    parts.push(`${map[f.state] || f.state} → ${map[t.state] || t.state}`);
  }
  if ('text' in f && 'text' in t && f.text !== t.text) {
    parts.push(`标题已微调`);
  }
  return parts.join(' · ');
}

/**
 * 构建详情时间线展示列表：
 * - 若有结构化 history 直接格式化；
 * - 若为旧数据（无 history），只读降级合成兼容节点，绝不改写原 item。
 */
export function buildTimelineEntries(item) {
  if (!item || typeof item !== 'object') return { legacy: false, entries: [] };
  if (Array.isArray(item.history) && item.history.length) {
    const entries = item.history.map((ev) => ({
      at: ev.at,
      action: ev.action,
      actionLabel: ACTION_LABEL[ev.action] || ev.action,
      source: ev.source,
      sourceLabel: SOURCE_LABEL[ev.source] || ev.source,
      detail: ev.detail || ACTION_LABEL[ev.action] || '状态更新',
      diff: fmtDiffSummary(ev),
      evidence: ev.evidence || ''
    }));
    // 若历史条目升级前无 created 事件，在只读展示层补齐起点节点（绝不改写原对象）
    const hasCreated = item.history.some((ev) => ev && ev.action === 'created');
    if (!hasCreated) {
      const baseAt = typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)
        ? item.importedAt
        : entries[0].at;
      entries.unshift({
        at: baseAt,
        action: 'created',
        actionLabel: '创建',
        source: item.manual ? 'user' : 'chat',
        sourceLabel: item.manual ? '手动操作' : '群聊原文',
        detail: item.aiExtracted ? 'AI 提取创建（历史起点）' : '提取创建（历史起点）',
        diff: '',
        evidence: item.evidence || ''
      });
    }
    return {
      legacy: !hasCreated,
      entries
    };
  }

  // 旧数据只读兼容视图
  const entries = [];
  const baseAt = typeof item.importedAt === 'number' && Number.isFinite(item.importedAt)
    ? item.importedAt
    : (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : null);
  entries.push({
    at: baseAt,
    action: 'created',
    actionLabel: '创建',
    source: item.manual ? 'user' : 'chat',
    sourceLabel: item.manual ? '手动操作' : '群聊原文',
    detail: item.aiExtracted ? 'AI 提取创建（历史数据兼容视图）' : '提取创建（历史数据兼容视图）',
    diff: item.dueDate ? `排期 ${fmtDayCN(item.dueDate)}` : '',
    evidence: item.evidence || ''
  });

  const legacyNotes = (Array.isArray(item.reasons) ? item.reasons : []).filter((r) =>
    typeof r === 'string' && /^(?:群聊变更：|日程助手：|由你手动确认为待办|已手动微调标题|已从取消状态恢复)/.test(r)
  );
  for (const note of legacyNotes) {
    entries.push({
      at: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : baseAt,
      action: note.includes('取消') ? 'cancelled' : (note.includes('改期') ? 'rescheduled' : 'edited'),
      actionLabel: note.includes('取消') ? '取消' : (note.includes('改期') ? '改期' : '记录'),
      source: note.startsWith('日程助手：') ? 'assistant' : (note.startsWith('群聊变更：') ? 'chat' : 'user'),
      sourceLabel: note.startsWith('日程助手：') ? '日程助手' : (note.startsWith('群聊变更：') ? '群聊原文' : '手动操作'),
      detail: note,
      diff: '',
      evidence: ''
    });
  }

  if (item.done && !legacyNotes.some((n) => n.includes('取消'))) {
    entries.push({
      at: typeof item.doneAt === 'number' && Number.isFinite(item.doneAt) ? item.doneAt : baseAt,
      action: item.cancelled ? 'cancelled' : 'completed',
      actionLabel: item.cancelled ? '取消' : '完成',
      source: 'user',
      sourceLabel: '历史记录',
      detail: item.cancelled ? '已取消' : '已标记完成',
      diff: '',
      evidence: ''
    });
  }

  return { legacy: true, entries };
}
