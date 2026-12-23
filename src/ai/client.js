// 前端 AI 客户端与配置管理（统一 SSE 流式消费 + 服务端代理测试连接 + 离线浏览器直连兜底）
import {
  AI_CFG_KEY,
  AI_CACHE_KEY,
  AI_PROMPT_VERSION,
  AI_MAX_CHAT,
  AI_PRESETS
} from '../rules/constants.js';
import { extractAll, looksLikePromptInjection } from '../rules/extractor.js';
import { todayKey } from '../rules/dates.js';
import { detectChatChanges, filterRedundantExtractedItems } from '../rules/changes.js';
import { parseAndVerifyAIItems } from '../rules/evidence.js';
import { buildAIExtractPrompt } from '../rules/prompts.js';
import { getTargetGroupId, scopedItems } from '../store/state.js';

export { buildAIExtractPrompt };

/**
 * 逐帧解析 Fetch SSE 响应流（兼容跨 chunk 拆包、CRLF 与尾包 flush）。
 */
export async function consumeSSEStream(response, onEvent) {
  if (!response || !response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const dispatchBlock = (block) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (!dataLines.length) return;
    const raw = dataLines.join('\n');
    let parsed = raw;
    try {
      parsed = JSON.parse(raw);
    } catch { /* 纯文本透传 */ }
    onEvent(eventName, parsed);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        if (block.trim()) dispatchBlock(block);
      }
    }
  } finally {
    reader.releaseLock();
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const block of buffer.split(/\r?\n\r?\n/)) {
      if (block.trim()) dispatchBlock(block);
    }
  }
}

export function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export function aiEndpoint(cfg) {
  let base = String((cfg && cfg.baseUrl) || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/chat\/completions$/.test(base)) return base;
  return base + '/chat/completions';
}

