// 右侧「解析」详情面板：字段级证据拆解、状态变更时间线、原文高亮、手动排期、转正与恢复
import { fmtDayCN, isValidDateKey, keyToDate, todayKey } from '../rules/dates.js';
import { displayText, escapeHTML, extractConditions } from '../rules/extractor.js';
import {
  analyzeItemEvidence,
  applyDueDateChange,
  applyPromote,
  applyRestore,
  applyTitleEdit,
  buildTimelineEntries,
  deriveScheduleStatus,
  formatEffectiveDeadline,
  getItemStatusLabel
} from '../rules/lifecycle.js';
import { getGroupById } from '../store/state.js';

export const TYPE_LABEL = { task: '任务', reminder: '提醒', request: '请求', note: '说明' };

function fmtTimelineAt(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '时间未知';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

export function chipHTML(label, cls, title = '') {
  const attr = title ? ' title="' + escapeHTML(title) + '"' : '';
  return '<span class="chip ' + cls + '"' + attr + '>' + escapeHTML(label) + '</span>';
}

export function highlightedSource(item) {
  const src = String(item.text || '');
  const terms = (item.highlights || []).filter((h) => typeof h === 'string' && h.trim());
  if (!terms.length) return escapeHTML(src);
  // 计算不重叠高亮区间后再统一拼接，避免 String.replace 的 $&/$' 展开与嵌套 <mark>
  const ranges = [];
  for (const term of terms) {
    const idx = src.indexOf(term);
    if (idx < 0) continue;
    const end = idx + term.length;
    if (ranges.some((r) => idx < r.end && end > r.start)) continue;
    ranges.push({ start: idx, end });
  }
  if (!ranges.length) return escapeHTML(src);
  ranges.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) out += escapeHTML(src.slice(cursor, r.start));
    out += '<mark>' + escapeHTML(src.slice(r.start, r.end)) + '</mark>';
    cursor = r.end;
  }
  if (cursor < src.length) out += escapeHTML(src.slice(cursor));
  return out;
}

export function markSegment(text, seg) {
  const html = escapeHTML(text);
  const esc = escapeHTML(seg);
  if (!esc) return html;
  const i = html.indexOf(esc);
  if (i < 0) return html;
  return html.slice(0, i) + '<mark>' + esc + '</mark>' + html.slice(i + esc.length);
}

export function dateNote(item) {
  const overdueTag = item && !item.done && !item.cancelled && item.dueDate && item.dueDate < todayKey() ? '（已过期）' : '';
  if (item.dueDateSource === 'manual') {
    if (item.dueDate) {
      return (item.manual ? '手动添加，排在 ' : '已手动排期到 ') + fmtDayCN(item.dueDate) + overdueTag
        + (item.manual ? '，可随时改。' : '，原文截止说法不变。');
    }
    return item.manual ? '手动添加的条目，还没排期。' : '已清除日历排期，原文截止说法不变。';
  }
  if (item.dueDate) {
    const from = item.deadline ? '「' + item.deadline + '」' : '原文';
    if (item.dueDateInferred && item.messageTimeLabel) {
      return '按群聊时间「' + item.messageTimeLabel + '」从' + from + '推算为 ' + fmtDayCN(item.dueDate) + overdueTag + '，可手动改。';
    }
    return item.dueDateInferred
      ? '按导入时间从' + from + '推算为 ' + fmtDayCN(item.dueDate) + overdueTag + '，可手动改。'
      : '按原文' + from + '识别为 ' + fmtDayCN(item.dueDate) + overdueTag + '，可手动改。';
  }
  if (item.deadline) {
    return '原文「' + item.deadline + '」没能识别成具体日期，可手动排期。';
  }
  return '原文没有截止时间，可手动排期。';
}

