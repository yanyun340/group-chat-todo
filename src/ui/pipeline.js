// 三步流式 Agent 管线进度与思考可视化卡片（M2 / M3 共用）
import { escapeHTML } from '../rules/extractor.js';

const DEFAULT_SUMMARIES = {
  prefilter: '等待扫描消息…',
  llm: '等待大模型推理…',
  verify: '等待逐字核对原文…'
};

export function initPipeline(ctx) {
  const { dom } = ctx;
  const root = dom.pipelineEl;
  if (!root) {
    return {
      start() {},
      onStep() {},
      onThought() {},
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

  let thoughtText = '';
  let userScrolledUp = false;

  if (dom.pipelineThoughtBodyEl) {
    dom.pipelineThoughtBodyEl.addEventListener('scroll', () => {
      const el = dom.pipelineThoughtBodyEl;
      userScrolledUp = el.scrollHeight - el.scrollTop - el.clientHeight > 20;
    });
  }

  if (dom.pipelineCloseBtn) {
    dom.pipelineCloseBtn.addEventListener('click', hide);
  }

  function setStep(stage, status, summary) {
    const el = stepEls[stage];
    if (!el) return;
    el.dataset.state = status || 'pending';
    const descEl = el.querySelector('.pipeline__step-desc');
    if (descEl && summary !== undefined) {
      descEl.textContent = summary;
    }
  }

  function start(opts = {}) {
    thoughtText = '';
    userScrolledUp = false;
    root.hidden = false;
    root.dataset.status = 'running';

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
    if (!dom.pipelineFallbackEl) return;
    const reason = String(data?.reason || '已自动切回本地规则引擎');
    dom.pipelineFallbackEl.textContent = reason;
    dom.pipelineFallbackEl.hidden = false;
    if (dom.pipelineModelEl) {
      dom.pipelineModelEl.textContent = '本地规则降级';
    }
  }

  function onDone(data = {}) {
    root.dataset.status = data?.fallback ? 'fallback' : 'done';
    if (dom.pipelineModelEl && data?.usedModel) {
      if (data.usedModel === 'local-rules') {
        dom.pipelineModelEl.textContent = '本地规则降级';
      } else if (data.usedModel === 'none') {
        dom.pipelineModelEl.textContent = '离线模式';
      } else {
        dom.pipelineModelEl.textContent = data.usedModel;
      }
    }
    if (dom.pipelineQuotaEl && typeof data?.quotaRemaining === 'number' && !data?.isCustomAI && !data?.fallback) {
      dom.pipelineQuotaEl.textContent = `今日剩余体验 ${data.quotaRemaining} 次`;
      dom.pipelineQuotaEl.hidden = false;
    }
  }

  function hide() {
    root.hidden = true;
  }

  return {
    start,
    onStep,
    onThought,
    onHallucination,
    onFallback,
    onDone,
    hide
  };
}
