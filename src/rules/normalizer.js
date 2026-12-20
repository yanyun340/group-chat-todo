// 前后端共享的多群空间与待办条目清洗模块（纯函数、零外部依赖，显式字段白名单）
import { isValidDateKey } from './dates.js';

export const ITEM_TYPES = new Set(['task', 'reminder', 'request', 'note']);

export const HISTORY_ACTIONS = new Set([
  'created',
  'rescheduled',
  'staggered',
  'cancelled',
  'completed',
  'reopened',
  'restored',
  'promoted',
  'edited'
]);

export const HISTORY_SOURCES = new Set(['chat', 'assistant', 'user', 'system']);

export const HISTORY_DIFF_KEYS = ['state', 'done', 'cancelled', 'dueDate', 'deadline', 'text'];

export const HISTORY_MAX_ITEMS = 20;

export function sanitizeHistoryDiff(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let hasAny = false;
  for (const key of HISTORY_DIFF_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const val = raw[key];
    if (key === 'state') {
      if (val === 'todo' || val === 'confirm') {
        out.state = val;
        hasAny = true;
      }
    } else if (key === 'done' || key === 'cancelled') {
      if (typeof val === 'boolean') {
        out[key] = val;
        hasAny = true;
      }
    } else if (key === 'dueDate') {
      if (val === null) {
        out.dueDate = null;
        hasAny = true;
      } else if (typeof val === 'string' && isValidDateKey(val)) {
        out.dueDate = val.trim();
        hasAny = true;
      }
    } else if (key === 'deadline') {
      if (val === null) {
        out.deadline = null;
        hasAny = true;
      } else if (typeof val === 'string' && val.trim()) {
        out.deadline = val.trim().slice(0, 40);
        hasAny = true;
      }
    } else if (key === 'text') {
      if (typeof val === 'string' && val.trim()) {
        out.text = val.trim().slice(0, 200);
        hasAny = true;
      }
    }
  }
  return hasAny ? out : null;
}

export function sanitizeHistoryEvent(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const action = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!HISTORY_ACTIONS.has(action)) return null;
  const source = typeof raw.source === 'string' && HISTORY_SOURCES.has(raw.source.trim())
    ? raw.source.trim()
    : 'system';
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : fallbackNow;
  const detail = typeof raw.detail === 'string' ? raw.detail.trim().slice(0, 160) : '';
  const ev = { at, action, source, detail };
  const from = sanitizeHistoryDiff(raw.from);
  const to = sanitizeHistoryDiff(raw.to);
  if (from) ev.from = from;
  if (to) ev.to = to;
  if (typeof raw.evidence === 'string' && raw.evidence.trim()) {
    ev.evidence = raw.evidence.trim().slice(0, 200);
  }
  return ev;
}

/**
 * 裁剪历史事件上限：超限时固定保留最早的一条 created 事件 + 最近 max-1 条变更事件，
 * 避免长生命周期任务丢掉原始起点。
 */
export function trimHistoryList(list, max = HISTORY_MAX_ITEMS) {
  if (!Array.isArray(list) || !list.length) return [];
  const cap = Number.isInteger(max) && max > 0 ? max : HISTORY_MAX_ITEMS;
  if (list.length <= cap) return list.slice();
  const createdIdx = list.findIndex((e) => e && e.action === 'created');
  if (createdIdx === -1) return list.slice(-cap);
  const tailCount = Math.max(0, cap - 1);
  if (createdIdx >= list.length - tailCount) {
    return list.slice(-cap);
  }
  const tail = tailCount > 0 ? list.slice(-tailCount) : [];
  return [list[createdIdx], ...tail];
}

export function freshItemId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function createDefaultGroup(now = Date.now()) {
  return {
    id: 'default',
    name: '默认群聊',
    tag: '班级群',
    rawChat: '',
    createdAt: now,
    updatedAt: now
  };
}

