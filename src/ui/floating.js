// 今明待办系统级悬浮窗（Document Picture-in-Picture 主方案 + 独立小窗降级）
// 纯 DOM 双向同步：勾选完成直接写回 state 并持久化，点击条目唤起主窗口定位详情。
import { addDays, dayKey, fmtDayCN, keyToDate, todayKey, WEEKDAY_CN } from '../rules/dates.js';
import { displayText, escapeHTML } from '../rules/extractor.js';
import { applyToggleDone, formatEffectiveDeadline, isItemActive } from '../rules/lifecycle.js';
import { getGroupById } from '../store/state.js';

/**
 * 纯函数：从全量待办中筛选并分组出「已逾期 / 今天 / 明天」条目。
 * - 已逾期仅包含未完成条目（历史已完成项不再打扰今明视图）。
 * - 今天 / 明天默认只看未完成，showDone=true 时附带已完成条目（排在同组末尾）。
 */
export function selectUpcomingItems(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const today = opts.today || todayKey();
  const baseDate = keyToDate(today) || new Date();
  const tomorrow = opts.tomorrow || dayKey(addDays(baseDate, 1));
  const groupId = opts.groupId || 'all';
  const showDone = Boolean(opts.showDone);

  const overdue = [];
  const todayItems = [];
  const tomorrowItems = [];

  list.forEach((item, idx) => {
    if (!item || !item.dueDate) return;
    if (groupId !== 'all' && (item.groupId || 'default') !== groupId) return;

    const due = String(item.dueDate);
    if (due < today) {
      if (isItemActive(item)) overdue.push({ item, idx });
      return;
    }
    if (due === today) {
      if (isItemActive(item) || showDone) todayItems.push({ item, idx });
      return;
    }
    if (due === tomorrow) {
      if (isItemActive(item) || showDone) tomorrowItems.push({ item, idx });
    }
  });

  const sortBucket = (a, b) => {
    // 未完成优先于已完成
    if (Boolean(a.item.done) !== Boolean(b.item.done)) return a.item.done ? 1 : -1;
    // 逾期按日期早的优先
    if (a.item.dueDate !== b.item.dueDate) return a.item.dueDate < b.item.dueDate ? -1 : 1;
    // 待办优先于待确认
    if (a.item.state !== b.item.state) return a.item.state === 'todo' ? -1 : 1;
    // 与我相关优先
    if (Boolean(a.item.relevant) !== Boolean(b.item.relevant)) return a.item.relevant ? -1 : 1;
    return a.idx - b.idx;
  };

  overdue.sort(sortBucket);
  todayItems.sort(sortBucket);
  tomorrowItems.sort(sortBucket);

  const overdueList = overdue.map((x) => x.item);
  const todayList = todayItems.map((x) => x.item);
  const tomorrowList = tomorrowItems.map((x) => x.item);

  const totalOpen = overdueList.length
    + todayList.filter((i) => isItemActive(i)).length
    + tomorrowList.filter((i) => isItemActive(i)).length;
  const totalCount = overdueList.length + todayList.length + tomorrowList.length;

  return {
    today,
    tomorrow,
    overdue: overdueList,
    todayItems: todayList,
    tomorrowItems: tomorrowList,
    totalOpen,
    totalCount
  };
}

function fmtTodayHeader(todayStr) {
  const d = keyToDate(todayStr);
  if (!d) return todayStr;
  return fmtDayCN(todayStr) + ' ' + WEEKDAY_CN[d.getDay()];
}

export function applyFloatingItemAction(kind, item, deps) {
  if (!item || !deps) return;
  const { state, save, renderAll, renderGroups, renderDetail, focusItem, selectItem, announce } = deps;
  if (kind === 'toggle') {
    const res = applyToggleDone(item, !item.done, { source: 'user' });
    if (!res.changed) return;
    if (save) save();
    if (renderGroups) renderGroups();
    if (renderAll) renderAll();
    if (state?.selectedId === item.id && renderDetail) renderDetail(item);
    if (announce) {
      announce(item.done ? '已在悬浮窗标记完成：' + displayText(item) : '已在悬浮窗恢复待办：' + displayText(item));
    }
    return;
  }
  if (kind === 'focus') {
    if (focusItem) {
      focusItem(item.id);
    } else if (selectItem) {
      selectItem(item.id);
    }
  }
}

