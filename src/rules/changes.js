// 群聊通知「延期 / 改期 / 取消」状态演化关联检测（前后端共用，纯 ESM，零外部依赖）
import { PAST_COMPLETED_RE } from './constants.js';
import { cnNum, getItemAnchorTs, keyToDate, resolveDeadline, scanChatDateAnchors } from './dates.js';
import {
  findTime,
  looksLikePromptInjection,
  normalize,
  parseHeaderLine,
  parseLine,
  splitSegments
} from './extractor.js';

const CANCEL_CHANGE_RE = /(?:取消了?|作废|暂停|停办|撤回|撤销|不用交了?|不必交|免交|无需再交|不用填了?|不用参加了?|不用去(?:了|操场)?|不测了|不开了|不交了|不填了|不考了|不去了|不办了|改线上不用交纸质版)/;
const CANCEL_NEGATE_RE = /(?:未取消|没有取消|没取消|不取消|照常|正常进行)/;
const RESCHEDULE_CHANGE_RE = /(?:延期|推迟|延后|顺延|改期|改为|改到|改在|调整到|调整为|提前到|提前至|延至|延到|推至|推到|挪到|挪至|放到|换到|换至|调到|调至|宽限到|宽限至|放宽到|放宽至)/;

// 校园高频全称 -> 简称规范映射（仅用于核心主题比对，不改动展示原文）
const CAMPUS_ALIASES = [
  ['综合测评', '综测'],
  ['大学物理', '大物'],
  ['高等数学', '高数'],
  ['数据结构', '数构'],
  ['体质测试', '体测'],
  ['心理普查', '心普'],
  ['计算机网络', '计网'],
  ['操作系统', '操统'],
  ['线性代数', '线代'],
  ['概率论', '概率']
];

// 清洗停用词、套话与纯提交渠道/方式修饰词，仅保留代表具体事项的核心实词
const STOP_PHRASES_RE = /(?:大家|各位同学|各位|同学们|全体成员|@全体成员|@所有人|@我|通知|紧急通知|温馨提示|补充通知|最新通知|原定|原来|原本|现在|目前|由于|因为|因下雨|因雨|因天气|因故|临时|不好意思|麻烦|请大家|记得|别忘|别忘了|一定|务必|一下|一下哈|谢谢|收到|好的|已经|已|延期|推迟|延后|顺延|改期|改为|改到|改在|调整到|调整为|提前到|提前至|延至|延到|推至|推到|挪到|挪至|放到|换到|换至|调到|调至|宽限到|宽限至|放宽到|放宽至|取消了?|作废|暂停|停办|撤回|撤销|不用交了?|不必交|免交|无需再交|不用填了?|不用参加了?|不用去|不测了|不开了|不交了|不填了|不考了|不去了|不办了|拍照上传|上传|发到群里|发在群里|发群里|发给我|发我|发一下|发送|交到|交一下|提交|上交|交|带进|带到|带去|纸质版|电子版|学习通|雨课堂|超星|智慧树|微信群|班群|群里|评测平台|学工系统|教务系统|汇总|核对|签字|确认|补填|参加|完成|填写|填报|报名|安排|举行|召开|进行|之前|以前|前|截止|到|在|于|的|了|吧|哈|呀|哦|啊|请|把|将|被|都|也|就|再|并|及|以及|另行通知|具体时间)/g;

const CN_ORDINAL_FULL_RE = /第([一二三四五六七八九十百两]+)([章节次组轮批周课讲期])/g;
const PERSONAL_REQUEST_RE = /(?:帮我|帮一下|借我|找我|发我|发给我|给我带|代拿|代取)/;
const PAST_DATE_WORD_RE = /(?:昨天|昨日|昨晚|前天|大前天|上周|上星期|上礼拜|上个月|上月)/;

function normalizeCnOrdinals(text) {
  return String(text || '').replace(CN_ORDINAL_FULL_RE, (full, numStr, unit) => {
    const n = cnNum(numStr);
    return n == null ? full : `第${n}${unit}`;
  });
}

function normalizeCampusAliases(text) {
  let s = String(text || '');
  for (const [full, abbr] of CAMPUS_ALIASES) {
    if (s.includes(full)) s = s.split(full).join(abbr);
  }
  return s;
}