export function createDefaultStore(now = Date.now()) {
  return {
    version: 2,
    revision: 0,
    updatedAt: now,
    activeGroupId: 'default',
    groups: [createDefaultGroup(now)],
    items: [],
    importedAt: null
  };
}

function cleanTextList(v, max, each) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const s of v) {
    if (typeof s !== 'string' || !s.trim()) continue;
    out.push(s.trim().slice(0, each));
    if (out.length >= max) break;
  }
  return out;
}

export function sanitizeGroup(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().slice(0, 48);
  const name = String(raw.name || '').trim().slice(0, 40);
  if (!id || !name) return null;
  return {
    id,
    name,
    tag: String(raw.tag || '群聊').trim().slice(0, 20) || '群聊',
    rawChat: typeof raw.rawChat === 'string' ? raw.rawChat.slice(0, 60000) : '',
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  };
}

/**
 * 显式字段白名单 + 长度/数量裁剪：供服务端持久化、前端状态恢复与备份导入共用。
 */
export function sanitizeItem(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return null;

  const fallbackGroupId = typeof options.fallbackGroupId === 'string' && options.fallbackGroupId
    ? options.fallbackGroupId
    : 'default';
  const validGroupIds = options.validGroupIds instanceof Set ? options.validGroupIds : null;
  const defaultImportedAt = typeof options.defaultImportedAt === 'number' && Number.isFinite(options.defaultImportedAt)
    ? options.defaultImportedAt
    : null;
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const fillImportedAt = options.fillImportedAt === true;

  let groupId = typeof raw.groupId === 'string' && raw.groupId.trim()
    ? raw.groupId.trim().slice(0, 48)
    : fallbackGroupId;
  if (validGroupIds && !validGroupIds.has(groupId)) {
    groupId = fallbackGroupId;
  }

  const item = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : freshItemId(),
    text: text.slice(0, 2000),
    deadline: typeof raw.deadline === 'string' && raw.deadline.trim() ? raw.deadline.trim().slice(0, 40) : null,
    source: typeof raw.source === 'string' ? raw.source.trim().slice(0, 40) : '',
    relevant: raw.relevant === true,
    type: ITEM_TYPES.has(raw.type) ? raw.type : 'task',
    state: raw.state === 'confirm' ? 'confirm' : 'todo',
    done: raw.done === true,
    conditions: [],
    reasons: cleanTextList(raw.reasons, 10, 200),
    highlights: cleanTextList(raw.highlights, 10, 200),
    groupId
  };

  if (typeof raw.importedAt === 'number' && Number.isFinite(raw.importedAt)) {
    item.importedAt = raw.importedAt;
  } else if (defaultImportedAt !== null) {
    item.importedAt = defaultImportedAt;
  } else if (fillImportedAt) {
    item.importedAt = now;
  }

  if (typeof raw.doneAt === 'number' && Number.isFinite(raw.doneAt)) {
    item.doneAt = raw.doneAt;
  } else if (raw.doneAt === null) {
    item.doneAt = null;
  }

  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) {
    item.updatedAt = raw.updatedAt;
  }

  if (Array.isArray(raw.conditions)) {
    for (const c of raw.conditions.slice(0, 10)) {
      if (!c || typeof c !== 'object') continue;
      const when = typeof c.when === 'string' ? c.when.trim().slice(0, 120) : '';
      const then = typeof c.then === 'string' ? c.then.trim().slice(0, 120) : '';
      if (when && then) item.conditions.push({ when, then });
    }
  }

  if (typeof raw.raw === 'string') item.raw = raw.raw.slice(0, 4000);
  if (typeof raw.evidence === 'string') item.evidence = raw.evidence.slice(0, 400);
  if (typeof raw.line === 'number' && Number.isFinite(raw.line)) item.line = raw.line;
  if (raw.aiExtracted === true) item.aiExtracted = true;
  if (raw.manual === true) item.manual = true;
  if (typeof raw.origin === 'string' && raw.origin.trim()) item.origin = raw.origin.trim().slice(0, 24);
  if (typeof raw.reasoning === 'string') item.reasoning = raw.reasoning.slice(0, 200);
  if (typeof raw.messageDate === 'string' && isValidDateKey(raw.messageDate)) {
    item.messageDate = raw.messageDate.trim();
  }
  if (typeof raw.messageTimeLabel === 'string' && raw.messageTimeLabel.trim()) {
    item.messageTimeLabel = raw.messageTimeLabel.trim().slice(0, 32);
  }

  if (raw.cancelled === true) {
    item.cancelled = true;
    // 保持与全仓 !item.done 活跃契约一致：已取消任务必然处于关闭态
    item.done = true;
  }

  if (Array.isArray(raw.history)) {
    let sourceList = raw.history;
    if (sourceList.length > 200) {
      const firstCreated = sourceList.find((h) => h && typeof h === 'object' && h.action === 'created');
      const tail = sourceList.slice(-200);
      sourceList = firstCreated && !tail.includes(firstCreated) ? [firstCreated, ...tail] : tail;
    }
    const cleanedHistory = [];
    for (const h of sourceList) {
      const cleanEv = sanitizeHistoryEvent(h, now);
      if (cleanEv) cleanedHistory.push(cleanEv);
    }
    if (cleanedHistory.length) {
      item.history = trimHistoryList(cleanedHistory, HISTORY_MAX_ITEMS);
    }
  }

  const isManualDue = raw.dueDateSource === 'manual' || raw.manualDue === true;
  if (raw.dueDate === null) {
    item.dueDate = null;
    item.dueDateSource = isManualDue ? 'manual' : null;
    if (typeof raw.dueDateInferred === 'boolean') {
      item.dueDateInferred = raw.dueDateInferred;
    }
    if (isManualDue) item.manualDue = false;
  } else if (typeof raw.dueDate === 'string' && isValidDateKey(raw.dueDate)) {
    item.dueDate = raw.dueDate.trim();
    item.dueDateSource = isManualDue ? 'manual' : 'auto';
    item.dueDateInferred = raw.dueDateInferred === true;
    if (isManualDue) item.manualDue = true;
  } else if (isManualDue) {
    item.dueDateSource = 'manual';
    item.manualDue = false;
  }

  return item;
}

