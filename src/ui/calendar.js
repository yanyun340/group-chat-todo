// 月历视图、列表↔日历 3D 翻转动画、月份滑动、未排期与手动添加弹窗
import {
  WEEKDAY_CN,
  pad2,
  dayKey,
  todayKey,
  monthKey,
  fmtDayCN,
  keyToDate
} from '../rules/dates.js';
import { displayText, escapeHTML } from '../rules/extractor.js';
import { getTargetGroupId, scopedItems } from '../store/state.js';

export function initCalendar(ctx) {
  const {
    state,
    dom,
    save,
    renderAll,
    renderGroups,
    renderSummary,
    renderList,
    renderDetail,
    selectItem,
    closeDetail,
    exitSelectMode,
    setActiveTab,
    announce
  } = ctx;

  const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const prefersReduce = () => reduceMQ.matches;
  let addReturnFocus = null;

  function calendarItems() {
    return scopedItems(state).filter((i) => i.dueDate && (state.calShowDone || !i.done));
  }

  function itemsOnDate(key) {
    return scopedItems(state).filter((i) => i.dueDate === key && (state.calShowDone || !i.done));
  }

  function unscheduledItems() {
    return scopedItems(state).filter((i) => (state.calShowDone || !i.done) && !i.dueDate);
  }

  function sortCalItems(list) {
    return list.slice().sort((a, b) => {
      const ad = a.done ? 1 : 0;
      const bd = b.done ? 1 : 0;
      if (ad !== bd) return ad - bd;
      const ac = a.state === 'confirm' ? 1 : 0;
      const bc = b.state === 'confirm' ? 1 : 0;
      return ac - bc;
    });
  }

  function dateHasOverdue(key) {
    return scopedItems(state).some((i) => i.dueDate === key && !i.done && key < todayKey());
  }

  function pickDefaultDay(y, m) {
    const ym = monthKey(y, m);
    const tk = todayKey();
    const dates = [];
    calendarItems().forEach((i) => {
      if (i.dueDate.slice(0, 7) === ym && dates.indexOf(i.dueDate) < 0) dates.push(i.dueDate);
    });
    dates.sort();
    if (ym === tk.slice(0, 7) && dates.indexOf(tk) >= 0) return tk;
    if (dates.length) return dates[0];
    if (ym === tk.slice(0, 7)) return tk;
    return ym + '-01';
  }

  function ensureCalendarState() {
    if (state.calYear == null || state.calMonth == null) {
      const now = new Date();
      state.calYear = now.getFullYear();
      state.calMonth = now.getMonth();
    }
    const ym = monthKey(state.calYear, state.calMonth);
    if (!state.calSelected || state.calSelected.slice(0, 7) !== ym) {
      state.calSelected = pickDefaultDay(state.calYear, state.calMonth);
    }
  }

  function calendarItemHTML(item, day) {
    const st = item.done ? 'done' : item.state;
    const stateLabel = item.done ? '已完成' : (item.state === 'todo' ? '待办' : '待确认');
    const overdue = !item.done && day && day < todayKey();
    const meta = [];
    meta.push('<span class="cal-item__tag cal-item__tag--' + st + '">' + stateLabel + '</span>');
    if (item.deadline) meta.push('<span>原文截止 ' + escapeHTML(item.deadline) + '</span>');
    else if (item.manual) meta.push('<span class="cal-item__manual">手动添加</span>');
    else if (item.dueDate) meta.push('<span>无截止说法</span>');
    else meta.push('<span>原文没有截止时间</span>');
    if (item.dueDateSource === 'manual' && !item.manual) {
      meta.push('<span class="cal-item__manual">手动排期</span>');
    }
    if (overdue) meta.push('<span class="cal-item__overdue">已过期</span>');
    if (item.relevant) meta.push('<span>与你相关</span>');
    if (item.source && !(item.manual && item.source === '手动添加')) {
      meta.push('<span>' + escapeHTML(item.source) + '</span>');
    }
    const cls = 'cal-item cal-item--' + st
      + (overdue ? ' cal-item--overdue' : '')
      + (item.id === state.selectedId ? ' cal-item--selected' : '');
    return '' +
      '<li class="' + cls + '" data-id="' + item.id + '">' +
        '<input type="checkbox" class="cal-check"' + (item.done ? ' checked' : '') +
          ' aria-label="标记完成：' + escapeHTML(displayText(item)) + '">' +
        '<button type="button" class="cal-item__open" aria-label="查看解析：' + escapeHTML(displayText(item)) + '">' +
          '<span class="cal-item__text">' + escapeHTML(displayText(item)) + '</span>' +
          '<span class="cal-item__meta">' + meta.join('') + '</span>' +
        '</button>' +
      '</li>';
  }

  function renderCalendar() {
    if (!dom.calendarEl) return;
    ensureCalendarState();
    const y = state.calYear;
    const m = state.calMonth;
    const ym = monthKey(y, m);
    const tk = todayKey();

    const monthItems = calendarItems().filter((i) => i.dueDate.slice(0, 7) === ym);
    const overdue = monthItems.filter((i) => !i.done && i.dueDate < tk).length;
    const unsch = unscheduledItems();

    const first = new Date(y, m, 1);
    const offset = (first.getDay() + 6) % 7;
    const days = new Date(y, m + 1, 0).getDate();
    const byDate = {};
    monthItems.forEach((i) => {
      (byDate[i.dueDate] || (byDate[i.dueDate] = [])).push(i);
    });

    dom.calLabelEl.textContent = y + '年' + (m + 1) + '月';
    let metaText = monthItems.length ? '本月 ' + monthItems.length + ' 条' : '本月还没有排期';
    if (overdue) metaText += ' · ' + overdue + ' 条已过期';
    let peakKey = '';
    let peakN = 0;
    Object.keys(byDate).sort().forEach((k) => {
      if (byDate[k].length > peakN) { peakKey = k; peakN = byDate[k].length; }
    });
    if (peakN >= 2) {
      const pd = keyToDate(peakKey);
      metaText += ' · 最挤 ' + (pd.getMonth() + 1) + '/' + pd.getDate() + '（' + peakN + ' 条）';
    }
    if (unsch.length) metaText += ' · 未排期 ' + unsch.length + ' 条';
    dom.calMetaEl.textContent = metaText;

    const cells = [];
    for (let i = 0; i < offset; i++) cells.push('<span class="cal__day cal__day--blank" aria-hidden="true"></span>');
    for (let d = 1; d <= days; d++) {
      const key = ym + '-' + pad2(d);
      const date = new Date(y, m, d);
      const list = byDate[key] || [];
      const bars = list.slice(0, 3).map((i) => {
        let barCls = 'cal__bar';
        if (i.done) barCls += ' cal__bar--done';
        else if (key < tk) barCls += ' cal__bar--overdue';
        else if (i.state === 'confirm') barCls += ' cal__bar--confirm';
        return '<i class="' + barCls + '"></i>';
      }).join('');
      const count = list.length
        ? '<span class="cal__count" aria-hidden="true">' + (list.length > 9 ? '9+' : list.length) + '</span>'
        : '';
      const cls = ['cal__day'];
      if (key === tk) cls.push('is-today');
      if (key === state.calSelected) cls.push('is-selected');
      if (key < tk) cls.push('is-past');
      if (date.getDay() === 0 || date.getDay() === 6) cls.push('is-weekend');
      if (dateHasOverdue(key)) cls.push('is-overdue');
      if (list.some((i) => i.done)) cls.push('has-done');
      const label = (m + 1) + '月' + d + '日' + (list.length ? '，' + list.length + ' 条' : '，没有待办');
      cells.push('<button type="button" class="' + cls.join(' ') + '" data-date="' + key + '"' +
        ' data-load="' + Math.min(list.length, 3) + '"' +
        ' aria-pressed="' + (key === state.calSelected ? 'true' : 'false') + '"' +
        ' aria-label="' + label + '">' +
        '<span class="cal__num">' + d + '</span>' +
        '<span class="cal__load"><span class="cal__bars">' + bars + '</span>' + count + '</span>' +
        '</button>');
    }
    const tail = (7 - ((offset + days) % 7)) % 7;
    for (let i = 0; i < tail; i++) cells.push('<span class="cal__day cal__day--blank" aria-hidden="true"></span>');
    dom.calGridEl.innerHTML = cells.join('');

    const dayList = sortCalItems(itemsOnDate(state.calSelected));
    const selDate = keyToDate(state.calSelected);
    if (selDate) {
      dom.calDayNumEl.textContent = selDate.getDate();
      dom.calDayMonthEl.textContent = (selDate.getMonth() + 1) + '月';
      dom.calDayWeekEl.textContent = WEEKDAY_CN[selDate.getDay()];
      dom.calDayLabelEl.setAttribute('aria-label',
        (selDate.getMonth() + 1) + '月' + selDate.getDate() + '日 · ' + WEEKDAY_CN[selDate.getDay()]);
    } else {
      dom.calDayNumEl.textContent = '—';
      dom.calDayMonthEl.textContent = '—';
      dom.calDayWeekEl.textContent = '';
      dom.calDayLabelEl.removeAttribute('aria-label');
    }
    dom.calDayCountEl.textContent = dayList.length ? dayList.length + ' 条' : '空';
    dom.calDayListEl.innerHTML = dayList.length
      ? dayList.map((i) => calendarItemHTML(i, state.calSelected)).join('')
      : '<li class="cal-empty">这天没有安排。</li>';

    const unschSorted = sortCalItems(unsch);
    dom.calUnschCountEl.textContent = unschSorted.length ? unschSorted.length + ' 条' : '';
    dom.calUnschHintEl.hidden = unschSorted.length === 0;
    dom.calUnschListEl.innerHTML = unschSorted.length
      ? unschSorted.map((i) => calendarItemHTML(i, null)).join('')
      : '<li class="cal-empty">没有未排期的条目。</li>';
  }

  function applyView(next) {
    state.view = next;
    const isCal = state.view === 'calendar';
    if (isCal && state.selectMode) exitSelectMode();
    if (dom.listboxEl) dom.listboxEl.classList.toggle('is-calendar', isCal);
    if (dom.calendarEl) dom.calendarEl.hidden = !isCal;
    if (dom.viewToggleBtn) {
      dom.viewToggleBtn.setAttribute('aria-pressed', isCal ? 'true' : 'false');
      dom.viewToggleBtn.title = isCal ? '切换到列表视图' : '切换到日历视图';
    }
    if (dom.viewToggleLabelEl) dom.viewToggleLabelEl.textContent = isCal ? '列表' : '日历';
    if (dom.viewToggleIconEl) dom.viewToggleIconEl.textContent = isCal ? '☰' : '▦';
    if (isCal) renderCalendar();
    else renderList();
  }

  function cancelViewFlip() {
    if (state.viewFlipTimer) {
      window.clearTimeout(state.viewFlipTimer);
      state.viewFlipTimer = null;
    }
    state.viewFlipBusy = false;
    if (dom.listboxEl) {
      dom.listboxEl.classList.remove('is-flip-out', 'is-flip-in');
      dom.listboxEl.style.removeProperty('--flip-dir');
    }
  }

  function setView(next) {
    if (next !== 'calendar' && next !== 'list') return;
    if (state.viewFlipBusy) cancelViewFlip();
    if (next === state.view) return;

    const isCal = next === 'calendar';
    const msg = isCal ? '已切换到日历视图' : '已切换到列表视图';
    if (!dom.listboxEl || prefersReduce()) {
      applyView(next);
      announce(msg);
      return;
    }

    state.viewFlipBusy = true;
    dom.listboxEl.style.setProperty('--flip-dir', isCal ? '1' : '-1');
    dom.listboxEl.classList.remove('is-flip-in');
    dom.listboxEl.classList.add('is-flip-out');
    announce(msg);

    state.viewFlipTimer = window.setTimeout(() => {
      applyView(next);
      dom.listboxEl.classList.remove('is-flip-out');
      void dom.listboxEl.offsetWidth;
      dom.listboxEl.classList.add('is-flip-in');
      state.viewFlipTimer = window.setTimeout(() => {
        dom.listboxEl.classList.remove('is-flip-in');
        dom.listboxEl.style.removeProperty('--flip-dir');
        state.viewFlipBusy = false;
        state.viewFlipTimer = null;
      }, 190);
    }, 150);
  }

  function animateCalGrid(dir) {
    if (!dom.calGridEl || !dir || prefersReduce()) return;
    if (state.calSlideTimer) window.clearTimeout(state.calSlideTimer);
    dom.calGridEl.classList.remove('is-slide-next', 'is-slide-prev');
    void dom.calGridEl.offsetWidth;
    dom.calGridEl.classList.add(dir > 0 ? 'is-slide-next' : 'is-slide-prev');
    state.calSlideTimer = window.setTimeout(() => {
      dom.calGridEl.classList.remove('is-slide-next', 'is-slide-prev');
      state.calSlideTimer = null;
    }, 220);
  }

  function shiftMonth(delta) {
    ensureCalendarState();
    const d = new Date(state.calYear, state.calMonth + delta, 1);
    state.calYear = d.getFullYear();
    state.calMonth = d.getMonth();
    state.calSelected = pickDefaultDay(state.calYear, state.calMonth);
    renderCalendar();
    animateCalGrid(delta);
    announce('已切换到 ' + state.calYear + ' 年 ' + (state.calMonth + 1) + ' 月');
  }

  function handleCalendarListClick(e) {
    const row = e.target.closest('.cal-item');
    if (!row) return;
    const id = row.dataset.id;
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    if (e.target.closest('.cal-check')) {
      item.done = e.target.checked;
      save();
      renderGroups();
      if (state.selectedId === id) renderDetail(item);
      renderSummary();
      renderList();
      renderCalendar();
      announce(item.done ? '已标记完成' : '已恢复为待办');
      return;
    }
    if (!e.target.closest('.cal-item__open')) return;
    if (state.selectedId === id) closeDetail();
    else selectItem(id);
  }

  function setAddStatus(msg, kind) {
    if (!dom.addStatusEl) return;
    dom.addStatusEl.textContent = msg || '';
    dom.addStatusEl.className = 'ai-why' + (kind === 'ok' ? ' ai-note--ok' : kind === 'warn' ? ' ai-note--warn' : '');
  }

  function openAddDialog() {
    if (!dom.addDialogEl) return;
    ensureCalendarState();
    addReturnFocus = document.activeElement;
    dom.addTextEl.value = '';
    dom.addDateEl.value = state.calSelected || todayKey();
    setAddStatus('');
    dom.addDialogEl.hidden = false;
    dom.addTextEl.focus();
  }

  function closeAddDialog() {
    if (!dom.addDialogEl) return;
    dom.addDialogEl.hidden = true;
    if (addReturnFocus && addReturnFocus.focus) addReturnFocus.focus();
    addReturnFocus = null;
  }

  function addManualItem() {
    const text = dom.addTextEl.value.trim();
    if (!text) {
      setAddStatus('先写点要做什么。', 'warn');
      dom.addTextEl.focus();
      return;
    }
    const key = dom.addDateEl.value || null;
    if (key && !/^\d{4}-\d{2}-\d{2}$/.test(key)) {
      setAddStatus('日期格式不对，请重新选一天。', 'warn');
      return;
    }
    const item = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      text,
      state: 'todo',
      done: false,
      type: 'task',
      deadline: null,
      source: '手动添加',
      relevant: false,
      conditions: [],
      reasons: ['在日历里手动添加'],
      highlights: [],
      manual: true,
      origin: 'manual',
      groupId: getTargetGroupId(state),
      importedAt: Date.now(),
      raw: text,
      line: null,
      dueDate: key,
      dueDateSource: 'manual',
      dueDateInferred: false
    };
    state.items.unshift(item);
    state.filter = 'todo';
    setActiveTab();
    if (key) {
      const d = keyToDate(key);
      if (d) { state.calYear = d.getFullYear(); state.calMonth = d.getMonth(); state.calSelected = key; }
    }
    closeAddDialog();
    save();
    renderGroups();
    renderAll();
    announce(key ? '已添加到 ' + fmtDayCN(key) : '已添加，放在未排期');
  }

  if (dom.viewToggleBtn) {
    dom.viewToggleBtn.addEventListener('click', () => {
      if (state.viewFlipBusy) return;
      setView(state.view === 'calendar' ? 'list' : 'calendar');
    });
  }
  if (dom.calPrevBtn) dom.calPrevBtn.addEventListener('click', () => { shiftMonth(-1); });
  if (dom.calNextBtn) dom.calNextBtn.addEventListener('click', () => { shiftMonth(1); });
  if (dom.calTodayBtn) {
    dom.calTodayBtn.addEventListener('click', () => {
      const now = new Date();
      const prev = state.calYear * 12 + state.calMonth;
      state.calYear = now.getFullYear();
      state.calMonth = now.getMonth();
      state.calSelected = dayKey(now);
      renderCalendar();
      animateCalGrid((state.calYear * 12 + state.calMonth) - prev);
      announce('已回到今天');
    });
  }
  if (dom.calShowDoneEl) {
    dom.calShowDoneEl.addEventListener('change', () => {
      state.calShowDone = dom.calShowDoneEl.checked;
      renderCalendar();
    });
  }
  if (dom.calGridEl) {
    dom.calGridEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.cal__day');
      if (!btn || btn.classList.contains('cal__day--blank') || !btn.dataset.date) return;
      state.calSelected = btn.dataset.date;
      renderCalendar();
      const sel = dom.calGridEl.querySelector('.cal__day.is-selected');
      if (sel) sel.focus();
      const n = itemsOnDate(state.calSelected).length;
      announce(fmtDayCN(state.calSelected) + '，' + (n ? n + ' 条' : '没有安排'));
    });
  }
  if (dom.calDayListEl) dom.calDayListEl.addEventListener('click', handleCalendarListClick);
  if (dom.calUnschListEl) dom.calUnschListEl.addEventListener('click', handleCalendarListClick);
  if (dom.calAddBtn) dom.calAddBtn.addEventListener('click', openAddDialog);
  if (dom.addCancelBtn) dom.addCancelBtn.addEventListener('click', closeAddDialog);
  if (dom.addConfirmBtn) dom.addConfirmBtn.addEventListener('click', addManualItem);
  if (dom.addDialogEl) {
    dom.addDialogEl.addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-add-close')) closeAddDialog();
    });
    dom.addDialogEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        addManualItem();
      }
    });
  }
  document.addEventListener('keydown', (e) => {
    if (dom.addDialogEl && !dom.addDialogEl.hidden && e.key === 'Escape') closeAddDialog();
  });

  return { renderCalendar, setView };
}