function extractTopicCore(text) {
  let s = String(text || '');
  // 去掉括号备注与时间表达，避免不同待办仅因都有「明天/周五」误匹配
  s = s.replace(/[（(][^）)]*[）)]/g, ' ');
  for (let i = 0; i < 4; i++) {
    const tm = findTime(s);
    if (!tm) break;
    s = s.slice(0, tm.index) + ' ' + s.slice(tm.index + tm[0].length);
  }
  s = normalizeCnOrdinals(s);
  s = normalizeCampusAliases(s);
  s = s.replace(STOP_PHRASES_RE, ' ');
  s = normalize(s).replace(/^\d+[.、]?/, '').toLowerCase();
  return s;
}

function stripTimeExpressions(text) {
  let s = String(text || '');
  for (let i = 0; i < 4; i++) {
    const tm = findTime(s);
    if (!tm) break;
    s = s.slice(0, tm.index) + ' ' + s.slice(tm.index + tm[0].length);
  }
  return s;
}

const CN_ORDINAL_RE = /第([一二三四五六七八九十百两\d]+)[章节次组轮批周课讲期]/g;
const LETTER_GROUP_RE = /(?:^|[^A-Za-z])([A-Za-z])\s*(?:组|班|区|栋|楼|层|号|类|队)/g;
const BRACKET_CONTENT_RE = /[（(]([^）)]{1,24})[）)]/g;
const BRACKET_IGNORE_RE = /^(?:已改期|已延期|自动同步新日期|待确认|可选|选做|自愿|重要|紧急)$/;
const GENERIC_CHANNEL_SOURCE_RE = /(?:webhook|mcp|推送|机器人|外部|系统|导入|同步)/i;

function extractNonTimeNumbers(text) {
  const stripped = normalizeCnOrdinals(stripTimeExpressions(text));
  const matches = stripped.match(/\d+/g);
  return matches ? Array.from(new Set(matches)) : [];
}

function setsHaveMutuallyExclusiveItems(arrA, arrB) {
  if (!arrA.length || !arrB.length) return false;
  const setB = new Set(arrB);
  const setA = new Set(arrA);
  const onlyA = arrA.some((x) => !setB.has(x));
  const onlyB = arrB.some((x) => !setA.has(x));
  return onlyA && onlyB;
}

function extractMatches(text, re) {
  const out = [];
  const s = String(text || '');
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m[1]) out.push(m[1].toUpperCase());
  }
  return Array.from(new Set(out));
}

function extractMeaningfulBrackets(text) {
  const out = [];
  const s = String(text || '');
  BRACKET_CONTENT_RE.lastIndex = 0;
  let m;
  while ((m = BRACKET_CONTENT_RE.exec(s)) !== null) {
    const inner = normalize(m[1]).toLowerCase();
    if (inner && !BRACKET_IGNORE_RE.test(inner)) out.push(inner);
  }
  return out;
}

function identifiersConflict(textA, textB) {
  const normA = normalizeCnOrdinals(textA);
  const normB = normalizeCnOrdinals(textB);
  // 1. 双向独有数字冲突（含已归一的中文序号，拦截「计科2401班第6章」vs「计科2401班第7章」、「第三章」vs「第4章」）
  if (setsHaveMutuallyExclusiveItems(extractNonTimeNumbers(normA), extractNonTimeNumbers(normB))) {
    return true;
  }
  // 2. 未被归一的残余中文序号冲突（兜底百位/特殊中文序号）
  if (setsHaveMutuallyExclusiveItems(extractMatches(normA, CN_ORDINAL_RE), extractMatches(normB, CN_ORDINAL_RE))) {
    return true;
  }
  // 3. 字母分组冲突（拦截「A组」vs「B组」）
  if (setsHaveMutuallyExclusiveItems(extractMatches(normA, LETTER_GROUP_RE), extractMatches(normB, LETTER_GROUP_RE))) {
    return true;
  }
  // 4. 双边括号备注互不包含（拦截「实验报告（高数）」vs「实验报告（大物）」）
  const brA = extractMeaningfulBrackets(normA);
  const brB = extractMeaningfulBrackets(normB);
  if (brA.length && brB.length) {
    const anyCompatible = brA.some((a) => brB.some((b) => a === b || a.includes(b) || b.includes(a)));
    if (!anyCompatible) return true;
  }
  return false;
}

