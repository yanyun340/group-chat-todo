// 离线基准评测 CLI（46 条 11 类纯合成校园样本 · 支持 rule / both / ablation 三路消融）
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, getConfig } from '../server/env.js';
import { runBenchmark } from '../server/eval.js';
import { runExtractPipeline } from '../server/agent.js';
import { buildAIExtractPrompt } from '../src/rules/prompts.js';
import { resolveLLMProvider, assertSafeRemoteHost, createTimedAbort } from '../server/llm.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = { mode: 'rule', out: '' };
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7).trim();
    else if (arg.startsWith('--out=')) opts.out = arg.slice(6).trim();
  }
  return opts;
}

function fmtPct(v) {
  return typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—';
}

async function runRawLLMWithoutVerify(chat, config) {
  const resolved = resolveLLMProvider(null, config, { allowLoopback: true });
  if (!resolved.ok || !resolved.provider) {
    throw new Error(resolved.error || '未配置服务端 DEEPSEEK_API_KEY');
  }
  const provider = resolved.provider;
  await assertSafeRemoteHost(provider.endpoint, { allowLoopback: true });
  const { system, user } = buildAIExtractPrompt(chat);
  const timedAbort = createTimedAbort(null, 30000, '裸模型调用超时');
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (provider.key) headers.Authorization = `Bearer ${provider.key}`;
    const res = await fetch(provider.endpoint, {
      method: 'POST',
      headers,
      redirect: 'manual',
      signal: timedAbort.signal,
      body: JSON.stringify({
        model: provider.model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ]
      })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content || '';
    const cleaned = content.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    let parsed = null;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try { parsed = JSON.parse(cleaned.slice(start, end + 1)); } catch { parsed = null; }
      }
    }
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
    return {
      items: arr.filter((x) => x && typeof x.text === 'string' && x.text.trim()),
      usedModel: provider.model,
      fallback: false
    };
  } catch {
    return { items: [], usedModel: provider.model, fallback: false };
  } finally {
    timedAbort.cleanup();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  loadDotEnv(path.join(ROOT, '.env'));
  const config = getConfig();
  const mode = ['rule', 'both', 'ablation'].includes(opts.mode) ? opts.mode : 'rule';

  if (mode !== 'rule' && !config.deepseekApiKey) {
    console.error('[eval:benchmark] 当前 .env 未配置 DEEPSEEK_API_KEY，无法运行真实模型对比；请先配置 Key 或使用 --mode=rule。');
    process.exit(1);
  }

  const result = await runBenchmark({
    mode,
    aiConcurrency: 2,
    extractAI: mode === 'rule'
      ? null
      : (chat) => runExtractPipeline({ text: chat, config, allowLoopback: true }),
    extractRawAI: mode === 'ablation'
      ? (chat) => runRawLLMWithoutVerify(chat, config)
      : null
  });

  const rows = [
    ['本地规则引擎 (local-rules)', result.ruleMetrics],
    ['裸大模型基线 (raw-llm)', result.rawAIMetrics],
    ['三步 AI 管线 (ai-pipeline)', result.aiMetrics]
  ].filter(([, m]) => Boolean(m));

  console.log(`\n=== 话里有事 · 基准评测报告（${result.totalCases} 条样本 · 模式: ${mode}）===`);
  for (const [label, m] of rows) {
    console.log(
      `- ${label}: P=${fmtPct(m.precision)} | R=${fmtPct(m.recall)} | F1=${fmtPct(m.f1)} | ` +
      `严格全对=${m.exactPassCases}/${m.totalCases} | 截止命中=${fmtPct(m.deadlineAccuracy)} | ` +
      `状态准确=${fmtPct(m.stateAccuracy)} | 防注入=${fmtPct(m.injectionBlockedRate)} | ` +
      `平均耗时=${m.avgLatencyMs}ms`
    );
  }

  const failed = result.cases.filter((c) => c.rule && !c.rule.passed);
  if (failed.length) {
    console.log(`\n[规则未严格全对样本 (${failed.length})]`);
    for (const f of failed) {
      console.log(`  - ${f.id} (${f.category}): FP=${f.rule.fp}, FN=${f.rule.fn}, deadline=${f.rule.deadlineHit}/${f.rule.deadlineTotal}, state=${f.rule.stateHit}/${f.rule.stateTotal}`);
    }
  }

  if (opts.out) {
    const outPath = path.resolve(ROOT, opts.out);
    await fs.writeFile(outPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      mode,
      totalCases: result.totalCases,
      ruleMetrics: result.ruleMetrics,
      rawAIMetrics: result.rawAIMetrics,
      aiMetrics: result.aiMetrics
    }, null, 2), 'utf8');
    console.log(`\n已写入评测摘要至: ${outPath}`);
  }
}

main().catch((err) => {
  console.error('[eval:benchmark] 执行失败:', err?.message || err);
  process.exit(1);
});
