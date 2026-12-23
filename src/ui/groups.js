// 多群空间切换栏与新建群弹窗
import { escapeHTML } from '../rules/extractor.js';
import {
  createDefaultGroup,
  freshItemId,
  getActiveGroup,
  syncChatFromActiveGroup,
  syncChatToActiveGroup
} from '../store/state.js';

export function initGroups(ctx) {
  const { state, dom, save, renderAll, resetSelection, exitSelectMode, announce } = ctx;
  let returnFocus = null;
  let editingGroupId = null;
  let armedDelId = null;
  let armedDelTimer = null;

  function disarmDelete() {
    armedDelId = null;
    window.clearTimeout(armedDelTimer);
    armedDelTimer = null;
  }

  function countOpen(groupId) {
    return state.items.filter((it) => !it.done && (groupId === 'all' || (it.groupId || 'default') === groupId)).length;
  }

  function renderGroups() {
    if (!dom.groupListEl) return;
    const allCount = countOpen('all');
    const chips = [];

    chips.push(
      `<button type="button" class="group-pill${state.activeGroupId === 'all' ? ' is-active' : ''}" data-group="all" aria-pressed="${state.activeGroupId === 'all'}">` +
        `<span>全部群</span>` +
        `<span class="group-pill__count">${allCount}</span>` +
      `</button>`
    );

    const onlyOneGroup = state.groups.length === 1;
    const isCleanDefaultOnly = onlyOneGroup
      && state.groups[0].id === 'default'
      && state.groups[0].name === '默认群聊'
      && !String(state.groups[0].rawChat || '').trim()
      && state.items.length === 0;
    for (const g of state.groups) {
      const active = state.activeGroupId === g.id;
      const n = countOpen(g.id);
      // 总群数 > 1 时任意群可直接删除；仅剩 1 个群且非空默认群（如改名/演示群）时也允许删除并重置为干净默认群
      const canDel = state.groups.length > 1 || !isCleanDefaultOnly;
      const showEdit = active || onlyOneGroup;
      const delTitle = armedDelId === g.id
        ? (onlyOneGroup
          ? `再次点击确认删除「${escapeHTML(g.name)}」并重置为默认群聊`
          : `再次点击确认删除「${escapeHTML(g.name)}」`)
        : (onlyOneGroup
          ? `删除「${escapeHTML(g.name)}」并重置为默认群聊`
          : `删除群聊空间「${escapeHTML(g.name)}」`);
      chips.push(
        `<span class="group-pill-wrap">` +
          `<button type="button" class="group-pill${active ? ' is-active' : ''}" data-group="${escapeHTML(g.id)}" aria-pressed="${active}" title="点击切换，双击可重命名「${escapeHTML(g.name)}」">` +
            `<span class="group-pill__name">${escapeHTML(g.name)}</span>` +
            `<span class="group-pill__count">${n}</span>` +
          `</button>` +
          (showEdit
            ? `<button type="button" class="group-pill__edit" data-edit-group="${escapeHTML(g.id)}" title="重命名群聊「${escapeHTML(g.name)}」" aria-label="重命名群聊空间 ${escapeHTML(g.name)}">✎</button>`
            : '') +
          (canDel
            ? `<button type="button" class="group-pill__del" data-del-group="${escapeHTML(g.id)}" data-del-armed="${armedDelId === g.id ? '1' : '0'}" title="${delTitle}" aria-label="${delTitle}">${armedDelId === g.id ? '确认删?' : '×'}</button>`
            : '') +
        `</span>`
      );
    }

    dom.groupListEl.innerHTML = chips.join('');

    if (dom.consoleGroupTagEl) {
      const active = getActiveGroup(state);
      dom.consoleGroupTagEl.textContent = state.activeGroupId === 'all'
        ? `写入：${active ? active.name : '默认群聊'}`
        : (active ? active.name : '群聊记录');
    }
  }

  function switchGroup(nextId) {
    if (nextId === state.activeGroupId) return;
    disarmDelete();
    // 切群前中止在途提取/识图流，防止 A 群流式结果串写进 B 群 rawChat
    ctx.ai?.cancelPending?.();
    ctx.pipeline?.hide?.();
    ctx.changes?.hide?.();
    syncChatToActiveGroup(state, dom.chatEl);
    state.activeGroupId = nextId;
    if (state.selectMode) exitSelectMode();
    if (state.selectedId) resetSelection();
    syncChatFromActiveGroup(state, dom.chatEl);
    save();
    renderGroups();
    renderAll();
    const label = nextId === 'all'
      ? '全部群'
      : (state.groups.find((g) => g.id === nextId)?.name || '默认群聊');
    announce(`已切换到「${label}」`);
  }

  function deleteGroup(id) {
    const g = state.groups.find((x) => x.id === id);
    if (!g) return;
    const isLastGroup = state.groups.length <= 1;
    const fallbackGroup = isLastGroup ? null : state.groups.find((x) => x.id !== id);
    if (!isLastGroup && !fallbackGroup) return;

    // 防误触：首次点击进入 3.5 秒确认态，再次点击真正删除
    if (armedDelId !== id) {
      armedDelId = id;
      window.clearTimeout(armedDelTimer);
      renderGroups();
      announce(isLastGroup
        ? `再次点击确认删除「${g.name}」并重置为干净的默认群聊（将清空本群待办）`
        : `再次点击确认删除群聊「${g.name}」（其待办将并入「${fallbackGroup.name}」）`);
      armedDelTimer = window.setTimeout(() => {
        if (armedDelId === id) {
          armedDelId = null;
          renderGroups();
        }
      }, 3500);
      return;
    }
    disarmDelete();
    ctx.ai?.cancelPending?.();
    ctx.pipeline?.hide?.();
    ctx.changes?.hide?.();

    if (isLastGroup) {
      const removedIds = state.items.map((it) => it && it.id).filter(Boolean);
      if (removedIds.length) ctx.markDeleted?.(removedIds);
      state.items = [];
      state.undoBatches = [];
      ctx.hideUndo?.();
      const delSet = new Set(state.deletedGroupIds || []);
      // 重置最后一个群必定重建 'default'，必须无条件移除历史 'default' 墓碑，防止并发合并丢弃新默认群更新
      delSet.delete('default');
      if (id !== 'default') delSet.add(String(id));
      state.deletedGroupIds = Array.from(delSet).slice(-50);
      state.groups = [createDefaultGroup(Date.now())];
      state.activeGroupId = 'default';
      if (state.selectMode) exitSelectMode();
      if (state.selectedId) resetSelection();
      syncChatFromActiveGroup(state, dom.chatEl);
      save();
      renderGroups();
      renderAll();
      announce(`已删除「${g.name}」，已重置为干净的默认群聊`);
      return;
    }

    const fallbackId = fallbackGroup.id;
    // 该群里的条目与撤销缓存条目均同步归入剩余首个群，防止 6 秒内撤销产生幽灵孤儿条目
    const moveTs = Date.now();
    state.items.forEach((it) => {
      if ((it.groupId || 'default') === id) {
        it.groupId = fallbackId;
        it.updatedAt = moveTs;
      }
    });
    if (Array.isArray(state.undoBatches)) {
      state.undoBatches.forEach((batch) => {
        batch.forEach((entry) => {
          if (entry?.item && (entry.item.groupId || 'default') === id) {
            entry.item.groupId = fallbackId;
          }
        });
      });
    }
    state.groups = state.groups.filter((x) => x.id !== id);
    const delSet = new Set(state.deletedGroupIds || []);
    delSet.add(String(id));
    state.deletedGroupIds = Array.from(delSet).slice(-50);
    if (state.activeGroupId === id) {
      state.activeGroupId = fallbackId;
      if (state.selectMode) exitSelectMode();
      syncChatFromActiveGroup(state, dom.chatEl);
    }
    save();
    renderGroups();
    renderAll();
    announce(`已删除「${g.name}」，原有待办已并入「${fallbackGroup.name}」`);
  }

  function setGroupStatus(msg, kind) {
    if (!dom.groupStatusEl) return;
    dom.groupStatusEl.textContent = msg || '';
    dom.groupStatusEl.className = 'ai-why' + (kind === 'ok' ? ' ai-note--ok' : kind === 'warn' ? ' ai-note--warn' : '');
  }

  function openGroupDialog(editId = null) {
    if (!dom.groupDialogEl) return;
    const target = editId ? state.groups.find((g) => g.id === editId) : null;
    editingGroupId = target ? target.id : null;
    returnFocus = document.activeElement;
    const titleEl = dom.groupDialogEl.querySelector('#group-dialog__title');
    if (titleEl) titleEl.textContent = target ? '重命名群聊空间' : '新建群聊空间';
    if (dom.groupConfirmBtn) dom.groupConfirmBtn.textContent = target ? '保存' : '创建';
    dom.groupNameEl.value = target ? target.name : '';
    if (dom.groupTagEl) {
      const targetTag = target ? (target.tag || '其他') : '课程群';
      const hasOpt = Array.from(dom.groupTagEl.options).some((o) => o.value === targetTag);
      dom.groupTagEl.value = hasOpt ? targetTag : '其他';
    }
    setGroupStatus('');
    dom.groupDialogEl.hidden = false;
    dom.groupNameEl.focus();
    if (target) dom.groupNameEl.select();
  }

  function closeGroupDialog() {
    if (!dom.groupDialogEl) return;
    editingGroupId = null;
    dom.groupDialogEl.hidden = true;
    if (returnFocus && returnFocus.focus) returnFocus.focus();
    returnFocus = null;
  }

  function confirmAddGroup() {
    const name = dom.groupNameEl.value.trim();
    if (!name) {
      setGroupStatus('先给群聊起个名字，比如「高数作业群」或「社团干事群」。', 'warn');
      dom.groupNameEl.focus();
      return;
    }
    if (state.groups.some((g) => g.id !== editingGroupId && g.name === name)) {
      setGroupStatus('已经有同名群聊了，换一个更好区分。', 'warn');
      dom.groupNameEl.focus();
      return;
    }
    if (editingGroupId) {
      const target = state.groups.find((g) => g.id === editingGroupId);
      if (!target) {
        closeGroupDialog();
        return;
      }
      const nextName = name.slice(0, 30);
      const nextTag = (dom.groupTagEl.value || target.tag || '群聊').slice(0, 16);
      target.name = nextName;
      target.tag = nextTag;
      target.updatedAt = Date.now();
      closeGroupDialog();
      save();
      renderGroups();
      renderAll();
      announce(`已将群聊重命名为「${nextName}」`);
      return;
    }
    disarmDelete();
    ctx.ai?.cancelPending?.();
    ctx.pipeline?.hide?.();
    ctx.changes?.hide?.();
    syncChatToActiveGroup(state, dom.chatEl);
    const now = Date.now();
    const g = {
      id: 'grp_' + freshItemId(),
      name: name.slice(0, 30),
      tag: (dom.groupTagEl.value || '群聊').slice(0, 16),
      rawChat: '',
      createdAt: now,
      updatedAt: now
    };
    state.groups.push(g);
    state.activeGroupId = g.id;
    if (state.selectMode) exitSelectMode();
    if (state.selectedId) resetSelection();
    syncChatFromActiveGroup(state, dom.chatEl);
    closeGroupDialog();
    save();
    renderGroups();
    renderAll();
    announce(`已新建群聊「${g.name}」`);
  }

  if (dom.groupListEl) {
    dom.groupListEl.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-group]');
      if (editBtn) {
        openGroupDialog(editBtn.dataset.editGroup);
        return;
      }
      const delBtn = e.target.closest('[data-del-group]');
      if (delBtn) {
        deleteGroup(delBtn.dataset.delGroup);
        return;
      }
      const pill = e.target.closest('[data-group]');
      if (!pill) return;
      switchGroup(pill.dataset.group);
    });
    dom.groupListEl.addEventListener('dblclick', (e) => {
      const pill = e.target.closest('[data-group]');
      if (!pill) return;
      const gid = pill.dataset.group;
      if (!gid || gid === 'all') return;
      openGroupDialog(gid);
    });
  }
  if (dom.groupAddBtn) dom.groupAddBtn.addEventListener('click', () => openGroupDialog(null));
  if (dom.groupCancelBtn) dom.groupCancelBtn.addEventListener('click', closeGroupDialog);
  if (dom.groupConfirmBtn) dom.groupConfirmBtn.addEventListener('click', confirmAddGroup);
  if (dom.groupDialogEl) {
    dom.groupDialogEl.addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-group-close')) closeGroupDialog();
    });
    dom.groupDialogEl.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && e.target === dom.groupNameEl) {
        e.preventDefault();
        confirmAddGroup();
      }
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (dom.groupDialogEl && !dom.groupDialogEl.hidden && e.key === 'Escape') closeGroupDialog();
  });

  return { renderGroups, switchGroup };
}
