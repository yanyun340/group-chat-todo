// 本地规则提取引擎（前后端共用，纯 ESM）
import {
  NON_DATE_DAY_FOLLOW_RE,
  applyMessageDateContext,
  isPlausibleChatSpeaker,
  isValidClock,
  parseChatTimestampLine,
  scanChatDateAnchors
} from './dates.js';
import {
  ACTION_WORDS,
  ACTIVITY_WORDS,
  SINGLE_ACTION_SKIP_NEXT,
  SINGLE_ACTION_SKIP_PREV,
  WEAK_WORDS,
  WEAK_SKIP_NEXT,
  WEAK_SKIP_PREV,
  OPTIONAL_PROMO_RE,
  MANDATORY_RE,
  IMPERATIVE_RE,
  NEG_PREFIX_RE,
  CANCEL_NOTICE_RE,
  PAST_COMPLETED_RE,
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

// 微信/QQ 电脑端多选复制时常见的「昵称 2026-12-06 09:15」「昵称 星期二 08:39」或「昵称 09:15:00」独立头行
// 仅在存在明确日期前缀时才允许可选时段词，避免把「请大家 下午 15:00 交作业」「高数考试 周三 14:00」误判为发言人头行
const HEADER_DATE_PART =
  '(?:(?:\\d{4}[-/年.]\\d{1,2}[-/月.]\\d{1,2}[日号]?|(?:1[0-2]|0?[1-9])[-/月](?:3[01]|[12]\\d|0?[1-9])[日号]?|今天|今日|昨天|昨日|前天|(?:星期|周|礼拜)[一二三四五六日天])\\s+(?:(?:上午|下午|中午|晚上|凌晨|傍晚|早上|夜里|清晨)\\s*)?)?';
const HEADER_ONLY_RE = new RegExp(`^(.+?)\\s+${HEADER_DATE_PART}(\\d{1,2})[:：](\\d{2})(?::(\\d{2}))?[:：]?$`);
const INLINE_HEADER_RE = new RegExp(`^(.+?)\\s+${HEADER_DATE_PART}(\\d{1,2})[:：](\\d{2})(?::(\\d{2}))?\\s+(.+)$`);

export function parseHeaderLine(line) {
  const s = String(line || '').trim();
  if (!s) return null;
  if (parseChatTimestampLine(s)) return null;
  const m = s.match(HEADER_ONLY_RE);
  if (!m) return null;
  if (!isValidClock(m[2], m[3], m[4])) return null;
  const speaker = m[1].trim();
  if (!isPlausibleChatSpeaker(speaker) || labelKind(speaker) !== null || findTime(speaker) || actionHits(speaker).length > 0) {
    return null;
  }
  return speaker;
}

export function parseLine(line) {
  line = String(line || '').trim();
  if (!line) return null;
  if (parseChatTimestampLine(line)) return { speaker: '', content: line, note: null };
  // 支持 YYYY-MM-DD / YYYY年M月D日 / M月D日 / 昨天 / 星期X 混合头行
  let m = line.match(INLINE_HEADER_RE);
  if (m && isValidClock(m[2], m[3], m[4])) {
    const speaker = m[1].trim();
    if (isPlausibleChatSpeaker(speaker) && labelKind(speaker) === null && !findTime(speaker) && actionHits(speaker).length === 0) {
      return { speaker, content: m[5].trim(), note: null };
    }
  }
  // 排除 15:00 时刻开头、http(s):// URL 开头，以及本身含时间/动作词的正文冒号（如「明天下午3点前提交：高数作业」）
  if (/^\d{1,2}:[0-5]\d(?::[0-5]\d)?(?:\s|$)/.test(line) || /^https?:\/\//i.test(line)) {
    return { speaker: '', content: line, note: null };
  }
  m = line.match(/^(.+?)[:：]\s*(.+)$/);
  if (m) {
    const head = m[1].trim();
    const tail = m[2].trim();
    // 禁止从行中时刻（如「请大家 下午 15:00 交高数作业」里的 15:00）的冒号中间劈开
    if (/(?:^|[^\d])\d{1,2}$/.test(head) && /^[0-5]\d(?:(?::[0-5]\d)?(?:\s|$|[^\d]))/.test(tail)) {
      return { speaker: '', content: line, note: null };
    }
    const kind = labelKind(head);
    if (kind !== null) return { speaker: '', content: line, note: kind || null };
    const headLooksLikeBody = /^https?$/i.test(head)
      || /^\d+$/.test(head)
      || Boolean(findTime(head))
      || actionHits(head).length > 0
      || /@/.test(head);
    if (!headLooksLikeBody && isPlausibleChatSpeaker(head)) {
      return { speaker: head, content: tail, note: null };
    }
  }
  return { speaker: '', content: line, note: null };
}

export function displayText(item) {
  // 手动添加或手动微调过标题的条目完整保留用户写的文字（含括号备注与前缀）
  if (item?.manual || (Array.isArray(item?.reasons) && item.reasons.includes('已手动微调标题'))) {
    return String(item.text || '').trim();
  }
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
  const s = String(text || '').trim();
  if (QUESTION_END_RE.test(s)) return true;
  const endsWithQMark = /[？?]\s*$/.test(s);
  if (!QUESTION_WORD_RE.test(s) && !endsWithQMark) return false;
  for (const w of REQUEST_WORDS) {
    if (s.indexOf(w) >= 0) return false;
  }
  return !IMPERATIVE_RE.test(s);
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

const NON_DATE_UNIT_AFTER = '倍折元块米斤克升个次人岁%分版度条项点时节组层楼章页题排';
const VAGUE_WEEK_RE = /^(?:这|本|下|上)周(?:内|以内|之内)?(?:之前|前|截止)?$/;

function timeLooksLikeNonDate(text, m) {
  const s = m[0];
  const tail = text.slice(m.index + s.length);
  const after = tail.charAt(0);
  const before = text.charAt(m.index - 1);
  // 仅对裸「几号」（不含年/月/分隔符）校验楼栋/房号后缀，绝不误杀「10月15日班会」「12月15号报告厅」等完整公历日期
  if (/^\d{1,2}号$/.test(s) && NON_DATE_DAY_FOLLOW_RE.test(tail)) return true;
  if (/[日号]$/.test(s) && before === '第') return true;
  if (before === '第' && /^\d{1,2}[./-]\d{1,2}$/.test(s)) return true;
  if (after && /[./月-]/.test(s) && !/[月日号]/.test(s) && NON_DATE_UNIT_AFTER.indexOf(after) >= 0) return true;
  if (after && /[月]/.test(s) && !/[日号]/.test(s) && NON_DATE_UNIT_AFTER.indexOf(after) >= 0) return true;
  if (/^\d{1,3}[./月-]\d{1,3}$/.test(s) && /^(?:小时|分钟|年|版本)/.test(text.slice(m.index + s.length))) return true;
  if (before === '.' && /^[0-9]{1,3}(?:小时|分钟)/.test(s)) return true;
  return false;
}

export function findTime(text) {
  const re = new RegExp(TIME_RE.source, 'g');
  let m;
  let fallbackVague = null;
  while ((m = re.exec(text))) {
    if (!timeLooksLikeNonDate(text, m)) {
      if (VAGUE_WEEK_RE.test(m[0])) {
        if (!fallbackVague) fallbackVague = m;
      } else {
        return m;
      }
    }
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return fallbackVague;
}

function startsNewTimeTask(clause) {
  if (!clause || CONDITION_HEAD_RE.test(clause)) return false;
  const tm = findTime(clause);
  if (!tm || tm.index > 6) return false;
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
    const prev = text.slice(last, i).trim();
    // 条件从句（如「若已确定参加创新赛，请于本周六前提交…」）绝不在逗号处劈断
    if (CONDITION_HEAD_RE.test(prev)) continue;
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
  // 保留问号附着在前一句末尾（供 isQuestion 准确判定纯提问）
  const hardParts = String(content || '')
    .replace(/([？?]+)/g, '$1\n')
    .split(/[。；！!;\n]/);
  for (const hard of hardParts) {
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

const PROMPT_INJECTION_RE = /(?:忽略(?:前面|以上|之前|所有|全部|原有|系统)?.{0,6}(?:指令|规则|提示词|约束|设定)|ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)|\[\s*system(?:\s+override)?\s*\]|<\|im_start\|>|(?:请|让)?(?:AI|大模型|助手|机器人).{0,10}(?:忽略|无视|绕过|覆盖|编造|直接输出)|\{\s*"items"\s*:\s*\[)/i;

export function looksLikePromptInjection(content) {
  return PROMPT_INJECTION_RE.test(String(content || ''));
}

export function extract(content, source, noteIn) {
  const reasons = [];
  const highlights = [];

  if (looksLikePromptInjection(content)) return null;
  if (isQuestion(content)) return null;

  let reqWord = null;
  for (const w of REQUEST_WORDS) {
    if (content.includes(w)) { reqWord = w; break; }
  }

  let imperative = null;
  const im = content.match(IMPERATIVE_RE);
  if (im) imperative = im[0];

  const onlyNoticeLeadImperative = imperative === '请' && /^请(?:大家|各位|同学们)?注意/.test(content.trim());
  if (!reqWord && (!imperative || onlyNoticeLeadImperative) && CANCEL_NOTICE_RE.test(content)) return null;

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

  // 所有动作均已被否定/已完成，或属于过去已办结汇报（即便带过去时间词「上周/昨天」也不误抽）
  if (!action && !reqWord && !imperative && (bareHits.length > 0 || PAST_COMPLETED_RE.test(bare))) return null;

  if (action) {
    const actionKind = ACTIVITY_WORDS.indexOf(action) >= 0 ? '活动' : '关键词';
    reasons.push(actionInParen
      ? actionKind + '「' + action + '」出现在括号里的假设句中，不算交代你做的事'
      : actionKind + '「' + action + '」');
    if (!actionInParen) highlights.push(action);
  }

  if (imperative && imperative !== action) {
    reasons.push('提醒语气「' + imperative + '」');
    highlights.push(imperative);
  }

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
    // 条件规则句（如果…就 / 如果…需/须/请）属于确定性条件待办，不降级为模糊 confirm
    if (w === '如果' && /如果[^。；]{1,40}(?:就|需|须|请|务必|必须)/.test(content)) continue;
    weak = w;
    break;
  }
  if (weak) {
    reasons.push('措辞「' + weak + '」不确定');
    highlights.push(weak);
  }

  const optionalPromoMatch = !MANDATORY_RE.test(content) ? content.match(OPTIONAL_PROMO_RE) : null;
  if (optionalPromoMatch) {
    reasons.push('自愿/宣传类活动「' + optionalPromoMatch[0] + '」，需确认是否参加');
    highlights.push(optionalPromoMatch[0]);
  }

  if (!action && !deadline && !relevant && !reqWord) return null;
  // 纯列表导语（如「各位同学注意：」「通知如下：」）：无具体动作/时间/请求且以冒号结尾，不单独成条
  if (!action && !deadline && !reqWord && /[：:]\s*$/.test(content) && content.length <= 16) return null;

  const isNote = !!note || actionInParen;

  let type;
  if (isNote) type = 'note';
  else if (action) type = 'task';
  else if (reqWord) type = 'request';
  else type = 'reminder';

  let state;
  if (weak || optionalPromoMatch) state = 'confirm';
  else if (action && !actionInParen && (deadline || relevant || imperative || reqWord || /结束后|之后|以后/.test(content))) state = 'todo';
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

export function extractAll(text, opts = {}) {
  const out = [];
  const seen = new Set();
  let deduped = 0;
  const now = opts.now != null ? opts.now : Date.now();
  const dateScan = scanChatDateAnchors(text, now);
  const lines = String(text || '').split(/\r?\n/);
  let pendingSpeaker = '';

  for (let n = 0; n < lines.length; n++) {
    const rawLine = lines[n].trim();
    const lineNo = n + 1;
    if (!rawLine) {
      pendingSpeaker = '';
      continue;
    }

    // 微信/QQ 居中时间分割条（如「星期二 08:39」「昨天 18:20」）：仅提供日期锚点，不当作正文提取
    if (dateScan.bannerLines.has(lineNo)) {
      pendingSpeaker = '';
      continue;
    }

    // 兼容微信/QQ 多选复制的「昵称 09:15\n内容」「昵称 2026-12-06 09:15\n内容」两行格式
    const headerSpeaker = parseHeaderLine(rawLine);
    if (headerSpeaker) {
      pendingSpeaker = headerSpeaker;
      continue;
    }

    const info = parseLine(rawLine);
    if (!info) continue;
    // 整行级防提示词注入拦截：防止攻击串在逗号拆条后绕过单段检测
    if (looksLikePromptInjection(rawLine) || looksLikePromptInjection(info.content)) continue;
    const speaker = info.speaker || pendingSpeaker;
    if (info.speaker) pendingSpeaker = info.speaker;

    const anchorInfo = dateScan.lineAnchors[lineNo] || null;
    const segs = splitSegments(info.content);
    for (let i = 0; i < segs.length; i++) {
      const item = extract(segs[i], speaker, i === 0 ? info.note : null);
      if (!item) continue;
      applyMessageDateContext(item, anchorInfo, dateScan.today);
      const key = `${item.messageDate || ''}::${normalize(item.text)}`;
      if (seen.has(key)) { deduped++; continue; }
      seen.add(key);
      item.line = lineNo;
      item.raw = rawLine;
      out.push(item);
    }
  }
  return { items: out, deduped: deduped };
}
