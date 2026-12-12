// 自然语言流式日程助手抽屉（复用统一 SSE 解析器 + 增量 DOM 更新 + 跨群引用定位 + 待办确认卡片）
import { escapeHTML } from '../rules/extractor.js';
import { isValidDateKey } from '../rules/dates.js';
import { consumeSSEStream } from '../ai/client.js';
import { getTargetGroupId, getWorkspaceHeaders } from '../store/state.js';

const QUICK_PROMPTS = [
  '今天最紧急的是什么？',
  '本周有哪些截止冲突？',
  '周五下午3点交实验报告，帮我记一下',
  '帮我排个执行优先级'
];

function formatBubbleText(text) {
  return escapeHTML(String(text || ''))
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`\n]+?)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
}

function renderRefsHTML(refs) {
  if (!Array.isArray(refs) || !refs.length) return '';
  const chips = refs.map((r) =>
    `<button type="button" class="assistant-ref" data-ref-id="${escapeHTML(r.id)}">` +
      `<span class="assistant-ref__tag">${escapeHTML(r.refTag || '#')}</span>` +
      `<span class="assistant-ref__text">${escapeHTML(r.text || '')}</span>` +
      `<span class="assistant-ref__due">${escapeHTML(r.dueDate || r.deadline || '未排期')}</span>` +
    `</button>`
  );
  return `<div class="assistant-refs">${chips.join('')}</div>`;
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
  const { state, dom = {}, getCustomAI, selectItem, addDraft, announce = () => {} } = ctx;
  const history = [];
  let busy = false;
  let activeCtrl = null;
  let returnFocus = null;

  function getGroupList() {
    if (Array.isArray(state?.groups) && state.groups.length) return state.groups;
    return [{ id: 'default', name: '默认群聊' }];
  }

  function hydrateDrafts(rawDrafts) {
    if (!Array.isArray(rawDrafts) || !rawDrafts.length) return [];
    const groups = getGroupList();
    const fallbackGroupId = getTargetGroupId(state);
    return rawDrafts.map((d) => {
      const matched = groups.find((g) => g.id === d?.groupId)
        || groups.find((g) => g.name === d?.groupName)
        || groups.find((g) => g.id === fallbackGroupId)
        || groups[0];
      return {
        text: String(d?.text || '').trim(),
        deadline: d?.deadline ? String(d.deadline) : null,
        dueDate: typeof d?.dueDate === 'string' && isValidDateKey(d.dueDate) ? d.dueDate.trim() : '',
        groupId: matched.id,
        groupName: matched.name,
        raw: String(d?.raw || d?.text || '').trim(),
        status: 'pending',
        addedId: null,
        duplicated: false
      };
    }).filter((d) => d.text);
  }

  function renderDraftsHTML(msg, msgIdx) {
    if (!Array.isArray(msg.drafts) || !msg.drafts.length) return '';
    const groups = getGroupList();
    const pendingCount = msg.drafts.filter((d) => d.status === 'pending').length;

    const headHTML = msg.drafts.length > 1 && pendingCount > 1
      ? `<div class="assistant-drafts__head">` +
          `<span class="assistant-drafts__title">待确认待办（${pendingCount} 条）</span>` +
          `<button type="button" class="btn btn--primary btn--xs" data-draft-all="${msgIdx}">全部加入</button>` +
        `</div>`
      : '';

    const cards = msg.drafts.map((draft, dIdx) => {
      if (draft.status === 'added') {
        const metaParts = [draft.dueDate || '未排期', draft.groupName || '默认群聊'];
        const badge = draft.duplicated ? '清单中已有' : '已加入待办与日历';
        return (
          `<div class="assistant-draft assistant-draft--done" data-msg-idx="${msgIdx}" data-draft-idx="${dIdx}">` +
            `<div class="assistant-draft__done-row">` +
              `<span class="assistant-draft__done-text">✓ ${escapeHTML(badge)}：<strong>${escapeHTML(draft.text)}</strong>（${escapeHTML(metaParts.join(' · '))}）</span>` +
              (draft.addedId
                ? `<button type="button" class="btn btn--ghost btn--xs" data-ref-id="${escapeHTML(draft.addedId)}">去查看</button>`
                : '') +
            `</div>` +
          `</div>`
        );
      }

      if (draft.status === 'dismissed') {
        return (
          `<div class="assistant-draft assistant-draft--dismissed" data-msg-idx="${msgIdx}" data-draft-idx="${dIdx}">` +
            `<span class="assistant-draft__muted">已忽略：${escapeHTML(draft.text)}</span>` +
          `</div>`
        );
      }

      const groupOptions = groups.map((g) =>
        `<option value="${escapeHTML(g.id)}"${g.id === draft.groupId ? ' selected' : ''}>${escapeHTML(g.name)}</option>`
      ).join('');

      return (
        `<div class="assistant-draft" data-msg-idx="${msgIdx}" data-draft-idx="${dIdx}">` +
          `<div class="assistant-draft__row">` +
            `<input type="text" class="assistant-draft__text" data-draft-field="text" value="${escapeHTML(draft.text)}" maxlength="200" aria-label="待办内容" placeholder="要做什么">` +
          `</div>` +
          `<div class="assistant-draft__meta">` +
            `<label class="assistant-draft__field">` +
              `<span class="assistant-draft__label">日期</span>` +
              `<input type="date" class="assistant-draft__date" data-draft-field="dueDate" value="${escapeHTML(draft.dueDate || '')}">` +
            `</label>` +
            `<label class="assistant-draft__field">` +
              `<span class="assistant-draft__label">群聊</span>` +
              `<select class="assistant-draft__group" data-draft-field="groupId">${groupOptions}</select>` +
            `</label>` +
          `</div>` +
          `<div class="assistant-draft__actions">` +
            `<button type="button" class="btn btn--ghost btn--xs" data-draft-dismiss="${msgIdx}:${dIdx}">忽略</button>` +
            `<button type="button" class="btn btn--primary btn--xs" data-draft-confirm="${msgIdx}:${dIdx}">确认加入</button>` +
          `</div>` +
        `</div>`
      );
    }).join('');

    return `<div class="assistant-drafts">${headHTML}${cards}</div>`;
  }

  function renderQuickPrompts() {
    if (!dom.assistantQuickEl) return;
    dom.assistantQuickEl.innerHTML = QUICK_PROMPTS.map(
      (q) => `<button type="button" class="assistant-chip" data-prompt="${escapeHTML(q)}">${escapeHTML(q)}</button>`
    ).join('');
  }

  function renderHistory() {
    if (!dom.assistantLogEl) return;
    if (!history.length) {
      dom.assistantLogEl.innerHTML =
        `<div class="assistant-welcome">` +
          `向我提问当前多群待办的优先级与截止冲突，或直接说「我周五下午3点要交实验报告」让我帮你生成待办卡片、一键加入清单与日历。无 API Key 时自动使用本地顾问兜底。` +
        `</div>`;
      return;
    }

    dom.assistantLogEl.innerHTML = history.map((msg, idx) => {
      const roleClass = msg.role === 'user' ? 'assistant-msg--user' : 'assistant-msg--bot';
      return (
        `<div class="assistant-msg ${roleClass}" data-msg-idx="${idx}">` +
          `<div class="assistant-msg__bubble">${formatBubbleText(msg.content)}</div>` +
          renderDraftsHTML(msg, idx) +
          renderRefsHTML(msg.refs) +
          renderMsgMeta(msg) +
        `</div>`
      );
    }).join('');
    dom.assistantLogEl.scrollTop = dom.assistantLogEl.scrollHeight;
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

  function setBusy(nextBusy) {
    busy = nextBusy;
    if (dom.assistantSendBtn) dom.assistantSendBtn.disabled = nextBusy;
    if (dom.assistantInputEl) dom.assistantInputEl.disabled = nextBusy;
  }

  function confirmSingleDraft(msgIdx, draftIdx) {
    const msg = history[msgIdx];
    const draft = msg && Array.isArray(msg.drafts) ? msg.drafts[draftIdx] : null;
    if (!draft || draft.status !== 'pending' || typeof addDraft !== 'function') return;

    const text = String(draft.text || '').trim();
    if (!text) {
      announce('请先填写待办内容');
      return;
    }
    const result = addDraft({
      text,
      dueDate: draft.dueDate || null,
      deadline: draft.deadline || null,
      groupId: draft.groupId,
      raw: draft.raw || text
    });
    if (!result) return;

    draft.text = text;
    draft.dueDate = result.dueDate || draft.dueDate || '';
    draft.groupName = result.groupName || draft.groupName;
    draft.status = 'added';
    draft.addedId = result.id || null;
    draft.duplicated = Boolean(result.duplicated);
    renderHistory();
  }

  function confirmAllDrafts(msgIdx) {
    const msg = history[msgIdx];
    if (!msg || !Array.isArray(msg.drafts) || typeof addDraft !== 'function') return;
    let addedCount = 0;
    let dupCount = 0;
    for (const draft of msg.drafts) {
      if (draft.status !== 'pending') continue;
      const text = String(draft.text || '').trim();
      if (!text) continue;
      const result = addDraft({
        text,
        dueDate: draft.dueDate || null,
        deadline: draft.deadline || null,
        groupId: draft.groupId,
        raw: draft.raw || text
      });
      if (!result) continue;
      draft.text = text;
      draft.dueDate = result.dueDate || draft.dueDate || '';
      draft.groupName = result.groupName || draft.groupName;
      draft.status = 'added';
      draft.addedId = result.id || null;
      draft.duplicated = Boolean(result.duplicated);
      if (result.duplicated) dupCount += 1;
      else addedCount += 1;
    }
    if (addedCount > 0) {
      announce(dupCount > 0 ? `已加入 ${addedCount} 条待办（${dupCount} 条清单中已有）` : `已加入 ${addedCount} 条待办`);
    } else if (dupCount > 0) {
      announce(`${dupCount} 条待办清单中已有`);
    }
    renderHistory();
  }

  async function sendMessage(rawText) {
    const text = String(rawText ?? dom.assistantInputEl?.value ?? '').trim();
    if (!text || busy) return null;

    if (dom.assistantInputEl) dom.assistantInputEl.value = '';

    const priorHistory = history.slice(-6).map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: 'user', content: text });
    const botMsg = {
      role: 'assistant',
      content: '',
      refs: [],
      drafts: [],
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
          } else if (event === 'drafts' && Array.isArray(data?.drafts)) {
            botMsg.drafts = hydrateDrafts(data.drafts);
          } else if (event === 'done' && data && typeof data === 'object') {
            if (!botMsg.content && data.reply) botMsg.content = data.reply;
            if (Array.isArray(data.refs)) botMsg.refs = data.refs;
            if (Array.isArray(data.drafts) && !botMsg.drafts.length) {
              botMsg.drafts = hydrateDrafts(data.drafts);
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
        botMsg.drafts = hydrateDrafts(json.drafts);
        botMsg.usedModel = json.usedModel || '';
        botMsg.fallback = Boolean(json.fallback);
        renderHistory();
      }

      announce(botMsg.drafts.length ? `日程助手已生成 ${botMsg.drafts.length} 条待办确认卡片` : '日程助手已回复');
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
      dom.assistantInputEl?.focus();
    }
  }

  function clearHistory() {
    if (activeCtrl) activeCtrl.abort();
    history.length = 0;
    renderHistory();
  }

  function open() {
    if (!dom.assistantDrawerEl) return;
    returnFocus = document.activeElement;
    dom.assistantDrawerEl.hidden = false;
    renderQuickPrompts();
    renderHistory();
    dom.assistantInputEl?.focus();
  }

  function close() {
    if (!dom.assistantDrawerEl) return;
    dom.assistantDrawerEl.hidden = true;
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

  // 卡片表单实时同步到内存草案状态
  const syncDraftField = (e) => {
    const fieldEl = e.target.closest('[data-draft-field]');
    if (!fieldEl) return;
    const card = fieldEl.closest('.assistant-draft');
    if (!card) return;
    const msgIdx = Number(card.getAttribute('data-msg-idx'));
    const draftIdx = Number(card.getAttribute('data-draft-idx'));
    const draft = history[msgIdx]?.drafts?.[draftIdx];
    if (!draft) return;
    const field = fieldEl.getAttribute('data-draft-field');
    if (field === 'text') {
      draft.text = fieldEl.value;
    } else if (field === 'dueDate') {
      draft.dueDate = fieldEl.value;
    } else if (field === 'groupId') {
      draft.groupId = fieldEl.value;
      const g = getGroupList().find((x) => x.id === fieldEl.value);
      if (g) draft.groupName = g.name;
    }
  };
  dom.assistantLogEl?.addEventListener('input', syncDraftField);
  dom.assistantLogEl?.addEventListener('change', syncDraftField);

  dom.assistantLogEl?.addEventListener('click', (e) => {
    const allBtn = e.target.closest('[data-draft-all]');
    if (allBtn) {
      confirmAllDrafts(Number(allBtn.getAttribute('data-draft-all')));
      return;
    }
    const confirmBtn = e.target.closest('[data-draft-confirm]');
    if (confirmBtn) {
      const [mIdx, dIdx] = String(confirmBtn.getAttribute('data-draft-confirm') || '').split(':').map(Number);
      confirmSingleDraft(mIdx, dIdx);
      return;
    }
    const dismissBtn = e.target.closest('[data-draft-dismiss]');
    if (dismissBtn) {
      const [mIdx, dIdx] = String(dismissBtn.getAttribute('data-draft-dismiss') || '').split(':').map(Number);
      const draft = history[mIdx]?.drafts?.[dIdx];
      if (draft && draft.status === 'pending') {
        draft.status = 'dismissed';
        renderHistory();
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
    if (e.key === 'Escape' && dom.assistantDrawerEl && !dom.assistantDrawerEl.hidden) {
      close();
    }
  });

  renderQuickPrompts();
  renderHistory();

  return { open, close, toggle, sendMessage, clearHistory };
}
