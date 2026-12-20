// 三步流式 Agent 智能梳理进度、思考过程与实时待办写入预览（M2 / M3 共用）
import { displayText, escapeHTML } from '../rules/extractor.js';
import { formatEffectiveDeadline } from '../rules/lifecycle.js';
import { getGroupById } from '../store/state.js';

const DEFAULT_SUMMARIES = {
  prefilter: '等待扫描群聊消息…',
  llm: '等待理解口语时间与群通知…',
  verify: '等待核对原文并落入清单…'
};

const STEP_NUMS = {
  prefilter: '01',
  llm: '02',
  verify: '03'
};

const TYPE_LABELS = {
  task: '任务',
  reminder: '提醒',
  request: '请求',
  note: '备忘'
};

/**
 * 纯函数：根据当前流式收到的待办数组，计算预览区展示的全量实卡与虚线占位槽。
 * - 不再截断只留 3 条：保留本次抽出的全部条目供用户上下滚动查看；
 * - 流式进行中（showPlaceholders=true）：0 条时展示 2 个初始等待槽，1~2 条时补齐到 3 栏，>=3 条不显示虚线槽；
 * - 提取完成后（showPlaceholders=false）：移除全部虚线槽，仅保留本次实际抽出的条目。
 */
export function buildStreamSlots(items, opts = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const minSlots = Number.isInteger(opts.minSlots) && opts.minSlots > 0
    ? opts.minSlots
    : (Number.isInteger(opts.maxVisible) && opts.maxVisible > 0 ? opts.maxVisible : 3);
  const showPlaceholders = opts.showPlaceholders !== false;
  const total = list.length;

  if (total === 0) {
    return {
      visibleItems: [],
      placeholders: showPlaceholders ? [1, 2] : [],
      overflowCount: 0,
      scrollable: false,
      total: 0
    };
  }

  const placeholders = [];
  if (showPlaceholders) {
    for (let idx = total + 1; idx <= minSlots; idx++) {
      placeholders.push(idx);
    }
  }

  return {
    visibleItems: list.slice(),
    placeholders,
    overflowCount: Math.max(0, total - minSlots),
    scrollable: total > minSlots,
    total
  };
}

/**
 * 纯函数：渲染单条流式预览待办卡片 HTML（全部动态字段与属性均经 escapeHTML 转义）。
 * 支持通过 opts.dedupStatus / item._streamStatus 显示「清单已有 · 已跳过」或「已转待办」反馈标签。
 */
