// 逐字原文证据校验与幻觉拦截（前后端共用，纯 ESM）
import {
  applyMessageDateContext,
  isPlausibleChatSpeaker,
  parseChatTimestampLine,
  scanChatDateAnchors
} from './dates.js';
import {
  parseLine,
  parseHeaderLine,
  labelKind,
  normalize,
  findTime,
  extractConditions,
  extractInlineConditions,
  looksLikePromptInjection
} from './extractor.js';
import { OPTIONAL_PROMO_RE, MANDATORY_RE } from './constants.js';

const UNCERTAIN_STATE_RE = /(?:大概|也许|可能|待定|到时候再说|看大家有没有空)/;
const MANDATORY_STATE_RE = /(?:务必|必须|须在|请于|请在)/;

function findNearestSpeaker(chat, lineNo, maxLookback = 15) {
  const lines = String(chat || '').split(/\r?\n/);
  const startIdx = Math.min(lines.length - 1, Math.max(0, lineNo - 2));
  const minIdx = Math.max(0, startIdx - maxLookback + 1);
  for (let i = startIdx; i >= minIdx; i--) {
    const line = String(lines[i] || '').trim();
    if (!line) continue;
    const header = parseHeaderLine(line);
    if (header) return header;
    const parsed = parseLine(line);
    if (parsed && parsed.speaker) return parsed.speaker;
  }
  return '';
}

function getNearbyContext(chat, lineNo, maxLookback = 15) {
  const lines = String(chat || '').split(/\r?\n/);
  const endIdx = Math.min(lines.length, Math.max(0, lineNo));
  const startIdx = Math.max(0, endIdx - maxLookback - 1);
  return lines.slice(startIdx, endIdx).join('\n');
}

/**
 * 核对 evidence 是否逐字出现在原文 chat 中。
 * 返回匹配位置信息，对不上则返回 null（判定为无证据幻觉）。
 */
export function verifyEvidence(evidence, chat) {
  const ev = String(evidence || '').replace(/\r\n/g, '\n').trim();
  const src = String(chat || '').replace(/\r\n/g, '\n');
  if (ev.length < 2) return null;
  const pos = src.indexOf(ev);
  if (pos < 0) return null;
  const lines = src.split('\n');
  const lineNo = src.slice(0, pos).split('\n').length;
  const raw = (lines[lineNo - 1] || '').trim();
  const evNormLen = normalize(ev).length;
  const rawNormLen = normalize(raw).length;
  // 防止模型用 2 字泛词（如「通知」「大家」）绕过防幻觉校验：非极短整行原文至少 4 个有效字符
  if (evNormLen < 4 && evNormLen < rawNormLen) return null;
  return { evidence: ev, pos, lineNo, raw };
}

/**
 * 校验单条 AI 输出对象，通过返回标准 TodoItem，不通过返回 null。
 */