export function copyStylesToDocument(targetDoc, sourceDoc = document) {
  if (!targetDoc || !targetDoc.head || !sourceDoc) return { inlined: 0, linked: 0 };

  let inlined = 0;
  let linked = 0;
  const inlinedHrefs = new Set();

  // 优先同步内联主文档已解析的同源样式规则（0ms 生效，彻底消除悬浮窗首帧裸 HTML 闪烁）
  for (const sheet of Array.from(sourceDoc.styleSheets || [])) {
    try {
      const rules = sheet.cssRules;
      if (!rules || !rules.length) continue;
      const cssText = Array.from(rules).map((r) => r.cssText).join('\n');
      if (!cssText) continue;
      const styleEl = targetDoc.createElement('style');
      styleEl.textContent = cssText;
      targetDoc.head.appendChild(styleEl);
      inlined += 1;
      if (sheet.href) inlinedHrefs.add(sheet.href);
    } catch {
      // 跨域样式表（如外部字体 CSS）无法读取 cssRules，交给下方 link 兜底
      if (sheet.href) {
        const clone = targetDoc.createElement('link');
        clone.rel = 'stylesheet';
        clone.href = sheet.href;
        targetDoc.head.appendChild(clone);
        linked += 1;
        inlinedHrefs.add(sheet.href);
      }
    }
  }

  // 兜底补齐尚未挂载或处于加载中的外链样式表
  if (typeof sourceDoc.querySelectorAll === 'function') {
    sourceDoc.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
      if (!link.href || inlinedHrefs.has(link.href)) return;
      const clone = targetDoc.createElement('link');
      clone.rel = 'stylesheet';
      clone.href = link.href;
      targetDoc.head.appendChild(clone);
      linked += 1;
      inlinedHrefs.add(link.href);
    });
  }

  return { inlined, linked };
}