function extractDayPart(str) {
  const s = String(str || '');
  if (/上午|早上|早晨|清晨|早\d/.test(s)) return 'morning';
  if (/中午|午间/.test(s)) return 'noon';
  if (/下午|午后/.test(s)) return 'afternoon';
  if (/晚上|今晚|明晚|傍晚|晚间|晚\d/.test(s)) return 'evening';
  return '';
}

function extractClockMinutes(str) {
  const s = String(str || '');
  // 仅识别明确的「X点Y分 / X点半 / X:Y / X点」，避免把「9点 12月」「9点 302」中的后续无关数字误当分钟
  const m = s.match(/(?:^|[^\d])(\d{1,2})\s*(?:(?:点|时)(?:(\d{1,2})分|(半))?|[:：](\d{1,2}))/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minStr = m[2] || m[4];
  const min = m[3] === '半' ? 30 : (minStr ? Number(minStr) : 0);
  if (hour > 24 || min > 59) return null;
  const part = extractDayPart(s);
  if ((part === 'afternoon' || part === 'evening') && hour >= 1 && hour <= 11) {
    hour += 12;
  }
  return hour * 60 + min;
}

function deadlinesConflict(a, b, now = Date.now()) {
  const dueA = a.dueDate || (a.deadline ? (resolveDeadline(a.deadline, getItemAnchorTs(a, now))?.date || null) : null);
  const dueB = b.dueDate || (b.deadline ? (resolveDeadline(b.deadline, getItemAnchorTs(b, now))?.date || null) : null);
  if (dueA && dueB && dueA !== dueB) return true;
  const timeTextA = `${a.deadline || ''} | ${a.text || ''}`;
  const timeTextB = `${b.deadline || ''} | ${b.text || ''}`;
  // 同日不同时段/时刻冲突（拦截「明天上午9点值班」vs「明天下午3点值班」）
  const partA = extractDayPart(timeTextA);
  const partB = extractDayPart(timeTextB);
  if (partA && partB && partA !== partB) return true;
  const clockA = extractClockMinutes(timeTextA);
  const clockB = extractClockMinutes(timeTextB);
  if (clockA !== null && clockB !== null && clockA !== clockB) return true;
  if (dueA && dueB && dueA === dueB) return false;
  if (a.deadline && b.deadline) {
    const da = normalize(a.deadline).toLowerCase();
    const db = normalize(b.deadline).toLowerCase();
    if (da && db && da !== db && !da.includes(db) && !db.includes(da)) {
      return true;
    }
  }
  return false;
}

function computeCharBagOverlap(a, b) {
  if (!a || !b) return 0;
  const cnt = new Map();
  for (const ch of a) cnt.set(ch, (cnt.get(ch) || 0) + 1);
  let inter = 0;
  for (const ch of b) {
    const left = cnt.get(ch) || 0;
    if (left > 0) {
      inter += 1;
      cnt.set(ch, left - 1);
    }
  }
  return (2 * inter) / (a.length + b.length);
}

function computeDedupScore(coreA, coreB) {
  if (!coreA || !coreB) return 0;
  if (coreA === coreB) return 1;
  if (coreA.length < 3 || coreB.length < 3) return 0;

  const shortStr = coreA.length <= coreB.length ? coreA : coreB;
  const longStr = coreA.length <= coreB.length ? coreB : coreA;
  const ratio = shortStr.length / longStr.length;

  // 1. 中文定语省略（后缀中心词完全一致，如「运动会接力名单」vs「接力名单」）：
  // 仅针对 endsWith 放宽到 ratio >= 0.50，绝不放宽前缀扩展（防止「毕业论文」误吞「毕业论文查重报告」）。
  if (shortStr.length >= 4 && longStr.endsWith(shortStr) && ratio >= 0.5) {
    return 0.78 + 0.22 * ratio;
  }

  // 2. 其他子串包含按较短方字数分层把关长度比：
  // - 4~5 字短主题（如「毕业论文」）要求 ratio >= 0.72，防止误吞「毕业论文查重报告」；
  // - >=6 字较具体主题（如「科创路演ppt初稿」）允许 ratio >= 0.55，兼容 AI 补写「发群里汇总」等动作后缀。
  if (shortStr.length >= 4 && longStr.includes(shortStr)) {
    const minRatio = shortStr.length >= 6 ? 0.55 : 0.72;
    if (ratio >= minRatio) {
      return 0.75 + 0.25 * ratio;
    }
  }

  const bgA = bigrams(coreA);
  const bgB = bigrams(coreB);
  let dice = 0;
  if (bgA.size && bgB.size) {
    let inter = 0;
    for (const g of bgA) {
      if (bgB.has(g)) inter += 1;
    }
    if (inter > 0) dice = (2 * inter) / (bgA.size + bgB.size);
  }

  // 3. 中文语序倒装/主谓重排（如「高数作业第3章」vs「高数第3章作业」）：
  // 要求字数均 >= 5、长度相近、单字频次交集 >= 0.85 且含至少 2 字连续公共子串。
  if (shortStr.length >= 5 && ratio >= 0.75) {
    const bagOverlap = computeCharBagOverlap(coreA, coreB);
    if (bagOverlap >= 0.85 && longestCommonSubstringLen(coreA, coreB) >= 2) {
      return Math.max(dice, 0.82);
    }
  }

  return dice;
}

function isPersonalRequestItem(item) {
  if (!item) return false;
  if (item.type === 'request') return true;
  return PERSONAL_REQUEST_RE.test(String(item.text || '') + ' ' + String(item.evidence || ''));
}

function speakersCompatibleForDedup(it, candidate, dedupScore, shortCoreLen) {
  const itSource = String(it.source || '').trim();
  const candSource = String(candidate.source || '').trim();
  const itGeneric = !itSource || GENERIC_CHANNEL_SOURCE_RE.test(itSource);
  const candGeneric = !candSource || GENERIC_CHANNEL_SOURCE_RE.test(candSource);
  if (itGeneric || candGeneric || itSource === candSource) return true;
  // 同一人昵称变体（如「班长」vs「班长-张三」）
  if (itSource.includes(candSource) || candSource.includes(itSource)) return true;
  // 个人化请求（如张三 vs 李四各自请求代拿快递）不可跨人合并
  if (isPersonalRequestItem(it) || isPersonalRequestItem(candidate)) return false;
  // 公共任务不同班委/干事二次提醒（同群、无时间与编号冲突、核心事项高重合）允许去重
  return shortCoreLen >= 4 && dedupScore >= 0.78;
}

/**
 * 在同一群聊空间的既有待办中查找与 candidate 语义重复的条目（前后端共用唯一去重源）。
 * 防止大模型每次重提取同一条群聊时因措辞微调（如「提交PPT初稿」vs「把PPT初稿发到群里汇总」）导致重复入库，
 * 同时通过双向数字/中文序号/字母组别/括号备注、同日时段与严格长度比护栏避免误合并不同子任务。
 */
export function findDuplicateTodo(existingItems, candidate, opts = {}) {
  if (!Array.isArray(existingItems) || !existingItems.length || !candidate || !candidate.text) {
    return null;
  }
  const targetGroupId = opts.groupId || candidate.groupId || 'default';
  const now = opts.now == null ? Date.now() : opts.now;
  const candNorm = normalize(candidate.text).toLowerCase();
  if (!candNorm) return null;

  const candCore = extractTopicCore(candidate.text);
  const candEv = normalize(candidate.evidence || candidate.raw || '').toLowerCase();

  for (const it of existingItems) {
    if (!it || !it.text) continue;
    if ((it.groupId || 'default') !== targetGroupId) continue;

    // 1. 归一化文本完全一致（仍需日期/时段不冲突，且个人化请求不可跨不同发言人误合并）
    const itNorm = normalize(it.text).toLowerCase();
    if (itNorm === candNorm && !deadlinesConflict(it, candidate, now)) {
      if (!isPersonalRequestItem(it) && !isPersonalRequestItem(candidate)) return it;
      if (speakersCompatibleForDedup(it, candidate, 1, candCore.length)) return it;
    }

    // 强区分标识冲突护栏（双向数字差集、中文序号、字母组别、双边括号备注）
    if (identifiersConflict(it.text, candidate.text)) continue;

    const itCore = extractTopicCore(it.text);
    const dedupScore = computeDedupScore(itCore, candCore);

    // 2. 同群同一句群聊原文证据 + 高重合核心事项（不误合长通知拆出的不同子任务）
    const itEv = normalize(it.evidence || it.raw || '').toLowerCase();
    if (candEv.length >= 6 && itEv.length >= 6) {
      const sameEvidence = candEv === itEv
        || (candEv.length >= 8 && itEv.includes(candEv))
        || (itEv.length >= 8 && candEv.includes(itEv));
      if (sameEvidence && dedupScore >= 0.65 && !deadlinesConflict(it, candidate, now)) {
        return it;
      }
    }

    // 3. 同群核心主题高重合（≥4 字防短词误杀）+ 截止时间/时段不冲突 + 发言人兼容
    const shortCoreLen = Math.min(candCore.length, itCore.length);
    if (shortCoreLen >= 4 && dedupScore >= 0.72) {
      if (deadlinesConflict(it, candidate, now)) continue;
      if (!speakersCompatibleForDedup(it, candidate, dedupScore, shortCoreLen)) continue;
      return it;
    }
  }

  return null;
}

function bigrams(str) {
  const out = new Set();
  const s = String(str || '');
  if (s.length < 2) return out;
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function longestCommonSubstringLen(a, b) {
  if (!a || !b) return 0;
  let max = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const curr = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > max) max = curr[j];
      }
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return max;
}

