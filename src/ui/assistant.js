// 自然语言流式日程助手抽屉（复用统一 SSE 解析器 + 增量 DOM 更新 + 跨群引用定位 + 待办确认卡片）
import { escapeHTML } from '../rules/extractor.js';
import { isValidDateKey, todayKey } from '../rules/dates.js';
import { consumeSSEStream } from '../ai/client.js';
import { getTargetGroupId, getWorkspaceHeaders } from '../store/state.js';
import {
  mapVoiceError,
  createVoiceController,
  createCloudVoiceController,
  formatDurationMMSS
} from './voice.js';

export { mapVoiceError, createVoiceController, createCloudVoiceController } from './voice.js';

const QUICK_PROMPTS = [
  '今天最紧急的是什么？',
  '帮我把扎堆任务错峰排期',
  '周五下午3点交实验报告，帮我记一下',
  '有哪些待确认事项？'
];

function formatBubbleText(text) {
  const cleaned = String(text || '')
    // 温和清除上游模型偶尔惯性输出的内部编号前缀（如「#2 高数作业」「**#2 高数作业**」），保持正文阅读纯净
    .replace(/(^|[\n（(「【\s*]|-\s+)#\d{1,2}\s+(?=[\u4e00-\u9fa5A-Za-z0-9「《])/g, '$1');
  return escapeHTML(cleaned)
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`\n]+?)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
}

function renderRefsHTML(refs) {
  if (!Array.isArray(refs) || !refs.length) return '';
  const chips = refs.map((r) =>
    `<button type="button" class="assistant-ref" data-ref-id="${escapeHTML(r.id)}" title="点击跳转到该待办并查看原文解析">` +
      `<span class="assistant-ref__text">${escapeHTML(r.text || '')}</span>` +
      `<span class="assistant-ref__due mono">${escapeHTML(r.dueDate || r.deadline || '未排期')}</span>` +
      `<span class="assistant-ref__go">查看<span class="assistant-ref__arrow" aria-hidden="true">↗</span></span>` +
    `</button>`
  );
  return `<div class="assistant-refs" aria-label="相关待办快捷跳转">${chips.join('')}</div>`;
}

function renderMsgMeta(msg) {
  if (msg.role !== 'assistant') return '';
  const parts = [];
  if (msg.usedModel) parts.push(msg.fallback ? '本地规则顾问' : msg.usedModel);
  if (msg.fallbackReason) parts.push(msg.fallbackReason);
  if (!parts.length) return '';
  return `<div class="assistant-msg__meta">${escapeHTML(parts.join(' · '))}</div>`;
}

export function initAssistant(ctx = {}) {
  const {
    state,
    dom = {},
    getCustomAI,
    selectItem,
    addDraft,
    completeItem,
    rescheduleItem,
    promoteItem,
    exportIcs,
    announce = () => {}
  } = ctx;
  const history = [];
  let busy = false;
  let activeCtrl = null;
  let queuedPrompt = '';
  let returnFocus = null;

  function getGroupList() {
    if (Array.isArray(state?.groups) && state.groups.length) return state.groups;
    return [{ id: 'default', name: '默认群聊' }];
  }

  function hydrateActions(rawActions, rawDrafts) {
    const source = Array.isArray(rawActions) && rawActions.length
      ? rawActions
      : (Array.isArray(rawDrafts) && rawDrafts.length
        ? rawDrafts.map((d) => ({ type: 'create', ...d }))
        : []);
    if (!source.length) return [];

    const groups = getGroupList();
    const fallbackGroupId = getTargetGroupId(state);

    return source.map((a) => {
      const type = String(a?.type || 'create').toLowerCase();
      if (type === 'create') {
        const matched = groups.find((g) => g.id === a?.groupId)
          || groups.find((g) => g.name === a?.groupName)
          || groups.find((g) => g.id === fallbackGroupId)
          || groups[0];
        return {
          type: 'create',
          text: String(a?.text || '').trim(),
          deadline: a?.deadline ? String(a.deadline) : null,
          dueDate: typeof a?.dueDate === 'string' && isValidDateKey(a.dueDate) ? a.dueDate.trim() : '',
          groupId: matched.id,
          groupName: matched.name,
          raw: String(a?.raw || a?.text || '').trim(),
          status: 'pending',
          addedId: null,
          duplicated: false
        };
      }
      if (type === 'export_ics') {
        const itemIds = Array.isArray(a?.itemIds) ? a.itemIds.map(String).filter(Boolean) : [];
        if (!itemIds.length) return null;
        return {
          type: 'export_ics',
          scope: String(a?.scope || 'all'),
          date: typeof a?.date === 'string' && isValidDateKey(a.date) ? a.date.trim() : '',
          groupId: String(a?.groupId || 'all'),
          groupName: String(a?.groupName || '全部群'),
          itemIds,
          itemCount: Number(a?.itemCount) || itemIds.length,
          rangeLabel: String(a?.rangeLabel || '已选待办').trim(),
          filename: String(a?.filename || '话里有事-待办.ics').trim(),
          calendarName: String(a?.calendarName || '话里有事 · 群聊待办').trim(),
          previewTitles: Array.isArray(a?.previewTitles) ? a.previewTitles.slice(0, 4) : [],
          reason: String(a?.reason || '').trim(),
          status: 'pending',
          downloading: false,
          appliedNote: '',
          errorNote: ''
        };
      }
      if (type === 'complete' || type === 'reschedule' || type === 'promote') {
        const targetId = String(a?.targetId || '').trim();
        const targetText = String(a?.targetText || a?.text || '').trim();
        if (!targetId || !targetText) return null;
        return {
          type,
          targetId,
          targetText,
          refTag: String(a?.refTag || ''),
          groupId: String(a?.groupId || 'default'),
          groupName: String(a?.groupName || '默认群聊'),
          dueDate: typeof a?.dueDate === 'string' && isValidDateKey(a.dueDate) ? a.dueDate.trim() : '',
          oldDueDate: typeof a?.oldDueDate === 'string' && isValidDateKey(a.oldDueDate) ? a.oldDueDate.trim() : '',
          newDueDate: typeof a?.newDueDate === 'string' && isValidDateKey(a.newDueDate) ? a.newDueDate.trim() : '',
          newDeadline: a?.newDeadline ? String(a.newDeadline) : '',
          reason: String(a?.reason || '').trim(),
          status: 'pending',
          appliedNote: ''
        };
      }
      return null;
    }).filter((a) => a && (a.type !== 'create' || a.text));
  }

  function actionBadgeMeta(type) {
    switch (type) {
      case 'export_ics':
        return { cls: 'assistant-action__badge--export', label: '⬇ 导出日历 (.ics)', btn: '下载 .ics 文件' };
      case 'complete':
        return { cls: 'assistant-action__badge--complete', label: '✓ 标记完成', btn: '确认完成' };
      case 'reschedule':
        return { cls: 'assistant-action__badge--reschedule', label: '↻ 调整排期', btn: '确认改期' };
      case 'promote':
        return { cls: 'assistant-action__badge--promote', label: '★ 转为正式待办', btn: '确认转正' };
      default:
        return { cls: 'assistant-action__badge--create', label: '+ 新建待办', btn: '确认加入' };
    }
  }

  function renderActionsInnerHTML(msg, msgIdx) {
    const actions = Array.isArray(msg.actions) ? msg.actions : [];
    if (!actions.length) return '';
    const groups = getGroupList();
    const pendingCount = actions.filter((a) => a.status === 'pending').length;
    const allCreate = actions.every((a) => a.type === 'create');

    const headHTML = actions.length > 1 && pendingCount > 1
      ? `<div class="assistant-drafts__head">` +
          `<span class="assistant-drafts__title">${allCreate ? '待确认待办' : '待确认操作'}（${pendingCount} 条）</span>` +
          `<button type="button" class="btn btn--primary btn--xs" data-action-all="${msgIdx}">${allCreate ? '全部加入' : '全部确认'}</button>` +
        `</div>`
      : '';

    const cards = actions.map((act, aIdx) => {
      if (act.type === 'create' && act.status === 'pending' && !groups.some((g) => g.id === act.groupId)) {
        const fb = groups.find((g) => g.id === getTargetGroupId(state)) || groups[0];
        if (fb) {
          act.groupId = fb.id;
          act.groupName = fb.name;
        }
      }

      if (act.status === 'applied') {
        if (act.type === 'export_ics') {
          const summary = act.appliedNote || `已下载 ${act.filename}（${act.itemCount} 条待办）`;
          return (
            `<div class="assistant-draft assistant-draft--done" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
              `<div class="assistant-draft__done-row">` +
                `<span class="assistant-draft__done-text">✓ ${escapeHTML(summary)}</span>` +
                `<button type="button" class="btn btn--ghost btn--xs" data-action-redownload="${msgIdx}:${aIdx}"${act.downloading ? ' disabled' : ''}>${act.downloading ? '生成中…' : '再次下载'}</button>` +
              `</div>` +
            `</div>`
          );
        }
        const jumpId = act.type === 'create' ? act.addedId : act.targetId;
        const summary = act.appliedNote || (act.type === 'create'
          ? `${act.duplicated ? '清单中已有' : '已加入待办与日历'}：${act.text}`
          : `已执行：${act.targetText}`);
        return (
          `<div class="assistant-draft assistant-draft--done" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
            `<div class="assistant-draft__done-row">` +
              `<span class="assistant-draft__done-text">✓ ${escapeHTML(summary)}</span>` +
              (jumpId
                ? `<button type="button" class="btn btn--ghost btn--xs" data-ref-id="${escapeHTML(jumpId)}">去查看</button>`
                : '') +
            `</div>` +
          `</div>`
        );
      }

      if (act.status === 'dismissed') {
        const title = act.type === 'create'
          ? act.text
          : (act.type === 'export_ics' ? act.filename : act.targetText);
        return (
          `<div class="assistant-draft assistant-draft--dismissed" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
            `<span class="assistant-draft__muted">已忽略：${escapeHTML(title)}</span>` +
          `</div>`
        );
      }

      const meta = actionBadgeMeta(act.type);

      if (act.type === 'export_ics') {
        const previewHTML = (act.previewTitles || []).length
          ? `<ul class="assistant-export__list">` +
              act.previewTitles.map((p) =>
                `<li>${escapeHTML(p.text || '')}${p.dueDate ? ` <span class="mono">(${escapeHTML(p.dueDate)})</span>` : ''}</li>`
              ).join('') +
              (act.itemCount > act.previewTitles.length ? `<li>… 等共 ${act.itemCount} 项</li>` : '') +
            `</ul>`
          : '';
        return (
          `<div class="assistant-draft" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
            `<div class="assistant-action__head">` +
              `<span class="assistant-action__badge ${meta.cls}">${meta.label}</span>` +
              `<span class="assistant-action__group">${escapeHTML(act.rangeLabel)} · ${act.itemCount} 项</span>` +
            `</div>` +
            `<div class="assistant-action__target mono">${escapeHTML(act.filename)}</div>` +
            previewHTML +
            (act.errorNote
              ? `<p class="assistant-action__reason assistant-export__err">${escapeHTML(act.errorNote)}</p>`
              : (act.reason ? `<p class="assistant-action__reason">${escapeHTML(act.reason)}</p>` : '')) +
            `<div class="assistant-draft__actions">` +
              `<button type="button" class="btn btn--ghost btn--xs" data-action-dismiss="${msgIdx}:${aIdx}"${act.downloading ? ' disabled' : ''}>忽略</button>` +
              `<button type="button" class="btn btn--primary btn--xs" data-action-confirm="${msgIdx}:${aIdx}"${act.downloading ? ' disabled' : ''}>${act.downloading ? '生成中…' : meta.btn}</button>` +
            `</div>` +
          `</div>`
        );
      }

      if (act.type === 'create') {
        const groupOptions = groups.map((g) =>
          `<option value="${escapeHTML(g.id)}"${g.id === act.groupId ? ' selected' : ''}>${escapeHTML(g.name)}</option>`
        ).join('');
        return (
          `<div class="assistant-draft" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
            `<div class="assistant-action__head">` +
              `<span class="assistant-action__badge ${meta.cls}">${meta.label}</span>` +
            `</div>` +
            `<div class="assistant-draft__row">` +
              `<input type="text" class="assistant-draft__text" data-action-field="text" value="${escapeHTML(act.text)}" maxlength="200" aria-label="待办内容" placeholder="要做什么">` +
            `</div>` +
            `<div class="assistant-draft__meta">` +
              `<label class="assistant-draft__field">` +
                `<span class="assistant-draft__label">日期</span>` +
                `<input type="date" class="assistant-draft__date" data-action-field="dueDate" value="${escapeHTML(act.dueDate || '')}">` +
              `</label>` +
              `<label class="assistant-draft__field">` +
                `<span class="assistant-draft__label">群聊</span>` +
                `<select class="assistant-draft__group" data-action-field="groupId">${groupOptions}</select>` +
              `</label>` +
            `</div>` +
            `<div class="assistant-draft__actions">` +
              `<button type="button" class="btn btn--ghost btn--xs" data-action-dismiss="${msgIdx}:${aIdx}">忽略</button>` +
              `<button type="button" class="btn btn--primary btn--xs" data-action-confirm="${msgIdx}:${aIdx}">${meta.btn}</button>` +
            `</div>` +
          `</div>`
        );
      }

      if (act.type === 'reschedule') {
        return (
          `<div class="assistant-draft" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
            `<div class="assistant-action__head">` +
              `<span class="assistant-action__badge ${meta.cls}">${meta.label}</span>` +
              `<span class="assistant-action__group">${escapeHTML(act.groupName || '默认群聊')}</span>` +
            `</div>` +
            `<div class="assistant-action__target">${escapeHTML(act.targetText)}</div>` +
            `<div class="assistant-action__diff">` +
              `<span class="assistant-action__old">原：${escapeHTML(act.oldDueDate || '未排期')}</span>` +
              `<span class="assistant-action__arrow" aria-hidden="true">→</span>` +
              `<label class="assistant-action__date-wrap">` +
                `<span class="sr-only">新日期</span>` +
                `<input type="date" class="assistant-draft__date" data-action-field="newDueDate" value="${escapeHTML(act.newDueDate || '')}">` +
              `</label>` +
            `</div>` +
            (act.reason ? `<p class="assistant-action__reason">${escapeHTML(act.reason)}</p>` : '') +
            `<div class="assistant-draft__actions">` +
              `<button type="button" class="btn btn--ghost btn--xs" data-ref-id="${escapeHTML(act.targetId)}">原条目</button>` +
              `<button type="button" class="btn btn--ghost btn--xs" data-action-dismiss="${msgIdx}:${aIdx}">忽略</button>` +
              `<button type="button" class="btn btn--primary btn--xs" data-action-confirm="${msgIdx}:${aIdx}">${meta.btn}</button>` +
            `</div>` +
          `</div>`
        );
      }

      // complete / promote
      return (
        `<div class="assistant-draft" data-msg-idx="${msgIdx}" data-action-idx="${aIdx}">` +
          `<div class="assistant-action__head">` +
            `<span class="assistant-action__badge ${meta.cls}">${meta.label}</span>` +
            `<span class="assistant-action__group">${escapeHTML(act.groupName || '默认群聊')}${act.dueDate ? ' · ' + escapeHTML(act.dueDate) : ''}</span>` +
          `</div>` +
          `<div class="assistant-action__target">${escapeHTML(act.targetText)}</div>` +
          (act.reason ? `<p class="assistant-action__reason">${escapeHTML(act.reason)}</p>` : '') +
          `<div class="assistant-draft__actions">` +
            `<button type="button" class="btn btn--ghost btn--xs" data-ref-id="${escapeHTML(act.targetId)}">原条目</button>` +
            `<button type="button" class="btn btn--ghost btn--xs" data-action-dismiss="${msgIdx}:${aIdx}">忽略</button>` +
            `<button type="button" class="btn btn--primary btn--xs" data-action-confirm="${msgIdx}:${aIdx}">${meta.btn}</button>` +
          `</div>` +
        `</div>`
      );
    }).join('');

    return `${headHTML}${cards}`;
  }

  function renderActionsHTML(msg, msgIdx) {
    const inner = renderActionsInnerHTML(msg, msgIdx);
    if (!inner) return '';
    return `<div class="assistant-drafts" data-actions-for="${msgIdx}">${inner}</div>`;
  }

  function patchMessageActions(msgIdx) {
    const msg = history[msgIdx];
    if (!msg || !dom.assistantLogEl) return;
    const container = dom.assistantLogEl.querySelector(`[data-actions-for="${msgIdx}"]`);
    if (!container) {
      renderHistory({ preserveScroll: true });
      return;
    }
    // 仅就地刷新当前消息的动作卡容器，保持日志滚动位置不跳动
    container.innerHTML = renderActionsInnerHTML(msg, msgIdx);
  }

  function renderQuickPrompts() {
    if (!dom.assistantQuickEl) return;
    dom.assistantQuickEl.innerHTML = QUICK_PROMPTS.map(
      (q) => `<button type="button" class="assistant-chip" data-prompt="${escapeHTML(q)}">${escapeHTML(q)}</button>`
    ).join('');
  }

  function renderHistory({ preserveScroll = false } = {}) {
    if (!dom.assistantLogEl) return;
    const prevScroll = preserveScroll ? dom.assistantLogEl.scrollTop : null;
    if (!history.length) {
      dom.assistantLogEl.innerHTML =
        `<div class="assistant-welcome">` +
          `向我提问多群待办的优先级与冲突，或直接下达指令：新增日程、把扎堆任务错峰排期、把某件事标为完成或改期、将待确认转为正式待办。所有修改均生成确认卡，点击确认后才生效。` +
        `</div>`;
      return;
    }

    dom.assistantLogEl.innerHTML = history.map((msg, idx) => {
      const roleClass = msg.role === 'user' ? 'assistant-msg--user' : 'assistant-msg--bot';
      return (
        `<div class="assistant-msg ${roleClass}" data-msg-idx="${idx}">` +
          `<div class="assistant-msg__bubble">${formatBubbleText(msg.content)}</div>` +
          renderActionsHTML(msg, idx) +
          renderRefsHTML(msg.refs) +
          renderMsgMeta(msg) +
        `</div>`
      );
    }).join('');
    dom.assistantLogEl.scrollTop = preserveScroll && prevScroll !== null
      ? prevScroll
      : dom.assistantLogEl.scrollHeight;
  }

  function updateStreamingBubble(idx, content) {
    if (!dom.assistantLogEl) return;
    const bubble = dom.assistantLogEl.querySelector(`[data-msg-idx="${idx}"] .assistant-msg__bubble`);
    if (!bubble) {
      renderHistory();
      return;
    }
    const nearBottom =
      dom.assistantLogEl.scrollHeight - dom.assistantLogEl.scrollTop - dom.assistantLogEl.clientHeight < 36;
    bubble.innerHTML = formatBubbleText(content);
    if (nearBottom) {
      dom.assistantLogEl.scrollTop = dom.assistantLogEl.scrollHeight;
    }
  }

  function setVoiceStatus(msg, kind = '') {
    if (!dom.assistantVoiceStatusEl) return;
    dom.assistantVoiceStatusEl.textContent = msg || '';
    dom.assistantVoiceStatusEl.hidden = !msg;
    dom.assistantVoiceStatusEl.className = 'assistant-voice-status' + (kind ? ` is-${kind}` : '');
  }

  function syncVoiceBtn(mode) {
    if (!dom.assistantVoiceBtn) return;
    const isRec = mode === 'recording';
    const isBusyVoice = mode === 'transcribing';
    dom.assistantVoiceBtn.classList.toggle('is-recording', isRec);
    dom.assistantVoiceBtn.setAttribute('aria-pressed', isRec ? 'true' : 'false');
    dom.assistantVoiceBtn.setAttribute('aria-label', isRec ? '停止语音输入' : (isBusyVoice ? '正在转写语音' : '语音输入'));
    dom.assistantVoiceBtn.title = isRec
      ? '点击停止录音'
      : (isBusyVoice ? '正在转写语音…' : (canUseCloudVoice() ? '点击开始语音输入（云端识别）' : '点击开始语音输入'));
    dom.assistantVoiceBtn.disabled = busy || isBusyVoice;
  }

  function focusInputAtEnd() {
    if (!dom.assistantInputEl || !dom.assistantDrawerEl || dom.assistantDrawerEl.hidden) return;
    dom.assistantInputEl.focus();
    const end = dom.assistantInputEl.value.length;
    try { dom.assistantInputEl.setSelectionRange(end, end); } catch { /* 忽略 */ }
  }

  const RecognitionCtor = typeof window !== 'undefined'
    ? (window.SpeechRecognition || window.webkitSpeechRecognition || null)
    : null;

  const browserVoice = createVoiceController({
    RecognitionCtor,
    getBaseText: () => dom.assistantInputEl?.value || '',
    onTranscript: (text) => {
      if (!dom.assistantInputEl) return;
      dom.assistantInputEl.value = text;
    },
    onStateChange: (isRec, meta = {}) => {
      syncVoiceBtn(isRec ? 'recording' : 'idle');
      if (isRec) {
        setVoiceStatus('正在聆听… 说完后点麦克风停止，核对无误按回车发送', 'recording');
      } else {
        if (!meta.hadError) setVoiceStatus('');
        focusInputAtEnd();
      }
    },
    onError: (msg) => {
      setVoiceStatus(msg, 'warn');
    }
  });

  const cloudVoice = createCloudVoiceController({
    mediaDevices: typeof navigator !== 'undefined' ? navigator.mediaDevices : null,
    MediaRecorderCtor: typeof window !== 'undefined' ? window.MediaRecorder : null,
    transcribe: async ({ audioBase64, mimeType, signal }) => {
      const payload = { audioBase64, mimeType };
      if (typeof getCustomAI === 'function') {
        const customAI = getCustomAI();
        if (customAI && customAI.key && (customAI.provider === 'siliconflow' || customAI.provider === 'openai')) {
          payload.customAI = customAI;
        }
      }
      const resp = await fetch('/api/assistant/transcribe', {
        method: 'POST',
        headers: getWorkspaceHeaders({ 'Content-Type': 'application/json' }),
        signal,
        body: JSON.stringify(payload)
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.ok) {
        throw new Error(json?.error || `语音转写失败（HTTP ${resp.status}）`);
      }
      return json.text || '';
    },
    onTranscript: (text) => {
      if (!dom.assistantInputEl) return;
      const prev = dom.assistantInputEl.value || '';
      dom.assistantInputEl.value = (prev + text).slice(0, 300);
    },
    onStateChange: (phase, meta = {}) => {
      syncVoiceBtn(phase);
      if (phase === 'recording') {
        const timerText = formatDurationMMSS(meta.elapsedSec || 0);
        setVoiceStatus(`正在录音 ${timerText}… 说完后点麦克风停止转写`, 'recording');
      } else if (phase === 'transcribing') {
        setVoiceStatus('正在转写语音，请稍候…', 'transcribing');
      } else {
        if (!meta.hadError) setVoiceStatus('');
        focusInputAtEnd();
      }
    },
    onError: (msg) => {
      setVoiceStatus(msg, 'warn');
    }
  });

  function canUseCloudVoice() {
    if (!cloudVoice.supported) return false;
    if (!state?.serverOnline) return false;
    if (typeof location !== 'undefined' && location.protocol === 'file:') return false;
    if (state?.serverHealth?.hasAsr) return true;
    if (typeof getCustomAI === 'function') {
      const c = getCustomAI();
      if (c && c.key && (c.provider === 'siliconflow' || c.provider === 'openai')) return true;
    }
    return false;
  }

  function stopAnyVoice({ cancelCloud = true } = {}) {
    if (browserVoice.isRecording()) browserVoice.stop();
    if (cloudVoice.isActive()) {
      if (cancelCloud) cloudVoice.cancel();
      else cloudVoice.stop();
    }
  }

  function refreshVoiceAvailability() {
    if (!dom.assistantVoiceBtn) return;
    const available = canUseCloudVoice() || browserVoice.supported;
    dom.assistantVoiceBtn.hidden = !available;
    if (available) {
      const mode = cloudVoice.isActive()
        ? cloudVoice.getPhase()
        : (browserVoice.isRecording() ? 'recording' : 'idle');
      syncVoiceBtn(mode);
    }
  }

  if (dom.assistantVoiceBtn) {
    refreshVoiceAvailability();
    dom.assistantVoiceBtn.addEventListener('click', () => {
      if (busy) return;
      if (cloudVoice.isRecording()) {
        cloudVoice.stop();
        return;
      }
      if (cloudVoice.getPhase() === 'transcribing') return;
      if (browserVoice.isRecording()) {
        browserVoice.stop();
        return;
      }
      if (canUseCloudVoice()) {
        cloudVoice.start();
      } else if (browserVoice.supported) {
        browserVoice.start();
      }
    });
  }

  dom.assistantInputEl?.addEventListener('input', () => {
    if (!browserVoice.isRecording() && !cloudVoice.isActive()) setVoiceStatus('');
  });

  function setBusy(nextBusy) {
    busy = nextBusy;
    if (dom.assistantSendBtn) dom.assistantSendBtn.disabled = nextBusy;
    if (dom.assistantInputEl) dom.assistantInputEl.disabled = nextBusy;
    if (dom.assistantVoiceBtn) {
      dom.assistantVoiceBtn.disabled = nextBusy || cloudVoice.getPhase() === 'transcribing';
    }
  }

  function executeAction(act) {
    if (!act || act.status !== 'pending') return false;
    if (act.type === 'create') {
      if (typeof addDraft !== 'function') return false;
      const text = String(act.text || '').trim();
      if (!text) {
        announce('请先填写待办内容');
        return false;
      }
      const result = addDraft({
        text,
        dueDate: act.dueDate || null,
        deadline: act.deadline || null,
        groupId: act.groupId,
        raw: act.raw || text
      });
      if (!result) return false;
      act.text = text;
      act.dueDate = result.dueDate || act.dueDate || '';
      act.groupName = result.groupName || act.groupName;
      act.status = 'applied';
      act.addedId = result.id || null;
      act.duplicated = Boolean(result.duplicated);
      const metaParts = [act.dueDate || '未排期', act.groupName || '默认群聊'];
      act.appliedNote = `${act.duplicated ? '清单中已有' : '已加入待办与日历'}：${act.text}（${metaParts.join(' · ')}）`;
      return true;
    }

    if (act.type === 'complete') {
      if (typeof completeItem !== 'function') return false;
      const res = completeItem({ id: act.targetId, done: true, reason: act.reason });
      if (!res) {
        announce('原待办条目已不存在');
        act.status = 'dismissed';
        return false;
      }
      if (res.blocked === 'cancelled') {
        act.status = 'dismissed';
        act.appliedNote = `该条目已由群聊取消，请先在详情中恢复后再标完成`;
        return false;
      }
      act.status = 'applied';
      act.appliedNote = `已标记完成：${act.targetText}`;
      return true;
    }

    if (act.type === 'reschedule') {
      if (typeof rescheduleItem !== 'function') return false;
      const nextDate = String(act.newDueDate || '').trim();
      if (!isValidDateKey(nextDate)) {
        announce('请选择有效的新日期');
        return false;
      }
      const res = rescheduleItem({ id: act.targetId, dueDate: nextDate, reason: act.reason });
      if (!res) {
        announce('原待办条目已不存在');
        act.status = 'dismissed';
        return false;
      }
      act.status = 'applied';
      act.appliedNote = `已改期至 ${nextDate}：${act.targetText}`;
      return true;
    }

    if (act.type === 'promote') {
      if (typeof promoteItem !== 'function') return false;
      const res = promoteItem({ id: act.targetId, reason: act.reason });
      if (!res) {
        announce('原待办条目已不存在');
        act.status = 'dismissed';
        return false;
      }
      act.status = 'applied';
      act.appliedNote = `已转为正式待办：${act.targetText}`;
      return true;
    }

    return false;
  }

  async function runExportIcsAction(act, msgIdx) {
    if (!act || act.type !== 'export_ics' || act.downloading) return false;
    if (typeof exportIcs !== 'function') return false;
    act.downloading = true;
    act.errorNote = '';
    patchMessageActions(msgIdx);
    try {
      const res = await exportIcs(act);
      act.downloading = false;
      if (!res || res.ok === false) {
        act.errorNote = res?.error || '导出 .ics 失败，请稍后重试';
        patchMessageActions(msgIdx);
        return false;
      }
      act.status = 'applied';
      const usedName = res.filename || act.filename;
      act.appliedNote = `已下载 ${usedName}（${act.itemCount} 条待办）`;
      patchMessageActions(msgIdx);
      return true;
    } catch (err) {
      act.downloading = false;
      act.errorNote = err?.message || '导出 .ics 失败，请稍后重试';
      patchMessageActions(msgIdx);
      return false;
    }
  }

  function confirmSingleAction(msgIdx, actionIdx) {
    const msg = history[msgIdx];
    const act = msg && Array.isArray(msg.actions) ? msg.actions[actionIdx] : null;
    if (!act || act.status !== 'pending') return;
    if (act.type === 'export_ics') {
      runExportIcsAction(act, msgIdx);
      return;
    }
    executeAction(act);
    patchMessageActions(msgIdx);
  }

  function confirmAllActions(msgIdx) {
    const msg = history[msgIdx];
    if (!msg || !Array.isArray(msg.actions)) return;
    let appliedCount = 0;
    for (const act of msg.actions) {
      if (act.status !== 'pending') continue;
      if (act.type === 'export_ics') {
        runExportIcsAction(act, msgIdx);
        continue;
      }
      if (executeAction(act)) appliedCount += 1;
    }
    if (appliedCount > 0) {
      announce(`已确认执行 ${appliedCount} 项操作`);
    }
    patchMessageActions(msgIdx);
  }

  async function sendMessage(rawText) {
    stopAnyVoice({ cancelCloud: true });
    setVoiceStatus('');
    const text = String(rawText ?? dom.assistantInputEl?.value ?? '').trim();
    if (!text || busy) return null;

    if (dom.assistantInputEl) dom.assistantInputEl.value = '';

    const priorHistory = history.slice(-6).map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: 'user', content: text });
    const botMsg = {
      role: 'assistant',
      content: '',
      refs: [],
      actions: [],
      usedModel: '',
      fallback: false,
      fallbackReason: ''
    };
    const botIdx = history.push(botMsg) - 1;
    renderHistory();

    setBusy(true);
    activeCtrl = new AbortController();

    try {
      const payload = {
        message: text,
        groupId: state?.activeGroupId || 'all',
        clientDate: todayKey(),
        items: Array.isArray(state?.items) ? state.items : undefined,
        groups: Array.isArray(state?.groups) ? state.groups : undefined,
        history: priorHistory
      };
      if (typeof getCustomAI === 'function') {
        const customAI = getCustomAI();
        if (customAI && (customAI.key || customAI.provider === 'ollama')) {
          payload.customAI = customAI;
        }
      }

      const resp = await fetch('/api/assistant/chat', {
        method: 'POST',
        headers: getWorkspaceHeaders({ 'Content-Type': 'application/json' }),
        signal: activeCtrl.signal,
        body: JSON.stringify(payload)
      });

      if (!resp.ok) {
        let errMsg = `请求失败（HTTP ${resp.status}）`;
        try {
          const j = await resp.json();
          if (j?.error) errMsg = j.error;
        } catch { /* ignore */ }
        throw new Error(errMsg);
      }

      const contentType = String(resp.headers.get('content-type') || '');
      if (contentType.includes('text/event-stream') && resp.body) {
        let rawDraftsBuf = [];
        await consumeSSEStream(resp, (event, data) => {
          if (event === 'delta' && data?.delta) {
            botMsg.content += data.delta;
            // 流式期间只增量更新当前气泡文本，避免整棵 DOM 树重建打断划词与滚动
            updateStreamingBubble(botIdx, botMsg.content);
          } else if (event === 'fallback' && data?.reason) {
            botMsg.fallback = true;
            botMsg.fallbackReason = String(data.reason);
            // 若上游中途断流回退本地顾问，清空半截气泡文本避免前后拼接
            if (botMsg.content) {
              botMsg.content = '';
              updateStreamingBubble(botIdx, '');
            }
          } else if (event === 'refs' && Array.isArray(data?.refs)) {
            botMsg.refs = data.refs;
          } else if (event === 'actions' && Array.isArray(data?.actions)) {
            botMsg.actions = hydrateActions(data.actions, null);
          } else if (event === 'drafts' && Array.isArray(data?.drafts)) {
            rawDraftsBuf = data.drafts;
            if (!botMsg.actions.length) {
              botMsg.actions = hydrateActions(null, data.drafts);
            }
          } else if (event === 'done' && data && typeof data === 'object') {
            if (!botMsg.content && data.reply) botMsg.content = data.reply;
            if (Array.isArray(data.refs)) botMsg.refs = data.refs;
            if (!botMsg.actions.length) {
              botMsg.actions = hydrateActions(data.actions, data.drafts || rawDraftsBuf);
            }
            botMsg.usedModel = data.usedModel || '';
            botMsg.fallback = Boolean(data.fallback);
            if (data.fallbackReason) botMsg.fallbackReason = String(data.fallbackReason);
          }
        });
        renderHistory();
      } else {
        const json = await resp.json();
        botMsg.content = json.reply || '（暂无回答）';
        botMsg.refs = Array.isArray(json.refs) ? json.refs : [];
        botMsg.actions = hydrateActions(json.actions, json.drafts);
        botMsg.usedModel = json.usedModel || '';
        botMsg.fallback = Boolean(json.fallback);
        renderHistory();
      }

      announce(botMsg.actions.length ? `日程助手已生成 ${botMsg.actions.length} 条可确认操作卡片` : '日程助手已回复');
      return botMsg;
    } catch (err) {
      if (err?.name === 'AbortError') {
        botMsg.content = botMsg.content || '（已取消本次提问）';
      } else {
        botMsg.content = `请求出错：${err?.message || '请稍后重试'}`;
      }
      renderHistory();
      return null;
    } finally {
      activeCtrl = null;
      setBusy(false);
      if (queuedPrompt) {
        const nextPrompt = queuedPrompt;
        queuedPrompt = '';
        sendMessage(nextPrompt);
      } else {
        dom.assistantInputEl?.focus();
      }
    }
  }

  function clearHistory() {
    stopAnyVoice({ cancelCloud: true });
    setVoiceStatus('');
    queuedPrompt = '';
    if (activeCtrl) activeCtrl.abort();
    history.length = 0;
    renderHistory();
  }

  function open() {
    if (!dom.assistantDrawerEl) return;
    returnFocus = document.activeElement;
    dom.assistantDrawerEl.hidden = false;
    refreshVoiceAvailability();
    setVoiceStatus('');
    renderQuickPrompts();
    renderHistory();
    dom.assistantInputEl?.focus();
  }

  function openWithPrompt(promptText) {
    const q = String(promptText || '').trim();
    if (dom.assistantDrawerEl && dom.assistantDrawerEl.hidden) {
      open();
    }
    if (!q) return;
    if (busy) {
      queuedPrompt = q;
      if (activeCtrl) {
        try { activeCtrl.abort(); } catch { /* ignore */ }
      }
      return;
    }
    sendMessage(q);
  }

  function close() {
    if (dom.assistantDrawerEl) {
      dom.assistantDrawerEl.hidden = true;
    }
    stopAnyVoice({ cancelCloud: true });
    setVoiceStatus('');
    if (returnFocus && typeof returnFocus.focus === 'function') {
      returnFocus.focus();
    }
  }

  function toggle() {
    if (!dom.assistantDrawerEl) return;
    if (dom.assistantDrawerEl.hidden) open();
    else close();
  }

  dom.assistantOpenBtn?.addEventListener('click', toggle);
  dom.assistantCloseBtn?.addEventListener('click', close);
  dom.assistantClearBtn?.addEventListener('click', clearHistory);
  dom.assistantDrawerEl?.addEventListener('click', (e) => {
    if (e.target && e.target.hasAttribute && e.target.hasAttribute('data-assistant-close')) {
      close();
    }
  });
  dom.assistantFormEl?.addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage();
  });
  dom.assistantQuickEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-prompt]');
    if (!btn) return;
    sendMessage(btn.getAttribute('data-prompt') || '');
  });

  // 动作卡片表单实时同步到内存状态
  const syncActionField = (e) => {
    const fieldEl = e.target.closest('[data-action-field]');
    if (!fieldEl) return;
    const card = fieldEl.closest('.assistant-draft');
    if (!card) return;
    const msgIdx = Number(card.getAttribute('data-msg-idx'));
    const actionIdx = Number(card.getAttribute('data-action-idx'));
    const act = history[msgIdx]?.actions?.[actionIdx];
    if (!act) return;
    const field = fieldEl.getAttribute('data-action-field');
    if (field === 'text') {
      act.text = fieldEl.value;
    } else if (field === 'dueDate') {
      act.dueDate = fieldEl.value;
    } else if (field === 'newDueDate') {
      act.newDueDate = fieldEl.value;
    } else if (field === 'groupId') {
      act.groupId = fieldEl.value;
      const g = getGroupList().find((x) => x.id === fieldEl.value);
      if (g) act.groupName = g.name;
    }
  };
  dom.assistantLogEl?.addEventListener('input', syncActionField);
  dom.assistantLogEl?.addEventListener('change', syncActionField);

  dom.assistantLogEl?.addEventListener('click', (e) => {
    const allBtn = e.target.closest('[data-action-all]');
    if (allBtn) {
      confirmAllActions(Number(allBtn.getAttribute('data-action-all')));
      return;
    }
    const confirmBtn = e.target.closest('[data-action-confirm]');
    if (confirmBtn) {
      const [mIdx, aIdx] = String(confirmBtn.getAttribute('data-action-confirm') || '').split(':').map(Number);
      confirmSingleAction(mIdx, aIdx);
      return;
    }
    const redownloadBtn = e.target.closest('[data-action-redownload]');
    if (redownloadBtn) {
      const [mIdx, aIdx] = String(redownloadBtn.getAttribute('data-action-redownload') || '').split(':').map(Number);
      const act = history[mIdx]?.actions?.[aIdx];
      if (act && act.type === 'export_ics') {
        runExportIcsAction(act, mIdx);
      }
      return;
    }
    const dismissBtn = e.target.closest('[data-action-dismiss]');
    if (dismissBtn) {
      const [mIdx, aIdx] = String(dismissBtn.getAttribute('data-action-dismiss') || '').split(':').map(Number);
      const act = history[mIdx]?.actions?.[aIdx];
      if (act && act.status === 'pending') {
        act.status = 'dismissed';
        patchMessageActions(mIdx);
      }
      return;
    }
    const refBtn = e.target.closest('[data-ref-id]');
    if (!refBtn) return;
    const id = refBtn.getAttribute('data-ref-id');
    if (id && typeof selectItem === 'function') {
      // 收起抽屉再定位解析面板，防止抽屉遮挡右侧解析内容
      close();
      selectItem(id);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && dom.assistantDrawerEl && !dom.assistantDrawerEl.hidden) {
      close();
    }
  });
  window.addEventListener('pagehide', () => {
    stopAnyVoice({ cancelCloud: true });
  });

  renderQuickPrompts();
  renderHistory();

  return { open, openWithPrompt, close, toggle, sendMessage, clearHistory, refreshVoiceAvailability };
}

