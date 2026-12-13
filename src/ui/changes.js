// 群聊变更提醒卡片 UI（延期/改期/取消 Human-in-the-Loop 一键确认与忽略）
import { escapeHTML } from '../rules/extractor.js';
import { fmtDayCN, isValidDateKey } from '../rules/dates.js';

export function initChanges(ctx) {
  const { state, dom, save, renderGroups, renderAll, focusItem, announce } = ctx;
  const rootEl = dom.changesEl;
  const listEl = dom.changesListEl;
  const countEl = dom.changesCountEl;
  const applyAllBtn = dom.changesApplyAllBtn;
  const closeBtn = dom.changesCloseBtn;

  let proposals = [];

  function hide() {
    proposals = [];
    if (rootEl) rootEl.hidden = true;
    if (listEl) listEl.innerHTML = '';
  }

  function applyOne(proposalId, { silent = false } = {}) {
    const chg = proposals.find((p) => p.id === proposalId);
    if (!chg || chg.status !== 'pending') return false;
    const target = state.items.find((it) => it.id === chg.targetItemId);
    if (!target) {
      chg.status = 'dismissed';
      render();
      return false;
    }

    const now = Date.now();
    if (chg.kind === 'reschedule') {
      if (chg.newDueDate && isValidDateKey(chg.newDueDate)) {
        target.dueDate = chg.newDueDate;
        target.dueDateSource = 'manual';
        target.manualDue = true;
        target.dueDateInferred = false;
      }
      if (chg.newDeadline) {
        target.deadline = chg.newDeadline;
      }
      const note = `群聊变更：已改期至 ${chg.newDueDate ? fmtDayCN(chg.newDueDate) : chg.newDeadline}（原文「${chg.evidence.slice(0, 40)}」）`;
      target.reasons = (Array.isArray(target.reasons) ? target.reasons : []).concat(note);
      target.updatedAt = now;
      chg.status = 'applied';
    } else if (chg.kind === 'cancel') {
      target.done = true;
      target.doneAt = now;
      const note = `群聊变更：已取消归档（原文「${chg.evidence.slice(0, 40)}」）`;
      target.reasons = (Array.isArray(target.reasons) ? target.reasons : []).concat(note);
      target.updatedAt = now;
      chg.status = 'applied';
    }

    if (!silent) {
      save();
      renderGroups();
      renderAll();
      render();
      announce(chg.kind === 'cancel' ? `已归档取消事项「${target.text.slice(0, 20)}」` : `已更新「${target.text.slice(0, 20)}」排期`);
    }
    return true;
  }

  function applyAll() {
    let applied = 0;
    for (const p of proposals) {
      if (p.status === 'pending' && applyOne(p.id, { silent: true })) {
        applied += 1;
      }
    }
    if (applied > 0) {
      save();
      renderGroups();
      renderAll();
      render();
      announce(`已应用 ${applied} 条群聊变更`);
    }
  }

  function dismissOne(proposalId) {
    const chg = proposals.find((p) => p.id === proposalId);
    if (!chg) return;
    chg.status = 'dismissed';
    render();
    if (proposals.every((p) => p.status !== 'pending')) {
      window.setTimeout(() => {
        if (proposals.every((p) => p.status !== 'pending')) hide();
      }, 1200);
    }
  }

  function render() {
    if (!rootEl || !listEl) return;
    const active = proposals.filter((p) => p.status !== 'dismissed');
    if (!active.length) {
      hide();
      return;
    }
    const pendingCount = active.filter((p) => p.status === 'pending').length;
    if (countEl) {
      countEl.textContent = pendingCount > 0 ? `${pendingCount} 条待确认` : '已全部处理';
    }
    if (applyAllBtn) {
      applyAllBtn.hidden = pendingCount <= 1;
    }

    listEl.innerHTML = active.map((chg) => {
      const isCancel = chg.kind === 'cancel';
      const badgeCls = isCancel ? 'changes-item__badge--cancel' : 'changes-item__badge--reschedule';
      const badgeText = isCancel ? '通知取消' : '改期 / 延期';
      const oldDateStr = chg.oldDueDate ? fmtDayCN(chg.oldDueDate) : (chg.oldDeadline || '未排期');
      const newDateStr = chg.newDueDate ? fmtDayCN(chg.newDueDate) : (chg.newDeadline || '待定');
      const transition = isCancel
        ? `<span class="changes-item__diff">原排期 ${escapeHTML(oldDateStr)} → <strong>标记已取消归档</strong></span>`
        : `<span class="changes-item__diff">原排期 ${escapeHTML(oldDateStr)} → <strong>改至 ${escapeHTML(newDateStr)}</strong></span>`;

      if (chg.status === 'applied') {
        return (
          `<li class="changes-item changes-item--applied" data-change-id="${escapeHTML(chg.id)}">` +
            `<div class="changes-item__main">` +
              `<span class="changes-item__done-text">✓ 已应用：<strong>${escapeHTML(chg.targetText)}</strong>（${isCancel ? '已归档取消' : '已改至 ' + escapeHTML(newDateStr)}）</span>` +
            `</div>` +
            `<button type="button" class="btn btn--ghost btn--xs" data-change-view="${escapeHTML(chg.targetItemId)}">查看</button>` +
          `</li>`
        );
      }

      const confirmLabel = isCancel ? '归档取消' : '确认改期';
      return (
        `<li class="changes-item" data-change-id="${escapeHTML(chg.id)}">` +
          `<div class="changes-item__main">` +
            `<div class="changes-item__top">` +
              `<span class="changes-item__badge ${badgeCls}">${badgeText}</span>` +
              `<strong class="changes-item__target">${escapeHTML(chg.targetText)}</strong>` +
            `</div>` +
            transition +
            `<p class="changes-item__ev">原文依据：<em>${escapeHTML(chg.evidence)}</em>${chg.source ? ' · ' + escapeHTML(chg.source) : ''}</p>` +
          `</div>` +
          `<div class="changes-item__actions">` +
            `<button type="button" class="btn btn--primary btn--sm" data-change-apply="${escapeHTML(chg.id)}">${confirmLabel}</button>` +
            `<button type="button" class="btn btn--ghost btn--sm" data-change-view="${escapeHTML(chg.targetItemId)}">原条目</button>` +
            `<button type="button" class="btn btn--ghost btn--sm" data-change-dismiss="${escapeHTML(chg.id)}">忽略</button>` +
          `</div>` +
        `</li>`
      );
    }).join('');

    rootEl.hidden = false;
  }

  function show(nextProposals) {
    if (!Array.isArray(nextProposals) || !nextProposals.length) {
      hide();
      return;
    }
    proposals = nextProposals.map((p) => ({ ...p, status: 'pending' }));
    render();
    announce(`检测到 ${proposals.length} 条群聊变更提醒，请确认是否更新已有待办`);
  }

  listEl?.addEventListener('click', (e) => {
    const applyBtn = e.target.closest('[data-change-apply]');
    if (applyBtn) {
      applyOne(applyBtn.dataset.changeApply);
      return;
    }
    const dismissBtn = e.target.closest('[data-change-dismiss]');
    if (dismissBtn) {
      dismissOne(dismissBtn.dataset.changeDismiss);
      return;
    }
    const viewBtn = e.target.closest('[data-change-view]');
    if (viewBtn && viewBtn.dataset.changeView) {
      focusItem?.(viewBtn.dataset.changeView);
    }
  });

  applyAllBtn?.addEventListener('click', applyAll);
  closeBtn?.addEventListener('click', hide);

  return { show, hide, hasPending: () => proposals.some((p) => p.status === 'pending') };
}
