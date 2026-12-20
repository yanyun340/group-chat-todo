// 话里有事 v2 前端入口：模块化装配与生命周期启动
import { SAMPLE_CHAT } from './rules/constants.js';
import { buildMultiGroupDemoPack, DEMO_GROUP_IDS } from './rules/demo-pack.js';
import { ensureDueDates, isValidDateKey, keyToDate } from './rules/dates.js';
import { extractAll, normalize } from './rules/extractor.js';
import { detectChatChanges, filterRedundantExtractedItems, findDuplicateTodo } from './rules/changes.js';
import {
  applyDueDateChange,
  applyPromote,
  applyReschedule,
  applyToggleDone,
  ensureCreatedHistory
} from './rules/lifecycle.js';
import { freshItemId } from './rules/normalizer.js';
import {
  createAppState,
  createPersistence,
  getTargetGroupId,
  getWorkspaceHeaders,
  scopedItems,
  initBackup
} from './store/state.js';
import { initAI } from './ai/client.js';
import { initDetail } from './ui/detail.js';
import { initList } from './ui/list.js';
import { initCalendar } from './ui/calendar.js';
import { initGroups } from './ui/groups.js';
import { initPipeline } from './ui/pipeline.js';
import { initChanges } from './ui/changes.js';
import { initIngest } from './ui/ingest.js';
import { initEval } from './ui/eval.js';
import { initAssistant } from './ui/assistant.js';
import { initFloating } from './ui/floating.js';
import { initTheme, initIntro, reserveScrollbarGutter } from './ui/theme.js';