export function initDetail(ctx) {
  const { state, dom, save, renderAll, renderGroups, renderList, renderCalendar, announce } = ctx;
  let rawTimer = null;

  function exitTitleEdit() {
    if (dom.detailEditRowEl) dom.detailEditRowEl.hidden = true;
    if (dom.detailTextEl) dom.detailTextEl.hidden = false;
    if (dom.detailEditBtn) dom.detailEditBtn.hidden = false;
  }

  function startTitleEdit() {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item || !dom.detailEditRowEl || !dom.detailEditInputEl) return;
    dom.detailEditInputEl.value = item.text || '';
    dom.detailTextEl.hidden = true;
    if (dom.detailEditBtn) dom.detailEditBtn.hidden = true;
    dom.detailEditRowEl.hidden = false;
    dom.detailEditInputEl.focus();
    dom.detailEditInputEl.select();
  }

  function saveTitleEdit() {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item || !dom.detailEditInputEl) {
      exitTitleEdit();
      return;
    }
    const nextText = dom.detailEditInputEl.value.trim().slice(0, 200);
    if (!nextText) {
      announce('待办标题不能为空');
      dom.detailEditInputEl.focus();
      return;
    }
    if (nextText !== item.text) {
      const res = applyTitleEdit(item, nextText, { source: 'user' });
      if (res.changed) {
        save();
        renderGroups?.();
        renderAll();
        announce('已更新待办标题');
      }
    }
    exitTitleEdit();
    renderDetail(item);
  }

  function closeRaw(instant) {
    window.clearTimeout(rawTimer);
    dom.detailRawEl.classList.remove('raw--on');
    dom.detailRawBtn.classList.remove('is-on');
    dom.detailRawBtn.setAttribute('aria-expanded', 'false');
    if (instant) { dom.detailRawEl.hidden = true; return; }
    rawTimer = window.setTimeout(() => {
      if (!dom.detailRawEl.classList.contains('raw--on')) dom.detailRawEl.hidden = true;
    }, 200);
  }

  function renderDetail(item) {
    exitTitleEdit();
    const typeKey = item.type || 'task';
    const stateLabel = getItemStatusLabel(item);
    const stateChipCls = item.cancelled
      ? 'chip--cancelled'
      : ('chip--state' + (item.done ? ' chip--state-done' : ''));
    const sched = deriveScheduleStatus(item, state.items);

    dom.detailTextEl.textContent = displayText(item);

    const meta = [
      chipHTML(TYPE_LABEL[typeKey], 'chip--type chip--type-' + typeKey),
      chipHTML(stateLabel, stateChipCls)
    ];
    if (sched.code === 'conflict') {
      meta.push(chipHTML(sched.label, 'chip--sched chip--sched-conflict'));
    } else if (sched.code === 'staggered') {
      meta.push(chipHTML(sched.label, 'chip--sched chip--sched-staggered'));
    } else if (sched.code === 'unscheduled') {
      meta.push(chipHTML('未排期', 'chip--sched chip--sched-unscheduled'));
    }
    const effDeadline = formatEffectiveDeadline(item);
    if (effDeadline.text) {
      const prefix = effDeadline.isManual ? '排期 ' : '截止 ';
      meta.push(chipHTML(prefix + effDeadline.text, 'chip--deadline', effDeadline.title));
    }
    if (effDeadline.overdue) {
      meta.push(chipHTML('已过期', 'chip--overdue', effDeadline.title));
    }
    if (item.relevant) meta.push(chipHTML('与你相关', 'chip--me'));
    if (item.origin === 'ai-vision') meta.push(chipHTML('AI 识图', 'chip--ai chip--vision'));
    else if (item.origin === 'ingest') meta.push(chipHTML('Webhook 推送', 'chip--ingest'));
    else if (item.origin === 'mcp') meta.push(chipHTML('MCP 写入', 'chip--ingest'));
    else if (item.aiExtracted) meta.push(chipHTML('AI 提取', 'chip--ai'));
    if (state.groups.length > 1) {
      const grp = getGroupById(state, item.groupId || 'default');
      if (grp) meta.push(chipHTML(grp.name, 'chip--group'));
    }
    if (item.source) meta.push('<span class="source">' + escapeHTML(item.source) + '</span>');
    dom.detailMetaEl.innerHTML = meta.join('');

    if (dom.detailRestoreBlockEl) {
      dom.detailRestoreBlockEl.hidden = !item.cancelled;
    }

    dom.detailDateEl.value = item.dueDate || '';
    dom.detailDateClearBtn.disabled = !item.dueDate;
    dom.detailDateNoteEl.textContent = dateNote(item);

    dom.detailPromoteBlockEl.hidden = !(item.state === 'confirm' && !item.done && !item.cancelled);

    // 字段级确定性证据拆解（含证据不足降级标注）
    if (dom.detailEvidenceGridEl) {
      const ev = analyzeItemEvidence(item);
      const cells = [
        {
          label: '发言人',
          value: ev.speaker.value,
          note: ev.speaker.note,
          warn: ev.speaker.missing
        },
        {
          label: '截止依据',
          value: ev.deadline.value,
          note: ev.deadline.note,
          warn: ev.deadline.missing
        },
        {
          label: '动作 / 判定',
          value: ev.basis.value,
          note: ev.basis.note,
          warn: ev.basis.uncertain
        },
        {
          label: '校验状态',
          value: ev.verification.label,
          note: item.line ? ('定位原文第 ' + item.line + ' 行') : (item.manual ? '非群聊提取来源' : '已关联上下文'),
          warn: ev.verification.code === 'partial' || ev.verification.code === 'none'
        }
      ];
      dom.detailEvidenceGridEl.innerHTML = cells.map((c) => (
        '<div class="evidence-cell' + (c.warn ? ' evidence-cell--warn' : '') + '">' +
          '<dt class="evidence-cell__k">' + escapeHTML(c.label) + '</dt>' +
          '<dd class="evidence-cell__v">' + escapeHTML(c.value) + '</dd>' +
          '<dd class="evidence-cell__n">' + escapeHTML(c.note) + '</dd>' +
        '</div>'
      )).join('');
      if (dom.detailEvidenceGapsEl) {
        dom.detailEvidenceGapsEl.hidden = !ev.gaps.length;
        dom.detailEvidenceGapsEl.innerHTML = ev.gaps.map((g) => (
          '<li>' + escapeHTML(g) + '</li>'
        )).join('');
      }
    }

    const reasons = (item.reasons && item.reasons.length) ? item.reasons : ['未命中特定规则，按时间或相关性保留'];
    dom.detailReasonsEl.innerHTML = reasons.map((r) => '<li>' + escapeHTML(r) + '</li>').join('');

    if (dom.detailReasoningBlockEl && dom.detailReasoningEl) {
      const reasoningText = typeof item.reasoning === 'string' ? item.reasoning.trim() : '';
      dom.detailReasoningBlockEl.hidden = !reasoningText;
      dom.detailReasoningEl.textContent = reasoningText;
    }

    const conds = item.conditions || extractConditions(item.text);
    dom.detailCondBlockEl.hidden = !conds || !conds.length;
    dom.detailCondsEl.innerHTML = (conds || []).map((c) =>
      '<li><span class="cond__when">' + escapeHTML(c.when) + '</span>'
      + '<span class="cond__arrow" aria-hidden="true">→</span>'
      + '<span class="cond__then">' + escapeHTML(c.then) + '</span></li>'
    ).join('');

    dom.detailSourceEl.innerHTML = item.aiExtracted && item.evidence
      ? '<mark>' + escapeHTML(item.evidence) + '</mark>'
      : (item.evidence ? highlightedSource({ ...item, text: item.evidence }) : highlightedSource(item));

    const normRaw = (s) => String(s || '').replace(/^[\s，,。.、；;：:]+|[\s，,。.、；;：:]+$/g, '');
    const hasRaw = !!item.raw && normRaw(item.raw) !== normRaw(item.text);
    const hasLine = typeof item.line === 'number' && Number.isFinite(item.line) && item.line > 0;
    closeRaw(true);
    dom.detailRawBtn.hidden = !hasRaw;
    if (hasRaw) {
      dom.detailRawBtn.textContent = hasLine ? ('打开原文 · 第 ' + item.line + ' 行') : '打开原文';
      dom.detailRawLabelEl.textContent = hasLine ? ('粘贴的第 ' + item.line + ' 行') : '原始记录';
      dom.detailRawTextEl.innerHTML = markSegment(item.raw, item.evidence || item.text);
    } else {
      dom.detailRawLabelEl.textContent = '';
      dom.detailRawTextEl.textContent = '';
    }

    // 状态变更时间线（含老数据只读兼容展示）
    if (dom.detailTimelineBlockEl && dom.detailTimelineEl) {
      const tl = buildTimelineEntries(item);
      dom.detailTimelineBlockEl.hidden = !tl.entries.length;
      if (dom.detailTimelineNoteEl) {
        dom.detailTimelineNoteEl.hidden = !tl.legacy;
        dom.detailTimelineNoteEl.textContent = tl.legacy ? '兼容视图' : '';
      }
      dom.detailTimelineEl.innerHTML = tl.entries.map((e) => {
        const diffHtml = e.diff
          ? '<span class="timeline__diff">' + escapeHTML(e.diff) + '</span>'
          : '';
        const evHtml = e.evidence
          ? '<p class="timeline__ev">原文「' + escapeHTML(e.evidence) + '」</p>'
          : '';
        return (
          '<li class="timeline__item timeline__item--' + escapeHTML(e.action) + '">' +
            '<span class="timeline__dot" aria-hidden="true"></span>' +
            '<div class="timeline__body">' +
              '<div class="timeline__head">' +
                '<span class="timeline__badge timeline__badge--' + escapeHTML(e.action) + '">' + escapeHTML(e.actionLabel) + '</span>' +
                '<span class="timeline__source">' + escapeHTML(e.sourceLabel) + '</span>' +
                '<time class="timeline__time">' + escapeHTML(fmtTimelineAt(e.at)) + '</time>' +
              '</div>' +
              '<p class="timeline__detail">' + escapeHTML(e.detail) + diffHtml + '</p>' +
              evHtml +
            '</div>' +
          '</li>'
        );
      }).join('');
    }
  }

  function toggleRaw() {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item || !item.raw) return;
    const hasLine = typeof item.line === 'number' && Number.isFinite(item.line) && item.line > 0;
    if (dom.detailRawEl.classList.contains('raw--on')) {
      closeRaw(false);
      dom.detailRawBtn.textContent = hasLine ? ('打开原文 · 第 ' + item.line + ' 行') : '打开原文';
      return;
    }
    dom.detailRawBtn.textContent = '收起原文';
    dom.detailRawBtn.classList.add('is-on');
    dom.detailRawBtn.setAttribute('aria-expanded', 'true');
    dom.detailRawEl.hidden = false;
    requestAnimationFrame(() => { dom.detailRawEl.classList.add('raw--on'); });
  }

  function revealSide() {
    if (!window.matchMedia('(max-width: 900px)').matches) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    dom.sideEl.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }

  function selectItem(id) {
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    state.selectedId = id;
    renderDetail(item);
    dom.consoleEl.hidden = true;
    dom.detailEl.hidden = false;
    renderList();
    if (state.view === 'calendar') renderCalendar();
    revealSide();
  }

  function closeDetail() {
    exitTitleEdit();
    state.selectedId = null;
    dom.detailEl.hidden = true;
    dom.consoleEl.hidden = false;
    renderList();
    if (state.view === 'calendar') renderCalendar();
  }

  function resetSelection() {
    exitTitleEdit();
    state.selectedId = null;
    dom.detailEl.hidden = true;
    dom.consoleEl.hidden = false;
  }

  function setItemDueDate(item, key) {
    const cleanKey = key ? String(key).trim() : null;
    if (cleanKey && !isValidDateKey(cleanKey)) return;
    const res = applyDueDateChange(item, cleanKey, { source: 'user' });
    if (!res.changed) return;
    if (cleanKey && state.view === 'calendar') {
      const d = keyToDate(cleanKey);
      if (d) {
        state.calYear = d.getFullYear();
        state.calMonth = d.getMonth();
        state.calSelected = cleanKey;
      }
    }
    save();
    renderAll();
    announce(cleanKey ? '已排期到 ' + fmtDayCN(cleanKey) : '已清除日历排期');
  }

  function promoteToTodo() {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item) return;
    const res = applyPromote(item, { source: 'user', reasonNote: '由你手动确认为待办' });
    if (!res.changed) return;
    save();
    renderAll();
    renderDetail(item);
    announce('已确认为待办');
  }

  function restoreFromCancel() {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item || !item.cancelled) return;
    const res = applyRestore(item, { source: 'user' });
    if (!res.changed) return;
    save();
    renderGroups?.();
    renderAll();
    renderDetail(item);
    announce('已从取消态恢复为待办');
  }

  dom.detailCloseBtn.addEventListener('click', closeDetail);
  dom.detailRawBtn.addEventListener('click', toggleRaw);
  if (dom.detailDateEl) {
    dom.detailDateEl.addEventListener('change', () => {
      const item = state.items.find((i) => i.id === state.selectedId);
      if (item) setItemDueDate(item, dom.detailDateEl.value || null);
    });
  }
  if (dom.detailDateClearBtn) {
    dom.detailDateClearBtn.addEventListener('click', () => {
      const item = state.items.find((i) => i.id === state.selectedId);
      if (item) setItemDueDate(item, null);
    });
  }
  if (dom.detailPromoteBtn) dom.detailPromoteBtn.addEventListener('click', promoteToTodo);
  if (dom.detailRestoreBtn) dom.detailRestoreBtn.addEventListener('click', restoreFromCancel);
  if (dom.detailEditBtn) dom.detailEditBtn.addEventListener('click', startTitleEdit);
  if (dom.detailEditSaveBtn) dom.detailEditSaveBtn.addEventListener('click', saveTitleEdit);
  if (dom.detailEditCancelBtn) {
    dom.detailEditCancelBtn.addEventListener('click', () => {
      exitTitleEdit();
      dom.detailEditBtn?.focus();
    });
  }
  if (dom.detailEditInputEl) {
    dom.detailEditInputEl.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        saveTitleEdit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        exitTitleEdit();
        dom.detailEditBtn?.focus();
      }
    });
  }

  return { renderDetail, selectItem, closeDetail, resetSelection };
}