function computeTopicScore(segCore, itemCore) {
  if (!segCore || !itemCore) return 0;
  if (segCore.length < 2 || itemCore.length < 2) return 0;
  const lcs = longestCommonSubstringLen(segCore, itemCore);
  if (lcs < 2) return 0;

  // 若一方完整包含另一方核心主题（≥ 2 字，如「体测」「高数作业」「心理普查」）直接高置信命中
  if ((segCore.includes(itemCore) && itemCore.length >= 2) || (itemCore.includes(segCore) && segCore.length >= 2)) {
    return 0.72 + Math.min(0.28, lcs * 0.05);
  }

  const bgA = bigrams(segCore);
  const bgB = bigrams(itemCore);
  if (!bgA.size || !bgB.size) return 0;
  let inter = 0;
  for (const g of bgA) {
    if (bgB.has(g)) inter += 1;
  }
  if (inter === 0) return 0;
  const dice = (2 * inter) / (bgA.size + bgB.size);
  const lcsBonus = lcs >= 3 ? 0.25 : 0.1;
  return Math.min(1, dice + lcsBonus);
}

/**
 * 从新输入的群聊记录中识别针对当前已有未完成待办的「延期/改期」或「取消」通知。
 * 绝不直接篡改已有数据，只产出带逐字原文证据的 ChangeProposal 供用户确认（Human-in-the-Loop）。
 */