export function renderStreamItemHTML(item, opts = {}) {
  if (!item) return '';
  const id = escapeHTML(String(item.id || ''));
  const title = escapeHTML(displayText(item) || String(item.text || '待办事项'));
  const isConfirm = item.state === 'confirm';
  const typeLabel = isConfirm ? '待确认' : (TYPE_LABELS[item.type] || '任务');
  const typeClass = isConfirm ? 'pipeline__stream-chip--confirm' : 'pipeline__stream-chip--task';
  const status = opts.dedupStatus || item._streamStatus || 'added';
  const isDuplicate = status === 'duplicate';
  const isUpgraded = status === 'upgraded';
  const effDeadline = formatEffectiveDeadline(item);
  const deadline = effDeadline.text ? escapeHTML(effDeadline.text) : '';
  const overdueChip = effDeadline.overdue
    ? '<span class="pipeline__stream-chip pipeline__stream-chip--overdue">已过期</span>'
    : '';
  const rawEvidence = String(item.evidence || item.raw || '').trim();
  const linePrefix = Number.isInteger(item.line) && item.line > 0 ? `原文第 ${item.line} 行：` : '群聊原文：';
  const evidenceText = rawEvidence
    ? `${linePrefix}「${escapeHTML(rawEvidence.slice(0, 64))}${rawEvidence.length > 64 ? '…' : ''}」`
    : '';
  const source = item.source ? String(item.source).trim() : '';
  const groupName = opts.groupName ? String(opts.groupName).trim() : '';
  const metaParts = [source, groupName].filter(Boolean);
  const metaText = metaParts.length ? escapeHTML(metaParts.join(' · ')) : '';

  const itemClasses = [
    'pipeline__stream-item',
    opts.animate ? 'pipeline__stream-item--enter' : '',
    isDuplicate ? 'pipeline__stream-item--dup' : ''
  ].filter(Boolean).join(' ');

  const statusChip = isDuplicate
    ? '<span class="pipeline__stream-chip pipeline__stream-chip--dup">清单已有 · 已跳过</span>'
    : (isUpgraded ? '<span class="pipeline__stream-chip pipeline__stream-chip--upgraded">已转待办</span>' : '');

  return ''
    + '<li>'
    +   `<button type="button" class="${itemClasses}" data-id="${id}" data-stream-status="${escapeHTML(status)}">`
    +     '<span class="pipeline__stream-item-main">'
    +       '<span class="pipeline__stream-body">'
    +         '<span class="pipeline__stream-row">'
    +           `<span class="pipeline__stream-text">${title}</span>`
    +           `<span class="pipeline__stream-chip ${typeClass}">${escapeHTML(typeLabel)}</span>`
    +           (deadline ? `<span class="pipeline__stream-chip pipeline__stream-chip--deadline">截止：${deadline}</span>` : '')
    +           overdueChip
    +           statusChip
    +         '</span>'
    +         (evidenceText ? `<span class="pipeline__stream-evidence">${evidenceText}</span>` : '')
    +       '</span>'
    +     '</span>'
    +     (metaText ? `<span class="pipeline__stream-meta">${metaText}</span>` : '')
    +   '</button>'
    + '</li>';
}

