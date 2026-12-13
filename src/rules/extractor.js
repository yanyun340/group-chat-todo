// 本地规则提取引擎（前后端共用，纯 ESM）
import {
  ACTION_WORDS,
  ACTIVITY_WORDS,
  SINGLE_ACTION_SKIP_NEXT,
  SINGLE_ACTION_SKIP_PREV,
  WEAK_WORDS,
  WEAK_SKIP_NEXT,
  WEAK_SKIP_PREV,
  IMPERATIVE_RE,
  NEG_PREFIX_RE,
  CANCEL_NOTICE_RE,
  QUESTION_END_RE,
  QUESTION_WORD_RE,
  TIME_RE,
  MENTION_RE,
  AT_ALL_RE,
  COLLECTIVE_WORDS,
  REQUEST_WORDS,
  CHOICE_RE,
  LABEL_RE,
  LABEL_PREFIX_RE,
  NOTE_LABELS,
  NAME_RE,
  PAREN_RE,
  SPLIT_HARD_RE,
  SPLIT_SOFT_RE,
  LEAD_CONJ_RE,
  CONDITION_HEAD_RE
} from './constants.js';

// 通知字段前常见的 Emoji / 装饰符号 / 序号前缀（避免「⏰时间：」「📍地点：」被误认成群友昵称）
const LABEL_DECOR_RE = /^[\s\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D•·▪▫▶►◆◇■□★☆※\-—–_【】\[\]()（）①-⑩\d.、]+/u;

export function labelKind(head) {
  const cleaned = String(head || '').trim().replace(LABEL_DECOR_RE, '').trim();
  if (!cleaned || !LABEL_RE.test(cleaned)) return null;
  return NOTE_LABELS.indexOf(cleaned) >= 0 ? cleaned : '';
}

// 微信/QQ 电脑端多选复制时常见的「昵称 2026-12-06 09:15」或「昵称 09:15:00」独立头行
const HEADER_ONLY_RE = /^(.+?)\s+(?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日]?\s+)?\d{1,2}:\d{2}(?::\d{2})?[:：]?$/;

export function parseHeaderLine(line) {
  const s = String(line || '').trim();
  if (!s) return null;
  const m = s.match(HEADER_ONLY_RE);
  if (!m) return null;
  const speaker = m[1].trim();
  if (!NAME_RE.test(speaker) || labelKind(speaker) !== null) return null;
  return speaker;
}

