// 待办列表视图、统计条、多选模式、删除弹窗、拖拽排序/拖进垃圾桶、6 秒累加撤销、批量完成
import { fmtDayCN, isValidDateKey } from '../rules/dates.js';
import { displayText, escapeHTML } from '../rules/extractor.js';
import { applyComplete, applyToggleDone, formatEffectiveDeadline, isItemActive } from '../rules/lifecycle.js';
import { getGroupById, scopedItems } from '../store/state.js';
import { TYPE_LABEL } from './detail.js';

function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

export function initList(ctx) {
  const {
    state,
    dom,
    save,
    markDeleted,
    unmarkDeleted,
    renderAll,
    renderGroups,
    renderCalendar,
    renderDetail,
    renderFloating,
    selectItem,
    closeDetail,
    resetSelection,
    setActiveTab,
    announce
  } = ctx;

  const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const prefersReduce = () => reduceMQ.matches;
  const ITEM_OUT_MS = 400;
  const BULK_STEP_MS = 70;

  let pendingDeleteIds = null;
  let lastDelBtn = null;
  let suppressClick = false;
  let suppressClickTimer = null;
  let drag = null;
  let kbDrag = null;
  let bulkAnimToken = 0;
  let flipTokenCounter = 0;
  let settleTokenCounter = 0;

  function armSuppressClick() {
    suppressClick = true;
    window.clearTimeout(suppressClickTimer);
    suppressClickTimer = window.setTimeout(() => {
      suppressClick = false;
      suppressClickTimer = null;
    }, 250);
  }

  function clearKbDragState() {
    if (!kbDrag) return;
    kbDrag.classList.remove('item--dragging');
    const old = kbDrag.querySelector('.drag');
    if (old) old.setAttribute('aria-pressed', 'false');
    kbDrag = null;
  }

  const DRAG_HYSTERESIS_PX = 6;
  const SETTLE_MS = 180;

  function cancelSettle(el, freeze) {
    if (!el) return;
    el.__settleToken = ++settleTokenCounter;
    if (el.__settleTimer) {
      window.clearTimeout(el.__settleTimer);
      el.__settleTimer = null;
    }
    if (el.__settleCleanup) {
      el.__settleCleanup();
      el.__settleCleanup = null;
    }
    if (freeze && el.classList.contains('item--settling')) {
      const cur = getComputedStyle(el).transform;
      el.style.transition = 'none';
      el.style.transform = (cur && cur !== 'none') ? cur : '';
    }
    el.classList.remove('item--settling');
  }

  function settleDraggedEl(el, tx, ty) {
    if (!el || !el.isConnected) return;
    cancelSettle(el);
    if (prefersReduce() || (Math.abs(tx) < 0.5 && Math.abs(ty) < 0.5)) {
      el.style.transition = '';
      el.style.transform = '';
      return;
    }
    const token = el.__settleToken;
    el.classList.add('item--settling');
    el.style.transition = 'transform ' + SETTLE_MS + 'ms cubic-bezier(0.23, 1, 0.32, 1)';
    el.style.transform = 'translate(0px, 0px)';
    const onEnd = (e) => {
      if (e.target === el && e.propertyName === 'transform') finish();
    };
    const cleanup = () => { el.removeEventListener('transitionend', onEnd); };
    const finish = () => {
      if (el.__settleToken !== token) return;
      el.__settleTimer = null;
      el.__settleCleanup = null;
      cleanup();
      el.classList.remove('item--settling');
      el.style.transition = '';
      el.style.transform = '';
    };
    el.__settleCleanup = cleanup;
    el.addEventListener('transitionend', onEnd);
    el.__settleTimer = window.setTimeout(finish, SETTLE_MS + 40);
  }

  function visibleItems() {
    const q = String(state.searchQuery || '').trim().toLowerCase();
    return scopedItems(state).filter((i) => {
      if (state.filter === 'done') {
        if (isItemActive(i)) return false;
      } else {
        if (!isItemActive(i) || i.state !== state.filter) return false;
      }
      if (state.onlyRelevant && !i.relevant) return false;
      if (q) {
        const grp = getGroupById(state, i.groupId || 'default');
        const dueLabel = i.dueDate && isValidDateKey(i.dueDate) ? `${i.dueDate} ${fmtDayCN(i.dueDate)}` : '';
        const hay = `${i.text || ''} ${i.deadline || ''} ${dueLabel} ${i.source || ''} ${i.evidence || ''} ${grp?.name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function itemHTML(item) {
    const cls = item.done ? 'done' : item.state;
    const isSelected = item.id === state.selectedId;
    const isPicked = state.picked.has(item.id);
    const typeKey = item.type || 'task';
    const type = '<span class="chip chip--type chip--type-' + typeKey + '">' + TYPE_LABEL[typeKey] + '</span>';
    const effDeadline = formatEffectiveDeadline(item);
    const deadlineTitle = effDeadline.title ? ' title="' + escapeHTML(effDeadline.title) + '"' : '';
    const deadline = effDeadline.text
      ? '<span class="chip chip--deadline"' + deadlineTitle + '>' + escapeHTML(effDeadline.text) + '</span>'
      : '';
    const overdueChip = effDeadline.overdue
      ? '<span class="chip chip--overdue"' + deadlineTitle + '>已过期</span>'
      : '';
    const source = item.source ? '<span class="source">' + escapeHTML(item.source) + '</span>' : '';
    const me = item.relevant ? '<span class="chip chip--me">与你相关</span>' : '';
    let groupChip = '';
    if (state.activeGroupId === 'all' && state.groups.length > 1) {
      const grp = getGroupById(state, item.groupId || 'default');
      if (grp) groupChip = '<span class="chip chip--group">' + escapeHTML(grp.name) + '</span>';
    }
    const stamp = item.importedAt != null ? item.importedAt : state.importedAt;
    const imported = stamp ? '<span class="imported">导入于 ' + fmtDate(stamp) + '</span>' : '';
    const toggle = state.selectMode
      ? '<input type="checkbox" class="pick"' + (isPicked ? ' checked' : '') + ' aria-label="选中这条待办">'
      : '<input type="checkbox" class="done-toggle"' + (item.done ? ' checked' : '') + ' aria-label="' + (item.cancelled ? '恢复已取消待办' : '标记完成') + '">';
    const more = state.selectMode ? '' : '<span class="item__more">' + (isSelected ? '收起 ⌃' : '解析 ›') + '</span>';
    const cancelledChip = item.cancelled ? '<span class="chip chip--cancelled">已取消</span>' : '';
    let originChip = '';
    if (item.origin === 'ai-vision') originChip = '<span class="chip chip--ai chip--vision">AI 识图</span>';
    else if (item.origin === 'ingest') originChip = '<span class="chip chip--ingest">Webhook</span>';
    else if (item.origin === 'mcp') originChip = '<span class="chip chip--ingest">MCP</span>';
    else if (item.aiExtracted) originChip = '<span class="chip chip--ai">AI 提取</span>';
    const rowCls = 'item item--' + cls
      + (item.cancelled ? ' item--cancelled' : '')
      + (isSelected ? ' item--selected' : '')
      + (isPicked ? ' item--picked' : '')
      + (state.selectMode ? ' item--select' : '');
    return '' +
      '<li class="' + rowCls + '" data-id="' + escapeHTML(item.id) + '">' +
        '<span class="drag" role="button" tabindex="0" aria-label="拖动排序" title="拖动排序"></span>' +
        toggle +
        '<div class="body" role="button" tabindex="0" aria-expanded="' + (isSelected ? 'true' : 'false') + '" aria-label="查看或收起解析：' + escapeHTML(displayText(item)) + '">' +
          '<div class="text">' + escapeHTML(displayText(item)) + '</div>' +
          '<div class="meta">' + type + cancelledChip + deadline + overdueChip + me + originChip + groupChip + source + imported + more + '</div>' +
        '</div>' +
        '<button type="button" class="del" title="删除">删除</button>' +
      '</li>';
  }

  function updateBatchBar() {
    if (!dom.batchbarEl) return;
    const n = state.picked.size;
    dom.batchCountEl.textContent = '已选 ' + n + ' 条';
    dom.batchDoneBtn.hidden = state.filter === 'done';
    dom.batchDoneBtn.disabled = n === 0;
    dom.batchDeleteBtn.disabled = n === 0;
    const vis = visibleItems();
    const all = vis.length > 0 && vis.every((i) => state.picked.has(i.id));
    dom.batchAllBtn.textContent = all ? '取消全选' : '全选';
    dom.batchAllBtn.disabled = vis.length === 0;
  }

  function renderList() {
    // 列表重绘前清理键盘拖拽离屏引用与挂起的批量动画代次，避免死锁或陈旧回调
    clearKbDragState();
    bulkAnimToken += 1;
    const visible = visibleItems();
    if (dom.doneAllBtn) {
      dom.doneAllBtn.disabled = !visible.some((i) => !i.done);
    }
    if (dom.trashEl) dom.trashEl.hidden = visible.length === 0;
    if (visible.length === 0) {
      const q = String(state.searchQuery || '').trim();
      let empty;
      if (q) {
        empty = '没有找到包含「' + escapeHTML(q) + '」的条目';
      } else if (state.onlyRelevant) {
        empty = '当前分类下没有标记「与你相关」的条目';
      } else {
        empty = state.filter === 'done'
          ? '还没有已完成的待办'
          : (state.filter === 'confirm' ? '没有待确认的条目' : '没有待办');
      }
      dom.listEl.innerHTML = '<li class="empty">' + empty + '</li>';
      updateBatchBar();
      return;
    }
    dom.listEl.innerHTML = visible.map(itemHTML).join('');
    updateBatchBar();
  }

  function renderSummary() {
    const scoped = scopedItems(state);
    const open = scoped.filter((i) => isItemActive(i));
    const todo = open.filter((i) => i.state === 'todo').length;
    const confirm = open.filter((i) => i.state === 'confirm').length;
    const relevant = open.filter((i) => i.relevant).length;
    const done = scoped.filter((i) => i.done || i.cancelled).length;
    dom.statOpenEl.textContent = todo;
    dom.statRelevantEl.textContent = relevant;
    dom.statConfirmEl.textContent = confirm;
    dom.statDoneEl.textContent = done;

    if (Array.isArray(dom.statBtns)) {
      dom.statBtns.forEach((btn) => {
        const act = btn.dataset.statAction;
        const active = act === 'relevant'
          ? Boolean(state.onlyRelevant)
          : (state.view === 'list' && state.filter === act);
        btn.classList.toggle('stat--active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    const hasSearchQuery = Boolean(String(state.searchQuery || '').trim());
    if (dom.listSearchEl && dom.listSearchEl.value !== (state.searchQuery || '')) {
      dom.listSearchEl.value = state.searchQuery || '';
    }
    if (dom.listSearchClearBtn) {
      dom.listSearchClearBtn.hidden = !hasSearchQuery;
    }
    if (dom.listSearchKbdEl) {
      dom.listSearchKbdEl.hidden = hasSearchQuery;
    }
    if (dom.relevantPillBtn) {
      dom.relevantPillBtn.hidden = !state.onlyRelevant;
    }

    const q = String(state.searchQuery || '').trim();
    let base = open.length === 0
      ? '都清完了。'
      : (confirm > 0 ? '有 ' + confirm + ' 条拿不准，已单独放进「待确认」' : '全部条目都可以直接执行');
    const extras = [];
    if (state.onlyRelevant) extras.push('仅看与你相关');
    if (q) extras.push('搜索「' + q + '」');
    if (extras.length) {
      base += ' · 当前筛选：' + extras.join(' + ') + '（命中 ' + visibleItems().length + ' 条）';
    }
    dom.summaryEl.textContent = base;
  }

  function findRowById(id) {
    return dom.listEl.querySelector('.item[data-id="' + CSS.escape(String(id)) + '"]');
  }

  function setPicked(id, on, silent) {
    if (on) state.picked.add(id); else state.picked.delete(id);
    const el = findRowById(id);
    if (el) {
      el.classList.toggle('item--picked', on);
      const cb = el.querySelector('.pick');
      if (cb) cb.checked = on;
    }
    if (!silent) updateBatchBar();
  }

  function enterSelectMode() {
    clearKbDragState();
    state.selectMode = true;
    state.picked.clear();
    state.lastPickId = null;
    if (state.selectedId) resetSelection();
    dom.selectModeBtn.classList.add('is-on');
    dom.selectModeBtn.setAttribute('aria-pressed', 'true');
    dom.selectModeBtn.textContent = '退出多选';
    dom.batchbarEl.hidden = false;
    renderList();
    announce('多选已开启，点条目即可选中，Shift 点击可连选');
  }

  function exitSelectMode() {
    state.selectMode = false;
    state.picked.clear();
    state.lastPickId = null;
    dom.selectModeBtn.classList.remove('is-on');
    dom.selectModeBtn.setAttribute('aria-pressed', 'false');
    dom.selectModeBtn.textContent = '多选';
    dom.batchbarEl.hidden = true;
    renderList();
  }

  function batchSelectAll() {
    const vis = visibleItems();
    if (!vis.length) return;
    const all = vis.every((i) => state.picked.has(i.id));
    vis.forEach((i) => { setPicked(i.id, !all, true); });
    updateBatchBar();
    announce(all ? '已取消全选' : '已选中全部 ' + vis.length + ' 条');
  }

  function openDeleteDialog(ids) {
    if (!ids || !ids.length) return;
    pendingDeleteIds = ids.slice();
    const n = ids.length;
    dom.deleteTitleEl.textContent = n === 1 ? '删除这条待办？' : '删除选中的 ' + n + ' 条待办？';
    const texts = ids.slice(0, 3).map((id) => {
      const it = state.items.find((i) => i.id === id);
      return it ? it.text : '';
    }).filter(Boolean);
    dom.deletePreviewEl.textContent = texts.join(' ／ ') + (n > 3 ? ' …等 ' + n + ' 条' : '');
    dom.deleteDialogEl.hidden = false;
    dom.deleteCancelBtn.focus();
  }

  function closeDeleteDialog() {
    dom.deleteDialogEl.hidden = true;
    pendingDeleteIds = null;
    if (lastDelBtn) { lastDelBtn.focus(); lastDelBtn = null; }
  }

  function removeItems(ids) {
    const set = new Set(ids);
    const removed = [];
    const next = [];
    state.items.forEach((it, idx) => {
      if (set.has(it.id)) removed.push({ item: it, index: idx });
      else next.push(it);
    });
    if (!removed.length) return [];
    state.items = next;
    ids.forEach((id) => { state.picked.delete(id); });
    if (state.selectedId && set.has(state.selectedId)) resetSelection();
    markDeleted?.(ids);
    save();
    renderGroups();
    renderAll();
    return removed;
  }

  function pulseUndoCount() {
    if (prefersReduce() || !dom.undoTextEl.animate) return;
    dom.undoTextEl.animate(
      [{ transform: 'scale(1.14)' }, { transform: 'scale(1)' }],
      { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }
    );
  }

  function showUndo(removed) {
    if (!removed.length) return;
    const wasOn = dom.undoEl.classList.contains('undo--on');
    state.undoBatches.push(removed);
    const total = state.undoBatches.reduce((n, b) => n + b.length, 0);
    dom.undoTextEl.textContent = '已删除 ' + total + ' 条';
    dom.undoEl.hidden = false;
    if (wasOn) {
      pulseUndoCount();
    } else {
      requestAnimationFrame(() => { dom.undoEl.classList.add('undo--on'); });
    }
    window.clearTimeout(state.undoTimer);
    state.undoTimer = window.setTimeout(hideUndo, 6000);
  }

  function hideUndo() {
    window.clearTimeout(state.undoTimer);
    state.undoBatches = [];
    dom.undoEl.classList.remove('undo--on');
    window.setTimeout(() => {
      if (!dom.undoEl.classList.contains('undo--on')) dom.undoEl.hidden = true;
    }, 220);
  }

  function undoDelete() {
    if (!state.undoBatches.length) return;
    const total = state.undoBatches.reduce((n, b) => n + b.length, 0);
    const next = state.items.slice();
    const restoredIds = [];
    state.undoBatches.slice().reverse().forEach((batch) => {
      batch.forEach((r) => {
        if (r?.item?.id) restoredIds.push(r.item.id);
        next.splice(Math.min(r.index, next.length), 0, r.item);
      });
    });
    state.items = next;
    unmarkDeleted?.(restoredIds);
    save();
    renderGroups();
    renderAll();
    setActiveTab();
    announce('已撤销，恢复了 ' + total + ' 条');
    hideUndo();
  }

  function captureTops() {
    const map = new Map();
    dom.listEl.querySelectorAll('.item').forEach((el) => {
      map.set(el.dataset.id, el.getBoundingClientRect().top);
    });
    return map;
  }

  function flipItems(before, opts = {}) {
    const skip = opts.skip || null;
    const ms = opts.ms || 340;
    const els = Array.from(dom.listEl.querySelectorAll('.item'));
    const moved = [];
    els.forEach((el) => {
      if (el === skip) return;
      const prev = before.get(el.dataset.id);
      if (prev == null) return;
      const r = el.getBoundingClientRect();
      if (!r.height) return;
      const dy = prev - r.top;
      if (Math.abs(dy) >= 1) moved.push({ el, dy });
    });
    if (!moved.length) return;
    const token = ++flipTokenCounter;
    moved.forEach((m) => {
      m.el.__flipToken = token;
      m.el.style.transition = 'none';
      m.el.style.transform = 'translateY(' + m.dy + 'px)';
    });
    void dom.listEl.offsetHeight;
    requestAnimationFrame(() => {
      moved.forEach((m) => {
        m.el.style.transition = 'transform ' + ms + 'ms cubic-bezier(0.23, 1, 0.32, 1)';
        m.el.style.transform = '';
      });
      window.setTimeout(() => {
        moved.forEach((m) => {
          if (m.el.__flipToken !== token) return;
          m.el.style.transition = '';
          m.el.style.transform = '';
        });
      }, ms + 40);
    });
  }

  function animateLetWay(before) {
    flipItems(before, { ms: 340 });
  }

  function confirmDelete() {
    const ids = pendingDeleteIds;
    if (!ids || !ids.length) return;
    lastDelBtn = null;
    closeDeleteDialog();
    const reduce = prefersReduce();
    const els = ids.map((id) => findRowById(id)).filter(Boolean);
    if (!els.length) { removeItems(ids); return; }

    const step = reduce ? 0 : Math.min(40, Math.round(240 / els.length));
    els.forEach((el, i) => {
      window.setTimeout(() => { el.classList.add('item--leaving'); }, i * step);
    });
    window.setTimeout(() => {
      const before = reduce ? null : captureTops();
      removeItems(ids);
      if (before) animateLetWay(before);
    }, reduce ? 0 : (els.length - 1) * step + ITEM_OUT_MS);
  }

  function visibleIds() {
    return Array.from(dom.listEl.querySelectorAll('.item')).map((el) => el.dataset.id);
  }

  function moveBefore(el, ref) {
    dom.listEl.insertBefore(el, ref);
  }

  function reorderVisible(orderedIds) {
    const byId = new Map(state.items.map((i) => [i.id, i]));
    const visibleSet = new Set(orderedIds);
    const slots = [];
    state.items.forEach((it, idx) => { if (visibleSet.has(it.id)) slots.push(idx); });
    const next = state.items.slice();
    slots.forEach((slot, k) => { next[slot] = byId.get(orderedIds[k]); });
    state.items = next;
  }

  function dragFrame(clientX, clientY) {
    if (!drag) return;
    const el = drag.el;
    const visualTop = clientY - drag.grabOffset;
    const visualLeft = clientX - drag.grabOffsetX;

    const rect = el.getBoundingClientRect();
    const elBaseTop = rect.top - drag.ty;
    const elBaseLeft = rect.left - drag.tx;
    const elOffsetTop = el.offsetTop;

    const sibs = [];
    Array.from(dom.listEl.children).forEach((c) => {
      if (c === el || !c.classList.contains('item')) return;
      const logicalTop = elBaseTop + (c.offsetTop - elOffsetTop);
      sibs.push({ el: c, center: logicalTop + c.offsetHeight / 2 });
    });
    const trashRect = (dom.trashEl && !dom.trashEl.hidden) ? dom.trashEl.getBoundingClientRect() : null;

    drag.tx = visualLeft - elBaseLeft;
    drag.ty = visualTop - elBaseTop;
    el.style.transform = 'translate(' + drag.tx + 'px, ' + drag.ty + 'px)';

    let overTrash = false;
    if (trashRect) {
      const pad = 10;
      overTrash = clientX >= trashRect.left - pad && clientX <= trashRect.right + pad &&
                  clientY >= trashRect.top - pad && clientY <= trashRect.bottom + pad;
    }
    if (overTrash !== drag.overTrash) {
      drag.overTrash = overTrash;
      if (dom.trashEl) dom.trashEl.classList.toggle('trash--over', overTrash);
    }
    if (overTrash) return;

    const centerY = visualTop + rect.height / 2;
    let hit = null;
    for (let i = 0; i < sibs.length; i++) {
      const s = sibs[i];
      const elIsBefore = !!(el.compareDocumentPosition(s.el) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (elIsBefore && centerY > s.center + DRAG_HYSTERESIS_PX) { hit = { ref: s.el, after: true }; break; }
      if (!elIsBefore && centerY < s.center - DRAG_HYSTERESIS_PX) { hit = { ref: s.el, after: false }; break; }
    }
    if (!hit) return;

    const before = captureTops();
    const oldOffsetTop = el.offsetTop;
    if (hit.after) moveBefore(el, hit.ref.nextSibling);
    else moveBefore(el, hit.ref);
    const deltaLayoutY = el.offsetTop - oldOffsetTop;
    flipItems(before, { skip: el, ms: 200 });

    drag.ty -= deltaLayoutY;
    el.style.transform = 'translate(' + drag.tx + 'px, ' + drag.ty + 'px)';
  }

  function flushDragFrame() {
    if (!drag) return;
    drag.rafId = 0;
    dragFrame(drag.latestX, drag.latestY);
  }

  function bindGlobalDragGuards() {
    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
    window.addEventListener('blur', onWindowBlur);
  }

  function unbindGlobalDragGuards() {
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
    window.removeEventListener('blur', onWindowBlur);
  }

  function onWindowPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.latestX = e.clientX;
    drag.latestY = e.clientY;
    if (!drag.moved) {
      if (Math.abs(e.clientY - drag.startY) < 4 && Math.abs(e.clientX - drag.startX) < 4) return;
      drag.moved = true;
      const cur = getComputedStyle(drag.el).transform;
      if (cur && cur !== 'none') {
        try {
          const m = new DOMMatrixReadOnly(cur);
          drag.tx = m.m41;
          drag.ty = m.m42;
        } catch { /* 忽略 */ }
      }
      drag.el.classList.add('item--dragging');
      drag.el.style.transition = 'none';
      document.body.classList.add('is-dragging');
      dom.listEl.classList.remove('list--enter');
    }
    e.preventDefault();
    if (!drag.rafId) {
      drag.rafId = window.requestAnimationFrame(flushDragFrame);
    }
  }

  function onWindowPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(true);
  }

  function onWindowPointerCancel(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(false);
  }

  function onWindowBlur() {
    if (!drag) return;
    endDrag(true);
  }

  function dropIntoTrash(el, id) {
    const reduce = prefersReduce();
    const finish = () => {
      document.body.classList.remove('is-dropping');
      const before = reduce ? null : captureTops();
      const removed = removeItems([id]);
      if (before) animateLetWay(before);
      el.classList.remove('item--dragging');
      if (removed.length) showUndo(removed);
      announce('已删除 1 条，可以撤销');
    };

    if (reduce || !dom.trashEl || !el.isConnected) { finish(); return; }

    const r = el.getBoundingClientRect();
    const t = dom.trashEl.getBoundingClientRect();
    const dx = (t.left + t.width / 2) - (r.left + r.width / 2);
    const dy = (t.top + t.height / 2) - (r.top + r.height / 2);
    let nx = dx;
    let ny = dy;
    try {
      const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      nx = m.m41 + dx;
      ny = m.m42 + dy;
    } catch { /* 忽略 */ }

    document.body.classList.add('is-dropping');
    el.style.transition = 'transform 300ms var(--ease-in-out), opacity 180ms linear 120ms';
    el.style.transform = 'translate(' + nx + 'px, ' + ny + 'px) scale(0.2) rotate(-6deg)';
    el.style.opacity = '0';
    window.setTimeout(finish, 300);
  }

  function endDrag(commit) {
    if (!drag) return;
    const d = drag;
    if (d.rafId) {
      window.cancelAnimationFrame(d.rafId);
      d.rafId = 0;
      if (d.moved && commit) dragFrame(d.latestX, d.latestY);
    }
    drag = null;
    unbindGlobalDragGuards();
    try {
      if (d.captureTarget && d.captureTarget.hasPointerCapture?.(d.pointerId)) {
        d.captureTarget.releasePointerCapture(d.pointerId);
      }
    } catch { /* 忽略 */ }
    if (dom.trashEl) dom.trashEl.classList.remove('trash--over');

    if (d.moved && d.overTrash) {
      document.body.classList.remove('is-dragging');
      armSuppressClick();
      dropIntoTrash(d.el, d.id);
      return;
    }

    d.el.classList.remove('item--dragging');
    document.body.classList.remove('is-dragging');
    if (!d.moved) {
      d.el.style.transition = '';
      d.el.style.transform = '';
      return;
    }
    settleDraggedEl(d.el, d.tx, d.ty);
    if (commit) {
      reorderVisible(visibleIds());
      save();
      announce('顺序已更新');
    }
    armSuppressClick();
  }

  function endKbDrag(commit) {
    if (!kbDrag) return;
    const id = kbDrag.dataset.id;
    const el = kbDrag;
    kbDrag = null;
    el.classList.remove('item--dragging');
    const old = el.querySelector('.drag');
    if (old) old.setAttribute('aria-pressed', 'false');
    if (commit) {
      reorderVisible(visibleIds());
      save();
      announce('顺序已更新');
    } else {
      renderList();
    }
    const row = findRowById(id);
    const h = (row && row.querySelector('.drag')) || old;
    if (h) h.focus();
  }

  function markAllDone() {
    if (dom.doneAllBtn.disabled) return;
    const targets = Array.from(dom.listEl.querySelectorAll('.item')).filter((el) => {
      const it = state.items.find((i) => i.id === el.dataset.id);
      return it && !it.done;
    });
    const n = targets.length;
    if (!n) return;

    const token = ++bulkAnimToken;
    const now = Date.now();
    // 立即提交数据变更，避免交错定时器在切群/切标签后篡改其他视图
    const targetIds = targets.map((el) => el.dataset.id);
    targetIds.forEach((id) => {
      const it = state.items.find((x) => x.id === id);
      if (it) applyComplete(it, { source: 'user', now });
    });
    save();
    if (renderFloating) renderFloating();
    if (state.selectedId && targetIds.includes(state.selectedId)) {
      const sel = state.items.find((x) => x.id === state.selectedId);
      if (sel) renderDetail(sel);
    }

    const reduce = prefersReduce();
    const step = reduce ? 0 : Math.max(24, Math.min(BULK_STEP_MS, Math.round(520 / n)));
    const exitStep = reduce ? 0 : Math.max(20, Math.round(320 / n));
    const OUT_MS = 200;

    dom.doneAllBtn.disabled = true;
    targets.forEach((el, i) => {
      window.setTimeout(() => {
        if (token !== bulkAnimToken || !el.isConnected) return;
        const cb = el.querySelector('.done-toggle');
        if (cb) cb.checked = true;
        el.classList.add('item--done', 'item--checking');
      }, reduce ? 0 : i * step);
    });

    window.setTimeout(() => {
      if (token !== bulkAnimToken) return;
      targets.forEach((el, i) => {
        window.setTimeout(() => {
          if (token !== bulkAnimToken || !el.isConnected) return;
          el.classList.remove('item--checking');
          el.classList.add('item--leaving-done');
          window.setTimeout(() => {
            if (token !== bulkAnimToken || !el.isConnected) return;
            const before = captureTops();
            el.style.display = 'none';
            flipItems(before, { ms: 200 });
          }, reduce ? 0 : OUT_MS);
        }, reduce ? 0 : i * exitStep);
      });
      window.setTimeout(() => {
        if (token !== bulkAnimToken) return;
        renderGroups();
        renderAll();
        setActiveTab();
      }, reduce ? 0 : (n - 1) * exitStep + OUT_MS + 260);
    }, (reduce ? 0 : (n - 1) * step) + (reduce ? 0 : 120));

    announce('正在把 ' + n + ' 条标为已完成');
  }

  function batchComplete() {
    if (dom.batchDoneBtn?.disabled) return;
    const ids = Array.from(state.picked);
    if (!ids.length) return;
    const token = ++bulkAnimToken;
    const now = Date.now();
    if (dom.batchDoneBtn) dom.batchDoneBtn.disabled = true;
    const reduce = prefersReduce();
    const els = ids.map((id) => findRowById(id)).filter(Boolean);
    const step = reduce ? 0 : Math.min(30, Math.round(240 / Math.max(1, els.length)));
    // 立即提交数据状态，防止中断后数据丢失或重复点击双提交
    ids.forEach((id) => {
      const it = state.items.find((i) => i.id === id);
      if (it) applyComplete(it, { source: 'user', now });
    });
    state.picked.clear();
    state.lastPickId = null;
    save();
    if (renderFloating) renderFloating();
    els.forEach((el, i) => {
      window.setTimeout(() => {
        if (token !== bulkAnimToken || !el.isConnected) return;
        el.classList.add('item--leaving-done');
      }, i * step);
    });
    window.setTimeout(() => {
      if (token !== bulkAnimToken) return;
      renderGroups();
      renderAll();
      setActiveTab();
    }, els.length && !reduce ? (els.length - 1) * step + 200 : 0);
    announce('已把 ' + ids.length + ' 条标为已完成');
  }

  function batchDelete() {
    if (!state.picked.size) return;
    lastDelBtn = dom.batchDeleteBtn;
    openDeleteDialog(Array.from(state.picked));
  }

  // ---- 事件绑定 ----
  dom.listEl.addEventListener('click', (e) => {
    if (suppressClick) { suppressClick = false; return; }
    if (e.target.closest('.drag')) return;
    const itemEl = e.target.closest('.item');
    if (!itemEl) return;
    const id = itemEl.dataset.id;
    const item = state.items.find((i) => i.id === id);
    if (!item) return;

    if (e.target.classList.contains('del')) {
      lastDelBtn = e.target;
      openDeleteDialog([id]);
      return;
    }

    if (state.selectMode) {
      const on = e.target.classList.contains('pick') ? e.target.checked : !state.picked.has(id);
      if (e.shiftKey && state.lastPickId && state.lastPickId !== id) {
        const vis = visibleItems();
        const a = vis.findIndex((i) => i.id === state.lastPickId);
        const b = vis.findIndex((i) => i.id === id);
        if (a >= 0 && b >= 0) {
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          for (let k = lo; k <= hi; k++) setPicked(vis[k].id, on, true);
          updateBatchBar();
          state.lastPickId = id;
          return;
        }
      }
      setPicked(id, on);
      state.lastPickId = id;
      return;
    }

    if (e.target.classList.contains('done-toggle')) {
      const res = applyToggleDone(item, e.target.checked, { source: 'user' });
      if (!res.changed) {
        e.target.checked = Boolean(item.done);
        return;
      }
      save();
      renderGroups();
      renderSummary();
      if (state.selectedId === id) renderDetail(item);
      renderList();
      if (state.view === 'calendar') renderCalendar();
      if (renderFloating) renderFloating();
      return;
    }
    if (state.selectedId === id) closeDetail();
    else selectItem(id);
  });

  dom.listEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const handle = e.target.closest && e.target.closest('.drag');
    if (!handle) return;
    clearKbDragState();
    const itemEl = handle.closest('.item');
    if (!itemEl || drag) return;
    e.preventDefault();
    cancelSettle(itemEl, true);
    const r = itemEl.getBoundingClientRect();
    drag = {
      el: itemEl,
      id: itemEl.dataset.id,
      pointerId: e.pointerId,
      handle,
      captureTarget: dom.listEl,
      startX: e.clientX,
      startY: e.clientY,
      latestX: e.clientX,
      latestY: e.clientY,
      grabOffsetX: e.clientX - r.left,
      grabOffset: e.clientY - r.top,
      tx: 0,
      ty: 0,
      rafId: 0,
      overTrash: false,
      moved: false
    };
    bindGlobalDragGuards();
    try { dom.listEl.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
  });

  dom.listEl.addEventListener('lostpointercapture', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(true);
  });

  dom.listEl.addEventListener('keydown', (e) => {
    const bodyEl = e.target.closest && e.target.closest('.body');
    if (bodyEl && !e.target.closest('.drag')) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        const itemEl = bodyEl.closest('.item');
        const id = itemEl?.dataset.id;
        if (!id) return;
        if (state.selectMode) {
          setPicked(id, !state.picked.has(id));
          state.lastPickId = id;
        } else if (state.selectedId === id) {
          closeDetail();
        } else {
          selectItem(id);
        }
      }
      return;
    }

    const handle = e.target.closest && e.target.closest('.drag');
    if (!handle) return;
    const itemEl = handle.closest('.item');
    if (!itemEl) return;
    const pick = e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar';

    if (pick && kbDrag === itemEl) { e.preventDefault(); endKbDrag(true); return; }
    if (pick && !kbDrag) {
      e.preventDefault();
      kbDrag = itemEl;
      itemEl.classList.add('item--dragging');
      handle.setAttribute('aria-pressed', 'true');
      announce('已拾起，用上下方向键移动，回车放下，Esc 取消');
      return;
    }
    if (e.key === 'Escape' && kbDrag) { e.preventDefault(); endKbDrag(false); return; }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && kbDrag) {
      e.preventDefault();
      const up = e.key === 'ArrowUp';
      let sib = up ? kbDrag.previousElementSibling : kbDrag.nextElementSibling;
      while (sib && !sib.classList.contains('item')) sib = up ? sib.previousElementSibling : sib.nextElementSibling;
      if (!sib) return;
      const before = captureTops();
      if (up) moveBefore(kbDrag, sib); else moveBefore(kbDrag, sib.nextSibling);
      flipItems(before, { ms: 200 });
      handle.focus();
      announce('已移动到第 ' + (Array.from(dom.listEl.children).indexOf(kbDrag) + 1) + ' 位');
    }
  });

  dom.deleteCancelBtn.addEventListener('click', closeDeleteDialog);
  dom.deleteConfirmBtn.addEventListener('click', confirmDelete);
  dom.deleteDialogEl.addEventListener('click', (e) => {
    if (e.target.hasAttribute('data-close')) closeDeleteDialog();
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (!dom.deleteDialogEl.hidden && e.key === 'Escape') closeDeleteDialog();
  });

  if (dom.doneAllBtn) dom.doneAllBtn.addEventListener('click', markAllDone);
  dom.selectModeBtn.addEventListener('click', () => {
    if (state.selectMode) exitSelectMode(); else enterSelectMode();
  });
  dom.batchAllBtn.addEventListener('click', batchSelectAll);
  dom.batchDoneBtn.addEventListener('click', batchComplete);
  dom.batchDeleteBtn.addEventListener('click', batchDelete);
  dom.batchExitBtn.addEventListener('click', exitSelectMode);
  dom.undoBtn.addEventListener('click', undoDelete);

  // 统计卡快捷筛选（待办 / 与你相关 / 待确认 / 已完成）
  if (Array.isArray(dom.statBtns)) {
    dom.statBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.statAction;
        if (act === 'relevant') {
          state.onlyRelevant = !state.onlyRelevant;
          if (state.view === 'calendar') ctx.setView?.('list', { instant: true });
          if (state.filter === 'done' && state.onlyRelevant) {
            state.filter = 'todo';
            setActiveTab();
          }
          renderSummary();
          renderList();
          announce(state.onlyRelevant ? '已开启「仅看与你相关」筛选' : '已显示全部待办');
          return;
        }
        if (act === 'todo' || act === 'confirm' || act === 'done') {
          state.filter = act;
          if (state.selectedId) resetSelection();
          if (state.selectMode) { state.picked.clear(); state.lastPickId = null; }
          if (state.view === 'calendar') ctx.setView?.('list', { instant: true });
          setActiveTab();
          renderSummary();
          renderList();
        }
      });
    });
  }

  if (dom.listSearchEl) {
    dom.listSearchEl.addEventListener('input', () => {
      state.searchQuery = dom.listSearchEl.value;
      renderSummary();
      renderList();
    });
    dom.listSearchEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (String(state.searchQuery || '').trim()) {
        e.preventDefault();
        state.searchQuery = '';
        dom.listSearchEl.value = '';
        renderSummary();
        renderList();
        announce('已清空列表搜索');
      } else {
        dom.listSearchEl.blur();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (state.view !== 'list') return;
      if (dom.resultEl && dom.resultEl.hidden) return;
      const active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable)) {
        return;
      }
      if (document.querySelector('.dialog:not([hidden]), .assistant-drawer:not([hidden])')) {
        return;
      }
      e.preventDefault();
      dom.listSearchEl.focus();
      dom.listSearchEl.select();
    });
  }
  if (dom.listSearchClearBtn) {
    dom.listSearchClearBtn.addEventListener('click', () => {
      state.searchQuery = '';
      if (dom.listSearchEl) {
        dom.listSearchEl.value = '';
        dom.listSearchEl.focus();
      }
      renderSummary();
      renderList();
      announce('已清空列表搜索');
    });
  }
  if (dom.relevantPillBtn) {
    dom.relevantPillBtn.addEventListener('click', () => {
      state.onlyRelevant = false;
      renderSummary();
      renderList();
      announce('已取消「仅看与你相关」筛选');
    });
  }

  return {
    visibleItems,
    renderList,
    renderSummary,
    enterSelectMode,
    exitSelectMode,
    hideUndo
  };
}
