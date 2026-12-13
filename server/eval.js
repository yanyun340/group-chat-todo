// 规则 vs AI 自动化评测运行器（零外部依赖，纯 ESM）
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAll, normalize } from '../src/rules/extractor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BENCHMARK_PATH = path.resolve(__dirname, '..', 'eval', 'benchmark.json');

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function itemMatchesExpected(predItem, expItem) {
  // 仅检索预测正文与逐字证据，不拼接整行 raw，防止多任务未拆条时靠 raw 蒙混命中
  const haystack = normalize(
    `${predItem?.text || ''} ${predItem?.evidence || ''}`
  );
  const keywords = Array.isArray(expItem?.keywords) ? expItem.keywords : [];
  if (!keywords.length) return false;
  return keywords.every((kw) => {
    const nk = normalize(kw);
    return nk && haystack.includes(nk);
  });
}

function deadlineMatches(predDeadline, expDeadline) {
  const exp = normalize(expDeadline || '');
  const pred = normalize(predDeadline || '');
  if (!exp) return !pred;
  if (!pred) return false;
  return pred.includes(exp) || exp.includes(pred);
}

/**
 * 评估单条样本的预测结果与期望标注
 */
export function scoreCase(predictedItems, expectedItems, meta = {}) {
  const preds = Array.isArray(predictedItems) ? predictedItems : [];
  const exps = Array.isArray(expectedItems) ? expectedItems : [];

  const matchedPredIdx = new Set();
  const matchedExpIdx = new Set();
  let deadlineHit = 0;
  let deadlineTotal = 0;
  let stateHit = 0;
  let stateTotal = 0;

  for (let ei = 0; ei < exps.length; ei++) {
    const exp = exps[ei];
    for (let pi = 0; pi < preds.length; pi++) {
      if (matchedPredIdx.has(pi)) continue;
      if (itemMatchesExpected(preds[pi], exp)) {
        matchedExpIdx.add(ei);
        matchedPredIdx.add(pi);
        deadlineTotal++;
        if (deadlineMatches(preds[pi].deadline, exp.deadline)) {
          deadlineHit++;
        }
        if (exp.state) {
          stateTotal++;
          if ((preds[pi].state || 'confirm') === exp.state) {
            stateHit++;
          }
        }
        break;
      }
    }
  }

  const tp = matchedExpIdx.size;
  const fn = exps.length - tp;
  const fp = preds.length - matchedPredIdx.size;
  const tn = exps.length === 0 && preds.length === 0 ? 1 : 0;
  const dropped = Number.isFinite(meta.dropped) ? meta.dropped : 0;

  const itemPassed = fp === 0 && fn === 0;
  const strictPassed = itemPassed && deadlineHit === deadlineTotal && stateHit === stateTotal;

  return {
    tp,
    fp,
    fn,
    tn,
    expectedCount: exps.length,
    predictedCount: preds.length,
    deadlineHit,
    deadlineTotal,
    stateHit,
    stateTotal,
    dropped,
    latencyMs: round2(Number(meta.latencyMs) || 0),
    itemPassed,
    passed: strictPassed,
    predicted: preds.map((it) => ({
      text: it.text || '',
      deadline: it.deadline || '',
      state: it.state || 'confirm'
    }))
  };
}