export function initAI(ctx) {
  const { state, dom, save, setHint, announce, applyExtractResult, appendStreamItem, doExtract, pipeline } = ctx;

  let aiConfig = {
    provider: 'deepseek',
    baseUrl: AI_PRESETS.deepseek.baseUrl,
    model: AI_PRESETS.deepseek.model,
    key: ''
  };
  let aiBusy = false;
  let aiCache = {};
  let aiSeq = 0;
  let aiPendingText = null;
  let activeStreamCtrl = null;
  let healthProbePromise = null;

  function loadAIConfig() {
    try {
      const raw = localStorage.getItem(AI_CFG_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (!d || typeof d !== 'object') return;
      if (d.provider) aiConfig.provider = d.provider;
      if (d.baseUrl) aiConfig.baseUrl = d.baseUrl;
      if (d.model) aiConfig.model = d.model;
      if (typeof d.key === 'string') aiConfig.key = d.key;
    } catch { /* 损坏则用默认值 */ }
  }

  function persistAIConfig() {
    try { localStorage.setItem(AI_CFG_KEY, JSON.stringify(aiConfig)); } catch { /* 忽略 */ }
  }

  function aiReady() {
    return !!(aiConfig.baseUrl && aiConfig.model && (aiConfig.key || aiConfig.provider === 'ollama'));
  }

  function canUseAI() {
    return aiReady() || Boolean(state.serverOnline && state.serverHealth && state.serverHealth.hasServerKey);
  }

  function useServerStream() {
    return Boolean(state.serverOnline && location.protocol !== 'file:');
  }

  function getMaxChatChars() {
    if (useServerStream() && state.serverHealth?.limits?.maxTextChars > 0) {
      return state.serverHealth.limits.maxTextChars;
    }
    return AI_MAX_CHAT;
  }

  function getMaxVisionImages() {
    const limits = state.serverHealth?.limits || {};
    if (aiReady()) {
      return Number(limits.maxVisionImagesCustom) > 0 ? Number(limits.maxVisionImagesCustom) : 12;
    }
    return Number(limits.maxVisionImagesFree) > 0 ? Number(limits.maxVisionImagesFree) : 6;
  }

  function loadAICache() {
    try {
      const d = JSON.parse(localStorage.getItem(AI_CACHE_KEY) || '{}');
      aiCache = d && typeof d === 'object' ? d : {};
    } catch { aiCache = {}; }
  }

  function persistAICache() {
    try {
      const keys = Object.keys(aiCache);
      if (keys.length > 20) {
        keys.sort((a, b) => (aiCache[a].ts || 0) - (aiCache[b].ts || 0))
          .slice(0, keys.length - 20)
          .forEach((k) => { delete aiCache[k]; });
      }
      localStorage.setItem(AI_CACHE_KEY, JSON.stringify(aiCache));
    } catch { /* 忽略 */ }
  }

  async function aiChat(system, user, opts = {}) {
    const cfg = opts.cfg || aiConfig;
    const url = aiEndpoint(cfg);
    if (!url) throw new Error('接口地址为空');
    if (!cfg.key && cfg.provider !== 'ollama') throw new Error('还没有填 API Key');

    const ctrl = new AbortController();
    activeStreamCtrl = ctrl;
    const timer = window.setTimeout(() => { ctrl.abort(); }, opts.timeout || 25000);
    const body = {
      model: cfg.model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ]
    };
    if (cfg.provider !== 'ollama') body.response_format = { type: 'json_object' };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;

    const headers = { 'Content-Type': 'application/json' };
    if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('请求已取消或超时');
      throw new Error('网络请求失败（检查地址、代理或跨域限制）');
    } finally {
      window.clearTimeout(timer);
      if (activeStreamCtrl === ctrl) activeStreamCtrl = null;
    }

    if (!res.ok) {
      let detail = '';
      try {
        const j = await res.json();
        detail = (j && j.error && (j.error.message || j.error.code)) || '';
      } catch { /* 非 JSON */ }
      throw new Error('HTTP ' + res.status + (detail ? '：' + String(detail).slice(0, 140) : ''));
    }

    let data;
    try { data = await res.json(); } catch { throw new Error('返回的不是 JSON'); }
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    const content = msg && msg.content;
    if (!content) throw new Error('返回内容为空');
    return String(content);
  }

  function setAINote(msg, kind) {
    if (!dom.aiNoteEl) return;
    dom.aiNoteEl.textContent = msg || '';
    dom.aiNoteEl.hidden = !msg;
    dom.aiNoteEl.className = 'ai-note' + (kind ? ' ai-note--' + kind : '');
  }

  function setAIDialogStatus(msg, kind) {
    if (!dom.aiDialogStatusEl) return;
    dom.aiDialogStatusEl.textContent = msg || '';
    dom.aiDialogStatusEl.className = 'ai-why' + (kind === 'ok' ? ' ai-note--ok' : kind === 'warn' ? ' ai-note--warn' : '');
  }

  function updateAIUI() {
    dom.extractBtn.disabled = aiBusy;
    dom.extractBtn.setAttribute('aria-busy', aiBusy ? 'true' : 'false');
    if (dom.ingestRunBtn) dom.ingestRunBtn.disabled = aiBusy;
    const extractLabel = dom.extractBtn.querySelector('span');
    const serverReady = !!(state.serverHealth && state.serverHealth.hasServerKey);
    if (extractLabel) {
      extractLabel.textContent = aiBusy ? 'AI 整理中…' : ((aiReady() || serverReady) ? 'AI 提取' : '提取待办');
    }
    if (dom.aiSettingsBtn) {
      dom.aiSettingsBtn.classList.toggle('is-on', aiReady());
      dom.aiSettingsBtn.title = aiReady() ? 'AI 设置（已启用：提取时由 AI 整理）' : 'AI 设置';
    }
  }

  function updateProviderHint(providerKey) {
    if (!dom.aiProviderHintEl) return;
    const preset = AI_PRESETS[providerKey];
    dom.aiProviderHintEl.textContent = (preset && preset.hint) || '';
  }

  let aiReturnFocus = null;

  function openAIDialog() {
    if (!dom.aiDialogEl) return;
    aiReturnFocus = document.activeElement;
    const prov = AI_PRESETS[aiConfig.provider] ? aiConfig.provider : 'custom';
    dom.aiProviderEl.value = prov;
    dom.aiBaseEl.value = aiConfig.baseUrl || '';
    dom.aiModelEl.value = aiConfig.model || '';
    dom.aiKeyEl.value = aiConfig.key || '';
    updateProviderHint(prov);
    setAIDialogStatus('');
    dom.aiDialogEl.hidden = false;
    dom.aiBaseEl.focus();
  }

  function closeAIDialog() {
    if (dom.aiDialogEl) dom.aiDialogEl.hidden = true;
    if (aiReturnFocus && typeof aiReturnFocus.focus === 'function') {
      aiReturnFocus.focus();
    }
    aiReturnFocus = null;
  }

  function readAIForm() {
    return {
      provider: dom.aiProviderEl.value,
      baseUrl: dom.aiBaseEl.value.trim(),
      model: dom.aiModelEl.value.trim(),
      key: dom.aiKeyEl.value.trim()
    };
  }

  function cancelPending() {
    aiSeq++;
    aiPendingText = null;
    if (activeStreamCtrl) {
      try { activeStreamCtrl.abort(); } catch { /* 忽略 */ }
      activeStreamCtrl = null;
    }
  }

  async function streamExtractViaServer(chat, rawText, seq, truncated, maxChars) {
    const customAI = aiReady() ? { ...aiConfig } : null;
    const modelLabel = customAI
      ? customAI.model
      : (state.serverHealth?.defaultModel || 'deepseek-flash');

    pipeline?.start({ modelLabel });
    ctx.changes?.hide?.();
    setAINote('三步流式管线运行中…');
    setHint('正在通过三步流式管线提取待办…');

    const ctrl = new AbortController();
    activeStreamCtrl = ctrl;

    let received = 0;
    let added = 0;
    let upgraded = 0;
    let skipped = 0;
    let dropped = 0;
    let dupes = 0;
    let fallback = false;
    let fallbackReason = '';
    let usedModel = modelLabel;
    let quotaRemaining = null;
    let serverTruncated = truncated;
    let effectiveMaxChars = maxChars;

    const targetGroupId = getTargetGroupId(state);
    const existingForChanges = state.items
      .filter((it) => it && !it.done && !it.cancelled && (it.groupId || 'default') === targetGroupId)
      .slice(0, 200)
      .map((it) => ({
        id: it.id,
        text: it.text,
        deadline: it.deadline || null,
        dueDate: it.dueDate || null,
        groupId: it.groupId || 'default',
        done: false
      }));
    const streamAddedIds = [];
    const rollbackStreamItems = () => {
      pipeline?.resetStream?.();
      received = 0;
      added = 0;
      upgraded = 0;
      skipped = 0;
      if (!streamAddedIds.length) return;
      const dropSet = new Set(streamAddedIds.splice(0, streamAddedIds.length));
      state.items = state.items.filter((it) => !dropSet.has(it.id));
      ctx.renderGroups?.();
      ctx.renderAll?.();
    };
    let detectedChangeCount = 0;

    try {
      const res = await fetch('/api/extract/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: chat,
          groupId: targetGroupId,
          existingItems: existingForChanges,
          clientDate: todayKey(),
          customAI
        }),
        signal: ctrl.signal
      });

      if (!res.ok) {
        let errMsg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j && j.error) errMsg = j.error;
        } catch { /* 非 JSON */ }
        throw new Error(errMsg);
      }

      await consumeSSEStream(res, (event, data) => {
        if (seq !== aiSeq) return;
        if (event === 'step') {
          if (data?.stage === 'prefilter' && data?.stats?.truncated) {
            serverTruncated = true;
            if (data.stats.maxChars) effectiveMaxChars = data.stats.maxChars;
          }
          pipeline?.onStep(data);
        } else if (event === 'thought') {
          pipeline?.onThought(data?.delta || '');
        } else if (event === 'hallucination') {
          dropped = Number(data?.dropped) || dropped;
          pipeline?.onHallucination(data);
        } else if (event === 'fallback') {
          if (data?.resetStream) rollbackStreamItems();
          fallback = true;
          fallbackReason = data?.reason || '已自动切回本地规则引擎';
          pipeline?.onFallback(data);
        } else if (event === 'changes' && Array.isArray(data?.changes)) {
          detectedChangeCount = data.changes.length;
          ctx.changes?.show(data.changes);
        } else if (event === 'item' && data?.item) {
          received += 1;
          const itemWithGroup = { ...data.item, groupId: data.item.groupId || targetGroupId };
          const r = appendStreamItem ? appendStreamItem(itemWithGroup) : { added: 0, upgraded: 0, skipped: 0 };
          if (r.added > 0 && itemWithGroup.id) streamAddedIds.push(itemWithGroup.id);
          added += r.added;
          upgraded += r.upgraded;
          skipped += r.skipped;
          const itemStatus = r.added > 0 ? 'added' : (r.upgraded > 0 ? 'upgraded' : 'duplicate');
          pipeline?.onItem?.(
            r.id && r.id !== itemWithGroup.id ? { ...itemWithGroup, id: r.id } : itemWithGroup,
            { status: itemStatus }
          );
        } else if (event === 'done') {
          if (data?.usedModel) usedModel = data.usedModel;
          if (typeof data?.dropped === 'number') dropped = data.dropped;
          if (typeof data?.dupes === 'number') dupes = data.dupes;
          if (typeof data?.fallback === 'boolean') fallback = data.fallback;
          if (typeof data?.quotaRemaining === 'number') quotaRemaining = data.quotaRemaining;
          if (data?.truncated === true) serverTruncated = true;
        }
      });

      if (seq !== aiSeq) return;

      pipeline?.onDone({
        total: received,
        dropped,
        usedModel,
        fallback,
        quotaRemaining,
        isCustomAI: Boolean(customAI)
      });

      if (state.serverHealth?.quota && typeof quotaRemaining === 'number' && !customAI) {
        state.serverHealth.quota.ipRemaining = quotaRemaining;
      }

      const scopedCount = scopedItems(state).length;
      if (added === 0 && upgraded === 0) {
        if (detectedChangeCount > 0) {
          setHint(`检测到 ${detectedChangeCount} 条针对已有待办的变更通知，请在上方卡片确认更新。`, 'ok');
        } else if (scopedCount === 0) {
          setHint(fallback ? '本地规则没识别到待办。' : 'AI 没从这段记录里找到待办。', 'warn');
        } else if (received > 0) {
          setHint(`这段文字里的 ${received} 条待办清单里都有，没有重复添加；原有 ${scopedCount} 条都保留着。`, 'warn');
        } else {
          setHint(`没识别到新待办；原有 ${scopedCount} 条都保留着。`, 'warn');
        }
      } else {
        const prefix = fallback ? '已通过本地规则提取 ' : 'AI 流式提取完成，共识别 ';
        let hint = `${prefix}${received} 件待办`;
        if (upgraded > 0) hint += `，${upgraded} 条由待确认转为待办`;
        if (skipped > 0) hint += `，${skipped} 条清单里已有`;
        hint += `；当前清单共 ${scopedCount} 条。`;
        setHint(hint, fallback ? 'warn' : 'ok');
      }

      const notes = [];
      if (fallback) notes.push(fallbackReason || '已自动降级为本地规则');
      if (serverTruncated) notes.push(`内容超过 ${effectiveMaxChars} 字上限，仅提取前 ${effectiveMaxChars} 字`);
      if (dupes) notes.push(`${dupes} 条重复已合并`);
      if (dropped) notes.push(`已拦截 ${dropped} 条无依据幻觉`);
      setAINote(
        notes.length ? notes.join('；') + '。' : '',
        (fallback || dropped || serverTruncated) ? 'warn' : 'ok'
      );
      announce(fallback ? `已降级本地规则提取 ${received} 件待办` : `AI 已流式整理出 ${received} 件待办`);
      save?.();
    } catch (e) {
      if (seq !== aiSeq || e?.name === 'AbortError') return;
      rollbackStreamItems();
      const local = extractAll(rawText);
      const localChanges = detectChatChanges(rawText, existingForChanges, { groupId: targetGroupId });
      const filteredLocal = filterRedundantExtractedItems(local.items, localChanges);
      ctx.changes?.show(localChanges);
      const reason = `流式服务连接失败（${e.message}），已自动切回本地规则引擎`;
      pipeline?.onStep({ stage: 'prefilter', status: 'done', summary: `本地规则命中 ${filteredLocal.length} 条候选` });
      pipeline?.onStep({ stage: 'llm', status: 'skipped', summary: '已切换本地规则引擎' });
      pipeline?.onFallback({ reason });
      pipeline?.onStep({ stage: 'verify', status: 'done', summary: `本地规则直接提取 ${filteredLocal.length} 条待办` });
      pipeline?.onDone({ total: filteredLocal.length, dropped: 0, usedModel: 'local-rules', fallback: true });
      applyExtractResult(filteredLocal, {
        hint: 'AI 流式提取失败，已改用本地规则提取 ' + filteredLocal.length + ' 件待办。',
        emptyHint: localChanges.length ? `检测到 ${localChanges.length} 条群聊变更提醒，请在上方确认。` : 'AI 流式提取失败，本地规则也没识别到待办。',
        kind: 'warn'
      });
      setAINote(reason + '，数据没有丢。', 'warn');
      announce('AI 提取失败，已改用本地规则');
    } finally {
      if (activeStreamCtrl === ctrl) activeStreamCtrl = null;
    }
  }

  async function aiExtract(text) {
    const seq = ++aiSeq;
    if (aiBusy) {
      aiPendingText = text;
      return;
    }
    aiBusy = true;
    updateAIUI();

    const maxChars = getMaxChatChars();
    let chat = text;
    let truncated = false;
    if (chat.length > maxChars) {
      chat = chat.slice(0, maxChars);
      truncated = true;
    }

    try {
      if (useServerStream()) {
        await streamExtractViaServer(chat, text, seq, truncated, maxChars);
        return;
      }

      setAINote('正在请 AI 整理这段群聊…');
      setHint('AI 正在整理待办…');

      // 与服务端 server/agent.js Step-1 保持一致：整行剥离疑似提示词注入后再送入模型上下文（保留行数对应）
      const sanitizedChat = chat
        .split(/\r?\n/)
        .map((ln) => (looksLikePromptInjection(ln) ? '' : ln))
        .join('\n');
      const built = buildAIExtractPrompt(sanitizedChat);
      const cacheKey = hashStr(AI_PROMPT_VERSION + '|' + aiConfig.baseUrl + '|' + aiConfig.model + '|' + sanitizedChat);
      let content = null;
      let fromCache = false;
      if (aiCache[cacheKey] && aiCache[cacheKey].content) {
        content = aiCache[cacheKey].content;
        fromCache = true;
      }
      if (!content) {
        content = await aiChat(built.system, built.user, { timeout: 65000, maxTokens: 8192 });
        aiCache[cacheKey] = { ts: Date.now(), content };
        persistAICache();
      }

      if (seq !== aiSeq) return;

      const r = parseAndVerifyAIItems(content, chat, { origin: 'ai-text' });
      const targetGroupId = getTargetGroupId(state);
      const localChanges = detectChatChanges(chat, state.items, { groupId: targetGroupId });
      const filteredItems = filterRedundantExtractedItems(r.items, localChanges);
      ctx.changes?.show(localChanges);
      applyExtractResult(filteredItems, {
        hint: 'AI 已整理出 ' + filteredItems.length + ' 件待办' + (localChanges.length ? `，并检测到 ${localChanges.length} 条变更` : '') + '。',
        emptyHint: localChanges.length ? `检测到 ${localChanges.length} 条群聊变更提醒，请在上方卡片确认更新。` : 'AI 没从这段记录里找到待办。'
      });

      const notes = [];
      if (fromCache) notes.push('结果来自缓存');
      if (truncated) notes.push('内容超过 ' + maxChars + ' 字，只整理了前 ' + maxChars + ' 字');
      if (r.dupes) notes.push(r.dupes + ' 条重复已合并');
      if (r.dropped) notes.push(r.dropped + ' 条输出未通过原文校验，已丢弃');
      setAINote(notes.length ? 'AI 整理完成：' + notes.join('；') + '。' : '', r.dropped ? 'warn' : 'ok');
      announce('AI 已整理出 ' + r.items.length + ' 件待办');
    } catch (e) {
      if (seq !== aiSeq) return;
      const targetGroupId = getTargetGroupId(state);
      const localChanges = detectChatChanges(text, state.items, { groupId: targetGroupId });
      const local = extractAll(text);
      const filteredItems = filterRedundantExtractedItems(local.items, localChanges);
      ctx.changes?.show(localChanges);
      applyExtractResult(filteredItems, {
        hint: 'AI 整理失败，已改用本地规则提取 ' + filteredItems.length + ' 件待办' + (localChanges.length ? `，并检测到 ${localChanges.length} 条变更` : '') + '。',
        emptyHint: localChanges.length
          ? `AI 整理失败，已检测到 ${localChanges.length} 条群聊变更提醒，请在上方卡片确认更新。`
          : 'AI 整理失败，本地规则也没识别到待办。',
        kind: 'warn'
      });
      setAINote('AI 整理失败：' + e.message + '。已改用本地规则结果，数据没有丢。', 'warn');
      announce('AI 整理失败，已改用本地规则');
    } finally {
      aiBusy = false;
      updateAIUI();
      if (aiPendingText !== null) {
        const next = aiPendingText;
        aiPendingText = null;
        aiExtract(next);
      }
    }
  }

  async function visionExtract(imageInput) {
    const images = Array.isArray(imageInput)
      ? imageInput.map((s) => String(s || '')).filter(Boolean)
      : (imageInput ? [String(imageInput)] : []);
    if (!images.length) return false;
    if (aiBusy) {
      setHint('当前正在提取待办，请稍候完成后再识别截图。', 'warn');
      return false;
    }
    if (state.selectMode) ctx.exitSelectMode?.();
    ctx.hideUndo?.();
    await waitForServerHealth(1200);
    if (!useServerStream()) {
      setHint('截图识图需要通过 npm start 启动轻量服务；离线双击模式请直接粘贴文字或拖入 .txt/.json 文件。', 'warn');
      return false;
    }

    const seq = ++aiSeq;
    aiBusy = true;
    updateAIUI();

    const targetGroupId = getTargetGroupId(state);
    const customAI = aiReady() ? { ...aiConfig } : null;
    const modelLabel = customAI
      ? customAI.model
      : (state.serverHealth?.defaultModel || 'deepseek-flash');
    const isMulti = images.length > 1;

    pipeline?.start({ modelLabel: isMulti ? `${modelLabel} · Vision ×${images.length}` : `${modelLabel} · Vision` });
    ctx.changes?.hide?.();
    setAINote(isMulti ? `多图长截屏识图管线运行中（共 ${images.length} 片）…` : '多模态截图识图管线运行中…');
    setHint(isMulti ? `正在逐片转写 ${images.length} 张群聊截图并合并提取待办…` : '正在识别群聊截图中的文字与待办…');

    const ctrl = new AbortController();
    activeStreamCtrl = ctrl;

    let received = 0;
    let added = 0;
    let upgraded = 0;
    let skipped = 0;
    let dropped = 0;
    let detectedChangeCount = 0;
    let fallback = false;
    let fallbackReason = '';
    let usedModel = modelLabel;
    let quotaRemaining = null;
    let transcript = '';
    let lineOffset = 0;
    const streamAddedIds = [];
    const rollbackStreamItems = () => {
      pipeline?.resetStream?.();
      received = 0;
      added = 0;
      upgraded = 0;
      skipped = 0;
      if (!streamAddedIds.length) return;
      const dropSet = new Set(streamAddedIds.splice(0, streamAddedIds.length));
      state.items = state.items.filter((it) => !dropSet.has(it.id));
      ctx.renderGroups?.();
      ctx.renderAll?.();
    };

    const existingForChanges = (state.items || [])
      .filter((it) => it && !it.done && !it.cancelled && (it.groupId || 'default') === targetGroupId)
      .slice(0, 80)
      .map((it) => ({
        id: it.id,
        text: it.text,
        deadline: it.deadline || null,
        dueDate: it.dueDate || null,
        groupId: it.groupId || 'default',
        done: false
      }));

    const reqPayload = isMulti
      ? { images, groupId: targetGroupId, existingItems: existingForChanges, clientDate: todayKey(), customAI }
      : { imageDataUrl: images[0], groupId: targetGroupId, existingItems: existingForChanges, clientDate: todayKey(), customAI };

    try {
      const res = await fetch('/api/extract/vision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqPayload),
        signal: ctrl.signal
      });

      if (!res.ok) {
        let errMsg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j && j.error) errMsg = j.error;
        } catch { /* 非 JSON */ }
        throw new Error(errMsg);
      }

      await consumeSSEStream(res, (event, data) => {
        if (seq !== aiSeq) return;
        if (event === 'step') {
          pipeline?.onStep(data);
        } else if (event === 'thought') {
          pipeline?.onThought(data?.delta || '');
        } else if (event === 'transcript' && data?.text) {
          transcript = String(data.text);
          const targetGrp = (state.groups || []).find((g) => g.id === targetGroupId);
          const isCurrentGroup = getTargetGroupId(state) === targetGroupId;
          const baseText = isCurrentGroup && dom.chatEl
            ? dom.chatEl.value
            : (targetGrp ? (targetGrp.rawChat || '') : '');
          const trimmedBase = baseText.replace(/\s+$/, '');
          let nextText = baseText;
          if (!trimmedBase.trim()) {
            nextText = transcript;
            lineOffset = 0;
          } else {
            const idx = baseText.indexOf(transcript);
            if (idx >= 0) {
              lineOffset = baseText.slice(0, idx).split(/\r?\n/).length - 1;
            } else {
              lineOffset = trimmedBase.split(/\r?\n/).length + 1;
              nextText = `${trimmedBase}\n\n${transcript}`;
            }
          }
          if (targetGrp) {
            targetGrp.rawChat = nextText;
            targetGrp.updatedAt = Date.now();
          }
          if (isCurrentGroup && dom.chatEl) {
            dom.chatEl.value = nextText;
          }
        } else if (event === 'hallucination') {
          dropped = Number(data?.dropped) || dropped;
          pipeline?.onHallucination(data);
        } else if (event === 'fallback') {
          if (data?.resetStream) rollbackStreamItems();
          fallback = true;
          fallbackReason = data?.reason || '截图识图未能完成';
          pipeline?.onFallback(data);
        } else if (event === 'changes' && Array.isArray(data?.changes)) {
          detectedChangeCount = data.changes.length;
          ctx.changes?.show(data.changes);
        } else if (event === 'item' && data?.item) {
          received += 1;
          const item = lineOffset > 0 && typeof data.item.line === 'number'
            ? { ...data.item, line: data.item.line + lineOffset, groupId: data.item.groupId || targetGroupId }
            : { ...data.item, groupId: data.item.groupId || targetGroupId };
          const r = appendStreamItem ? appendStreamItem(item) : { added: 0, upgraded: 0, skipped: 0 };
          if (r.added > 0 && item.id) streamAddedIds.push(item.id);
          added += r.added;
          upgraded += r.upgraded;
          skipped += r.skipped;
          const itemStatus = r.added > 0 ? 'added' : (r.upgraded > 0 ? 'upgraded' : 'duplicate');
          pipeline?.onItem?.(
            r.id && r.id !== item.id ? { ...item, id: r.id } : item,
            { status: itemStatus }
          );
        } else if (event === 'done') {
          if (data?.usedModel) usedModel = data.usedModel;
          if (typeof data?.dropped === 'number') dropped = data.dropped;
          if (typeof data?.fallback === 'boolean') fallback = data.fallback;
          if (typeof data?.quotaRemaining === 'number') quotaRemaining = data.quotaRemaining;
        }
      });

      if (seq !== aiSeq) return;

      pipeline?.onDone({
        total: received,
        dropped,
        usedModel,
        fallback,
        quotaRemaining,
        isCustomAI: Boolean(customAI)
      });

      if (state.serverHealth?.quota && typeof quotaRemaining === 'number' && !customAI) {
        state.serverHealth.quota.ipRemaining = quotaRemaining;
      }

      const scopedCount = scopedItems(state).length;
      if (fallback && added === 0 && upgraded === 0) {
        setHint(fallbackReason || '截图识图未能完成，可改用文字粘贴或文件拖入。', 'warn');
      } else if (fallback && (added > 0 || upgraded > 0)) {
        setHint(`截图转写完成，已自动降级本地规则提取 ${received} 件待办；当前清单共 ${scopedCount} 条。`, 'ok');
      } else if (added === 0 && upgraded === 0 && detectedChangeCount > 0) {
        setHint(`截图识别检测到 ${detectedChangeCount} 条针对已有待办的变更通知，请在上方卡片确认更新。`, 'ok');
      } else if (added === 0 && upgraded === 0) {
        setHint(
          received > 0
            ? `截图里的 ${received} 条待办清单里都有，没有重复添加；原有 ${scopedCount} 条都保留着。`
            : '已识别截图文字，但未发现明确待办。',
          'warn'
        );
      } else {
        let hint = `截图识图完成，共识别 ${received} 件待办`;
        if (upgraded > 0) hint += `，${upgraded} 条由待确认转为待办`;
        if (skipped > 0) hint += `，${skipped} 条清单里已有`;
        hint += `；当前清单共 ${scopedCount} 条。`;
        setHint(hint, 'ok');
      }

      const notes = [];
      if (fallback) notes.push(fallbackReason || '截图识图未启用');
      if (transcript) notes.push('截图文字已自动追加至输入框便于核对原文');
      if (dropped) notes.push(`已拦截 ${dropped} 条无依据幻觉`);
      setAINote(notes.length ? notes.join('；') + '。' : '', (fallback || dropped) ? 'warn' : 'ok');
      announce(fallback && added === 0 && upgraded === 0 ? '截图识图未完成' : `截图识图提取出 ${received} 件待办`);
      save?.();
    } catch (e) {
      if (seq !== aiSeq || e?.name === 'AbortError') return;
      rollbackStreamItems();
      const reason = `截图识图连接失败（${e.message}），请检查服务状态或改用文字粘贴`;
      pipeline?.onFallback({ reason });
      pipeline?.onDone({ total: 0, dropped: 0, usedModel: 'none', fallback: true });
      setHint(reason, 'warn');
      setAINote(reason, 'warn');
    } finally {
      if (activeStreamCtrl === ctrl) activeStreamCtrl = null;
      aiBusy = false;
      updateAIUI();
      if (aiPendingText !== null) {
        const next = aiPendingText;
        aiPendingText = null;
        aiExtract(next);
      }
    }
  }

  function probeServerHealth() {
    if (location.protocol === 'file:') return Promise.resolve(null);
    healthProbePromise = (async () => {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = await res.json();
        state.serverOnline = true;
        state.serverHealth = data;
        updateAIUI();
        return data;
      } catch {
        return null;
      }
    })();
    return healthProbePromise;
  }

  async function waitForServerHealth(timeoutMs = 1200) {
    if (state.serverOnline || location.protocol === 'file:' || !healthProbePromise) return;
    await Promise.race([
      healthProbePromise,
      new Promise((resolve) => window.setTimeout(resolve, timeoutMs))
    ]);
  }

  if (dom.aiSettingsBtn) dom.aiSettingsBtn.addEventListener('click', openAIDialog);
  if (dom.aiProviderEl) {
    dom.aiProviderEl.addEventListener('change', () => {
      const val = dom.aiProviderEl.value;
      const preset = AI_PRESETS[val];
      updateProviderHint(val);
      if (!preset) return;
      if (val === 'custom') return;
      if (preset.baseUrl) dom.aiBaseEl.value = preset.baseUrl;
      if (preset.model) dom.aiModelEl.value = preset.model;
    });
  }
  if (dom.aiSaveBtn) {
    dom.aiSaveBtn.addEventListener('click', () => {
      const cfg = readAIForm();
      if (!cfg.baseUrl || !cfg.model) {
        setAIDialogStatus('接口地址和模型不能为空。', 'warn');
        return;
      }
      aiConfig = cfg;
      persistAIConfig();
      closeAIDialog();
      updateAIUI();
      if (typeof ctx.onAIConfigChange === 'function') ctx.onAIConfigChange(aiConfig);
      if (!aiReady()) {
        setAINote('已保存，但没有填 API Key——AI 提取仍不可用，继续使用本地规则。', 'warn');
      } else if (dom.chatEl.value.trim()) {
        doExtract();
      } else {
        setAINote('AI 已配置，下次提取会直接由 AI 整理成待办。', 'ok');
      }
    });
  }
  if (dom.aiTestBtn) {
    dom.aiTestBtn.addEventListener('click', async () => {
      const cfg = readAIForm();
      const needKey = cfg.provider !== 'ollama';
      if (!cfg.baseUrl || !cfg.model || (needKey && !cfg.key)) {
        setAIDialogStatus(needKey ? '地址、模型、Key 都填了才能测试。' : '地址和模型填了才能测试。', 'warn');
        return;
      }
      dom.aiTestBtn.disabled = true;
      setAIDialogStatus('正在测试…');
      try {
        await waitForServerHealth(1000);
        if (useServerStream()) {
          // 与「AI 提取」统一走后端代理，避免浏览器 CORS 假阴性
          const resp = await fetch('/api/ai/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ customAI: cfg })
          });
          const j = await resp.json().catch(() => ({}));
          if (!resp.ok || !j.ok) {
            throw new Error(j.error || `HTTP ${resp.status}`);
          }
        } else {
          await aiChat(
            '你是连通性测试。只输出一个 json 对象 {"ok":true}。',
            '请回复 {"ok":true}',
            { cfg, timeout: 15000, maxTokens: 256 }
          );
        }
        setAIDialogStatus('连接成功，模型可以返回 JSON。', 'ok');
      } catch (e) {
        setAIDialogStatus('连接失败：' + e.message, 'warn');
      } finally {
        dom.aiTestBtn.disabled = false;
      }
    });
  }
  if (dom.aiCancelBtn) dom.aiCancelBtn.addEventListener('click', closeAIDialog);
  if (dom.aiDialogEl) {
    dom.aiDialogEl.addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-ai-close')) closeAIDialog();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (dom.aiDialogEl && !dom.aiDialogEl.hidden && e.key === 'Escape') closeAIDialog();
  });

  return {
    loadAIConfig,
    loadAICache,
    aiReady,
    canUseAI,
    isBusy: () => aiBusy,
    updateAIUI,
    setAINote,
    cancelPending,
    aiExtract,
    visionExtract,
    getMaxVisionImages,
    probeServerHealth,
    waitForServerHealth,
    getConfig: () => ({ ...aiConfig })
  };
}
