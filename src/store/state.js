// 应用集中状态管理、多群空间、服务端版本号协同与本地兜底、备份/恢复
import { STORAGE_KEY } from '../rules/constants.js';
import { ensureDueDates, pad2 } from '../rules/dates.js';
import { normalize } from '../rules/extractor.js';
import {
  freshItemId,
  createDefaultGroup,
  sanitizeGroup,
  sanitizeItem,
  normalizeStoreData
} from '../rules/normalizer.js';

export { freshItemId, createDefaultGroup };

export function createAppState() {
  const now = Date.now();
  return {
    groups: [createDefaultGroup(now)],
    activeGroupId: 'default', // 'all' 表示跨群总览
    items: [],
    filter: 'todo',
    selectedId: null,
    view: 'list',
    viewFlipBusy: false,
    viewFlipTimer: null,
    calYear: null,
    calMonth: null,
    calSelected: null,
    calShowDone: true,
    calSlideTimer: null,
    importedAt: null,
    selectMode: false,
    picked: new Set(),
    lastPickId: null,
    undoBatches: [],
    undoTimer: null,
    serverOnline: false,
    serverHealth: null,
    serverRevision: 0,
    lastSyncedAt: 0,
    localDirty: false,
    deletedIds: [],
    deletedGroupIds: []
  };
}

export function getGroupById(state, id) {
  return state.groups.find((g) => g.id === id) || null;
}

export function getTargetGroupId(state) {
  if (state.activeGroupId && state.activeGroupId !== 'all' && getGroupById(state, state.activeGroupId)) {
    return state.activeGroupId;
  }
  return state.groups[0] ? state.groups[0].id : 'default';
}

export function getActiveGroup(state) {
  return getGroupById(state, getTargetGroupId(state)) || state.groups[0];
}

export function scopedItems(state) {
  if (state.activeGroupId === 'all') return state.items;
  const gid = getTargetGroupId(state);
  return state.items.filter((it) => (it.groupId || 'default') === gid);
}

export function syncChatFromActiveGroup(state, chatEl) {
  if (!chatEl) return;
  const g = getActiveGroup(state);
  chatEl.value = g ? (g.rawChat || '') : '';
}

export function syncChatToActiveGroup(state, chatEl) {
  if (!chatEl) return;
  const g = getActiveGroup(state);
  if (g) {
    g.rawChat = chatEl.value;
    g.updatedAt = Date.now();
  }
}

export function normalizeLegacyData(data) {
  const norm = normalizeStoreData(data, { preserveLegacyChat: true });
  ensureDueDates(norm.items, norm.importedAt);
  return norm;
}

function mergeRemoteIntoState(state, norm) {
  const deletedGroupSet = new Set(state.deletedGroupIds || []);
  const existingGroupIds = new Set(state.groups.map((g) => g.id));
  for (const g of norm.groups) {
    if (!existingGroupIds.has(g.id) && !deletedGroupSet.has(String(g.id))) {
      existingGroupIds.add(g.id);
      state.groups.push(g);
    }
  }

  const deletedSet = new Set(state.deletedIds || []);
  const knownIds = new Set(state.items.map((it) => String(it.id)));
  const knownKeys = new Set(
    state.items.map((it) => (it.groupId || 'default') + '::' + normalize(it.text || ''))
  );

  let added = 0;
  for (const it of norm.items) {
    if (!it || !it.id) continue;
    const idStr = String(it.id);
    if (knownIds.has(idStr) || deletedSet.has(idStr)) continue;
    const key = (it.groupId || 'default') + '::' + normalize(it.text || '');
    if (knownKeys.has(key)) continue;
    knownIds.add(idStr);
    knownKeys.add(key);
    state.items.unshift(it);
    added += 1;
  }

  // 对已有条目同步外部 MCP update_todo 的状态变更（仅当本地未处于脏状态）
  if (!state.localDirty) {
    const remoteById = new Map(norm.items.map((it) => [String(it.id), it]));
    for (const local of state.items) {
      const rem = remoteById.get(String(local.id));
      if (!rem) continue;
      if (typeof rem.done === 'boolean') local.done = rem.done;
      if (rem.dueDate !== undefined) {
        local.dueDate = rem.dueDate;
        local.dueDateSource = rem.dueDateSource || (rem.manualDue ? 'manual' : local.dueDateSource);
        local.dueDateInferred = rem.dueDateInferred === true;
      }
    }
  }

  ensureDueDates(state.items, state.importedAt);
  return added;
}