export function initFloating(ctx) {
  const { state, dom, save, renderAll, renderGroups, renderDetail, focusItem, selectItem, setHint, announce } = ctx;
  const toggleBtn = dom.pipToggleBtn;
  const labelEl = toggleBtn ? toggleBtn.querySelector('[data-pip-label]') : null;

  let pipWin = null;
  let rootEl = null;
  let isFallback = false;
  let opening = false;
  let scope = 'all'; // 'all' | 'current'
  let showDone = false;
  let lastRenderedDay = '';
  let dayCheckTimer = null;

  function isOpen() {
    return Boolean(pipWin && !pipWin.closed);
  }

  function syncButton() {
    if (!toggleBtn) return;
    const open = isOpen();
    toggleBtn.setAttribute('aria-pressed', open ? 'true' : 'false');
    toggleBtn.classList.toggle('topbar__btn--active', open);
    if (labelEl) labelEl.textContent = open ? '悬浮中' : '悬浮窗';
    toggleBtn.setAttribute('title', open ? '关闭今明待办悬浮窗' : '打开今明待办置顶悬浮窗');
  }

  function syncTheme() {
    if (!isOpen()) return;
    const theme = document.documentElement.getAttribute('data-theme');
    if (theme === 'kraft' || theme === 'ink') {
      pipWin.document.documentElement.setAttribute('data-theme', theme);
    } else {
      pipWin.document.documentElement.removeAttribute('data-theme');
    }
  }

  function injectStyles(win) {
    const doc = win.document;
    doc.title = '今明待办 · 话里有事';
    doc.documentElement.lang = 'zh-CN';
    doc.documentElement.className = 'pip-html';

    // 首帧立刻同步主题属性与底色，避免窗口弹出瞬间闪纯白
    const theme = document.documentElement.getAttribute('data-theme');
    if (theme === 'kraft' || theme === 'ink') {
      doc.documentElement.setAttribute('data-theme', theme);
    } else {
      doc.documentElement.removeAttribute('data-theme');
    }

    copyStylesToDocument(doc, document);
  }

  function itemRowHTML(item, isOverdue) {
    const cls = 'pip-item'
      + (item.done ? ' pip-item--done' : '')
      + (item.cancelled ? ' pip-item--cancelled' : '')
      + (isOverdue ? ' pip-item--overdue' : '')
      + (isItemActive(item) && item.state === 'confirm' ? ' pip-item--confirm' : '');

    const metaParts = [];
    const effDeadline = formatEffectiveDeadline(item);
    if (item.cancelled) {
      metaParts.push('<span class="pip-chip pip-chip--overdue">已取消</span>');
    } else if (isOverdue) {
      metaParts.push('<span class="pip-chip pip-chip--overdue">逾期 ' + escapeHTML(fmtDayCN(item.dueDate)) + '</span>');
    } else if (effDeadline.text) {
      const titleAttr = effDeadline.title ? ' title="' + escapeHTML(effDeadline.title) + '"' : '';
      metaParts.push('<span class="pip-chip pip-chip--deadline"' + titleAttr + '>' + escapeHTML(effDeadline.text) + '</span>');
    }
    if (item.state === 'confirm' && isItemActive(item)) {
      metaParts.push('<span class="pip-chip pip-chip--confirm">待确认</span>');
    }
    if (item.relevant) {
      metaParts.push('<span class="pip-chip pip-chip--me">与你相关</span>');
    }
    if (scope === 'all' && state.groups.length > 1) {
      const grp = getGroupById(state, item.groupId || 'default');
      if (grp) metaParts.push('<span class="pip-chip pip-chip--group">' + escapeHTML(grp.name) + '</span>');
    }

    return ''
      + '<li class="' + cls + '" data-id="' + escapeHTML(item.id) + '">'
      +   '<input type="checkbox" class="pip-check"' + (item.done ? ' checked' : '') + ' aria-label="' + (item.cancelled ? '恢复已取消待办' : '标记完成') + '">'
      +   '<button type="button" class="pip-item__body" title="在主窗口查看详情">'
      +     '<span class="pip-item__text">' + escapeHTML(displayText(item)) + '</span>'
      +     (metaParts.length ? '<span class="pip-item__meta">' + metaParts.join('') + '</span>' : '')
      +   '</button>'
      + '</li>';
  }

  function sectionHTML(title, badge, items, kind) {
    if (!items.length) return '';
    return ''
      + '<section class="pip-group pip-group--' + kind + '">'
      +   '<header class="pip-group__head">'
      +     '<span class="pip-group__title">' + escapeHTML(title) + '</span>'
      +     '<span class="pip-group__count mono">' + escapeHTML(badge) + '</span>'
      +   '</header>'
      +   '<ul class="pip-list">'
      +     items.map((it) => itemRowHTML(it, kind === 'overdue')).join('')
      +   '</ul>'
      + '</section>';
  }

  function render() {
    if (!isOpen() || !rootEl) return;

    const effectiveGroupId = scope === 'current' ? state.activeGroupId : 'all';
    const currentGroup = state.activeGroupId !== 'all' ? getGroupById(state, state.activeGroupId) : null;
    const data = selectUpcomingItems(state.items, {
      groupId: effectiveGroupId,
      showDone
    });
    lastRenderedDay = data.today;

    const scopeLabel = scope === 'all'
      ? '全部群'
      : (currentGroup ? currentGroup.name : '当前群');
    const canToggleScope = state.groups.length > 1 && state.activeGroupId !== 'all';

    const fallbackBanner = isFallback
      ? '<p class="pip-notice">当前浏览器不支持置顶画中画，已以独立小窗打开。</p>'
      : '';

    const sections = [
      sectionHTML('已逾期', data.overdue.length + ' 项', data.overdue, 'overdue'),
      sectionHTML('今天 · ' + fmtDayCN(data.today), data.todayItems.length + ' 项', data.todayItems, 'today'),
      sectionHTML('明天 · ' + fmtDayCN(data.tomorrow), data.tomorrowItems.length + ' 项', data.tomorrowItems, 'tomorrow')
    ].join('');

    const bodyHTML = sections || (
      '<div class="pip-empty">'
      + '<p class="pip-empty__title">今明两日暂无待办</p>'
      + '<p class="pip-empty__sub">去主窗口粘贴群聊消息，或为未排期条目设好日期后会实时同步到这里。</p>'
      + '</div>'
    );

    const prevScroll = rootEl.querySelector('.pip-content')?.scrollTop || 0;
    rootEl.innerHTML = ''
      + '<header class="pip-head">'
      +   '<div class="pip-head__main">'
      +     '<h1 class="pip-title">今明待办<span class="pip-title__star" aria-hidden="true">*</span></h1>'
      +     '<span class="pip-date mono">' + escapeHTML(fmtTodayHeader(data.today)) + '</span>'
      +   '</div>'
      +   '<div class="pip-head__tools">'
      +     '<span class="pip-badge mono">待做 ' + data.totalOpen + '</span>'
      +     (canToggleScope
        ? '<button type="button" class="pip-pill" data-pip-action="scope" aria-pressed="' + (scope === 'current' ? 'true' : 'false') + '" title="切换全部群 / 当前群">' + escapeHTML(scopeLabel) + '</button>'
        : '')
      +     '<button type="button" class="pip-pill" data-pip-action="done" aria-pressed="' + (showDone ? 'true' : 'false') + '" title="显示或隐藏今明已完成待办">' + (showDone ? '含已完成' : '仅未完成') + '</button>'
      +     '<button type="button" class="pip-pill pip-pill--ghost" data-pip-action="focus" title="回到主窗口">主窗口</button>'
      +   '</div>'
      + '</header>'
      + fallbackBanner
      + '<main class="pip-content">' + bodyHTML + '</main>';
    const nextContent = rootEl.querySelector('.pip-content');
    if (nextContent && prevScroll > 0) nextContent.scrollTop = prevScroll;
  }

  function handleRootClick(e) {
    const actionBtn = e.target.closest('[data-pip-action]');
    if (actionBtn) {
      const act = actionBtn.dataset.pipAction;
      if (act === 'scope') {
        scope = scope === 'all' ? 'current' : 'all';
        render();
      } else if (act === 'done') {
        showDone = !showDone;
        render();
      } else if (act === 'focus') {
        window.focus();
      }
      return;
    }

    const row = e.target.closest('.pip-item');
    if (!row) return;
    const id = row.dataset.id;
    const item = state.items.find((x) => x.id === id);
    if (!item) return;

    if (e.target.closest('.pip-check')) {
      applyFloatingItemAction('toggle', item, {
        state, save, renderAll, renderGroups, renderDetail, announce
      });
      return;
    }

    if (e.target.closest('.pip-item__body')) {
      applyFloatingItemAction('focus', item, {
        state, focusItem, selectItem
      });
      window.focus();
    }
  }

  function stopDayWatcher() {
    if (dayCheckTimer) {
      window.clearInterval(dayCheckTimer);
      dayCheckTimer = null;
    }
  }

  function startDayWatcher() {
    stopDayWatcher();
    dayCheckTimer = window.setInterval(() => {
      if (!isOpen()) {
        stopDayWatcher();
        return;
      }
      const curDay = dayKey(new Date());
      if (curDay !== lastRenderedDay) {
        render();
      }
    }, 60 * 1000);
  }

  function closeWindow() {
    stopDayWatcher();
    if (pipWin && !pipWin.closed) {
      try { pipWin.close(); } catch { /* 忽略关闭异常 */ }
    }
    pipWin = null;
    rootEl = null;
    isFallback = false;
    syncButton();
  }

  async function openWindow() {
    if (opening) return;
    if (isOpen()) {
      closeWindow();
      return;
    }

    opening = true;
    try {
      let win = null;
      let fallback = false;

      const hasDocPiP = 'documentPictureInPicture' in window
        && window.documentPictureInPicture
        && typeof window.documentPictureInPicture.requestWindow === 'function';

      if (hasDocPiP) {
        try {
          win = await window.documentPictureInPicture.requestWindow({
            width: 368,
            height: 460
          });
        } catch {
          // 策略受限或用户环境不支持时自动降级独立小窗
          win = null;
        }
      }

      if (!win) {
        fallback = true;
        win = window.open('', 'group-chat-todo-floating', 'popup,width=368,height=460');
        if (!win) {
          if (setHint) setHint('浏览器拦截了悬浮小窗，请允许本页弹出窗口后重试。', 'warn');
          syncButton();
          return;
        }
      }

      pipWin = win;
      isFallback = fallback;

      // 清理旧文档内容（复用命名 popup 窗口时避免残留）
      win.document.head.innerHTML = '';
      win.document.body.innerHTML = '';
      win.document.body.className = 'pip-body';

      injectStyles(win);
      syncTheme();

      rootEl = win.document.createElement('div');
      rootEl.id = 'pip-root';
      rootEl.className = 'pip-app';
      win.document.body.appendChild(rootEl);

      rootEl.addEventListener('click', handleRootClick);
      win.addEventListener('pagehide', () => {
        if (pipWin === win) {
          stopDayWatcher();
          pipWin = null;
          rootEl = null;
          isFallback = false;
          syncButton();
        }
      });

      syncButton();
      render();
      startDayWatcher();
      if (announce) announce('已打开今明待办悬浮窗');
    } finally {
      opening = false;
    }
  }

  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => { openWindow(); });
  }

  document.addEventListener('themechange', syncTheme);
  window.addEventListener('pagehide', closeWindow);
  syncButton();

  return {
    open: openWindow,
    close: closeWindow,
    render,
    isOpen
  };
}