const dom = {
  chatEl: document.getElementById('chat'),
  extractBtn: document.getElementById('extract'),
  sampleBtn: document.getElementById('sample'),
  quickstartBtn: document.getElementById('quickstart'),
  quickstartDemoBtn: document.getElementById('quickstart-demo'),
  demoPackBtn: document.getElementById('demo-pack-btn'),
  clearBtn: document.getElementById('clear'),
  hintEl: document.getElementById('hint'),
  resultEl: document.getElementById('result'),
  summaryEl: document.getElementById('summary'),
  listEl: document.getElementById('list'),
  placeholderEl: document.getElementById('placeholder'),
  statBtns: Array.from(document.querySelectorAll('[data-stat-action]')),
  statOpenEl: document.getElementById('stat-open'),
  statRelevantEl: document.getElementById('stat-relevant'),
  statConfirmEl: document.getElementById('stat-confirm'),
  statDoneEl: document.getElementById('stat-done'),
  listSearchEl: document.getElementById('list-search'),
  listSearchKbdEl: document.getElementById('list-search-kbd'),
  listSearchClearBtn: document.getElementById('list-search-clear'),
  relevantPillBtn: document.getElementById('relevant-pill'),
  sideEl: document.getElementById('side'),
  consoleEl: document.getElementById('console'),
  consoleGroupTagEl: document.getElementById('console-group-tag'),
  detailEl: document.getElementById('detail'),
  detailTextEl: document.getElementById('detail-text'),
  detailEditBtn: document.getElementById('detail-edit-btn'),
  detailEditRowEl: document.getElementById('detail-edit-row'),
  detailEditInputEl: document.getElementById('detail-edit-input'),
  detailEditSaveBtn: document.getElementById('detail-edit-save'),
  detailEditCancelBtn: document.getElementById('detail-edit-cancel'),
  detailMetaEl: document.getElementById('detail-meta'),
  detailReasonsEl: document.getElementById('detail-reasons'),
  detailReasoningBlockEl: document.getElementById('detail-reasoning-block'),
  detailReasoningEl: document.getElementById('detail-reasoning'),
  detailSourceEl: document.getElementById('detail-source'),
  detailCloseBtn: document.getElementById('detail-close'),
  detailDateEl: document.getElementById('detail-date'),
  detailDateClearBtn: document.getElementById('detail-date-clear'),
  detailDateNoteEl: document.getElementById('detail-date-note'),
  detailPromoteBlockEl: document.getElementById('detail-promote-block'),
  detailPromoteBtn: document.getElementById('detail-promote'),
  detailRestoreBlockEl: document.getElementById('detail-restore-block'),
  detailRestoreBtn: document.getElementById('detail-restore'),
  detailEvidenceGridEl: document.getElementById('detail-evidence-grid'),
  detailEvidenceGapsEl: document.getElementById('detail-evidence-gaps'),
  detailTimelineBlockEl: document.getElementById('detail-timeline-block'),
  detailTimelineNoteEl: document.getElementById('detail-timeline-note'),
  detailTimelineEl: document.getElementById('detail-timeline'),
  detailCondBlockEl: document.getElementById('detail-cond-block'),
  detailCondsEl: document.getElementById('detail-conds'),
  detailRawBtn: document.getElementById('detail-raw-btn'),
  detailRawEl: document.getElementById('detail-raw'),
  detailRawLabelEl: document.getElementById('detail-raw-label'),
  detailRawTextEl: document.getElementById('detail-raw-text'),
  doneAllBtn: document.getElementById('done-all'),
  selectModeBtn: document.getElementById('select-mode'),
  batchbarEl: document.getElementById('batchbar'),
  batchCountEl: document.getElementById('batch-count'),
  batchAllBtn: document.getElementById('batch-all'),
  batchDoneBtn: document.getElementById('batch-done'),
  batchDeleteBtn: document.getElementById('batch-delete'),
  batchExitBtn: document.getElementById('batch-exit'),
  trashEl: document.getElementById('trash'),
  undoEl: document.getElementById('undo'),
  undoTextEl: document.getElementById('undo-text'),
  undoBtn: document.getElementById('undo-btn'),
  deleteDialogEl: document.getElementById('delete-dialog'),
  deleteTitleEl: document.getElementById('delete-dialog__title'),
  deletePreviewEl: document.getElementById('delete-dialog__preview'),
  deleteCancelBtn: document.getElementById('delete-cancel'),
  deleteConfirmBtn: document.getElementById('delete-confirm'),
  tabEls: Array.from(document.querySelectorAll('.tab')),
  listboxEl: document.getElementById('listbox'),
  calendarEl: document.getElementById('calendar'),
  viewToggleBtn: document.getElementById('view-toggle'),
  viewToggleIconEl: document.getElementById('view-toggle-icon'),
  viewToggleLabelEl: document.getElementById('view-toggle-label'),
  calLabelEl: document.getElementById('cal-label'),
  calMetaEl: document.getElementById('cal-meta'),
  calGridEl: document.getElementById('cal-grid'),
  calDayLabelEl: document.getElementById('cal-day-label'),
  calDayNumEl: document.getElementById('cal-day-num'),
  calDayMonthEl: document.getElementById('cal-day-month'),
  calDayWeekEl: document.getElementById('cal-day-week'),
  calDayCountEl: document.getElementById('cal-day-count'),
  calDayListEl: document.getElementById('cal-day-list'),
  calUnschCountEl: document.getElementById('cal-unscheduled-count'),
  calUnschHintEl: document.getElementById('cal-unscheduled-hint'),
  calUnschListEl: document.getElementById('cal-unscheduled-list'),
  calPrevBtn: document.getElementById('cal-prev'),
  calNextBtn: document.getElementById('cal-next'),
  calTodayBtn: document.getElementById('cal-today'),
  calShowDoneEl: document.getElementById('cal-show-done'),
  calAddBtn: document.getElementById('cal-add'),
  calExportIcsBtn: document.getElementById('cal-export-ics'),
  calConflictEl: document.getElementById('cal-conflict'),
  calNoticeEl: document.getElementById('cal-notice'),
  digestOpenBtn: document.getElementById('digest-open'),
  digestDialogEl: document.getElementById('digest-dialog'),
  digestScopeBtns: Array.from(document.querySelectorAll('[data-digest-scope]')),
  digestAllGroupsEl: document.getElementById('digest-all-groups'),
  digestStatsEl: document.getElementById('digest-stats'),
  digestPreviewEl: document.getElementById('digest-preview'),
  digestStatusEl: document.getElementById('digest-status'),
  digestExportIcsBtn: document.getElementById('digest-export-ics'),
  digestCloseBtn: document.getElementById('digest-close'),
  digestCopyBtn: document.getElementById('digest-copy'),
  addDialogEl: document.getElementById('add-dialog'),
  addTextEl: document.getElementById('add-text'),
  addDateEl: document.getElementById('add-date'),
  addStatusEl: document.getElementById('add-status'),
  addCancelBtn: document.getElementById('add-cancel'),
  addConfirmBtn: document.getElementById('add-confirm'),
  themeToggleBtn: document.getElementById('theme-toggle'),
  pipToggleBtn: document.getElementById('pip-toggle'),
  backupOpenBtn: document.getElementById('backup-open'),
  backupDialogEl: document.getElementById('backup-dialog'),
  backupCloseBtn: document.getElementById('backup-close'),
  backupExportBtn: document.getElementById('backup-export'),
  backupImportBtn: document.getElementById('backup-import'),
  backupFileEl: document.getElementById('backup-file'),
  backupSummaryEl: document.getElementById('backup-summary'),
  backupStatusEl: document.getElementById('backup-status'),
  backupCopyBtn: document.getElementById('backup-copy'),
  backupCopyFieldEl: document.getElementById('backup-copyfield'),
  backupCopyTextEl: document.getElementById('backup-copytext'),
  aiSettingsBtn: document.getElementById('ai-settings'),
  aiNoteEl: document.getElementById('ai-note'),
  aiDialogEl: document.getElementById('ai-dialog'),
  aiProviderEl: document.getElementById('ai-provider'),
  aiProviderHintEl: document.getElementById('ai-provider-hint'),
  aiBaseEl: document.getElementById('ai-base'),
  aiModelEl: document.getElementById('ai-model'),
  aiKeyEl: document.getElementById('ai-key'),
  aiDialogStatusEl: document.getElementById('ai-dialog-status'),
  aiTestBtn: document.getElementById('ai-test'),
  aiSaveBtn: document.getElementById('ai-save'),
  aiCancelBtn: document.getElementById('ai-cancel'),
  groupListEl: document.getElementById('group-list'),
  groupAddBtn: document.getElementById('group-add'),
  groupDialogEl: document.getElementById('group-dialog'),
  groupNameEl: document.getElementById('group-name'),
  groupTagEl: document.getElementById('group-tag'),
  groupStatusEl: document.getElementById('group-status'),
  groupCancelBtn: document.getElementById('group-cancel'),
  groupConfirmBtn: document.getElementById('group-confirm'),
  pipelineEl: document.getElementById('pipeline'),
  pipelineStatusEl: document.getElementById('pipeline-status'),
  pipelineCountEl: document.getElementById('pipeline-count'),
  pipelineModelEl: document.getElementById('pipeline-model'),
  pipelineQuotaEl: document.getElementById('pipeline-quota'),
  pipelineCloseBtn: document.getElementById('pipeline-close'),
  pipelineStepPrefilterEl: document.getElementById('pipeline-step-prefilter'),
  pipelineStepLlmEl: document.getElementById('pipeline-step-llm'),
  pipelineStepVerifyEl: document.getElementById('pipeline-step-verify'),
  pipelineThoughtEl: document.getElementById('pipeline-thought'),
  pipelineThoughtBodyEl: document.getElementById('pipeline-thought-body'),
  pipelineHallucinationEl: document.getElementById('pipeline-hallucination'),
  pipelineFallbackEl: document.getElementById('pipeline-fallback'),
  pipelineStreamEl: document.getElementById('pipeline-stream'),
  pipelineStreamSubEl: document.getElementById('pipeline-stream-sub'),
  pipelineStreamCloseBtn: document.getElementById('pipeline-stream-close'),
  pipelineStreamListEl: document.getElementById('pipeline-stream-list'),
  pipelineStreamMoreEl: document.getElementById('pipeline-stream-more'),
  changesEl: document.getElementById('changes'),
  changesListEl: document.getElementById('changes-list'),
  changesCountEl: document.getElementById('changes-count'),
  changesApplyAllBtn: document.getElementById('changes-apply-all'),
  changesCloseBtn: document.getElementById('changes-close'),
  ingestPreviewEl: document.getElementById('ingest-preview'),
  ingestThumbEl: document.getElementById('ingest-thumb'),
  ingestStripEl: document.getElementById('ingest-strip'),
  ingestMetaEl: document.getElementById('ingest-meta'),
  ingestRunBtn: document.getElementById('ingest-run'),
  ingestClearBtn: document.getElementById('ingest-clear'),
  ingestPickBtn: document.getElementById('ingest-pick'),
  ingestCaptureBtn: document.getElementById('ingest-capture'),
  ingestLiveEl: document.getElementById('ingest-live'),
  ingestLiveTextEl: document.getElementById('ingest-live-text'),
  ingestLiveReverseEl: document.getElementById('ingest-live-reverse'),
  ingestLiveSnapBtn: document.getElementById('ingest-live-snap'),
  ingestLiveStopBtn: document.getElementById('ingest-live-stop'),
  ingestLightboxEl: document.getElementById('ingest-lightbox'),
  lightboxImgEl: document.getElementById('lightbox-img'),
  lightboxMetaEl: document.getElementById('lightbox-meta'),
  lightboxPrevBtn: document.getElementById('lightbox-prev'),
  lightboxNextBtn: document.getElementById('lightbox-next'),
  lightboxRemoveBtn: document.getElementById('lightbox-remove'),
  lightboxCloseBtn: document.getElementById('lightbox-close'),
  ingestSampleBtn: document.getElementById('ingest-sample'),
  ingestFileEl: document.getElementById('ingest-file'),
  evalOpenBtn: document.getElementById('eval-open'),
  evalOpenAiBtn: document.getElementById('eval-open-ai'),
  evalDialogEl: document.getElementById('eval-dialog'),
  evalCloseBtn: document.getElementById('eval-close'),
  evalModeEl: document.getElementById('eval-mode'),
  evalRunBtn: document.getElementById('eval-run'),
  evalStatusEl: document.getElementById('eval-status'),
  evalBodyEl: document.getElementById('eval-body'),
  assistantOpenBtn: document.getElementById('assistant-open'),
  assistantDrawerEl: document.getElementById('assistant-drawer'),
  assistantCloseBtn: document.getElementById('assistant-close'),
  assistantClearBtn: document.getElementById('assistant-clear'),
  assistantQuickEl: document.getElementById('assistant-quick'),
  assistantLogEl: document.getElementById('assistant-log'),
  assistantFormEl: document.getElementById('assistant-form'),
  assistantInputEl: document.getElementById('assistant-input'),
  assistantSendBtn: document.getElementById('assistant-send'),
  assistantVoiceBtn: document.getElementById('assistant-voice'),
  assistantVoiceStatusEl: document.getElementById('assistant-voice-status')
};