const WORKSPACE_ID_KEY = 'group-chat-todo:workspace-id';
const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
let memoryWorkspaceId = '';

function generateWorkspaceId() {
  const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID().replace(/-/g, '')
    : (Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2));
  return `ws_${rand.slice(0, 28)}`;
}

export function getWorkspaceHeaders(extraHeaders = {}) {
  const base = extraHeaders && typeof extraHeaders === 'object' ? { ...extraHeaders } : {};
  if (typeof location === 'undefined' || location.protocol === 'file:') return base;
  // 本机 localhost 继续使用默认空间，保持与本地 MCP / Webhook 联动；
  // 公网部署时按浏览器独立隔离工作空间，防止多访客互相串待办。
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i.test(location.hostname)) {
    return base;
  }
  let wsId = '';
  try {
    wsId = localStorage.getItem(WORKSPACE_ID_KEY) || '';
  } catch {
    wsId = '';
  }
  if (!WORKSPACE_ID_RE.test(wsId)) {
    wsId = WORKSPACE_ID_RE.test(memoryWorkspaceId) ? memoryWorkspaceId : generateWorkspaceId();
    try {
      localStorage.setItem(WORKSPACE_ID_KEY, wsId);
    } catch {
      // 隐私模式禁用 localStorage 时保留在内存，绝不静默回落公共默认空间
    }
  }
  memoryWorkspaceId = wsId;
  return { ...base, 'X-Workspace-Id': wsId };
}

