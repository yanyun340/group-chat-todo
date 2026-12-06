// 自然语言流式日程助手抽屉（前端独立模块，待 Wave 2.3 挂载入口）
import { escapeHTML } from '../rules/extractor.js';

const QUICK_PROMPTS = [
  '今天最紧急的是什么？',
  '本周有哪些截止冲突？',
  '有哪些待确认事项？',
  '帮我排个执行优先级'
];

function formatBubbleText(text) {
  return escapeHTML(String(text || '')).replace(/\n/g, '<br>');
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

export function initAssistant(ctx = {}) {
  const { state, dom = {}, getCustomAI, selectItem, announce = () => {} } = ctx;
  const history = [];
  let busy = false;
  let activeCtrl = null;
  let returnFocus = null;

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
          `向我提问当前多群待办的优先级、截止冲突或安排建议。无 API Key 时自动使用本地日程顾问回答。` +
        `</div>`;
      return;
    }

    dom.assistantLogEl.innerHTML = history.map((msg) => {
      const roleClass = msg.role === 'user' ? 'assistant-msg--user' : 'assistant-msg--bot';
      const meta = msg.role === 'assistant' && msg.usedModel
        ? `<div class="assistant-msg__meta">${escapeHTML(msg.fallback ? '本地规则顾问' : msg.usedModel)}</div>`
        : '';
      return (
        `<div class="assistant-msg ${roleClass}">` +
          `<div class="assistant-msg__bubble">${formatBubbleText(msg.content)}</div>` +
          renderRefsHTML(msg.refs) +
          meta +
        `</div>`
      );
    }).join('');
    dom.assistantLogEl.scrollTop = dom.assistantLogEl.scrollHeight;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    if (dom.assistantSendBtn) dom.assistantSendBtn.disabled = nextBusy;
    if (dom.assistantInputEl) dom.assistantInputEl.disabled = nextBusy;
  }

  async function sendMessage(rawText) {
    const text = String(rawText ?? dom.assistantInputEl?.value ?? '').trim();
    if (!text || busy) return null;

    if (dom.assistantInputEl) dom.assistantInputEl.value = '';

    const priorHistory = history.slice(-6).map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: 'user', content: text });
    const botMsg = { role: 'assistant', content: '', refs: [], usedModel: '', fallback: false };
    history.push(botMsg);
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
        headers: { 'Content-Type': 'application/json' },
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
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let currentEvent = 'message';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) {
              currentEvent = 'message';
              continue;
            }
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
              continue;
            }
            if (!line.startsWith('data:')) continue;
            const rawData = line.slice(5).trim();
            if (!rawData) continue;
            try {
              const data = JSON.parse(rawData);
              if (currentEvent === 'delta' && data.delta) {
                botMsg.content += data.delta;
                renderHistory();
              } else if (currentEvent === 'refs' && Array.isArray(data.refs)) {
                botMsg.refs = data.refs;
                renderHistory();
              } else if (currentEvent === 'done') {
                if (!botMsg.content && data.reply) botMsg.content = data.reply;
                if (Array.isArray(data.refs)) botMsg.refs = data.refs;
                botMsg.usedModel = data.usedModel || '';
                botMsg.fallback = Boolean(data.fallback);
                renderHistory();
              }
            } catch { /* 忽略非 JSON SSE 帧 */ }
          }
        }
      } else {
        const json = await resp.json();
        botMsg.content = json.reply || '（暂无回答）';
        botMsg.refs = Array.isArray(json.refs) ? json.refs : [];
        botMsg.usedModel = json.usedModel || '';
        botMsg.fallback = Boolean(json.fallback);
        renderHistory();
      }

      announce('日程助手已回复');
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
  dom.assistantLogEl?.addEventListener('click', (e) => {
    const refBtn = e.target.closest('[data-ref-id]');
    if (!refBtn) return;
    const id = refBtn.getAttribute('data-ref-id');
    if (id && typeof selectItem === 'function') {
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
