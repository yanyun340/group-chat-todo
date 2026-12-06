// 逐字原文证据校验与幻觉拦截（前后端共用，纯 ESM）
import { parseLine, normalize, extractConditions } from './extractor.js';

/**
 * 核对 evidence 是否逐字出现在原文 chat 中。
 * 返回匹配位置信息，对不上则返回 null（判定为无证据幻觉）。
 */
export function verifyEvidence(evidence, chat) {
  const ev = String(evidence || '').trim();
  const src = String(chat || '');
  if (ev.length < 2) return null;
  const pos = src.indexOf(ev);
  if (pos < 0) return null;
  const lines = src.split(/\r?\n/);
  const lineNo = src.slice(0, pos).split('\n').length;
  const raw = (lines[lineNo - 1] || '').trim();
  return { evidence: ev, pos, lineNo, raw };
}

/**
 * 校验单条 AI 输出对象，通过返回标准 TodoItem，不通过返回 null。
 */
export function verifyAIItem(it, chat, opts = {}) {
  if (!it || typeof it !== 'object') return null;

  const title = String(it.text || '').trim().replace(/\s+/g, ' ');
  if (!title || title.length > 80) return null;

  const hit = verifyEvidence(it.evidence, chat);
  if (!hit) return null;

  const { evidence, lineNo, raw } = hit;
  const info = raw ? parseLine(raw) : null;
  let source = info && info.speaker ? info.speaker : '';
  if (!source && it.source) {
    const guessed = String(it.source).trim().slice(0, 20);
    if (guessed && raw.indexOf(guessed) >= 0) source = guessed;
  }

  let deadline = String(it.deadline || '').trim().slice(0, 16);
  if (deadline && evidence.indexOf(deadline) < 0 && raw.indexOf(deadline) < 0) deadline = '';

  const type = ['task', 'reminder', 'request', 'note'].includes(it.type) ? it.type : 'task';
  const state = ['todo', 'confirm'].includes(it.state) ? it.state : 'confirm';
  const relevant = it.relevant === true;

  let reasons = Array.isArray(it.reasons)
    ? it.reasons
      .filter((r) => typeof r === 'string' && r.trim())
      .map((r) => r.trim().slice(0, 80))
      .slice(0, 3)
    : [];
  if (!reasons.length) reasons = ['原文「' + evidence.slice(0, 60) + '」'];

  const reasoning = typeof it.reasoning === 'string' ? it.reasoning.trim().slice(0, 160) : '';

  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    text: title,
    deadline: deadline || null,
    source: source,
    relevant: relevant,
    type: type,
    state: state,
    done: false,
    conditions: extractConditions(evidence || raw || title),
    reasons: reasons,
    highlights: [evidence],
    evidence: evidence,
    aiExtracted: true,
    origin: opts.origin || 'ai-text',
    reasoning: reasoning || undefined,
    line: lineNo,
    raw: raw
  };
}

/**
 * 解析整段 AI JSON 输出，执行逐字原文证据校验与去重。
 * 返回 { items, dropped, dupes, droppedSamples }。
 */
export function parseAndVerifyAIItems(text, chat, opts = {}) {
  let s = String(text || '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  let obj;
  try {
    obj = JSON.parse(s);
  } catch (e) {
    throw new Error('AI 返回的不是合法 JSON');
  }
  if (!obj || !Array.isArray(obj.items)) {
    throw new Error('AI 返回格式不对（缺少 items）');
  }

  const seen = new Set();
  const out = [];
  const droppedSamples = [];
  let dropped = 0;
  let dupes = 0;

  for (const it of obj.items) {
    const verified = verifyAIItem(it, chat, opts);
    if (!verified) {
      dropped++;
      const sample = it && typeof it === 'object'
        ? String(it.text || it.evidence || '').trim().slice(0, 60)
        : '';
      if (sample && droppedSamples.length < 5) droppedSamples.push(sample);
      continue;
    }
    const key = normalize(verified.text);
    if (seen.has(key)) {
      dupes++;
      continue;
    }
    seen.add(key);
    out.push(verified);
  }

  return { items: out, dropped, dupes, droppedSamples };
}