export function normalizeStoreData(raw, options = {}) {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const maxGroups = Number.isInteger(options.maxGroups) && options.maxGroups > 0 ? options.maxGroups : 50;
  const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : 2000;
  const preserveLegacyChat = options.preserveLegacyChat === true;

  const base = createDefaultStore(now);
  if (!raw || typeof raw !== 'object') return base;

  const groups = [];
  const groupIds = new Set();
  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups.slice(0, maxGroups)) {
      const clean = sanitizeGroup(g, now);
      if (clean && !groupIds.has(clean.id)) {
        groupIds.add(clean.id);
        groups.push(clean);
      }
    }
  }
  if (!groups.length) {
    const def = createDefaultGroup(now);
    if (preserveLegacyChat && typeof raw.chat === 'string') {
      def.rawChat = raw.chat.slice(0, 60000);
    }
    groups.push(def);
    groupIds.add(def.id);
  }

  const activeGroupId =
    raw.activeGroupId === 'all' || groupIds.has(raw.activeGroupId)
      ? raw.activeGroupId
      : groups[0].id;

  const importedAt = typeof raw.importedAt === 'number' && Number.isFinite(raw.importedAt)
    ? raw.importedAt
    : null;

  const items = [];
  if (Array.isArray(raw.items)) {
    for (const it of raw.items) {
      const clean = sanitizeItem(it, {
        fallbackGroupId: groups[0].id,
        validGroupIds: groupIds,
        defaultImportedAt: importedAt,
        now
      });
      if (clean) {
        items.push(clean);
        if (items.length >= maxItems) break;
      }
    }
  }

  const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now;

  return {
    version: 2,
    revision,
    updatedAt,
    activeGroupId,
    groups,
    items,
    importedAt
  };
}