export function createPersistence(state, chatEl, options = {}) {
  const onExternalSync = typeof options.onExternalSync === 'function' ? options.onExternalSync : null;
  let syncTimer = null;
  let lastPullAt = 0;
  const lastWarnAt = new Map();

  function warnThrottled(tag, detail) {
    const now = Date.now();
    const prev = lastWarnAt.get(tag) || 0;
    if (now - prev < 30000) return;
    lastWarnAt.set(tag, now);
    console.warn(`[state:${tag}]`, detail);
  }

  function snapshot() {
    syncChatToActiveGroup(state, chatEl);
    const active = getActiveGroup(state);
    return {
      version: 2,
      activeGroupId: state.activeGroupId,
      groups: state.groups,
      chat: active ? active.rawChat : '',
      items: state.items,
      importedAt: state.importedAt
    };
  }

  function markDeleted(ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    const set = new Set(state.deletedIds || []);
    ids.forEach((id) => { if (id) set.add(String(id)); });
    state.deletedIds = Array.from(set).slice(-200);
  }

  async function pushToServer(payload) {
    if (location.protocol === 'file:') return;
    try {
      const body = {
        ...payload,
        baseRevision: state.serverRevision,
        syncedAt: state.lastSyncedAt,
        deletedIds: state.deletedIds,
        deletedGroupIds: state.deletedGroupIds
      };
      const res = await fetch('/api/workspaces', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...getWorkspaceHeaders() },
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        warnThrottled(`push:${res.status}`, `工作区同步写入失败 (HTTP ${res.status})`);
        return;
      }
      const json = await res.json();
      state.serverOnline = true;
      state.localDirty = false;
      state.deletedIds = [];
      state.deletedGroupIds = [];
      if (json?.data) {
        state.serverRevision = json.data.revision || state.serverRevision;
        state.lastSyncedAt = json.data.updatedAt || Date.now();
        if (json.mergedExternal > 0) {
          const norm = normalizeLegacyData(json.data);
          state.groups = norm.groups;
          state.items = norm.items;
          state.importedAt = norm.importedAt;
          try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot())); } catch { /* 忽略 */ }
          onExternalSync?.(json.mergedExternal);
        }
      }
    } catch (err) {
      // 离线或静态托管时降级到 localStorage，保留节流告警方便排障
      warnThrottled('push:err', err?.message || err);
    }
  }

  function save() {
    state.localDirty = true;
    const payload = snapshot();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch { /* 隐私模式忽略 */ }

    if (location.protocol !== 'file:') {
      window.clearTimeout(syncTimer);
      syncTimer = window.setTimeout(() => { pushToServer(payload); }, 260);
    }
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        syncChatFromActiveGroup(state, chatEl);
        return false;
      }
      const norm = normalizeLegacyData(JSON.parse(raw));
      state.groups = norm.groups;
      state.activeGroupId = norm.activeGroupId;
      state.items = norm.items;
      state.importedAt = norm.importedAt;
      syncChatFromActiveGroup(state, chatEl);
      return true;
    } catch (err) {
      warnThrottled('loadLocal:err', err?.message || err);
      syncChatFromActiveGroup(state, chatEl);
      return false;
    }
  }

  async function hydrateFromServer(onHydrated) {
    if (location.protocol === 'file:') return false;
    try {
      const res = await fetch('/api/workspaces', { cache: 'no-store', headers: getWorkspaceHeaders() });
      if (!res.ok) {
        warnThrottled(`hydrate:${res.status}`, `拉取工作区失败 (HTTP ${res.status})`);
        return false;
      }
      const remote = await res.json();
      state.serverOnline = true;
      const norm = normalizeLegacyData(remote);
      state.serverRevision = norm.revision;
      state.lastSyncedAt = norm.updatedAt || Date.now();

      const remoteHasData = norm.items.length > 0 || norm.groups.length > 1 || norm.groups.some((g) => g.rawChat.trim());
      const localHasData = state.items.length > 0 || state.groups.length > 1 || state.groups.some((g) => g.rawChat.trim());

      // 若用户在首次 hydrate 返回前已经动手编辑/提取，改为无损合并而非覆盖用户刚产生的更改
      if (state.localDirty) {
        const added = remoteHasData ? mergeRemoteIntoState(state, norm) : 0;
        await pushToServer(snapshot());
        if (added > 0 && onHydrated) onHydrated(added);
        return added > 0;
      }

      if (remoteHasData) {
        state.groups = norm.groups;
        state.activeGroupId = norm.activeGroupId;
        state.items = norm.items;
        state.importedAt = norm.importedAt;
        syncChatFromActiveGroup(state, chatEl);
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot())); } catch { /* 忽略 */ }
        if (onHydrated) onHydrated();
        return true;
      }
      if (localHasData) {
        await pushToServer(snapshot());
      }
      return false;
    } catch (err) {
      warnThrottled('hydrate:err', err?.message || err);
      return false;
    }
  }

  /**
   * 窗口重新聚焦或切回标签页时拉取服务端 revision，自动感知 /api/ingest 与 /api/mcp 的外部写入。
   */
  async function syncFromServer(onSynced) {
    if (location.protocol === 'file:') return 0;
    const now = Date.now();
    if (now - lastPullAt < 3000) return 0;
    lastPullAt = now;
    try {
      const res = await fetch('/api/workspaces', { cache: 'no-store', headers: getWorkspaceHeaders() });
      if (!res.ok) {
        warnThrottled(`sync:${res.status}`, `增量同步工作区失败 (HTTP ${res.status})`);
        return 0;
      }
      const remote = await res.json();
      state.serverOnline = true;
      const norm = normalizeLegacyData(remote);
      if (norm.revision <= state.serverRevision) return 0;

      const added = mergeRemoteIntoState(state, norm);
      state.serverRevision = norm.revision;
      state.lastSyncedAt = norm.updatedAt || Date.now();
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot())); } catch { /* 忽略 */ }
      if (onSynced) onSynced(added);
      return added;
    } catch (err) {
      warnThrottled('sync:err', err?.message || err);
      return 0;
    }
  }

  return { save, markDeleted, loadLocal, hydrateFromServer, syncFromServer };
}

export function sanitizeBackupItem(raw, fallbackGroupId = 'default') {
  return sanitizeItem(raw, { fallbackGroupId, fillImportedAt: true });
}

