// 群聊通知「延期 / 改期 / 取消」状态演化关联检测（前后端共用，纯 ESM，零外部依赖）
import { resolveDeadline } from './dates.js';
import {
  findTime,
  looksLikePromptInjection,
  normalize,
  parseHeaderLine,
  parseLine,
  splitSegments
} from './extractor.js';

const CANCEL_CHANGE_RE = /(?:取消了?|作废|暂停|不用交了?|不必交|免交|无需再交|不用填了?|不用参加了?|改线上不用交纸质版)/;
const CANCEL_NEGATE_RE = /(?:未取消|没有取消|没取消|不取消|照常|正常进行)/;
const RESCHEDULE_CHANGE_RE = /(?:延期|推迟|延后|顺延|改期|改为|改到|改在|调整到|调整为|提前到|提前至|延至|推至)/;

// 清洗停用词与套话，仅保留代表具体事项的核心实词以计算主题相似度
const STOP_PHRASES_RE = /(?:大家|各位同学|各位|同学们|全体成员|@全体成员|@所有人|@我|通知|紧急通知|温馨提示|补充通知|最新通知|原定|原来|原本|现在|目前|由于|因为|因下雨|因雨|因天气|因故|临时|不好意思|麻烦|请大家|记得|别忘|别忘了|一定|务必|一下|一下哈|谢谢|收到|好的|已经|已|延期|推迟|延后|顺延|改期|改为|改到|改在|调整到|调整为|提前到|提前至|延至|推至|取消了?|作废|暂停|不用交了?|不必交|免交|无需再交|不用填了?|不用参加了?|之前|以前|前|截止|提交|上交|交一下|交|参加|完成|填写|填报|报名|安排|举行|召开|进行|到|在|于|的|了|吧|哈|呀|哦|啊|请|把|将|被|都|也|就|再|另行通知|具体时间)/g;

function extractTopicCore(text) {
  let s = String(text || '');
  // 去掉括号备注与时间表达，避免不同待办仅因都有「明天/周五」误匹配
  s = s.replace(/[（(][^）)]*[）)]/g, ' ');
  for (let i = 0; i < 4; i++) {
    const tm = findTime(s);
    if (!tm) break;
    s = s.slice(0, tm.index) + ' ' + s.slice(tm.index + tm[0].length);
  }
  s = s.replace(STOP_PHRASES_RE, ' ');
  s = normalize(s).replace(/^\d+[.、]?/, '');
  return s;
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
      if (!it || !it.id || it.done || !it.text) return false;
      if (groupId && groupId !== 'all' && (it.groupId || 'default') !== groupId) return false;
      return true;
    })
    .map((it) => ({
      item: it,
      core: extractTopicCore(it.text)
    }))
    .filter((c) => c.core.length >= 2);

  if (!candidates.length) return [];

  const lines = src.split('\n');
  let pendingSpeaker = '';
  const proposals = [];
  const seenTargets = new Set();

  for (let n = 0; n < lines.length; n++) {
    const rawLine = lines[n].trim();
    if (!rawLine) {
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

    const segs = splitSegments(info.content);
    for (const seg of segs) {
      if (!seg || seg.length < 4) continue;
      // 跳过纯疑问句（如「体测取消了吗？」「高数作业延期到什么时候？」）
      if (/[？?]\s*$/.test(seg) || /(?:吗|呢|什么时候|哪天)[。.!！?？\s]*$/.test(seg)) continue;

      const isCancel = CANCEL_CHANGE_RE.test(seg) && !CANCEL_NEGATE_RE.test(seg);
      const isReschedule = !isCancel && RESCHEDULE_CHANGE_RE.test(seg);
      if (!isCancel && !isReschedule) continue;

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
        const resolved = resolveDeadline(newDeadline, now);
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
      const sameLine = typeof item.line === 'number' && typeof chg.line === 'number' && item.line === chg.line;
      const sameText = chgEv && itemEv && (itemEv.includes(chgEv) || chgEv.includes(itemEv));
      const sameTopic = itemCore.length >= 2 && computeTopicScore(itemCore, extractTopicCore(chg.targetText)) >= 0.55;
      if ((sameLine && sameTopic) || (sameText && sameTopic)) {
        return false;
      }
    }
    return true;
  });
}