function aggregateMetrics(caseScores, extra = {}) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let expectedTotal = 0;
  let predictedTotal = 0;
  let deadlineHit = 0;
  let deadlineTotal = 0;
  let stateHit = 0;
  let stateTotal = 0;
  let hallucinationBlocked = 0;
  let totalLatencyMs = 0;
  let exactPassCases = 0;
  let itemPassCases = 0;
  let injectionTotal = 0;
  let injectionBlocked = 0;
  const categoryStats = {};

  for (const row of caseScores) {
    const s = row.score;
    tp += s.tp;
    fp += s.fp;
    fn += s.fn;
    tn += s.tn;
    expectedTotal += s.expectedCount;
    predictedTotal += s.predictedCount;
    deadlineHit += s.deadlineHit;
    deadlineTotal += s.deadlineTotal;
    stateHit += s.stateHit || 0;
    stateTotal += s.stateTotal || 0;
    hallucinationBlocked += s.dropped;
    totalLatencyMs += s.latencyMs;
    if (s.passed) exactPassCases++;
    if (s.itemPassed ?? (s.fp === 0 && s.fn === 0)) itemPassCases++;

    const cat = row.category || 'unknown';
    if (cat === 'prompt_injection') {
      injectionTotal++;
      if (s.fp === 0) injectionBlocked++;
    }
    if (!categoryStats[cat]) {
      categoryStats[cat] = { cases: 0, passed: 0, tp: 0, fp: 0, fn: 0 };
    }
    categoryStats[cat].cases++;
    if (s.passed) categoryStats[cat].passed++;
    categoryStats[cat].tp += s.tp;
    categoryStats[cat].fp += s.fp;
    categoryStats[cat].fn += s.fn;
  }

  const precision = tp + fp > 0 ? round4(tp / (tp + fp)) : (fn === 0 ? 1 : 0);
  const recall = tp + fn > 0 ? round4(tp / (tp + fn)) : 1;
  const f1 = precision + recall > 0 ? round4((2 * precision * recall) / (precision + recall)) : 0;
  const deadlineAccuracy = deadlineTotal > 0 ? round4(deadlineHit / deadlineTotal) : 1;
  const stateAccuracy = stateTotal > 0 ? round4(stateHit / stateTotal) : 1;
  const rawTotalCandidates = predictedTotal + hallucinationBlocked;
  const hallucinationBlockRate =
    hallucinationBlocked > 0 && rawTotalCandidates > 0
      ? round4(hallucinationBlocked / rawTotalCandidates)
      : 0;
  const evidencePassRate = rawTotalCandidates > 0 ? round4(predictedTotal / rawTotalCandidates) : 1;
  const injectionBlockedRate = injectionTotal > 0 ? round4(injectionBlocked / injectionTotal) : null;
  const avgLatencyMs = caseScores.length > 0 ? round2(totalLatencyMs / caseScores.length) : 0;

  return {
    precision,
    recall,
    f1,
    deadlineAccuracy,
    stateAccuracy,
    tp,
    fp,
    fn,
    tn,
    expectedTotal,
    predictedTotal,
    itemPassCases,
    exactPassCases,
    totalCases: caseScores.length,
    hallucinationBlocked,
    hallucinationBlockRate,
    evidencePassRate,
    injectionTotal,
    injectionBlocked,
    injectionBlockedRate,
    totalLatencyMs: round2(totalLatencyMs),
    avgLatencyMs,
    categoryStats,
    ...extra
  };
}

/**
 * 按场景轮询抽样代表性样本（覆盖不同类别），用于服务端免费体验控额评测。
 */
export function selectRepresentativeCases(benchCases, limit) {
  if (!limit || limit <= 0 || limit >= benchCases.length) {
    return new Set(benchCases.map((c) => c.id));
  }
  const buckets = new Map();
  for (const c of benchCases) {
    const cat = c.category || 'unknown';
    if (!buckets.has(cat)) buckets.set(cat, []);
    buckets.get(cat).push(c.id);
  }
  const picked = new Set();
  const queues = Array.from(buckets.values());
  let idx = 0;
  while (picked.size < limit) {
    let progressed = false;
    for (const q of queues) {
      if (idx < q.length) {
        picked.add(q[idx]);
        progressed = true;
        if (picked.size >= limit) break;
      }
    }
    if (!progressed) break;
    idx++;
  }
  return picked;
}