const state = createAppState();
const persistence = createPersistence(state, dom.chatEl, {
  onExternalSync(added) {
    ctx.renderGroups();
    ctx.renderAll();
    setActiveTab();
    if (added > 0) {
      const msg = `已自动合并外部推送的 ${added} 条新待办。`;
      setHint(msg, 'ok');
      announce(msg);
    }
  }
});

function announce(msg) {
  const el = document.getElementById('list-status');
  if (el) el.textContent = msg;
}

function setHint(msg, kind) {
  dom.hintEl.textContent = msg || '';
  dom.hintEl.className = 'hint' + (kind ? ' hint--' + kind : '');
}

function setActiveTab() {
  dom.tabEls.forEach((t) => { t.classList.toggle('active', t.dataset.filter === state.filter); });
}

// 共享上下文（通过 impl 动态转发，避免子模块提前解构拿到占位函数）
const impl = {};
const ctx = {
  state,
  dom,
  save: persistence.save,
  markDeleted: persistence.markDeleted,
  unmarkDeleted: persistence.unmarkDeleted,
  announce,
  setHint,
  setActiveTab,
  renderAll: (...a) => impl.renderAll?.(...a),
  renderList: (...a) => impl.renderList?.(...a),
  renderSummary: (...a) => impl.renderSummary?.(...a),
  renderCalendar: (...a) => impl.renderCalendar?.(...a),
  renderGroups: (...a) => impl.renderGroups?.(...a),
  renderDetail: (...a) => impl.renderDetail?.(...a),
  renderFloating: (...a) => impl.renderFloating?.(...a),
  focusItem: (...a) => impl.focusItem?.(...a),
  selectItem: (...a) => impl.selectItem?.(...a),
  closeDetail: (...a) => impl.closeDetail?.(...a),
  resetSelection: (...a) => impl.resetSelection?.(...a),
  exitSelectMode: (...a) => impl.exitSelectMode?.(...a),
  hideUndo: (...a) => impl.hideUndo?.(...a),
  setView: (...a) => impl.setView?.(...a),
  applyExtractResult: (...a) => impl.applyExtractResult?.(...a),
  appendStreamItem: (...a) => impl.appendStreamItem?.(...a),
  doExtract: (...a) => impl.doExtract?.(...a),
  openAssistantWithPrompt: (...a) => impl.openAssistantWithPrompt?.(...a),
  pipeline: null,
  changes: null
};