export function verifyAIItem(it, chat, opts = {}) {
  if (!it || typeof it !== 'object') return null;

  const title = String(it.text || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!title) return null;

  const hit = verifyEvidence(it.evidence, chat);
  if (!hit) return null;

  const { evidence, lineNo, raw } = hit;
  // 防提示词注入确定性闸门：命中注入来源行（如诱导输出伪造转账/押金任务）一律拦截
  if (looksLikePromptInjection(raw) || looksLikePromptInjection(evidence)) return null;
  const nearby = getNearbyContext(chat, lineNo, 15);
  const info = raw ? parseLine(raw) : null;
  let source = info && info.speaker ? info.speaker : '';
  if (!source && it.source) {
    const guessed = String(it.source).trim().slice(0, 24);
    if (guessed && labelKind(guessed) === null && isPlausibleChatSpeaker(guessed)) {
      if (nearby.indexOf(guessed) >= 0) source = guessed;
    }
  }
  if (!source) {
    source = findNearestSpeaker(chat, lineNo, 15);
  }

  const lineBody = info && typeof info.content === 'string' ? info.content : raw;
  const lineHeader = lineBody && raw.endsWith(lineBody)
    ? raw.slice(0, raw.length - lineBody.length)
    : '';

  const dateScan = opts._dateScan || scanChatDateAnchors(chat, opts.now);
  const anchorInfo = dateScan.lineAnchors[lineNo] || null;

  // 若模型误把独立时间分割条（如「星期二 08:39」）直接当作待办 evidence，拦截之
  if (dateScan.bannerLines.has(lineNo) && parseChatTimestampLine(evidence)) {
    return null;
  }

  let deadline = String(it.deadline || '').trim().slice(0, 40);
  if (deadline && evidence.indexOf(deadline) < 0 && raw.indexOf(deadline) < 0 && nearby.indexOf(deadline) < 0) {
    deadline = '';
  }
  // 防止模型把聊天消息开头的发送时间戳（如「队长 10:30 …」「班长 2026-12-20 08:39 …」）或上方时间分割条（如「星期二 08:39」「今天 08:39」「08:45」）误判为截止时间
  if (deadline && !lineBody.includes(deadline)) {
    const looksLikeBannerOrClock = /^\d{1,2}[:：]\d{2}(?::\d{2})?$/.test(deadline)
      || Boolean(parseChatTimestampLine(deadline, opts.now));
    if (looksLikeBannerOrClock && lineHeader.includes(deadline)) {
      deadline = '';
    }
    if (deadline && dateScan.bannerTexts && dateScan.bannerTexts.size > 0) {
      for (const [bLine, bText] of dateScan.bannerTexts.entries()) {
        if (bLine >= lineNo) continue;
        if (deadline === bText || (looksLikeBannerOrClock && bText.includes(deadline))) {
          deadline = '';
          break;
        }
      }
    }
    if (deadline && anchorInfo && anchorInfo.messageTimeLabel) {
      const label = anchorInfo.messageTimeLabel;
      if (deadline === label || (looksLikeBannerOrClock && label.includes(deadline))) {
        deadline = '';
      }
    }
  }
  // 模型留空 deadline 但原文证据里明确出现有效时间词（如「下课后」，经 findTime 自动排除 2.5 版本号/分数/课节）时确定性补齐
  if (!deadline) {
    const timeHit = findTime(evidence);
    if (timeHit && timeHit[0]) {
      deadline = String(timeHit[0]).trim().slice(0, 40);
    }
  }

  const type = ['task', 'reminder', 'request', 'note'].includes(it.type) ? it.type : 'task';
  let state = ['todo', 'confirm'].includes(it.state) ? it.state : 'confirm';
  const stateSource = evidence || lineBody;
  if (state === 'todo' && UNCERTAIN_STATE_RE.test(stateSource) && !MANDATORY_STATE_RE.test(stateSource)) {
    state = 'confirm';
  }
  const promoCheckText = `${title}\n${stateSource}`;
  if (state === 'todo' && OPTIONAL_PROMO_RE.test(promoCheckText) && !MANDATORY_RE.test(promoCheckText)) {
    state = 'confirm';
  }
  const relevant = it.relevant === true;

  let reasons = Array.isArray(it.reasons)
    ? it.reasons
      .filter((r) => typeof r === 'string' && r.trim())
      .map((r) => r.trim().slice(0, 80))
      .slice(0, 3)
    : [];
  if (!reasons.length) reasons = ['原文「' + evidence.slice(0, 60) + '」'];

  const reasoning = typeof it.reasoning === 'string' ? it.reasoning.trim().slice(0, 160) : '';

  const condSource = evidence || raw || title;
  const conditions = extractConditions(condSource);
  for (const c of extractInlineConditions(condSource)) {
    if (!conditions.some((x) => x.when === c.when && x.then === c.then)) {
      conditions.push(c);
    }
  }

  const verifiedItem = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    text: title,
    deadline: deadline || null,
    source: source,
    relevant: relevant,
    type: type,
    state: state,
    done: false,
    conditions,
    reasons: reasons,
    highlights: [evidence],
    evidence: evidence,
    aiExtracted: true,
    origin: opts.origin || 'ai-text',
    reasoning: reasoning || undefined,
    line: lineNo,
    raw: raw
  };
  return applyMessageDateContext(verifiedItem, anchorInfo, dateScan.today);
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
  const dateScan = opts._dateScan || scanChatDateAnchors(chat, opts.now);
  const itemOpts = { ...opts, _dateScan: dateScan };

  for (const it of obj.items) {
    const verified = verifyAIItem(it, chat, itemOpts);
    if (!verified) {
      dropped++;
      const sample = it && typeof it === 'object'
        ? String(it.text || it.evidence || '').trim().slice(0, 60)
        : '';
      if (sample && droppedSamples.length < 5) droppedSamples.push(sample);
      continue;
    }
    const key = `${verified.messageDate || ''}::${normalize(verified.text)}`;
    if (seen.has(key)) {
      dupes++;
      continue;
    }
    seen.add(key);
    out.push(verified);
  }

  return { items: out, dropped, dupes, droppedSamples };
}
