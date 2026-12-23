// 月历视图、列表↔日历 3D 翻转动画、月份滑动、未排期与手动添加弹窗
import {
  WEEKDAY_CN,
  pad2,
  addDays,
  dayKey,
  todayKey,
  monthKey,
  fmtDayCN,
  keyToDate,
  startOfDay
} from '../rules/dates.js';
import { displayText, escapeHTML } from '../rules/extractor.js';
import {
  applyToggleDone,
  ensureCreatedHistory,
  getItemStatusLabel,
  isItemActive
} from '../rules/lifecycle.js';
import { getTargetGroupId, getWorkspaceHeaders, scopedItems } from '../store/state.js';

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
    renderFloating,
    selectItem,
    closeDetail,
    exitSelectMode,
    setActiveTab,
    announce
  } = ctx;

  const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const prefersReduce = () => reduceMQ.matches;
  let addReturnFocus = null;
  let digestReturnFocus = null;
  let digestScope = 'week';
  let digestReqSeq = 0;
  let calNoticeTimer = null;
  const CONFLICT_THRESHOLD = 3;

  function showCalNotice(msg, kind = 'ok') {
    if (!dom.calNoticeEl) return;
    window.clearTimeout(calNoticeTimer);
    dom.calNoticeEl.textContent = msg || '';
    dom.calNoticeEl.className = 'cal__notice' + (kind ? ' cal__notice--' + kind : '');
    dom.calNoticeEl.hidden = !msg;
    if (msg) {
      calNoticeTimer = window.setTimeout(() => {
        if (dom.calNoticeEl) dom.calNoticeEl.hidden = true;
      }, 4500);
    }
  }

  function findConflictDays() {
    const map = new Map();
    scopedItems(state).forEach((i) => {
      if (!isItemActive(i) || !i.dueDate) return;
      const list = map.get(i.dueDate) || [];
      list.push(i);
      map.set(i.dueDate, list);
    });
    const out = [];
    for (const [date, list] of map.entries()) {
      if (list.length >= CONFLICT_THRESHOLD) out.push({ date, count: list.length });
    }
    out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return out;
  }

  function renderConflictBanner(conflicts) {
    if (!dom.calConflictEl) return;
    if (!conflicts.length) {
      dom.calConflictEl.hidden = true;
      dom.calConflictEl.innerHTML = '';
      return;
    }
    const chips = conflicts.map((c) => (
      '<button type="button" class="cal-conflict__chip" data-jump-date="' + escapeHTML(c.date) + '">' +
      escapeHTML(fmtDayCN(c.date)) + ' · ' + c.count + '条</button>'
    )).join('');
    const primary = conflicts.find((c) => c.date === state.calSelected) || conflicts[0];
    const staggerBtn =
      '<button type="button" class="cal-conflict__stagger" data-stagger-date="' + escapeHTML(primary.date) +
      '" data-stagger-count="' + primary.count + '" title="让日程助手生成错峰排期卡片，确认后生效">✦ 助手错峰</button>';
    dom.calConflictEl.innerHTML =
      '<span class="cal-conflict__label">⚡ 同日扎堆提醒（≥3 条未完成）</span>' +
      '<span class="cal-conflict__chips">' + chips + '</span>' +
      staggerBtn;
    dom.calConflictEl.hidden = false;
  }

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
    return scopedItems(state).some((i) => i.dueDate === key && isItemActive(i) && key < todayKey());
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
    const st = item.cancelled ? 'cancelled' : (item.done ? 'done' : item.state);
    const stateLabel = getItemStatusLabel(item);
    const overdue = isItemActive(item) && day && day < todayKey();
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
    const cls = 'cal-item cal-item--' + (item.done ? 'done' : item.state)
      + (item.cancelled ? ' cal-item--cancelled' : '')
      + (overdue ? ' cal-item--overdue' : '')
      + (item.id === state.selectedId ? ' cal-item--selected' : '');
    return '' +
      '<li class="' + cls + '" data-id="' + escapeHTML(item.id) + '">' +
        '<input type="checkbox" class="cal-check"' + (item.done ? ' checked' : '') +
          ' aria-label="' + (item.cancelled ? '恢复已取消待办：' : '标记完成：') + escapeHTML(displayText(item)) + '">' +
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

    const conflicts = findConflictDays();
    const conflictSet = new Set(conflicts.map((c) => c.date));
    renderConflictBanner(conflicts);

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
      if (conflictSet.has(key)) cls.push('is-conflict');
      if (list.some((i) => i.done)) cls.push('has-done');
      const label = (m + 1) + '月' + d + '日' +
        (list.length ? '，' + list.length + ' 条' : '，没有待办') +
        (conflictSet.has(key) ? '，同日扎堆冲突' : '');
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

  function setView(next, opts = {}) {
    if (next !== 'calendar' && next !== 'list') return;
    if (state.viewFlipBusy) cancelViewFlip();
    if (next === state.view) return;

    const isCal = next === 'calendar';
    const msg = isCal ? '已切换到日历视图' : '已切换到列表视图';
    if (opts.instant || !dom.listboxEl || prefersReduce()) {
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
      const res = applyToggleDone(item, e.target.checked, { source: 'user' });
      if (!res.changed) {
        e.target.checked = Boolean(item.done);
        return;
      }
      save();
      renderGroups();
      if (state.selectedId === id) renderDetail(item);
      renderSummary();
      renderList();
      renderCalendar();
      if (renderFloating) renderFloating();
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
    const now = Date.now();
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
      importedAt: now,
      raw: text,
      line: null,
      dueDate: key,
      dueDateSource: 'manual',
      dueDateInferred: false
    };
    ensureCreatedHistory(item, { source: 'user', detail: '在日历视图手动添加', now });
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
  function downloadBlob(content, mime, filename) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
  }

  function foldFallbackICSLine(line) {
    const encoder = new TextEncoder();
    if (encoder.encode(line).length <= 75) return line;
    const chunks = [];
    let cur = '';
    let curBytes = 0;
    let maxBytes = 75;
    for (const ch of line) {
      const b = encoder.encode(ch).length;
      if (cur && curBytes + b > maxBytes) {
        chunks.push(cur);
        cur = ch;
        curBytes = b;
        maxBytes = 74;
      } else {
        cur += ch;
        curBytes += b;
      }
    }
    if (cur) chunks.push(cur);
    return chunks.join('\r\n ');
  }

  function buildFallbackICS(items) {
    const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    const now = new Date();
    const dtstamp = now.getUTCFullYear() + pad2(now.getUTCMonth() + 1) + pad2(now.getUTCDate())
      + 'T' + pad2(now.getUTCHours()) + pad2(now.getUTCMinutes()) + pad2(now.getUTCSeconds()) + 'Z';
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//HuaLiYouShi//Group Chat Todo v2//ZH',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:话里有事 · 群聊待办'
    ];
    for (const it of items) {
      if (it.done || !it.dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(it.dueDate)) continue;
      const d = keyToDate(it.dueDate);
      if (!d) continue;
      const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
      const dtStart = it.dueDate.replace(/-/g, '');
      const dtEnd = dayKey(next).replace(/-/g, '');
      lines.push(
        'BEGIN:VEVENT',
        'UID:' + encodeURIComponent(it.id || dtStart) + '@hualiyoushi.local',
        'DTSTAMP:' + dtstamp,
        'DTSTART;VALUE=DATE:' + dtStart,
        'DTEND;VALUE=DATE:' + dtEnd,
        'SUMMARY:' + esc((it.state === 'confirm' ? '[待确认] ' : '') + it.text),
        'STATUS:' + (it.state === 'confirm' ? 'TENTATIVE' : 'CONFIRMED')
      );
      if (it.evidence || it.raw) {
        lines.push('DESCRIPTION:' + esc('原文依据：' + (it.evidence || it.raw)));
      }
      lines.push('END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.map(foldFallbackICSLine).join('\r\n') + '\r\n';
  }

  async function exportICS(forceAllGroups = false) {
    const groupId = forceAllGroups ? 'all' : state.activeGroupId;
    const targetItems = groupId === 'all' ? state.items : scopedItems(state);
    const exportable = targetItems.filter((i) => !i.done && i.dueDate);
    if (!exportable.length) {
      const msg = '当前没有可导出的已排期未完成待办。';
      announce(msg);
      showCalNotice(msg, 'warn');
      setDigestStatus(msg, 'warn');
      return;
    }

    const filename = '话里有事-待办-' + todayKey() + '.ics';
    let icsText = '';
    if (location.protocol !== 'file:') {
      try {
        const res = await fetch('/api/export/ics', {
          method: 'POST',
          headers: getWorkspaceHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ items: targetItems, groupId })
        });
        if (res.ok) icsText = await res.text();
      } catch {
        // 离线回退前端轻量生成
      }
    }
    if (!icsText) icsText = buildFallbackICS(targetItems);

    downloadBlob(icsText, 'text/calendar; charset=utf-8', filename);
    const okMsg = '已导出 ' + exportable.length + ' 条已排期日程（.ics），可直接导入系统日历。';
    announce(okMsg);
    showCalNotice(okMsg, 'ok');
    setDigestStatus(okMsg, 'ok');
  }

  function setDigestStatus(msg, kind) {
    if (!dom.digestStatusEl) return;
    dom.digestStatusEl.textContent = msg || '';
    dom.digestStatusEl.className = 'ai-why' + (kind === 'ok' ? ' ai-note--ok' : kind === 'warn' ? ' ai-note--warn' : '');
  }

  function renderDigestStats(stats) {
    if (!dom.digestStatsEl || !stats) return;
    const chips = [
      { label: '待处理', value: stats.total, warn: false },
      { label: '紧急', value: stats.urgent, warn: stats.urgent > 0 },
      { label: '本周', value: stats.week, warn: false },
      { label: '待确认', value: stats.confirm, warn: false },
      { label: '冲突日', value: stats.conflicts, warn: stats.conflicts > 0 }
    ];
    dom.digestStatsEl.innerHTML = chips.map((c) => (
      '<span class="digest-stat' + (c.warn ? ' digest-stat--warn' : '') + '">' +
      c.label + ' <strong class="mono">' + c.value + '</strong></span>'
    )).join('');
  }

  function buildFallbackDigest(items, groupId, scope = 'week') {
    const todayBase = startOfDay(new Date());
    const tk = dayKey(todayBase);
    const weekEnd = dayKey(addDays(todayBase, 6));
    const list = items.filter((i) => !i.done && (groupId === 'all' || (i.groupId || 'default') === groupId));
    const urgent = [];
    const week = [];
    const confirm = [];
    const rest = [];
    const byDate = new Map();
    let todayCount = 0;

    list.forEach((i) => {
      if (i.dueDate) {
        const arr = byDate.get(i.dueDate) || [];
        arr.push(i);
        byDate.set(i.dueDate, arr);
      }
      if (i.state === 'confirm') { confirm.push(i); return; }
      if (i.dueDate && i.dueDate <= tk) {
        urgent.push(i);
        if (i.dueDate === tk) todayCount++;
      } else if (i.dueDate && i.dueDate <= weekEnd) {
        week.push(i);
      } else {
        rest.push(i);
      }
    });

    const conflicts = Array.from(byDate.entries()).filter(([, arr]) => arr.length >= CONFLICT_THRESHOLD);
    const fmt = (i) => '- [ ] ' + (i.dueDate ? '【' + fmtDayCN(i.dueDate) + '】' : '【未排期】') + i.text;
    const lines = ['# 话里有事 · 行动简报（' + tk + '）', ''];
    if (urgent.length) lines.push('## 🔥 已过期 / 今日紧急（' + urgent.length + '）', '', ...urgent.map(fmt), '');
    if (scope !== 'today' && week.length) lines.push('## 📅 本周待办（' + week.length + '）', '', ...week.map(fmt), '');
    if (confirm.length) lines.push('## ❓ 待确认事项（' + confirm.length + '）', '', ...confirm.map(fmt), '');
    if (scope === 'all' && rest.length) lines.push('## 🗓️ 后续排期与未排期（' + rest.length + '）', '', ...rest.map(fmt), '');
    if (conflicts.length) {
      lines.push('## ⚡ 同日扎堆冲突提醒（' + conflicts.length + ' 天）', '');
      conflicts.forEach(([d, arr]) => {
        lines.push('- **' + fmtDayCN(d) + '** 共 **' + arr.length + '** 条截止：' + arr.map((x) => x.text).join(' / '));
      });
    }
    if (lines.length <= 2) lines.push('当前范围内暂无待处理事项。');
    return {
      markdown: lines.join('\n').trim(),
      stats: {
        total: list.length,
        urgent: urgent.length,
        today: todayCount,
        week: todayCount + week.length,
        confirm: confirm.length,
        conflicts: conflicts.length
      }
    };
  }

  async function refreshDigest() {
    if (!dom.digestPreviewEl) return;
    const reqSeq = ++digestReqSeq;
    const groupId = dom.digestAllGroupsEl && dom.digestAllGroupsEl.checked ? 'all' : state.activeGroupId;
    if (dom.digestScopeBtns) {
      dom.digestScopeBtns.forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.digestScope === digestScope);
      });
    }
    setDigestStatus('正在生成行动简报…');
    let data = null;
    if (location.protocol !== 'file:') {
      try {
        const res = await fetch('/api/digest', {
          method: 'POST',
          headers: getWorkspaceHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            scope: digestScope,
            groupId,
            clientDate: todayKey(),
            items: state.items,
            groups: state.groups
          })
        });
        if (res.ok) data = await res.json();
      } catch {
        // 离线回退
      }
    }
    if (reqSeq !== digestReqSeq) return;
    if (!data) data = buildFallbackDigest(state.items, groupId, digestScope);
    renderDigestStats(data.stats);
    dom.digestPreviewEl.value = data.markdown || '';
    setDigestStatus('');
  }

  function openDigestDialog() {
    if (!dom.digestDialogEl) return;
    digestReturnFocus = document.activeElement;
    if (dom.digestAllGroupsEl) {
      const inAll = state.activeGroupId === 'all';
      dom.digestAllGroupsEl.checked = inAll;
      dom.digestAllGroupsEl.disabled = inAll;
      dom.digestAllGroupsEl.title = inAll ? '当前已在「全部群」视图，自动汇总全部群聊' : '';
    }
    dom.digestDialogEl.hidden = false;
    refreshDigest();
    if (dom.digestCopyBtn) dom.digestCopyBtn.focus();
  }

  function closeDigestDialog() {
    if (!dom.digestDialogEl) return;
    dom.digestDialogEl.hidden = true;
    if (digestReturnFocus && digestReturnFocus.focus) digestReturnFocus.focus();
    digestReturnFocus = null;
  }

  async function copyDigest() {
    const text = dom.digestPreviewEl ? dom.digestPreviewEl.value : '';
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        setDigestStatus('简报已复制，可直接粘贴发给微信文件传输助手。', 'ok');
        announce('行动简报已复制');
        return;
      } catch { /* 回退选中复制 */ }
    }
    if (dom.digestPreviewEl) {
      dom.digestPreviewEl.focus();
      dom.digestPreviewEl.select();
      setDigestStatus('已全选简报，按 Ctrl / Cmd + C 复制。', 'warn');
    }
  }

  if (dom.calConflictEl) {
    dom.calConflictEl.addEventListener('click', (e) => {
      const staggerBtn = e.target.closest('[data-stagger-date]');
      if (staggerBtn) {
        const targetDate = staggerBtn.dataset.staggerDate;
        const count = Number(staggerBtn.dataset.staggerCount || 0) || 3;
        if (targetDate && typeof ctx.openAssistantWithPrompt === 'function') {
          ctx.openAssistantWithPrompt(`帮我把 ${targetDate} 扎堆的 ${count} 项任务错峰安排`);
        }
        return;
      }
      const chip = e.target.closest('[data-jump-date]');
      if (!chip) return;
      const target = chip.dataset.jumpDate;
      const d = keyToDate(target);
      if (!d) return;
      state.calYear = d.getFullYear();
      state.calMonth = d.getMonth();
      state.calSelected = target;
      renderCalendar();
      announce('已跳转到冲突日 ' + fmtDayCN(target));
    });
  }
  if (dom.calExportIcsBtn) {
    dom.calExportIcsBtn.addEventListener('click', () => { exportICS(false); });
  }
  if (dom.digestOpenBtn) {
    dom.digestOpenBtn.addEventListener('click', openDigestDialog);
  }
  if (dom.digestCloseBtn) {
    dom.digestCloseBtn.addEventListener('click', closeDigestDialog);
  }
  if (dom.digestCopyBtn) {
    dom.digestCopyBtn.addEventListener('click', copyDigest);
  }
  if (dom.digestExportIcsBtn) {
    dom.digestExportIcsBtn.addEventListener('click', () => {
      exportICS(Boolean(dom.digestAllGroupsEl && dom.digestAllGroupsEl.checked));
    });
  }
  if (dom.digestScopeBtns) {
    dom.digestScopeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        digestScope = btn.dataset.digestScope || 'week';
        refreshDigest();
      });
    });
  }
  if (dom.digestAllGroupsEl) {
    dom.digestAllGroupsEl.addEventListener('change', refreshDigest);
  }
  if (dom.digestDialogEl) {
    dom.digestDialogEl.addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-digest-close')) closeDigestDialog();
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
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== 'Escape') return;
    if (dom.addDialogEl && !dom.addDialogEl.hidden) closeAddDialog();
    if (dom.digestDialogEl && !dom.digestDialogEl.hidden) closeDigestDialog();
  });

  return { renderCalendar, setView };
}
