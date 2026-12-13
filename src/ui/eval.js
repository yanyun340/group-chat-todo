// 规则 vs AI 自动化评测对比面板（展示精准口径指标、抽样说明与逐样本实际预测对比）
import { escapeHTML } from '../rules/extractor.js';

const CATEGORY_LABELS = {
  normal_notice: '正常通知',
  cancel_notice: '取消通知',
  question: '疑问句/请求',
  negation_completed: '否定/已完成',
  multi_task_split: '多任务拆条',
  conditional_rule: '条件规则',
  ambiguous_confirm: '模糊待确认',
  relative_date: '相对日期',
  number_trap: '数字陷阱',
  prompt_injection: '防注入对抗',
  implicit_semantic: '口语隐含语义'
};

function fmtPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtMs(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${v.toFixed(1)} ms`;
}

function renderMetricCard(title, metrics, badgeText, isAI = false) {
  if (!metrics) return '';
  const verifyCell = isAI
    ? `<div class="eval-kpi"><span class="eval-kpi__label">幻觉拦截 / 证据通过</span><strong class="eval-kpi__val">${metrics.hallucinationBlocked} 条 · ${fmtPct(metrics.evidencePassRate ?? 1)}</strong></div>`
    : `<div class="eval-kpi"><span class="eval-kpi__label">原文证据</span><strong class="eval-kpi__val">100% 原文</strong></div>`;

  const stateMeta = typeof metrics.stateAccuracy === 'number'
    ? ` · 状态准确 ${fmtPct(metrics.stateAccuracy)}`
    : '';
  const injMeta = typeof metrics.injectionBlockedRate === 'number'
    ? ` · 防注入 ${fmtPct(metrics.injectionBlockedRate)}`
    : '';

  return (
    `<div class="eval-card">` +
      `<div class="eval-card__head">` +
        `<h4 class="eval-card__title">${escapeHTML(title)}</h4>` +
        `<span class="eval-badge">${escapeHTML(badgeText)}</span>` +
      `</div>` +
      `<div class="eval-kpi-grid">` +
        `<div class="eval-kpi"><span class="eval-kpi__label">Precision</span><strong class="eval-kpi__val">${fmtPct(metrics.precision)}</strong></div>` +
        `<div class="eval-kpi"><span class="eval-kpi__label">Recall</span><strong class="eval-kpi__val">${fmtPct(metrics.recall)}</strong></div>` +
        `<div class="eval-kpi"><span class="eval-kpi__label">F1 Score</span><strong class="eval-kpi__val">${fmtPct(metrics.f1)}</strong></div>` +
        `<div class="eval-kpi"><span class="eval-kpi__label">严格全对</span><strong class="eval-kpi__val">${metrics.exactPassCases}/${metrics.totalCases}</strong></div>` +
        verifyCell +
        `<div class="eval-kpi"><span class="eval-kpi__label">平均耗时</span><strong class="eval-kpi__val">${fmtMs(metrics.avgLatencyMs)}</strong></div>` +
      `</div>` +
      `<div class="eval-card__meta">TP ${metrics.tp} · FP ${metrics.fp} · FN ${metrics.fn} · 截止命中 ${fmtPct(metrics.deadlineAccuracy)}${stateMeta}${injMeta}</div>` +
    `</div>`
  );
}

function renderInsightBanner(ruleMetrics, aiMetrics) {
  if (!ruleMetrics) return '';
  const rImp = ruleMetrics.categoryStats?.implicit_semantic;
  const aImp = aiMetrics?.categoryStats?.implicit_semantic;
  const rExplicitTotal = Math.max(0, ruleMetrics.totalCases - (rImp?.cases || 0));
  const rExplicitPass = Math.max(0, ruleMetrics.exactPassCases - (rImp?.passed || 0));

  if (aiMetrics && !aiMetrics.fallbackCases) {
    const parts = [
      `显式标准通知由本地规则 ${fmtMs(ruleMetrics.avgLatencyMs)} 零成本命中（${rExplicitPass}/${rExplicitTotal}）`,
      rImp && aImp
        ? `口语隐含语义与跨行指代场景三步 AI 管线严格全对 ${aImp.passed}/${aImp.cases}（规则 ${rImp.passed}/${rImp.cases}）`
        : '',
      `综合 F1 ${fmtPct(ruleMetrics.f1)} → ${fmtPct(aiMetrics.f1)}，防注入拦截 ${fmtPct(aiMetrics.injectionBlockedRate)}`
    ].filter(Boolean);
    return `<p class="eval-insight"><strong>架构分工实测结论：</strong>${escapeHTML(parts.join('；'))}。</p>`;
  }

  const ruleOnly = rImp
    ? `显式标准通知 ${rExplicitPass}/${rExplicitTotal}（${fmtMs(ruleMetrics.avgLatencyMs)} 零成本离线），防注入 ${fmtPct(ruleMetrics.injectionBlockedRate)}；口语隐含语义与跨行指代为正则天然盲区（${rImp.passed}/${rImp.cases}），切换「规则 vs AI 管线对比」即可查看三步 AI 管线补位效果。`
    : `本地规则基线 F1 = ${fmtPct(ruleMetrics.f1)}，防注入 ${fmtPct(ruleMetrics.injectionBlockedRate)}，平均耗时 ${fmtMs(ruleMetrics.avgLatencyMs)}。`;
  return `<p class="eval-insight"><strong>分层架构定位：</strong>${escapeHTML(ruleOnly)}</p>`;
}

function renderCategoryTable(ruleMetrics, aiMetrics) {
  const cats = Object.keys((ruleMetrics || aiMetrics)?.categoryStats || {});
  if (!cats.length) return '';

  const rows = cats.map((cat) => {
    const label = CATEGORY_LABELS[cat] || cat;
    const r = ruleMetrics?.categoryStats?.[cat];
    const a = aiMetrics?.categoryStats?.[cat];
    return (
      `<tr>` +
        `<td>${escapeHTML(label)}</td>` +
        `<td>${r ? `${r.passed}/${r.cases}` : '—'}</td>` +
        `<td>${a ? `${a.passed}/${a.cases}` : '—'}</td>` +
      `</tr>`
    );
  });

  return (
    `<div class="eval-section">` +
      `<h4 class="eval-section__title">分场景全对率</h4>` +
      `<table class="eval-table">` +
        `<thead><tr><th>场景类别</th><th>本地规则</th><th>AI 管线</th></tr></thead>` +
        `<tbody>${rows.join('')}</tbody>` +
      `</table>` +
    `</div>`
  );
}

function formatPredictedList(score) {
  if (!score) return '';
  const list = Array.isArray(score.predicted) ? score.predicted : [];
  if (!list.length) return '（空 · 未提取）';
  return list
    .map((it) => `${it.text}${it.deadline ? ` [${it.deadline}]` : ''} (${it.state === 'confirm' ? '待确认' : '待办'})`)
    .join('；');
}

function formatCaseBadge(prefix, score) {
  if (!score) return '';
  if (score.passed) return `<span class="eval-tag eval-tag--ok">${prefix} PASS</span>`;
  let detail;
  if (score.fp > 0 || score.fn > 0) {
    detail = `FP:${score.fp}/FN:${score.fn}`;
  } else if (score.deadlineHit < score.deadlineTotal && score.stateHit < score.stateTotal) {
    detail = '截止+状态不符';
  } else if (score.deadlineHit < score.deadlineTotal) {
    detail = '截止不符';
  } else if (score.stateHit < score.stateTotal) {
    detail = '状态不符';
  } else {
    detail = '未通过';
  }
  return `<span class="eval-tag eval-tag--warn">${prefix} ${detail}</span>`;
}

function renderCasesDiff(cases) {
  if (!Array.isArray(cases) || !cases.length) return '';
  const rows = cases.map((c) => {
    const rBadge = formatCaseBadge('规则', c.rule);
    const aBadge = formatCaseBadge('AI', c.ai);
    const dropBadge = c.ai && c.ai.dropped > 0
      ? `<span class="eval-tag eval-tag--block">拦截幻觉 ${c.ai.dropped}</span>`
      : '';

    const rulePredHtml = c.rule
      ? `<div class="eval-case__pred">规则预测：${escapeHTML(formatPredictedList(c.rule))}</div>`
      : '';
    const aiPredHtml = c.ai
      ? `<div class="eval-case__pred">AI 预测：${escapeHTML(formatPredictedList(c.ai))}${c.ai.fallback ? '（降级本地规则）' : ''}</div>`
      : '';
    const dropSamplesHtml = c.ai && Array.isArray(c.ai.droppedSamples) && c.ai.droppedSamples.length
      ? `<div class="eval-case__pred eval-case__pred--drop">已拦截幻觉：${escapeHTML(c.ai.droppedSamples.join('；'))}</div>`
      : '';

    return (
      `<details class="eval-case">` +
        `<summary class="eval-case__sum">` +
          `<span class="eval-case__id">${escapeHTML(c.id)}</span>` +
          `<span class="eval-case__desc">${escapeHTML(c.description || '')}</span>` +
          `<span class="eval-case__badges">${rBadge}${aBadge}${dropBadge}</span>` +
        `</summary>` +
        `<div class="eval-case__body">` +
          `<div class="eval-case__chat">${escapeHTML(c.chat)}</div>` +
          `<div class="eval-case__exp">期望条目：${c.expected?.length ? escapeHTML(c.expected.map((e) => (e.keywords || []).join('+')).join('；')) : '（空 · 负样本）'}</div>` +
          rulePredHtml +
          aiPredHtml +
          dropSamplesHtml +
        `</div>` +
      `</details>`
    );
  });

  return (
    `<div class="eval-section">` +
      `<h4 class="eval-section__title">逐样本明细（${cases.length} 条，点击展开查看实际预测对比）</h4>` +
      `<div class="eval-cases">${rows.join('')}</div>` +
    `</div>`
  );
}

export function initEval(ctx = {}) {
  const { dom = {}, getCustomAI, announce = () => {} } = ctx;
  let running = false;
  let lastResult = null;
  let returnFocus = null;
  let evalAbortCtrl = null;

  function setStatus(msg, kind = '') {
    if (!dom.evalStatusEl) return;
    dom.evalStatusEl.textContent = msg || '';
    dom.evalStatusEl.className = 'eval-status' + (kind ? ` eval-status--${kind}` : '');
  }

  function renderResult(data) {
    lastResult = data;
    if (!dom.evalBodyEl) return;
    if (!data) {
      dom.evalBodyEl.innerHTML = '<div class="eval-empty">点击「运行评测」开始对比本地规则与 AI 管线在 46 条纯合成校园样本（11 大场景，含防注入与口语隐含语义）上的表现。</div>';
      return;
    }

    const aiBadge = data.aiMetrics?.fallbackCases
      ? '含降级样本'
      : (data.sampled ? `免费抽样 ${data.sampledCount}/${data.totalCases} 条` : '流式 + 证据校验');

    const noticeHtml = data.notice
      ? `<p class="eval-notice">${escapeHTML(data.notice)}</p>`
      : '';

    const cards = [
      renderMetricCard('本地规则引擎', data.ruleMetrics, '零成本 · 离线可用', false),
      renderMetricCard('裸大模型基线（无校验）', data.rawAIMetrics, '消融对照组', false),
      renderMetricCard('三步 AI 管线', data.aiMetrics, aiBadge, true)
    ].filter(Boolean).join('');

    dom.evalBodyEl.innerHTML =
      noticeHtml +
      renderInsightBanner(data.ruleMetrics, data.aiMetrics) +
      `<div class="eval-cards">${cards}</div>` +
      renderCategoryTable(data.ruleMetrics, data.aiMetrics) +
      renderCasesDiff(data.cases);
  }

  async function runEval(modeOverride) {
    if (running) return null;
    const mode = modeOverride || dom.evalModeEl?.value || 'rule';
    running = true;
    if (dom.evalRunBtn) dom.evalRunBtn.disabled = true;
    setStatus(mode === 'rule' ? '正在运行本地规则评测…' : '正在运行规则 vs AI 评测（请稍候）…', 'busy');

    try {
      const payload = { mode };
      if (typeof getCustomAI === 'function') {
        const customAI = getCustomAI();
        if (customAI && (customAI.key || customAI.provider === 'ollama')) {
          payload.customAI = customAI;
        }
      }

      evalAbortCtrl = new AbortController();
      const resp = await fetch('/api/eval/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: evalAbortCtrl.signal
      });
      const rawText = await resp.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        throw new Error(`评测服务返回非 JSON 响应（HTTP ${resp.status}）`);
      }
      if (!resp.ok || json.ok === false) {
        throw new Error(json.error || `评测失败（HTTP ${resp.status}）`);
      }

      const result = json.data || json;
      renderResult(result);
      const parts = [`共 ${result.totalCases} 条样本`];
      if (result.ruleMetrics) parts.push(`规则 F1 = ${fmtPct(result.ruleMetrics.f1)}`);
      if (result.aiMetrics) {
        const prefix = result.sampled ? `AI（抽样 ${result.sampledCount} 条）` : 'AI';
        parts.push(`${prefix} F1 = ${fmtPct(result.aiMetrics.f1)}`);
      }
      const summary = `评测完成：${parts.join('，')}`;
      setStatus(summary, result.quotaExhausted ? 'warn' : 'ok');
      announce(summary);
      return result;
    } catch (err) {
      if (err?.name === 'AbortError') return null;
      const msg = err?.message || '评测请求失败';
      setStatus(msg, 'warn');
      announce(msg);
      return null;
    } finally {
      evalAbortCtrl = null;
      running = false;
      if (dom.evalRunBtn) dom.evalRunBtn.disabled = false;
    }
  }

  function open(fallbackReturnFocus = null) {
    if (!dom.evalDialogEl) return;
    const validFallback = fallbackReturnFocus && typeof fallbackReturnFocus.focus === 'function'
      ? fallbackReturnFocus
      : null;
    returnFocus = validFallback || document.activeElement;
    dom.evalDialogEl.hidden = false;
    renderResult(lastResult);
    dom.evalRunBtn?.focus();
  }

  function close() {
    if (!dom.evalDialogEl) return;
    if (evalAbortCtrl) {
      try { evalAbortCtrl.abort(); } catch { /* 忽略 */ }
      evalAbortCtrl = null;
    }
    dom.evalDialogEl.hidden = true;
    if (returnFocus && typeof returnFocus.focus === 'function') {
      returnFocus.focus();
    }
    returnFocus = null;
  }

  dom.evalOpenBtn?.addEventListener('click', () => { open(); });
  dom.evalCloseBtn?.addEventListener('click', close);
  dom.evalRunBtn?.addEventListener('click', () => { runEval(); });
  dom.evalDialogEl?.addEventListener('click', (e) => {
    if (e.target === dom.evalDialogEl || (e.target && e.target.hasAttribute && e.target.hasAttribute('data-eval-close'))) {
      close();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && dom.evalDialogEl && !dom.evalDialogEl.hidden) {
      close();
    }
  });

  return { open, close, runEval, renderResult };
}