export function parseLine(line) {
  line = String(line || '').trim();
  if (!line) return null;
  let m = line.match(/^(.+?)\s+(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/);
  if (m && NAME_RE.test(m[1].trim())) return { speaker: m[1].trim(), content: m[3].trim(), note: null };
  m = line.match(/^(.+?)[:：]\s*(.+)$/);
  if (m) {
    const head = m[1].trim();
    const kind = labelKind(head);
    if (kind !== null) return { speaker: '', content: line, note: kind || null };
    if (NAME_RE.test(head)) return { speaker: head, content: m[2].trim(), note: null };
  }
  return { speaker: '', content: line, note: null };
}

export function displayText(item) {
  let s = String(item.text || '').replace(LABEL_PREFIX_RE, '');
  s = s.replace(PAREN_RE, '').replace(/\s{2,}/g, ' ').trim();
  s = s.replace(/^[，,、；;：:\s]+/, '').replace(/[，,、；;：:\s]+$/, '');
  return s || item.text;
}

export function normalize(s) {
  return String(s || '').replace(/[\s，。！？、,.!?：:；;（）()「」『』]/g, '');
}

export function escapeHTML(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function isQuestion(text) {
  if (QUESTION_END_RE.test(text)) return true;
  if (!QUESTION_WORD_RE.test(text)) return false;
  for (const w of REQUEST_WORDS) {
    if (text.indexOf(w) >= 0) return false;
  }
  return !IMPERATIVE_RE.test(text);
}

function actionSkip(text, word, i) {
  if (word.length !== 1) return false;
  const next = text.charAt(i + 1);
  const prev = text.charAt(i - 1);
  const ns = SINGLE_ACTION_SKIP_NEXT[word] || '';
  const ps = SINGLE_ACTION_SKIP_PREV[word] || '';
  return (!!next && ns.indexOf(next) >= 0) || (!!prev && ps.indexOf(prev) >= 0);
}

export function actionHits(text) {
  const hits = [];
  for (const cand of ACTION_WORDS.concat(ACTIVITY_WORDS)) {
    let from = 0;
    while (from <= text.length) {
      const i = text.indexOf(cand, from);
      if (i < 0) break;
      if (!actionSkip(text, cand, i)) hits.push({ word: cand, index: i });
      from = i + cand.length;
    }
  }
  return hits;
}

function weakHit(text, word) {
  let from = 0;
  while (from <= text.length) {
    const i = text.indexOf(word, from);
    if (i < 0) return false;
    const next = text.charAt(i + word.length);
    const prev = text.charAt(i - 1);
    const ns = WEAK_SKIP_NEXT[word] || '';
    const ps = WEAK_SKIP_PREV[word] || '';
    if (!((next && ns.indexOf(next) >= 0) || (prev && ps.indexOf(prev) >= 0))) return true;
    from = i + word.length;
  }
  return false;
}

function pickAction(hits) {
  let best = null;
  for (const h of hits) {
    if (!best || h.word.length > best.word.length || (h.word.length === best.word.length && h.index < best.index)) {
      best = h;
    }
  }
  return best ? best.word : null;
}

function isCompletedAt(text, hit) {
  const tail = text.slice(hit.index + hit.word.length);
  return /^(?:了|过|完了|好了)(?:[。.!！?？，,、；;\s]|$)/.test(tail);
}

function isNegatedAt(text, index) {
  const prefix = text.slice(Math.max(0, index - 8), index);
  let best = null;
  let m;
  const re = new RegExp(NEG_PREFIX_RE.source, 'g');
  while ((m = re.exec(prefix))) {
    best = m;
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  if (!best) return false;
  const between = prefix.slice(best.index + best[0].length).replace(/[\s，,、]/g, '');
  if (/(?:记得|请|务必|别忘|需要|要(?!不))/.test(between)) return false;
  if ((best[0] === '已' || best[0] === '没') && between.length > 0) return false;
  return true;
}

const NON_DATE_AFTER = '线楼院窗门车房馆床桌椅机柜架';
const NON_DATE_UNIT_AFTER = '倍折元块米斤克升个次人岁%';

function timeLooksLikeNonDate(text, m) {
  const s = m[0];
  const after = text.charAt(m.index + s.length);
  const before = text.charAt(m.index - 1);
  if (after && /[日号]$/.test(s) && NON_DATE_AFTER.indexOf(after) >= 0) return true;
  if (/[日号]$/.test(s) && before === '第') return true;
  if (after && /[./月]/.test(s) && NON_DATE_UNIT_AFTER.indexOf(after) >= 0) return true;
  if (/^\d{1,3}[./月]\d{1,3}$/.test(s) && /^(?:小时|分钟|年)/.test(text.slice(m.index + s.length))) return true;
  if (before === '.' && /^[0-9]{1,3}(?:小时|分钟)/.test(s)) return true;
  return false;
}

export function findTime(text) {
  const re = new RegExp(TIME_RE.source, 'g');
  let m;
  while ((m = re.exec(text))) {
    if (!timeLooksLikeNonDate(text, m)) return m;
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return null;
}

function startsNewTimeTask(clause) {
  if (!clause || CONDITION_HEAD_RE.test(clause)) return false;
  const tm = findTime(clause);
  if (!tm || tm.index > 2) return false;
  return actionHits(clause).length > 0;
}

export function splitLongClauses(text) {
  const out = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '（' || ch === '(') { depth++; continue; }
    if (ch === '）' || ch === ')') { if (depth) depth--; continue; }
    if ((ch !== '，' && ch !== ',') || depth) continue;
    const next = text.slice(i + 1).trim();
    if (!startsNewTimeTask(next)) continue;
    out.push(text.slice(last, i));
    last = i + 1;
  }
  out.push(text.slice(last));
  return out;
}

export function splitSegments(content) {
  const out = [];
  for (const hard of content.split(SPLIT_HARD_RE)) {
    for (const soft of hard.split(SPLIT_SOFT_RE)) {
      for (const piece of splitLongClauses(soft)) {
        const seg = piece.trim().replace(LEAD_CONJ_RE, '').trim();
        if (seg) out.push(seg);
      }
    }
  }
  return out;
}

export function extractConditions(content) {
  const out = [];
  const parens = String(content || '').match(PAREN_RE) || [];
  parens.forEach((p) => {
    const inner = p.slice(1, -1);
    const parts = inner.split(/[，,；;]/).map((s) => s.trim()).filter(Boolean);
    const pairs = [];
    parts.forEach((part) => {
      if (/^就/.test(part)) {
        if (pairs.length) pairs[pairs.length - 1].then = part.replace(/^就[，,]?\s*/, '');
      } else {
        pairs.push({ when: part, then: '' });
      }
    });
    const complete = pairs.filter((x) => x.when && x.then);
    if (complete.length >= 2) out.push(...complete);
  });
  return out;
}

export function extractInlineConditions(content) {
  const out = [];
  const text = String(content || '').replace(PAREN_RE, '');
  const re = /如果([^，。；!?！]{2,40}?)(?:的话)?[，,]?(?:那么|就(?:得|要|必须|需要)?|则)([^，。；!?！]{1,40})/g;
  let m;
  while ((m = re.exec(text))) {
    out.push({ when: '如果' + m[1], then: m[2] });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

export function extract(content, source, noteIn) {
  const reasons = [];
  const highlights = [];

  if (isQuestion(content)) return null;

  let note = noteIn === undefined ? null : noteIn;
  if (!note) {
    const lm = content.match(/^(.{1,6}?)[:：]/);
    if (lm) note = labelKind(lm[1]);
  }
  if (note) reasons.push('说明性文字「' + note + '」');

  const tm = findTime(content);
  let deadline = null;
  if (tm) {
    deadline = tm[1];
    reasons.push('时间「' + deadline + '」');
    highlights.push(deadline);
  }

  let reqWord = null;
  for (const w of REQUEST_WORDS) {
    if (content.includes(w)) { reqWord = w; break; }
  }

  const bare = content.replace(PAREN_RE, '');
  const bareHits = actionHits(bare);
  const bareOk = bareHits.filter((h) => !isNegatedAt(bare, h.index) && !isCompletedAt(bare, h));
  const inParenHits = actionHits(content).filter((h) => !isNegatedAt(content, h.index) && !isCompletedAt(content, h));
  let action = null;
  let actionInParen = false;
  if (bareOk.length) {
    action = pickAction(bareOk);
  } else if (!bareHits.length && inParenHits.length) {
    action = pickAction(inParenHits);
    actionInParen = true;
  }

  if (!action && bareHits.length && !reqWord && !deadline) return null;

  if (action) {
    const actionKind = ACTIVITY_WORDS.indexOf(action) >= 0 ? '活动' : '关键词';
    reasons.push(actionInParen
      ? actionKind + '「' + action + '」出现在括号里的假设句中，不算交代你做的事'
      : actionKind + '「' + action + '」');
    if (!actionInParen) highlights.push(action);
  }

  let imperative = null;
  const im = content.match(IMPERATIVE_RE);
  if (im) {
    imperative = im[0];
    if (imperative !== action) {
      reasons.push('提醒语气「' + imperative + '」');
      highlights.push(imperative);
    }
  }

  if (!reqWord && !imperative && CANCEL_NOTICE_RE.test(content)) return null;

  const conditions = extractConditions(content);
  extractInlineConditions(content).forEach((c) => {
    const dup = conditions.some((x) => x.when === c.when && x.then === c.then);
    if (!dup) conditions.push(c);
  });
  if (conditions.length) reasons.push('识别到 ' + conditions.length + ' 条「如果…就…」条件');

  const choices = content.match(CHOICE_RE);
  if (choices) {
    choices.forEach((c) => {
      reasons.push('选择「' + c + '」');
      highlights.push(c);
    });
  }

  if (reqWord) {
    reasons.push('请求「' + reqWord + '」');
    highlights.push(reqWord);
  }

  const mention = content.match(MENTION_RE);
  const atAll = content.match(AT_ALL_RE);
  let collective = null;
  for (const w of COLLECTIVE_WORDS) {
    if (content.includes(w)) { collective = w; break; }
  }
  const relevant = !!mention || !!atAll || !!collective;
  if (mention) { reasons.push('提到你「' + mention[0] + '」'); highlights.push(mention[0]); }
  else if (atAll) { reasons.push('面向全班「' + atAll[0] + '」'); highlights.push(atAll[0]); }
  else if (collective) { reasons.push('面向全班「' + collective + '」'); highlights.push(collective); }

  let weak = null;
  for (const w of WEAK_WORDS) {
    if (!weakHit(content, w)) continue;
    if (w === '如果' && /如果[^。；]{1,40}就/.test(content)) continue;
    weak = w;
    break;
  }
  if (weak) {
    reasons.push('措辞「' + weak + '」不确定');
    highlights.push(weak);
  }

  if (!action && !deadline && !relevant && !reqWord) return null;

  const isNote = !!note || actionInParen;

  let type;
  if (isNote) type = 'note';
  else if (action) type = 'task';
  else if (reqWord) type = 'request';
  else type = 'reminder';

  let state;
  if (weak) state = 'confirm';
  else if (action && !actionInParen && (deadline || relevant || imperative)) state = 'todo';
  else state = 'confirm';

  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    text: content,
    deadline: deadline,
    source: source,
    relevant: relevant,
    type: type,
    state: state,
    done: false,
    conditions: conditions,
    reasons: reasons,
    highlights: highlights,
    origin: 'rule'
  };
}

export function extractAll(text) {
  const out = [];
  const seen = new Set();
  let deduped = 0;
  const lines = String(text || '').split(/\r?\n/);
  let pendingSpeaker = '';

  for (let n = 0; n < lines.length; n++) {
    const rawLine = lines[n].trim();
    if (!rawLine) {
      pendingSpeaker = '';
      continue;
    }

    // 兼容微信/QQ 多选复制的「昵称 09:15\n内容」两行格式
    const headerSpeaker = parseHeaderLine(rawLine);
    if (headerSpeaker) {
      pendingSpeaker = headerSpeaker;
      continue;
    }

    const info = parseLine(rawLine);
    if (!info) continue;
    const speaker = info.speaker || pendingSpeaker;
    pendingSpeaker = '';

    const segs = splitSegments(info.content);
    for (let i = 0; i < segs.length; i++) {
      const item = extract(segs[i], speaker, i === 0 ? info.note : null);
      if (!item) continue;
      const key = normalize(item.text);
      if (seen.has(key)) { deduped++; continue; }
      seen.add(key);
      item.line = n + 1;
      item.raw = rawLine;
      out.push(item);
    }
  }
  return { items: out, deduped: deduped };
}