export function detectChatChanges(chat, existingItems = [], { now = Date.now(), groupId = 'default' } = {}) {
  const src = String(chat || '').replace(/\r\n/g, '\n');
  if (!src.trim() || !Array.isArray(existingItems) || !existingItems.length) return [];

  const candidates = existingItems
    .filter((it) => {
      if (!it || !it.id || it.done || it.cancelled || !it.text) return false;
      if (groupId && groupId !== 'all' && (it.groupId || 'default') !== groupId) return false;
      return true;
    })
    .map((it) => ({
      item: it,
      core: extractTopicCore(it.text)
    }))
    .filter((c) => c.core.length >= 2);

  if (!candidates.length) return [];

  const dateScan = scanChatDateAnchors(src, now);
  const lines = src.split('\n');
  let pendingSpeaker = '';
  const proposals = [];
  const seenTargets = new Set();
  const implicitQueue = [];

  for (let n = 0; n < lines.length; n++) {
    const rawLine = lines[n].trim();
    const lineNo = n + 1;
    if (!rawLine) {
      pendingSpeaker = '';
      continue;
    }
    if (dateScan.bannerLines.has(lineNo)) {
      pendingSpeaker = '';
      continue;
    }
    const header = parseHeaderLine(rawLine);
    if (header) {
      pendingSpeaker = header;
      continue;
    }
    const info = parseLine(rawLine);
    if (!info) continue;
    if (looksLikePromptInjection(rawLine) || looksLikePromptInjection(info.content)) continue;
    const speaker = info.speaker || pendingSpeaker;
    if (info.speaker) pendingSpeaker = info.speaker;
    const anchorInfo = dateScan.lineAnchors[lineNo] || null;
    const lineAnchorTs = anchorInfo?.messageDate
      ? (keyToDate(anchorInfo.messageDate)?.getTime() ?? now)
      : now;

    const segs = splitSegments(info.content);
    for (const seg of segs) {
      if (!seg || seg.length < 4) continue;
      // 跳过纯疑问句（如「体测取消了吗？」「高数作业延期到什么时候？」）
      if (/[？?]\s*$/.test(seg) || /(?:吗|呢|什么时候|哪天)[。.!！?？\s]*$/.test(seg)) continue;

      const isCancel = CANCEL_CHANGE_RE.test(seg) && !CANCEL_NEGATE_RE.test(seg);
      const isReschedule = !isCancel && RESCHEDULE_CHANGE_RE.test(seg);
      if (!isCancel && !isReschedule) {
        if (!CANCEL_NEGATE_RE.test(seg)) {
          implicitQueue.push({ seg, rawLine, lineNo, speaker, lineAnchorTs });
        }
        continue;
      }

      let newDeadline = null;
      let newDueDate = null;
      if (isReschedule) {
        // 优先从变更词之后提取目标新时间（避免把「原定明天的作业延期到周五」误取成「明天」）
        const mChange = seg.match(RESCHEDULE_CHANGE_RE);
        const afterChange = mChange ? seg.slice(mChange.index + mChange[0].length) : seg;
        const tmAfter = findTime(afterChange);
        // 若未给出新时间且明确为「另行通知/待定/再通知」，绝不回退抓取原时间
        if (!tmAfter && /(?:另行通知|具体时间待定|时间待定|待定|再通知|再定|暂定)/.test(seg)) continue;
        // 即使回退也排除「原定/原来/原本」之后紧跟的旧时间，避免把旧排期当新排期
        const segWithoutOld = seg.replace(/(?:原定|原来|原本)(?:于|在)?[^，,。；;]{0,16}/g, ' ');
        const tmAny = tmAfter || findTime(segWithoutOld);
        if (!tmAny) continue;
        newDeadline = tmAny[1];
        const resolved = resolveDeadline(newDeadline, lineAnchorTs);
        newDueDate = resolved ? resolved.date : null;
        if (!newDueDate && !newDeadline) continue;
      }

      const segCore = extractTopicCore(seg);
      if (segCore.length < 2) continue;

      let best = null;
      let bestScore = 0;
      for (const cand of candidates) {
        const score = computeTopicScore(segCore, cand.core);
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }

      // 置信阈值：至少达到 0.45 才建议关联，宁缺毋滥
      if (!best || bestScore < 0.45) continue;

      const target = best.item;
      if (isReschedule && newDueDate && target.dueDate === newDueDate && (!newDeadline || target.deadline === newDeadline)) {
        continue;
      }

      const dedupeKey = `${target.id}::${isCancel ? 'cancel' : 'reschedule'}`;
      if (seenTargets.has(dedupeKey)) continue;
      seenTargets.add(dedupeKey);

      const kind = isCancel ? 'cancel' : 'reschedule';
      const summary = isCancel
        ? `检测到「${target.text.slice(0, 26)}」可能已取消`
        : `检测到「${target.text.slice(0, 26)}」改期至 ${newDueDate || newDeadline}`;

      proposals.push({
        id: `chg_${n + 1}_${target.id}`,
        kind,
        targetItemId: target.id,
        targetText: target.text,
        targetGroupId: target.groupId || 'default',
        oldDeadline: target.deadline || null,
        oldDueDate: target.dueDate || null,
        newDeadline,
        newDueDate,
        evidence: seg.slice(0, 120),
        line: n + 1,
        raw: rawLine.slice(0, 200),
        source: speaker || '',
        score: Math.round(bestScore * 100) / 100,
        summary
      });

      if (proposals.length >= 8) return proposals;
    }
  }

  // Pass 2：隐式换日检测（无显式「延期/改到」词，但同群高重合具体事项直接发了新日期）
  // 严格护栏：双方核心词均 >= 4 字（排除打球/开会/值班等泛周期活动）、无编号/章节/组别冲突、日期明确变化且高重合，
  // 且跳过过去已完成汇报、昨天/上周等过去时间词，以及不同发言人的个人化请求。
  for (const entry of implicitQueue) {
    if (proposals.length >= 8) break;
    const { seg, rawLine, lineNo, speaker, lineAnchorTs } = entry;
    if (/(?:另行通知|具体时间待定|时间待定|待定|再通知|再定|暂定)/.test(seg)) continue;
    if (PAST_COMPLETED_RE.test(seg) || PAST_DATE_WORD_RE.test(seg)) continue;

    const segWithoutOld = seg.replace(/(?:原定|原来|原本)(?:于|在)?[^，,。；;]{0,16}/g, ' ');
    const tm = findTime(segWithoutOld);
    if (!tm) continue;
    const newDeadline = tm[1];
    const resolved = resolveDeadline(newDeadline, lineAnchorTs != null ? lineAnchorTs : now);
    const newDueDate = resolved ? resolved.date : null;
    if (!newDueDate) continue;

    const segCore = extractTopicCore(seg);
    if (segCore.length < 4) continue;
    const segIsPersonal = PERSONAL_REQUEST_RE.test(seg);

    let best = null;
    let bestScore = 0;
    for (const cand of candidates) {
      const target = cand.item;
      if (cand.core.length < 4) continue;
      if (!target.dueDate || target.dueDate === newDueDate) continue;
      if (identifiersConflict(seg, target.text)) continue;
      if (segIsPersonal || isPersonalRequestItem(target)) {
        const tSrc = String(target.source || '').trim();
        const sSrc = String(speaker || '').trim();
        if (tSrc && sSrc && tSrc !== sSrc && !tSrc.includes(sSrc) && !sSrc.includes(tSrc)) continue;
      }
      const score = computeDedupScore(segCore, cand.core);
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    if (!best || bestScore < 0.75) continue;
    const target = best.item;
    if (seenTargets.has(`${target.id}::reschedule`) || seenTargets.has(`${target.id}::cancel`)) continue;
    seenTargets.add(`${target.id}::reschedule`);

    proposals.push({
      id: `chg_${lineNo}_${target.id}`,
      kind: 'reschedule',
      targetItemId: target.id,
      targetText: target.text,
      targetGroupId: target.groupId || 'default',
      oldDeadline: target.deadline || null,
      oldDueDate: target.dueDate || null,
      newDeadline,
      newDueDate,
      evidence: seg.slice(0, 120),
      line: lineNo,
      raw: rawLine.slice(0, 200),
      source: speaker || '',
      score: Math.round(bestScore * 100) / 100,
      summary: `检测到「${target.text.slice(0, 26)}」排期变动（原 ${target.dueDate} → ${newDueDate}）`
    });
  }

  return proposals;
}

/**
 * 若某条新提取条目本身只是已识别变更建议的同源延期/改期句，则从待新增列表过滤，
 * 避免清单中同时出现「旧日期」和「新日期」两条冲突待办（由用户通过变更卡片一键更新原条目）。
 */
export function filterRedundantExtractedItems(extractedItems = [], changes = []) {
  if (!Array.isArray(extractedItems) || !extractedItems.length || !Array.isArray(changes) || !changes.length) {
    return extractedItems || [];
  }
  const activeChanges = changes.filter((c) => c && (c.kind === 'reschedule' || c.kind === 'cancel'));
  if (!activeChanges.length) return extractedItems;

  return extractedItems.filter((item) => {
    if (!item) return false;
    const itemEv = normalize(item.evidence || item.text || '');
    const itemCore = extractTopicCore(item.text || '');
    for (const chg of activeChanges) {
      const chgEv = normalize(chg.evidence || '');
      const targetCore = extractTopicCore(chg.targetText);
      const sameLine = typeof item.line === 'number' && typeof chg.line === 'number' && item.line === chg.line;
      const sameText = chgEv && itemEv && (itemEv.includes(chgEv) || chgEv.includes(itemEv));
      const sameTopic = itemCore.length >= 2 && (
        computeTopicScore(itemCore, targetCore) >= 0.55
        || computeDedupScore(itemCore, targetCore) >= 0.65
      );
      if ((sameLine && sameTopic) || (sameText && sameTopic)) {
        return false;
      }
    }
    return true;
  });
}