function prefersReducedMotion() {
  try {
    return Boolean(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

export function initPipeline(ctx) {
  const { dom, state } = ctx || {};
  const root = dom?.pipelineEl;
  if (!root) {
    return {
      start() {},
      onStep() {},
      onThought() {},
      onItem() {},
      resetStream() {},
      onHallucination() {},
      onFallback() {},
      onDone() {},
      hide() {}
    };
  }

  const stepEls = {
    prefilter: dom.pipelineStepPrefilterEl,
    llm: dom.pipelineStepLlmEl,
    verify: dom.pipelineStepVerifyEl
  };

  const collapseFadeMs = typeof ctx.pipelineCollapseFadeMs === 'number' ? ctx.pipelineCollapseFadeMs : 180;

  let thoughtText = '';
  let userScrolledUp = false;
  let streamUserScrolledUp = false;
  let extractedCount = 0;
  let streamItems = [];
  let seenStreamIds = new Set();
  let isStreaming = false;
  let hideTimer = null;

  function clearTimers() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  if (dom.pipelineThoughtBodyEl) {
    dom.pipelineThoughtBodyEl.addEventListener('scroll', () => {
      const el = dom.pipelineThoughtBodyEl;
      userScrolledUp = el.scrollHeight - el.scrollTop - el.clientHeight > 20;
    });
  }

  if (dom.pipelineCloseBtn) {
    dom.pipelineCloseBtn.addEventListener('click', hide);
  }

  if (dom.pipelineStreamCloseBtn) {
    dom.pipelineStreamCloseBtn.addEventListener('click', closeStreamPreview);
  }

  if (dom.pipelineStreamListEl) {
    dom.pipelineStreamListEl.addEventListener('scroll', () => {
      const el = dom.pipelineStreamListEl;
      streamUserScrolledUp = el.scrollHeight - el.scrollTop - el.clientHeight > 20;
    });
    dom.pipelineStreamListEl.addEventListener('click', (e) => {
      const btn = e.target?.closest ? e.target.closest('.pipeline__stream-item') : null;
      if (!btn) return;
      const id = btn.dataset?.id;
      if (!id) return;
      if (ctx.focusItem) {
        ctx.focusItem(id);
      } else if (ctx.selectItem) {
        ctx.selectItem(id);
      }
    });
  }

  function setStatus(label) {
    if (dom.pipelineStatusEl) {
      dom.pipelineStatusEl.textContent = label;
    }
  }

  function updateCount(n) {
    const safe = Math.max(0, Number(n) || 0);
    if (dom.pipelineCountEl) {
      dom.pipelineCountEl.innerHTML = `已抽出 <strong>${safe}</strong> 条待办`;
    }
  }

  function resolveGroupName(item) {
    if (!item || !item.groupId || !state) return '';
    const grp = getGroupById(state, item.groupId);
    return grp ? grp.name : '';
  }

  function buildStreamSummary(total) {
    let addedCnt = 0;
    let upgradedCnt = 0;
    let dupCnt = 0;
    for (const it of streamItems) {
      const st = it?._streamStatus || 'added';
      if (st === 'duplicate') dupCnt += 1;
      else if (st === 'upgraded') upgradedCnt += 1;
      else addedCnt += 1;
    }

    if (isStreaming) {
      if (dupCnt > 0 || upgradedCnt > 0) {
        const parts = [];
        if (addedCnt > 0) parts.push(`已新增 ${addedCnt} 条`);
        if (upgradedCnt > 0) parts.push(`${upgradedCnt} 条已转待办`);
        if (dupCnt > 0) parts.push(`${dupCnt} 条清单已有`);
        return parts.join(' · ');
      }
      return '自动写入 · 按截止时间整理';
    }

    if (total === 0) return '未识别到新待办';
    if (addedCnt === 0 && upgradedCnt === 0 && dupCnt > 0) {
      return `本次识别 ${total} 条均已在清单中，未重复添加 · 点击可定位原条目`;
    }
    const parts = [];
    if (addedCnt > 0) parts.push(`新增 ${addedCnt} 条`);
    if (upgradedCnt > 0) parts.push(`${upgradedCnt} 条转待办`);
    if (dupCnt > 0) parts.push(`${dupCnt} 条清单已有已跳过`);
    return `本次整理 ${total} 条（${parts.join(' · ')}）· 点击可看解析`;
  }

  function renderStreamPreview() {
    if (!dom.pipelineStreamEl || !dom.pipelineStreamListEl) return;
    const { visibleItems, placeholders, scrollable, total } = buildStreamSlots(streamItems, {
      showPlaceholders: isStreaming
    });
    const itemsHtml = visibleItems
      .map((it) => {
        const key = it.id ? String(it.id) : '';
        const isFirstRender = key ? !seenStreamIds.has(key) : true;
        if (key) seenStreamIds.add(key);
        return renderStreamItemHTML(it, {
          groupName: resolveGroupName(it),
          animate: isFirstRender,
          dedupStatus: it._streamStatus || 'added'
        });
      })
      .join('');
    const slotsHtml = placeholders
      .map((idx) => `<li class="pipeline__stream-slot">等待 AI 写入第 ${idx} 条待办…</li>`)
      .join('');
    dom.pipelineStreamListEl.innerHTML = itemsHtml + slotsHtml;

    if (isStreaming && !streamUserScrolledUp && typeof dom.pipelineStreamListEl.scrollHeight === 'number') {
      dom.pipelineStreamListEl.scrollTop = dom.pipelineStreamListEl.scrollHeight;
    }

    if (dom.pipelineStreamSubEl) {
      dom.pipelineStreamSubEl.textContent = buildStreamSummary(total);
    }

    if (dom.pipelineStreamMoreEl) {
      if (scrollable) {
        dom.pipelineStreamMoreEl.textContent = `共 ${total} 条待办，可在上方列表上下滑动查看全部`;
        dom.pipelineStreamMoreEl.hidden = false;
      } else {
        dom.pipelineStreamMoreEl.hidden = true;
        dom.pipelineStreamMoreEl.textContent = '';
      }
    }
  }

  function hideStreamImmediately() {
    clearTimers();
    if (!dom.pipelineStreamEl) return;
    dom.pipelineStreamEl.classList?.remove('is-collapsing');
    dom.pipelineStreamEl.hidden = true;
  }

  function closeStreamPreview() {
    clearTimers();
    if (!dom.pipelineStreamEl || dom.pipelineStreamEl.hidden) return;
    const restoreFocus = () => {
      dom.pipelineCloseBtn?.focus?.();
    };
    if (prefersReducedMotion() || collapseFadeMs <= 0) {
      hideStreamImmediately();
      restoreFocus();
      return;
    }
    dom.pipelineStreamEl.classList?.add('is-collapsing');
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!dom.pipelineStreamEl) return;
      dom.pipelineStreamEl.classList?.remove('is-collapsing');
      dom.pipelineStreamEl.hidden = true;
      restoreFocus();
    }, Math.max(0, collapseFadeMs));
  }

  function setStep(stage, status, summary) {
    const el = stepEls[stage];
    if (!el) return;
    const nextState = status || 'pending';
    el.dataset.state = nextState;
    const badgeEl = el.querySelector('.pipeline__step-badge');
    if (badgeEl) {
      if (nextState === 'done') {
        badgeEl.textContent = '✓';
      } else if (nextState === 'skipped') {
        badgeEl.textContent = '–';
      } else {
        badgeEl.textContent = el.dataset?.num || STEP_NUMS[stage] || '';
      }
    }
    const descEl = el.querySelector('.pipeline__step-desc');
    if (descEl && summary !== undefined) {
      descEl.textContent = summary;
    }
  }

  function start(opts = {}) {
    clearTimers();
    thoughtText = '';
    userScrolledUp = false;
    streamUserScrolledUp = false;
    extractedCount = 0;
    streamItems = [];
    seenStreamIds = new Set();
    isStreaming = true;

    root.hidden = false;
    root.dataset.status = 'running';
    setStatus('正在边看边梳理…');
    updateCount(0);

    if (dom.pipelineModelEl) {
      dom.pipelineModelEl.textContent = opts.modelLabel || 'AI 流式提取';
    }
    if (dom.pipelineQuotaEl) {
      dom.pipelineQuotaEl.hidden = true;
      dom.pipelineQuotaEl.textContent = '';
    }

    setStep('prefilter', 'pending', DEFAULT_SUMMARIES.prefilter);
    setStep('llm', 'pending', DEFAULT_SUMMARIES.llm);
    setStep('verify', 'pending', DEFAULT_SUMMARIES.verify);

    if (dom.pipelineThoughtEl) dom.pipelineThoughtEl.hidden = true;
    if (dom.pipelineThoughtBodyEl) dom.pipelineThoughtBodyEl.textContent = '';

    if (dom.pipelineHallucinationEl) {
      dom.pipelineHallucinationEl.hidden = true;
      dom.pipelineHallucinationEl.innerHTML = '';
    }

    if (dom.pipelineFallbackEl) {
      dom.pipelineFallbackEl.hidden = true;
      dom.pipelineFallbackEl.textContent = '';
    }

    if (dom.pipelineStreamEl) {
      dom.pipelineStreamEl.classList?.remove('is-collapsing');
      dom.pipelineStreamEl.hidden = false;
      renderStreamPreview();
    }
  }

  function onStep(data = {}) {
    if (!data || !data.stage) return;
    setStep(data.stage, data.status || 'running', data.summary);
  }

  function onThought(delta) {
    const chunk = String(delta || '');
    if (!chunk || !dom.pipelineThoughtEl || !dom.pipelineThoughtBodyEl) return;
    thoughtText += chunk;
    if (thoughtText.length > 1600) {
      thoughtText = '…' + thoughtText.slice(-1500);
    }
    dom.pipelineThoughtEl.hidden = false;
    dom.pipelineThoughtBodyEl.textContent = thoughtText;
    if (!userScrolledUp) {
      dom.pipelineThoughtBodyEl.scrollTop = dom.pipelineThoughtBodyEl.scrollHeight;
    }
  }

  function onItem(item, opts = {}) {
    if (!item || typeof item !== 'object') return;
    const status = opts.status || item._streamStatus || 'added';
    const entry = { ...item, _streamStatus: status };
    const existingIdx = entry.id ? streamItems.findIndex((x) => x && x.id === entry.id) : -1;
    if (existingIdx >= 0) {
      const prevStatus = streamItems[existingIdx]?._streamStatus || 'added';
      // 批内重复命中本次刚新增/转正的同一条目时，禁止被降级覆写为「清单已有」
      if ((prevStatus === 'added' || prevStatus === 'upgraded') && status === 'duplicate') {
        return;
      }
      streamItems[existingIdx] = entry;
    } else {
      streamItems.push(entry);
      extractedCount += 1;
    }
    updateCount(extractedCount);
    if (dom.pipelineStreamEl && !dom.pipelineStreamEl.hidden) {
      renderStreamPreview();
    }
  }

  function resetStream() {
    extractedCount = 0;
    streamItems = [];
    seenStreamIds = new Set();
    streamUserScrolledUp = false;
    updateCount(0);
    if (dom.pipelineStreamEl && !dom.pipelineStreamEl.hidden) {
      renderStreamPreview();
    }
  }

  function onHallucination(data = {}) {
    const dropped = Number(data.dropped) || 0;
    if (!dropped || !dom.pipelineHallucinationEl) return;
    const samples = Array.isArray(data.samples) ? data.samples.filter(Boolean).slice(0, 3) : [];
    const sampleHtml = samples.length
      ? '<span class="pipeline__hallucination-samples">拦截片段：'
        + samples.map((s) => `「${escapeHTML(String(s).slice(0, 36))}」`).join('、')
        + '</span>'
      : '';
    dom.pipelineHallucinationEl.innerHTML =
      `<span class="pipeline__hallucination-badge">已拦截 ${dropped} 条无依据幻觉</span>${sampleHtml}`;
    dom.pipelineHallucinationEl.hidden = false;
  }

  function onFallback(data = {}) {
    if (dom.pipelineFallbackEl) {
      const reason = String(data?.reason || '已自动切回本地规则引擎');
      dom.pipelineFallbackEl.textContent = reason;
      dom.pipelineFallbackEl.hidden = false;
    }
    setStatus('本地规则梳理');
    if (dom.pipelineModelEl) {
      dom.pipelineModelEl.textContent = '本地规则降级';
    }
    hideStreamImmediately();
  }

  function onDone(data = {}) {
    const isFallback = Boolean(data?.fallback);
    isStreaming = false;
    root.dataset.status = isFallback ? 'fallback' : 'done';

    if (typeof data?.total === 'number' && data.total >= 0) {
      if (isFallback || streamItems.length === 0) {
        extractedCount = data.total;
      } else {
        extractedCount = streamItems.length;
      }
      updateCount(extractedCount);
    }

    setStatus(isFallback ? '本地规则梳理' : '梳理完成');

    if (dom.pipelineModelEl && data?.usedModel) {
      if (data.usedModel === 'local-rules') {
        dom.pipelineModelEl.textContent = '本地规则降级';
      } else if (data.usedModel === 'none') {
        dom.pipelineModelEl.textContent = '离线模式';
      } else {
        dom.pipelineModelEl.textContent = data.usedModel;
      }
    }
    if (dom.pipelineQuotaEl && typeof data?.quotaRemaining === 'number' && !data?.isCustomAI && !isFallback) {
      dom.pipelineQuotaEl.textContent = `今日剩余体验 ${data.quotaRemaining} 次`;
      dom.pipelineQuotaEl.hidden = false;
    }

    // 完成后不自动隐藏本次抽出的待办清单，改为移除虚线占位槽并保留展示，由用户手动点击 × 关闭
    if (isFallback || streamItems.length === 0) {
      hideStreamImmediately();
    } else if (dom.pipelineStreamEl && !dom.pipelineStreamEl.hidden) {
      renderStreamPreview();
    }
  }

  function hide() {
    isStreaming = false;
    hideStreamImmediately();
    root.hidden = true;
  }

  return {
    start,
    onStep,
    onThought,
    onItem,
    resetStream,
    onHallucination,
    onFallback,
    onDone,
    closeStream: closeStreamPreview,
    hide
  };
}