const detailCtrl = initDetail(ctx);
impl.renderDetail = detailCtrl.renderDetail;
impl.selectItem = detailCtrl.selectItem;
impl.closeDetail = detailCtrl.closeDetail;
impl.resetSelection = detailCtrl.resetSelection;

const listCtrl = initList(ctx);
impl.renderList = listCtrl.renderList;
impl.renderSummary = listCtrl.renderSummary;
impl.exitSelectMode = listCtrl.exitSelectMode;
impl.hideUndo = listCtrl.hideUndo;

const calCtrl = initCalendar(ctx);
impl.renderCalendar = calCtrl.renderCalendar;
impl.setView = calCtrl.setView;

const groupCtrl = initGroups(ctx);
impl.renderGroups = groupCtrl.renderGroups;

const pipelineCtrl = initPipeline(ctx);
ctx.pipeline = pipelineCtrl;

const changesCtrl = initChanges(ctx);
ctx.changes = changesCtrl;

const floatingCtrl = initFloating(ctx);
impl.renderFloating = floatingCtrl.render;

impl.focusItem = function focusItem(id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  if (state.selectMode) ctx.exitSelectMode();
  // 若目标待办位于其他群，走 switchGroup 完成原群聊文本保存与目标群回填，避免串写 rawChat
  const itemGroupId = item.groupId || 'default';
  if (state.activeGroupId !== 'all' && state.activeGroupId !== itemGroupId) {
    groupCtrl.switchGroup(itemGroupId);
  }
  // 跨群精准定位时临时清空仅看与你相关/搜索过滤，确保目标行必定可见
  state.onlyRelevant = false;
  state.searchQuery = '';
  const targetFilter = item.done ? 'done' : (item.state === 'confirm' ? 'confirm' : 'todo');
  if (state.filter !== targetFilter) {
    state.filter = targetFilter;
    setActiveTab();
  }
  if (state.view === 'calendar') {
    if (item.done && !state.calShowDone) {
      state.calShowDone = true;
      if (dom.calShowDoneEl) dom.calShowDoneEl.checked = true;
    }
    const dueDate = item.dueDate && isValidDateKey(item.dueDate) ? item.dueDate : '';
    if (dueDate) {
      const d = keyToDate(dueDate);
      if (d) {
        state.calYear = d.getFullYear();
        state.calMonth = d.getMonth();
        state.calSelected = dueDate;
      }
    }
    ctx.renderSummary();
    ctx.selectItem(id);
    // 仅桌面宽屏滚动定位到日历条目；移动端（≤900px）交由 selectItem -> revealSide() 滚向解析区
    if (window.innerWidth > 900) {
      const escapedId = CSS.escape(String(id));
      const calRow = (dueDate
        ? dom.calDayListEl?.querySelector(`.cal-item[data-id="${escapedId}"]`)
        : dom.calUnschListEl?.querySelector(`.cal-item[data-id="${escapedId}"]`))
        || (dueDate ? dom.calGridEl?.querySelector(`.cal__day[data-date="${CSS.escape(dueDate)}"]`) : null)
        || dom.calendarEl;
      const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      calRow?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    }
    return;
  }
  ctx.renderSummary();
  ctx.selectItem(id);
  if (window.innerWidth > 900) {
    const row = dom.listEl?.querySelector(`.item[data-id="${CSS.escape(String(id))}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }
};

impl.renderAll = function renderAll() {
  const scoped = scopedItems(state);
  const empty = scoped.length === 0;
  dom.placeholderEl.hidden = !empty;
  dom.resultEl.hidden = empty;
  ctx.renderSummary();
  ctx.renderList();
  if (state.view === 'calendar') ctx.renderCalendar();
  if (state.selectedId) {
    const sel = state.items.find((i) => i.id === state.selectedId);
    if (sel) ctx.renderDetail(sel);
    else ctx.resetSelection();
  }
  floatingCtrl.render();
};

impl.applyExtractResult = function applyExtractResult(list, opts = {}) {
  const fresh = list || [];
  const now = Date.now();
  const targetGroupId = getTargetGroupId(state);
  ensureDueDates(fresh, now);

  let added = 0;
  let upgraded = 0;
  fresh.forEach((it) => {
    it.groupId = it.groupId || targetGroupId;
    const old = findDuplicateTodo(state.items, it, { groupId: it.groupId });
    if (old) {
      if (old.state === 'confirm' && !old.done && !old.cancelled && it.state === 'todo') {
        applyPromote(old, {
          source: 'system',
          detail: '重新提取时判定为正式待办',
          reasonNote: '重新提取时判定为待办',
          now
        });
        upgraded++;
      }
      return;
    }
    it.importedAt = now;
    ensureCreatedHistory(it, { now });
    state.items.push(it);
    added++;
  });

  if (added) {
    state.importedAt = now;
    const openScoped = scopedItems(state).filter((i) => !i.done);
    const hasOpenTodo = openScoped.some((i) => i.state === 'todo');
    const hasOpenConfirm = openScoped.some((i) => i.state === 'confirm');
    state.filter = (!hasOpenTodo && hasOpenConfirm) ? 'confirm' : 'todo';
    ctx.resetSelection();
  } else if (upgraded) {
    ctx.resetSelection();
  }

  ensureDueDates(state.items, added ? now : state.importedAt);
  ctx.renderGroups();
  ctx.renderAll();
  setActiveTab();

  const scopedCount = scopedItems(state).length;
  if (added === 0) {
    if (scopedCount === 0) {
      if (state.view === 'calendar') ctx.setView('list');
      setHint(opts.emptyHint || '没识别到待办：这段文字里没有明显的待办、截止时间或 @你。', 'warn');
    } else if (fresh.length) {
      let msg = '这段文字里的 ' + fresh.length + ' 条待办清单里都有，没有重复添加';
      if (upgraded > 0) msg += '，其中 ' + upgraded + ' 条由待确认转为待办';
      msg += '；原有 ' + scopedCount + ' 条都保留着。';
      setHint(msg, upgraded > 0 ? 'ok' : 'warn');
    } else {
      const base = (opts.emptyHint || '没识别到新待办').replace(/[。．.]$/, '');
      setHint(base + '；原有 ' + scopedCount + ' 条都保留着。', 'warn');
    }
    persistence.save();
    return;
  }

  dom.listEl.classList.add('list--enter');
  window.setTimeout(() => { dom.listEl.classList.remove('list--enter'); }, 900);
  let hint = (opts.hint || ('已提取 ' + fresh.length + ' 件待办。')).replace(/[。．.]$/, '');
  const skipped = fresh.length - added;
  if (upgraded > 0) hint += '，' + upgraded + ' 条由待确认转为待办';
  if (skipped - upgraded > 0) hint += '，' + (skipped - upgraded) + ' 条清单里已有';
  hint += '；当前清单共 ' + scopedCount + ' 条。';
  setHint(hint, opts.kind || 'ok');
  persistence.save();
};

impl.appendStreamItem = function appendStreamItem(item) {
  if (!item || !item.text) return { added: 0, upgraded: 0, skipped: 0 };
  const now = Date.now();
  const targetGroupId = item.groupId || getTargetGroupId(state);
  item.groupId = targetGroupId;
  ensureDueDates([item], now);

  const old = findDuplicateTodo(state.items, item, { groupId: targetGroupId });
  if (old) {
    if (old.state === 'confirm' && !old.done && !old.cancelled && item.state === 'todo') {
      applyPromote(old, {
        source: 'system',
        detail: '重新提取时判定为正式待办',
        reasonNote: '重新提取时判定为待办',
        now
      });
      ctx.renderGroups();
      ctx.renderAll();
      return { added: 0, upgraded: 1, skipped: 0, id: old.id };
    }
    return { added: 0, upgraded: 0, skipped: 1, id: old.id };
  }

  item.importedAt = now;
  ensureCreatedHistory(item, { now });
  state.items.push(item);
  state.importedAt = now;
  const openScoped = scopedItems(state).filter((i) => !i.done);
  const hasOpenTodo = openScoped.some((i) => i.state === 'todo');
  state.filter = (item.state === 'confirm' && !hasOpenTodo) ? 'confirm' : 'todo';
  ctx.renderGroups();
  ctx.renderAll();
  setActiveTab();

  const row = dom.listEl?.querySelector(`.item[data-id="${CSS.escape(String(item.id))}"]`);
  if (row) {
    row.classList.add('item--stream-in');
    window.setTimeout(() => row.classList.remove('item--stream-in'), 260);
  }
  return { added: 1, upgraded: 0, skipped: 0, id: item.id };
};

const aiCtrl = initAI(ctx);
ctx.ai = aiCtrl;
initIngest(ctx);

const getCustomAI = () => (aiCtrl.aiReady() ? aiCtrl.getConfig() : null);
const evalCtrl = initEval({
  dom,
  getCustomAI,
  announce
});
dom.evalOpenAiBtn?.addEventListener('click', () => {
  dom.aiCancelBtn?.click();
  evalCtrl.open(dom.aiSettingsBtn || dom.evalOpenBtn);
});
const assistantCtrl = initAssistant({
  state,
  dom,
  getCustomAI,
  selectItem: (id) => ctx.focusItem(id),
  addDraft: (draft) => {
    const text = String(draft?.text || '').trim().slice(0, 200);
    if (!text) return null;
    const dueDate = typeof draft?.dueDate === 'string' && isValidDateKey(draft.dueDate)
      ? draft.dueDate.trim()
      : null;
    const groups = Array.isArray(state.groups) && state.groups.length ? state.groups : [{ id: 'default', name: '默认群聊' }];
    const matchedGroup = groups.find((g) => g.id === draft?.groupId)
      || groups.find((g) => g.id === getTargetGroupId(state))
      || groups[0];
    const targetGroupId = matchedGroup.id;
    const key = targetGroupId + '::' + normalize(text);
    const existing = state.items.find(
      (it) => ((it.groupId || 'default') + '::' + normalize(it.text || '')) === key
    );
    if (existing) {
      if (dueDate && !existing.dueDate) {
        applyDueDateChange(existing, dueDate, {
          source: 'assistant',
          detail: `日程助手补全排期至 ${dueDate}`
        });
        persistence.save();
        ctx.renderGroups();
        ctx.renderAll();
      }
      return { id: existing.id, duplicated: true, groupName: matchedGroup.name, dueDate: existing.dueDate || dueDate };
    }

    const now = Date.now();
    const item = {
      id: freshItemId(),
      text,
      state: 'todo',
      done: false,
      type: 'task',
      deadline: draft?.deadline ? String(draft.deadline).slice(0, 40) : null,
      source: '日程助手',
      relevant: true,
      conditions: [],
      reasons: ['通过日程助手对话添加'],
      highlights: [],
      manual: true,
      origin: 'manual',
      groupId: targetGroupId,
      importedAt: now,
      raw: String(draft?.raw || text).slice(0, 200),
      line: null,
      dueDate,
      dueDateSource: dueDate ? 'manual' : null,
      dueDateInferred: false
    };
    ensureCreatedHistory(item, { source: 'assistant', detail: '通过日程助手对话创建', now });
    state.items.unshift(item);
    state.importedAt = now;
    state.filter = 'todo';
    if (dueDate) {
      const parts = dueDate.split('-').map(Number);
      if (parts.length === 3 && !parts.some(Number.isNaN)) {
        state.calYear = parts[0];
        state.calMonth = parts[1] - 1;
        state.calSelected = dueDate;
      }
    }
    setActiveTab();
    persistence.save();
    ctx.renderGroups();
    ctx.renderAll();
    announce(`已添加待办：${text}`);
    return { id: item.id, duplicated: false, groupName: matchedGroup.name, dueDate };
  },
  completeItem: ({ id, done = true, reason = '' } = {}) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) return null;
    const res = applyToggleDone(item, Boolean(done), {
      source: 'assistant',
      detail: reason ? `日程助手：${reason}` : '',
      reasonNote: reason ? `日程助手：${reason}` : ''
    });
    if (res.blocked === 'cancelled') {
      announce(`「${item.text.slice(0, 20)}」已取消，需先恢复后再标记完成`);
      return { id: item.id, blocked: 'cancelled' };
    }
    if (!res.changed) return { id: item.id, done: item.done };
    persistence.save();
    ctx.renderGroups();
    ctx.renderAll();
    announce(item.done ? `已完成：${item.text}` : `已恢复待办：${item.text}`);
    return { id: item.id, done: item.done };
  },
  rescheduleItem: ({ id, dueDate, reason = '' } = {}) => {
    const item = state.items.find((i) => i.id === id);
    if (!item || !isValidDateKey(dueDate)) return null;
    const isStaggered = /(?:错峰|冲突|扎堆|避开|分流)/.test(String(reason || ''));
    const note = reason ? `日程助手：${reason}` : `日程助手：已改期至 ${dueDate}`;
    const res = applyReschedule(item, {
      dueDate,
      source: 'assistant',
      staggered: isStaggered,
      detail: reason || `日程助手改期至 ${dueDate}`,
      reasonNote: note
    });
    if (!res.changed) return { id: item.id, dueDate: item.dueDate };
    const parts = dueDate.split('-').map(Number);
    if (parts.length === 3 && !parts.some(Number.isNaN) && state.view === 'calendar') {
      state.calYear = parts[0];
      state.calMonth = parts[1] - 1;
      state.calSelected = dueDate;
    }
    persistence.save();
    ctx.renderGroups();
    ctx.renderAll();
    announce(`已将「${item.text.slice(0, 20)}」改期至 ${dueDate}`);
    return { id: item.id, dueDate };
  },
  promoteItem: ({ id, reason = '' } = {}) => {
    const item = state.items.find((i) => i.id === id);
    if (!item) return null;
    const note = reason ? `日程助手：${reason}` : '日程助手：已确认为正式待办';
    const res = applyPromote(item, {
      source: 'assistant',
      detail: reason || '日程助手确认为正式待办',
      reasonNote: note
    });
    if (!res.changed) return { id: item.id, state: item.state };
    persistence.save();
    ctx.renderGroups();
    ctx.renderAll();
    announce(`已将「${item.text.slice(0, 20)}」转为正式待办`);
    return { id: item.id, state: item.state };
  },
  exportIcs: async (act) => {
    const safeName = String(act?.filename || '话里有事-待办.ics').replace(/[\\/:*?"<>|]/g, '-');
    const filename = safeName.toLowerCase().endsWith('.ics') ? safeName : `${safeName}.ics`;
    const resp = await fetch('/api/export/ics', {
      method: 'POST',
      headers: getWorkspaceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        items: state.items,
        itemIds: Array.isArray(act?.itemIds) ? act.itemIds : [],
        groupId: act?.groupId || 'all',
        calendarName: act?.calendarName || '话里有事 · 群聊待办',
        includeDone: false
      })
    });
    if (!resp.ok) {
      let msg = `导出失败（HTTP ${resp.status}）`;
      try {
        const j = await resp.json();
        if (j?.error) msg = j.error;
      } catch { /* 非 JSON */ }
      return { ok: false, error: msg };
    }
    const icsText = await resp.text();
    const blob = new Blob([icsText], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    announce(`已下载日历文件：${filename}`);
    return { ok: true, filename };
  },
  announce
});
impl.openAssistantWithPrompt = assistantCtrl.openWithPrompt;
ctx.onAIConfigChange = () => assistantCtrl.refreshVoiceAvailability();

impl.doExtract = async function doExtract() {
  if (state.selectMode) ctx.exitSelectMode();
  aiCtrl.cancelPending();
  ctx.hideUndo();
  const text = dom.chatEl.value;
  if (!text.trim()) {
    aiCtrl.setAINote('');
    pipelineCtrl.hide();
    const n = scopedItems(state).length;
    setHint(n
      ? '先把群聊记录贴进来，再点提取；清单里原有的 ' + n + ' 条都还在。'
      : '先把群聊记录贴进来，再点提取。', 'warn');
    persistence.save();
    return;
  }
  aiCtrl.setAINote('');
  await aiCtrl.waitForServerHealth(1200);
  if (aiCtrl.canUseAI()) {
    await aiCtrl.aiExtract(text);
    return;
  }
  pipelineCtrl.hide();
  const targetGroupId = getTargetGroupId(state);
  const changes = detectChatChanges(text, state.items, { groupId: targetGroupId });
  const r = extractAll(text);
  const filteredItems = filterRedundantExtractedItems(r.items, changes);
  changesCtrl.show(changes);
  ctx.applyExtractResult(filteredItems, {
    hint: '已提取 ' + filteredItems.length + ' 件待办'
      + (r.deduped ? '，' + r.deduped + ' 条重复已合并' : '')
      + (changes.length ? '，并检测到 ' + changes.length + ' 条变更提醒' : '') + '。',
    emptyHint: changes.length
      ? `检测到 ${changes.length} 条针对已有待办的变更通知，请在上方卡片确认更新。`
      : undefined
  });
};

initBackup(ctx);
initTheme(dom.themeToggleBtn);
initIntro();

function loadMultiGroupDemoPack() {
  if (state.selectMode) ctx.exitSelectMode();
  aiCtrl.cancelPending();
  pipelineCtrl.hide();
  changesCtrl.hide();
  ctx.hideUndo();
  const pack = buildMultiGroupDemoPack(Date.now());
  const existingGroupMap = new Map(state.groups.map((g) => [g.id, g]));
  for (const dg of pack.groups) {
    const prev = existingGroupMap.get(dg.id);
    if (prev) {
      prev.name = dg.name;
      prev.tag = dg.tag;
      prev.rawChat = dg.rawChat;
      prev.updatedAt = dg.updatedAt;
    } else {
      state.groups.push({ ...dg });
      existingGroupMap.set(dg.id, dg);
    }
  }
  const existingById = new Map(state.items.map((it) => [it.id, it]));
  const demoIds = [];
  for (const di of pack.items) {
    demoIds.push(di.id);
    const prev = existingById.get(di.id);
    if (prev) {
      // 再次点击「多群演示包」时，将 9 条演示条目原地复位到最新动态排期，保留用户自建的其他条目
      delete prev.cancelled;
      delete prev.history;
      Object.assign(prev, di);
      ensureCreatedHistory(prev, { now: prev.importedAt });
    } else {
      const freshDemo = { ...di };
      ensureCreatedHistory(freshDemo, { now: freshDemo.importedAt });
      state.items.push(freshDemo);
      existingById.set(di.id, freshDemo);
    }
  }
  if (demoIds.length) persistence.unmarkDeleted(demoIds);
  state.deletedGroupIds = (state.deletedGroupIds || []).filter(
    (gid) => !pack.groups.some((dg) => dg.id === gid)
  );
  state.activeGroupId = DEMO_GROUP_IDS.classGroup;
  state.filter = 'todo';
  state.onlyRelevant = false;
  state.searchQuery = '';
  state.importedAt = Date.now();
  if (pack.conflictDay) {
    const parts = pack.conflictDay.split('-').map(Number);
    if (parts.length === 3 && !parts.some(Number.isNaN)) {
      state.calYear = parts[0];
      state.calMonth = parts[1] - 1;
      state.calSelected = pack.conflictDay;
    }
  }
  ctx.resetSelection();
  dom.chatEl.value = pack.followUpChat;
  setActiveTab();
  persistence.save();
  ctx.renderGroups();
  ctx.renderAll();
  setHint('已载入 3 群 9 条纯合成演示包（含冲突日与待确认）；右侧已预填后续延期/取消消息，直接点「提取待办」即可体验变更提醒卡！', 'ok');
  announce('已载入 3 群动态演示包');
}

// ---- 核心事件绑定 ----
dom.extractBtn.addEventListener('click', ctx.doExtract);
dom.sampleBtn.addEventListener('click', () => { dom.chatEl.value = SAMPLE_CHAT; setHint(''); persistence.save(); });
dom.quickstartBtn.addEventListener('click', () => { dom.chatEl.value = SAMPLE_CHAT; ctx.doExtract(); });
dom.quickstartDemoBtn?.addEventListener('click', loadMultiGroupDemoPack);
dom.demoPackBtn?.addEventListener('click', loadMultiGroupDemoPack);
dom.clearBtn.addEventListener('click', () => { dom.chatEl.value = ''; setHint(''); persistence.save(); });

dom.tabEls.forEach((t) => {
  t.addEventListener('click', () => {
    state.filter = t.dataset.filter;
    if (state.selectedId) ctx.resetSelection();
    if (state.selectMode) { state.picked.clear(); state.lastPickId = null; }
    setActiveTab();
    ctx.renderSummary();
    ctx.renderList();
  });
});

// ---- 启动 ----
persistence.loadLocal();
aiCtrl.loadAIConfig();
aiCtrl.loadAICache();
ctx.renderGroups();
ctx.renderAll();
setActiveTab();
aiCtrl.updateAIUI();
reserveScrollbarGutter();

// 异步与轻量 Node.js 后端对齐（离线或静态模式自动静默忽略）
aiCtrl.probeServerHealth().then(() => {
  assistantCtrl.refreshVoiceAvailability();
});
persistence.hydrateFromServer(() => {
  ctx.renderGroups();
  ctx.renderAll();
  setActiveTab();
});

// 切回页面或窗口聚焦时自动同步外部 /api/ingest 与 /api/mcp 写入的新待办
const pullExternal = () => {
  persistence.syncFromServer((added) => {
    ctx.renderGroups();
    ctx.renderAll();
    setActiveTab();
    if (added > 0) {
      const msg = `已自动同步外部推送的 ${added} 条新待办。`;
      setHint(msg, 'ok');
      announce(msg);
    }
  });
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') pullExternal();
});
window.addEventListener('focus', pullExternal);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