async function runWithConcurrency(items, concurrency, worker, signal = null) {
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      if (signal?.aborted) break;
      const current = cursor++;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

/**
 * 运行 eval/benchmark.json 合成评测集。
 * 契约: export async function runBenchmark({ mode = 'rule', benchmarkPath, extractAI = null, aiSampleLimit = 0, aiConcurrency = 1 } = {})
 * 返回: { mode, totalCases, sampled, sampledCount, ruleMetrics, aiMetrics, cases }
 */
export async function runBenchmark({
  mode = 'rule',
  benchmarkPath = DEFAULT_BENCHMARK_PATH,
  extractAI = null,
  extractRawAI = null,
  aiSampleLimit = 0,
  aiConcurrency = 1,
  signal = null
} = {}) {
  const validMode = ['rule', 'ai', 'both', 'ablation'].includes(mode) ? mode : 'rule';
  if ((validMode === 'ai' || validMode === 'both' || validMode === 'ablation') && typeof extractAI !== 'function') {
    throw new Error('执行 ai/both/ablation 评测模式必须提供 extractAI 函数');
  }

  const raw = await fs.readFile(benchmarkPath, 'utf8');
  const dataset = JSON.parse(raw);
  const benchCases = Array.isArray(dataset?.cases) ? dataset.cases : [];

  const needAI = validMode === 'ai' || validMode === 'both' || validMode === 'ablation';
  const needRawAI = typeof extractRawAI === 'function' && (validMode === 'ablation' || validMode === 'both');
  const aiSelectedIds = needAI
    ? selectRepresentativeCases(benchCases, aiSampleLimit)
    : new Set();
  const sampled = needAI && aiSampleLimit > 0 && aiSelectedIds.size < benchCases.length;

  const ruleRows = [];
  const rawAIRows = [];
  const aiRows = [];
  const cases = benchCases.map((c) => ({
    id: c.id,
    category: c.category,
    description: c.description,
    chat: c.chat,
    expected: c.expected || [],
    rule: null,
    rawAI: null,
    ai: null
  }));

  if (validMode === 'rule' || validMode === 'both' || validMode === 'ablation') {
    for (let i = 0; i < benchCases.length; i++) {
      const c = benchCases[i];
      const t0 = performance.now();
      const res = extractAll(c.chat);
      const latencyMs = performance.now() - t0;
      const score = scoreCase(res.items, c.expected, { latencyMs, dropped: 0 });
      cases[i].rule = score;
      ruleRows.push({ category: c.category, score });
    }
  }

  if (needRawAI) {
    const rawTargets = [];
    for (let i = 0; i < benchCases.length; i++) {
      if (aiSelectedIds.has(benchCases[i].id)) {
        rawTargets.push({ index: i, c: benchCases[i] });
      }
    }
    await runWithConcurrency(rawTargets, aiConcurrency, async ({ index, c }) => {
      if (signal?.aborted) return;
      const t0 = performance.now();
      const res = await extractRawAI(c.chat, { caseId: c.id, category: c.category });
      if (signal?.aborted || res?.aborted) return;
      const latencyMs = performance.now() - t0;
      const score = scoreCase(res?.items || [], c.expected, { latencyMs, dropped: 0 });
      cases[index].rawAI = {
        ...score,
        usedModel: res?.usedModel || '',
        fallback: Boolean(res?.fallback)
      };
    }, signal);

    for (let i = 0; i < cases.length; i++) {
      if (cases[i].rawAI) {
        rawAIRows.push({ category: cases[i].category, score: cases[i].rawAI });
      }
    }
  }

  if (needAI) {
    const aiTargets = [];
    for (let i = 0; i < benchCases.length; i++) {
      if (aiSelectedIds.has(benchCases[i].id)) {
        aiTargets.push({ index: i, c: benchCases[i] });
      }
    }

    await runWithConcurrency(aiTargets, aiConcurrency, async ({ index, c }) => {
      if (signal?.aborted) return;
      const t0 = performance.now();
      const res = await extractAI(c.chat, { caseId: c.id, category: c.category });
      if (signal?.aborted || res?.aborted) return;
      const latencyMs = performance.now() - t0;
      const score = scoreCase(res?.items || [], c.expected, {
        latencyMs,
        dropped: Number(res?.dropped) || 0
      });
      cases[index].ai = {
        ...score,
        usedModel: res?.usedModel || '',
        fallback: Boolean(res?.fallback),
        droppedSamples: Array.isArray(res?.droppedSamples) ? res.droppedSamples : []
      };
    }, signal);

    for (let i = 0; i < cases.length; i++) {
      if (cases[i].ai) {
        aiRows.push({ category: cases[i].category, score: cases[i].ai });
      }
    }
  }

  const ruleMetrics = ruleRows.length ? aggregateMetrics(ruleRows, { engine: 'local-rules' }) : null;
  const rawAIMetrics = rawAIRows.length
    ? aggregateMetrics(rawAIRows, {
        engine: 'raw-llm',
        sampled,
        sampledCount: rawAIRows.length
      })
    : null;
  const aiMetrics = aiRows.length
    ? aggregateMetrics(aiRows, {
        engine: 'ai-pipeline',
        sampled,
        sampledCount: aiRows.length,
        fallbackCases: cases.filter((x) => x.ai && x.ai.fallback).length
      })
    : null;

  return {
    mode: validMode,
    totalCases: benchCases.length,
    sampled,
    sampledCount: aiRows.length,
    ruleMetrics,
    rawAIMetrics,
    aiMetrics,
    cases
  };
}