export function initBackup(ctx) {
  const { state, dom, save, renderAll, renderGroups, setActiveTab, resetSelection } = ctx;
  let backupReturnFocus = null;

  function setBackupStatus(msg, kind) {
    if (!dom.backupStatusEl) return;
    dom.backupStatusEl.textContent = msg || '';
    dom.backupStatusEl.className = 'ai-why' + (kind === 'ok' ? ' ai-note--ok' : kind === 'warn' ? ' ai-note--warn' : '');
  }

  function updateBackupSummary() {
    if (!dom.backupSummaryEl) return;
    const done = state.items.filter((it) => it.done).length;
    const open = state.items.length - done;
    const lines = dom.chatEl.value.trim() ? dom.chatEl.value.trim().split(/\r?\n/).length : 0;
    dom.backupSummaryEl.textContent =
      `当前本机：${state.groups.length} 个群聊空间、${open} 条未完成、${done} 条已完成；当前群原文 ${lines} 行。`;
  }

  function backupFileName() {
    const d = new Date();
    return '话里有事-备份-' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '.json';
  }

  function backupJSON() {
    syncChatToActiveGroup(state, dom.chatEl);
    return JSON.stringify({
      app: 'group-chat-todo',
      version: 2,
      exportedAt: new Date().toISOString(),
      chat: dom.chatEl.value,
      importedAt: state.importedAt,
      activeGroupId: state.activeGroupId,
      groups: state.groups,
      items: state.items
    }, null, 2);
  }

  function downloadBackup(json) {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = backupFileName();
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
  }

  async function exportBackup() {
    const json = backupJSON();
    if (location.protocol === 'file:' && window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: backupFileName(),
          types: [{ description: '话里有事备份', accept: { 'application/json': ['.json'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(json);
        await writable.close();
        setBackupStatus('已导出 ' + state.items.length + ' 条待办到「' + handle.name + '」。', 'ok');
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') {
          setBackupStatus('已取消导出。');
          return;
        }
      }
    }
    try {
      downloadBackup(json);
      setBackupStatus('已导出 ' + state.items.length + ' 条待办，文件已开始下载。', 'ok');
    } catch {
      setBackupStatus('导出失败：浏览器不允许下载，请改用「复制备份」。', 'warn');
    }
  }

  async function copyBackup() {
    const json = backupJSON();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(json);
        setBackupStatus('备份内容已复制。粘贴到 .json 文件里，换浏览器后用「导入备份」选它。', 'ok');
        return;
      } catch { /* 权限被拒，展开文本框 */ }
    }
    if (dom.backupCopyTextEl && dom.backupCopyFieldEl) {
      dom.backupCopyTextEl.value = json;
      dom.backupCopyFieldEl.hidden = false;
      dom.backupCopyTextEl.focus();
      dom.backupCopyTextEl.select();
      setBackupStatus('自动复制被浏览器拒绝，已展开备份内容：按 Ctrl / Cmd + C 复制。', 'warn');
    } else {
      setBackupStatus('这个浏览器不允许自动复制，请改用「导出备份」。', 'warn');
    }
  }

  function applyBackup(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      setBackupStatus('这个文件不像「话里有事」的备份：缺少待办列表。', 'warn');
      return;
    }

    const existingGroupIds = new Set(state.groups.map((g) => g.id));
    if (Array.isArray(data.groups)) {
      const now = Date.now();
      for (const g of data.groups.slice(0, 50)) {
        const clean = sanitizeGroup(g, now);
        if (clean && !existingGroupIds.has(clean.id)) {
          existingGroupIds.add(clean.id);
          state.groups.push(clean);
        }
      }
    }

    const targetGroupId = getTargetGroupId(state);
    const incoming = [];
    data.items.slice(0, 5000).forEach((raw) => {
      const it = sanitizeBackupItem(raw, targetGroupId);
      if (it) {
        if (!existingGroupIds.has(it.groupId)) it.groupId = targetGroupId;
        incoming.push(it);
      }
    });
    if (!incoming.length && data.items.length) {
      setBackupStatus('备份里的条目都没有可用正文，未导入任何内容。', 'warn');
      return;
    }

    // 统一按 groupId + 正文去重，保留不同群的同名待办
    const known = new Set();
    const ids = new Set();
    state.items.forEach((it) => {
      known.add((it.groupId || 'default') + '::' + normalize(String(it.text || '')));
      if (it.id) ids.add(it.id);
    });

    let added = 0;
    let skipped = 0;
    incoming.forEach((it) => {
      const key = (it.groupId || 'default') + '::' + normalize(it.text);
      if (known.has(key)) { skipped++; return; }
      while (ids.has(it.id)) it.id = freshItemId();
      ids.add(it.id);
      known.add(key);
      state.items.push(it);
      added++;
    });

    let chatRestored = false;
    let chatKept = false;
    if (typeof data.chat === 'string' && data.chat.trim()) {
      if (!dom.chatEl.value.trim()) {
        dom.chatEl.value = data.chat;
        syncChatToActiveGroup(state, dom.chatEl);
        chatRestored = true;
      } else if (data.chat !== dom.chatEl.value) {
        chatKept = true;
      }
    }
    if (state.importedAt == null && typeof data.importedAt === 'number' && isFinite(data.importedAt)) {
      state.importedAt = data.importedAt;
    }

    ensureDueDates(state.items, state.importedAt);
    if (added) {
      state.filter = 'todo';
      resetSelection();
    }
    save();
    renderGroups();
    renderAll();
    setActiveTab();

    const parts = [];
    parts.push(added
      ? '已导入 ' + added + ' 条待办'
      : (skipped ? '备份里的待办都已在清单里' : '备份里没有待办条目'));
    if (skipped && added) parts.push('跳过 ' + skipped + ' 条重复');
    if (chatRestored) parts.push('群聊原文已恢复');
    if (chatKept) parts.push('输入台已有别的原文，保留原样');
    if (data.items.length > 5000) parts.push('文件条目超过 5000，只处理了前 5000 条');
    parts.push('现在共 ' + state.items.length + ' 条');
    setBackupStatus(parts.join('；') + '。', 'ok');
    updateBackupSummary();
  }

  function readBackupFile(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setBackupStatus('文件超过 5 MB，不像是本应用的备份。', 'warn');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => { setBackupStatus('读取文件失败，请再试一次。', 'warn'); };
    reader.onload = () => {
      let data;
      try { data = JSON.parse(String(reader.result)); }
      catch { setBackupStatus('这个文件不是有效的 JSON，无法导入。', 'warn'); return; }
      applyBackup(data);
    };
    reader.readAsText(file, 'utf-8');
  }

  function openBackupDialog() {
    if (!dom.backupDialogEl) return;
    backupReturnFocus = document.activeElement;
    setBackupStatus('');
    if (dom.backupCopyFieldEl) dom.backupCopyFieldEl.hidden = true;
    updateBackupSummary();
    dom.backupDialogEl.hidden = false;
    if (dom.backupExportBtn) dom.backupExportBtn.focus();
  }

  function closeBackupDialog() {
    if (!dom.backupDialogEl) return;
    dom.backupDialogEl.hidden = true;
    if (backupReturnFocus && backupReturnFocus.focus) backupReturnFocus.focus();
    backupReturnFocus = null;
  }

  if (dom.backupOpenBtn) dom.backupOpenBtn.addEventListener('click', openBackupDialog);
  if (dom.backupCloseBtn) dom.backupCloseBtn.addEventListener('click', closeBackupDialog);
  if (dom.backupExportBtn) dom.backupExportBtn.addEventListener('click', exportBackup);
  if (dom.backupCopyBtn) dom.backupCopyBtn.addEventListener('click', copyBackup);
  if (dom.backupImportBtn) {
    dom.backupImportBtn.addEventListener('click', () => {
      if (!dom.backupFileEl) return;
      dom.backupFileEl.value = '';
      dom.backupFileEl.click();
    });
  }
  if (dom.backupFileEl) {
    dom.backupFileEl.addEventListener('change', () => {
      const f = dom.backupFileEl.files && dom.backupFileEl.files[0];
      readBackupFile(f);
      dom.backupFileEl.value = '';
    });
  }
  if (dom.backupDialogEl) {
    dom.backupDialogEl.addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-backup-close')) closeBackupDialog();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (dom.backupDialogEl && !dom.backupDialogEl.hidden && e.key === 'Escape') closeBackupDialog();
  });
}
