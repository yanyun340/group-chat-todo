// 自然语言流式日程助手（复用 server/llm.js 安全调用与流式超时 + 自然语言添加待办草案 + 无 Key 本地规则兜底）
import { TIME_RE } from '../src/rules/constants.js';
import { addDays, dayKey, isValidDateKey, resolveDeadline, startOfDay } from '../src/rules/dates.js';
import {
  resolveLLMProvider,
  assertSafeRemoteHost,
  createTimedAbort,
  consumeOpenAIChatStream,
  formatUpstreamHttpError
} from './llm.js';

const WEEKDAYS_CN = ['日', '一', '二', '三', '四', '五', '六'];
const DRAFT_START = '[[TODO_DRAFTS]]';
const DRAFT_END = '[[/TODO_DRAFTS]]';

const EXPLICIT_ADD_RE = /(?:帮我|请帮我|麻烦)?(?:记一下|记下来|记个待办|记一条|记入待办|记入日历|添加到待办|加入待办|加进待办|加到待办|加到日历|加入日历|新建待办|创建待办|加一条|提醒我|安排一下|放进待办|放到日历)/;
const QUERY_INTENT_RE = /(?:[？?]\s*$|^(?:请问|查一下|看看|帮我看看|帮我查)|(?:什么|啥|哪些|哪天|有没有|是不是|几项|几个|多少|吗|呢|怎么排|冲突|扎堆|优先级|待确认|汇总|总结|列出|列一下|整理一下|分析一下|排一下|统计一下|盘点))/;
const PLAN_ACTION_RE = /(?:要|得|需要|打算|准备|记得|别忘|去|交|提交|开会|开组会|开班会|参加|报名|完成|汇报|答辩|体检|考试|排练|打球|打篮球|打羽毛球|跑步|健身|聚餐|值班|面试|复查|看病|拿|取|买|发|寄|还|写|做|复习|约了|有个|有场|有一)/;
const LEAD_ADD_CMD_RE = /^(?:请|麻烦)?(?:帮我)?(?:把下面(?:这些)?|把这(?:个|些|条)?)?(?:记一下|记下来|记个待办|记一条|记入待办和日历|记入待办|记入日历|添加到待办和日历|添加到待办|加入待办和日历|加入待办|加进待办|加到待办和日历|加到待办|加到日历|加入日历|新建待办|创建待办|加一条待办|加一条|提醒我|安排一下|放进待办|放到日历)[：:，,\s]*/;
const TRAIL_ADD_CMD_RE = /[，,\s]*(?:请|麻烦)?(?:帮我)?(?:记一下|记下来|记入待办(?:和日历)?|加到待办(?:和日历)?|加入待办(?:和日历)?|添加到待办(?:和日历)?|加进待办|加到日历|加入日历|放到日历|放进待办)[。！!]*$/;

function resolveItemDueDate(it, fallbackTs) {
  if (typeof it?.dueDate === 'string' && isValidDateKey(it.dueDate)) {
    return it.dueDate.trim();
  }
  if (typeof it?.deadline === 'string' && it.deadline.trim()) {
    const anchor = typeof it.importedAt === 'number' && Number.isFinite(it.importedAt) ? it.importedAt : fallbackTs;
    const r = resolveDeadline(it.deadline, anchor);
    if (r && r.date) return r.date;
  }
  return null;
}

function getDefaultGroup(groups, activeGroupId) {
  const list = Array.isArray(groups) && groups.length
    ? groups
    : [{ id: 'default', name: '默认群聊' }];
  if (activeGroupId && activeGroupId !== 'all') {
    const active = list.find((g) => g && g.id === activeGroupId);
    if (active) return active;
  }
  return list.find((g) => g && g.id === 'default') || list[0];
}

function matchGroupInText(text, groups) {
  if (!text || !Array.isArray(groups) || !groups.length) return null;
  const sorted = groups
    .filter((g) => g && typeof g.name === 'string' && g.name.trim().length >= 2)
    .sort((a, b) => b.name.trim().length - a.name.trim().length);
  for (const g of sorted) {
    if (text.includes(g.name.trim())) return g;
  }
  return null;
}

function stripGroupMention(clause, groupName) {
  if (!groupName) return clause;
  const escaped = groupName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return clause
    .replace(new RegExp(`^(?:在|给|往|到)?「?${escaped}」?(?:里|中)?(?:的)?[：:，,\\s]*`), '')
    .replace(new RegExp(`[，,\\s]*(?:放到|加到|记到|归到|放在)「?${escaped}」?(?:里|中)?$`), '')
    .trim();
}

function cleanDraftText(clause, deadline) {
  let s = String(clause || '').trim();
  s = s.replace(LEAD_ADD_CMD_RE, '').replace(TRAIL_ADD_CMD_RE, '').trim();
  s = s.replace(/^(?:还有|另外|以及|并且|然后|顺便|再)[，,\s]*/, '').trim();
  const originalCleaned = s;

  // 去掉开头的「我 / 我在 / 记得」
  s = s.replace(/^(?:我(?:们)?(?:在)?|记得|别忘了|别忘|到时候)/, '').trim();

  // 如果时间词就在开头，去掉日期词（但保留「下午3点」这类具体时刻），让任务标题更干净
  if (deadline) {
    const idx = s.indexOf(deadline);
    if (idx === 0) {
      const rest = s.slice(deadline.length).replace(/^(?:之前|前|以前|左右|的时候|时候)?(?:要|得|需要|打算|准备|去|记得|帮我)?/, '').trim();
      const clockMatch = deadline.match(/(?:上午|下午|晚上|中午|早上|凌晨|傍晚)?(?:\d{1,2}[:：]\d{2}|(?:\d{1,2}|[一二三四五六七八九十两]{1,3})点(?:半|\d{1,2}分|[一二三四五六七八九十]{1,3}分)?)/);
      if (rest.length >= 2) {
        s = clockMatch && !rest.includes(clockMatch[0]) ? `${clockMatch[0]} ${rest}` : rest;
      }
    } else if (idx > 0 && idx <= 4) {
      const before = s.slice(0, idx).replace(/^(?:在|于|到)$/, '').trim();
      const after = s.slice(idx + deadline.length).replace(/^(?:之前|前|以前|左右|的时候|时候)?(?:要|得|需要|打算|准备|去)?/, '').trim();
      const clockMatch = deadline.match(/(?:上午|下午|晚上|中午|早上|凌晨|傍晚)?(?:\d{1,2}[:：]\d{2}|(?:\d{1,2}|[一二三四五六七八九十两]{1,3})点(?:半|\d{1,2}分|[一二三四五六七八九十]{1,3}分)?)/);
      if (!before && after.length >= 2) {
        s = clockMatch && !after.includes(clockMatch[0]) ? `${clockMatch[0]} ${after}` : after;
      }
    }
  }

  s = s.replace(/^(?:要|得|需要|打算|准备|去(?=参加|开|交|提交))/, '').replace(/[。！!]+$/, '').trim();
  if (s.length < 2) {
    s = originalCleaned.replace(/[。！!]+$/, '').trim();
  }
  return s.slice(0, 120);
}

function splitDraftClauses(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(LEAD_ADD_CMD_RE, '')
    .replace(TRAIL_ADD_CMD_RE, '')
    .trim();
  if (!cleaned) return [];

  // 1. 先按硬分隔符（换行、句号、分号）切分
  const hardParts = cleaned.split(/[\r\n。；;]+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  const softRe = /[，,]\s*(?=(?:然后|还有|另外|以及|并且|再(?:就是)?|下下周|下周|这周|本周|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|今天|明天|后天|大后天|今晚|明早|明晚|周末|\d{1,2}[月./-]\d{1,2}|\d{1,2}[日号]))/g;

  for (const part of hardParts) {
    const subs = part.split(softRe).map((s) => s.trim()).filter(Boolean);
    for (const sub of subs) {
      out.push(sub);
    }
  }
  return out.slice(0, 8);
}

function normalizeDrafts(rawList, { groups = [], activeGroupId = 'default', now = new Date(), rawMessage = '' } = {}) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const baseDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowTs = baseDate.getTime();
  const defaultGroup = getDefaultGroup(groups, activeGroupId);
  const singleGlobalGroup = rawList.length === 1 ? matchGroupInText(rawMessage, groups) : null;
  const seen = new Set();
  const drafts = [];

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const text = String(raw.text || '').trim().slice(0, 120);
    if (text.length < 2) continue;

    const deadline = typeof raw.deadline === 'string' && raw.deadline.trim()
      ? raw.deadline.trim().slice(0, 40)
      : null;

    let dueDate = typeof raw.dueDate === 'string' && isValidDateKey(raw.dueDate)
      ? raw.dueDate.trim()
      : null;

    if (!dueDate && deadline) {
      const resolved = resolveDeadline(deadline, nowTs);
      if (resolved && resolved.date) dueDate = resolved.date;
    }
    if (!dueDate) {
      const m = text.match(TIME_RE);
      if (m) {
        const resolved = resolveDeadline(m[0], nowTs);
        if (resolved && resolved.date) dueDate = resolved.date;
      }
    }

    let matchedGroup = null;
    if (typeof raw.groupId === 'string' && raw.groupId.trim()) {
      matchedGroup = (groups || []).find((g) => g && g.id === raw.groupId.trim()) || null;
    }
    if (!matchedGroup && typeof raw.groupName === 'string' && raw.groupName.trim()) {
      matchedGroup = (groups || []).find((g) => g && g.name === raw.groupName.trim())
        || matchGroupInText(raw.groupName, groups);
    }
    if (!matchedGroup) {
      matchedGroup = matchGroupInText(String(raw.raw || raw.text || ''), groups)
        || singleGlobalGroup
        || defaultGroup;
    }

    const dedupeKey = `${matchedGroup.id}::${text}::${dueDate || ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    drafts.push({
      text,
      deadline,
      dueDate,
      groupId: matchedGroup.id,
      groupName: matchedGroup.name,
      raw: String(raw.raw || rawMessage || text).trim().slice(0, 200)
    });
    if (drafts.length >= 8) break;
  }

  return drafts;
}

/**
 * 本地规则识别自然语言添加待办意图，返回草案数组（普通查询返回空数组）。
 */
export function extractLocalDrafts(message, groups = [], activeGroupId = 'default', now = new Date()) {
  const msg = String(message || '').trim();
  if (!msg) return [];

  const hasExplicitAdd = EXPLICIT_ADD_RE.test(msg);
  if (!hasExplicitAdd && QUERY_INTENT_RE.test(msg)) {
    return [];
  }

  const hasTime = TIME_RE.test(msg);
  const looksLikePersonalPlan = hasTime && PLAN_ACTION_RE.test(msg) && (
    /^我/.test(msg) ||
    /(?:^|[，,\s])(?:今天|明天|后天|大后天|今晚|明早|明晚|周末|(?:下下|这|本|下)?周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|\d{1,2}[月./-]\d{1,2}|\d{1,2}[日号])/.test(msg)
  );

  if (!hasExplicitAdd && !looksLikePersonalPlan) {
    return [];
  }

  const baseDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowTs = baseDate.getTime();
  const clauses = splitDraftClauses(msg);
  if (!clauses.length) return [];

  const rawDrafts = [];
  for (const clause of clauses) {
    const clauseGroup = matchGroupInText(clause, groups);
    const body = clauseGroup ? stripGroupMention(clause, clauseGroup.name) : clause;
    const timeMatch = body.match(TIME_RE);
    const deadline = timeMatch ? timeMatch[0].trim() : null;
    const resolved = deadline ? resolveDeadline(deadline, nowTs) : null;
    const dueDate = resolved && resolved.date ? resolved.date : null;
    const text = cleanDraftText(body, deadline);
    if (!text || text.length < 2) continue;
    rawDrafts.push({
      text,
      deadline,
      dueDate,
      groupId: clauseGroup ? clauseGroup.id : undefined,
      groupName: clauseGroup ? clauseGroup.name : undefined,
      raw: clause
    });
  }

  return normalizeDrafts(rawDrafts, { groups, activeGroupId, now: baseDate, rawMessage: msg });
}

function parseDraftsFromBlock(rawBlock, opts) {
  const body = String(rawBlock || '')
    .split(DRAFT_END)[0]
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
  if (!body) return [];
  try {
    const parsed = JSON.parse(body);
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.drafts) ? parsed.drafts : []);
    return normalizeDrafts(arr, opts);
  } catch {
    const m = body.match(/\[[\s\S]*\]/);
    if (!m) return [];
    try {
      return normalizeDrafts(JSON.parse(m[0]), opts);
    } catch {
      return [];
    }
  }
}

function buildContextSummary(items, groups, now = new Date()) {
  const baseDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const todayBase = startOfDay(baseDate);
  const today = dayKey(todayBase);
  const todayWeekday = `周${WEEKDAYS_CN[todayBase.getDay()]}`;
  const weekEnd = dayKey(addDays(todayBase, 6));
  const nowTs = baseDate.getTime();
  const groupList = Array.isArray(groups) && groups.length
    ? groups
    : [{ id: 'default', name: '默认群聊' }];
  const groupMap = new Map(groupList.map((g) => [g.id, g.name]));

  // 先过滤未完成再按截止日优先排序并截断前 80 条，避免大量已完成项挤掉活跃待办
  const openRaw = (items || [])
    .filter((it) => it && typeof it === 'object' && !it.done && typeof it.text === 'string' && it.text.trim())
    .map((it) => ({
      id: it.id,
      text: it.text,
      dueDate: resolveItemDueDate(it, nowTs),
      deadline: it.deadline || null,
      state: it.state || 'todo',
      done: false,
      groupId: it.groupId || 'default',
      groupName: groupMap.get(it.groupId || 'default') || '默认群聊',
      source: it.source || '',
      importedAt: it.importedAt || 0
    }))
    .sort((a, b) => {
      if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
      if (a.dueDate && !b.dueDate) return -1;
      if (!a.dueDate && b.dueDate) return 1;
      return (b.importedAt || 0) - (a.importedAt || 0);
    })
    .slice(0, 80);

  const open = openRaw.map((x, idx) => ({
    ...x,
    refTag: `#${idx + 1}`
  }));

  const lines = open.map((x) => {
    const due = x.dueDate || x.deadline || '未排期';
    const tag = x.state === 'confirm' ? '待确认' : (x.dueDate && x.dueDate < today ? '已过期' : '待办');
    return `${x.refTag} [${tag}] ${x.text} | 截止:${due} | 群:${x.groupName}`;
  });

  return {
    today,
    todayWeekday,
    weekEnd,
    groups: groupList,
    indexed: open,
    open,
    summaryText: lines.length ? lines.join('\n') : '（当前无未完成待办）'
  };
}

function pickReferencedItems(replyText, indexed, query) {
  const found = [];
  const seen = new Set();

  // 1. 优先匹配回答中显式提到的 #N 编号
  const tagMatches = String(replyText || '').matchAll(/#(\d+)/g);
  for (const m of tagMatches) {
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < indexed.length) {
      const it = indexed[idx];
      if (!seen.has(it.id)) {
        seen.add(it.id);
        found.push(it);
      }
    }
  }

  // 2. 补充匹配回答或问题中直接提及的待办关键词
  if (found.length < 5) {
    const hay = `${replyText || ''} ${query || ''}`;
    for (const it of indexed) {
      if (it.done || seen.has(it.id)) continue;
      const snippet = String(it.text || '').slice(0, 12);
      if (snippet.length >= 3 && hay.includes(snippet)) {
        seen.add(it.id);
        found.push(it);
        if (found.length >= 5) break;
      }
    }
  }

  return found.slice(0, 6).map((x) => ({
    id: x.id,
    refTag: x.refTag,
    text: x.text,
    dueDate: x.dueDate,
    deadline: x.deadline,
    state: x.state,
    groupId: x.groupId,
    groupName: x.groupName
  }));
}

function buildLocalFallbackReply(message, ctx, activeGroupId, now) {
  const q = String(message || '').trim();
  const { today, weekEnd, open, groups } = ctx;

  // 优先识别「添加待办/日程」意图（即使当前待办清单为空也能正常记事）
  const drafts = extractLocalDrafts(q, groups, activeGroupId, now);
  if (drafts.length) {
    const lines = [
      drafts.length === 1
        ? '已为你整理出 1 条待办草案，核对下方卡片后点「确认加入」即可同步到待办清单和日历：'
        : `已为你拆出 ${drafts.length} 条待办草案，核对下方卡片后点「确认加入」即可同步到待办清单和日历：`
    ];
    for (const d of drafts) {
      lines.push(`- ${d.text}（${d.dueDate || d.deadline || '未排期'} · ${d.groupName}）`);
    }
    return { reply: lines.join('\n'), refs: [], drafts };
  }

  if (!open.length) {
    return {
      reply: '当前待办清单里没有未完成的事项。你可以粘贴群聊记录提取，或直接告诉我「我周五下午3点要交实验报告」让我帮你记入待办和日历。',
      refs: [],
      drafts: []
    };
  }

  const overdue = open.filter((x) => x.dueDate && x.dueDate < today);
  const dueToday = open.filter((x) => x.dueDate === today);
  const dueWeek = open.filter((x) => x.dueDate && x.dueDate > today && x.dueDate <= weekEnd);
  const confirms = open.filter((x) => x.state === 'confirm');

  const dayMap = new Map();
  for (const it of open) {
    if (!it.dueDate) continue;
    const arr = dayMap.get(it.dueDate) || [];
    arr.push(it);
    dayMap.set(it.dueDate, arr);
  }
  const conflicts = Array.from(dayMap.entries()).filter(([, list]) => list.length >= 3);

  const fmt = (it) => `- ${it.refTag} ${it.text}（${it.dueDate || it.deadline || '未排期'} · ${it.groupName}）`;

  if (/冲突|扎堆|哪天最忙|挤/.test(q)) {
    if (!conflicts.length) {
      return {
        reply: `目前没有单日扎堆 ≥3 项的冲突日期（共有 ${open.length} 项未完成待办），整体节奏较均衡。`,
        refs: open.slice(0, 3),
        drafts: []
      };
    }
    const parts = ['检测到以下同日扎堆日期，建议提前错峰处理：'];
    const refs = [];
    for (const [date, list] of conflicts) {
      parts.push(`\n**${date}（${list.length} 项扎堆）**`);
      list.forEach((it) => {
        parts.push(fmt(it));
        refs.push(it);
      });
    }
    return { reply: parts.join('\n'), refs: refs.slice(0, 6), drafts: [] };
  }

  if (/待确认|不确定|拿不准|confirm/.test(q)) {
    if (!confirms.length) {
      return { reply: '当前没有「待确认」状态的模糊事项，所有未完成待办都已明确。', refs: [], drafts: [] };
    }
    return {
      reply: [`当前共有 ${confirms.length} 项待确认事项，建议核实后在详情面板一键转正或删除：`, ...confirms.map(fmt)].join('\n'),
      refs: confirms.slice(0, 6),
      drafts: []
    };
  }

  if (/今天|今日|紧急|优先|先做|逾期|过期/.test(q)) {
    const priority = [...overdue, ...dueToday, ...dueWeek.filter((x) => x.state === 'todo')];
    const top = (priority.length ? priority : open).slice(0, 5);
    const lines = [`基于当前 ${open.length} 项未完成待办（今天是 ${today}），建议按以下顺序优先处理：`];
    if (overdue.length) lines.push(`⚠️ 有 ${overdue.length} 项已过期，请最先收尾。`);
    if (dueToday.length) lines.push(`📌 今天有 ${dueToday.length} 项截止。`);
    lines.push(...top.map(fmt));
    return { reply: lines.join('\n'), refs: top, drafts: [] };
  }

  const tokens = q
    .replace(/[？?！!，,。.的了呢吗呀请帮我查一下看看有什么哪些]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  if (tokens.length) {
    const matched = open.filter((it) =>
      tokens.some((t) => it.text.includes(t) || it.groupName.includes(t) || (it.deadline || '').includes(t))
    );
    if (matched.length) {
      return {
        reply: [`找到 ${matched.length} 条与「${tokens.join(' / ')}」相关的未完成待办：`, ...matched.slice(0, 6).map(fmt)].join('\n'),
        refs: matched.slice(0, 6),
        drafts: []
      };
    }
  }

  const summary = [
    `当前共有 ${open.length} 项未完成待办（已过期 ${overdue.length} 项、今日 ${dueToday.length} 项、本周 ${dueWeek.length} 项、待确认 ${confirms.length} 项）。`
  ];
  const top = [...overdue, ...dueToday, ...dueWeek, ...open].filter((v, i, a) => a.indexOf(v) === i).slice(0, 5);
  summary.push('近期最值得关注的条目：', ...top.map(fmt));
  if (conflicts.length) {
    summary.push(`\n提醒：${conflicts.map(([d, l]) => `${d}（${l.length}项）`).join('、')} 存在扎堆，建议提前分流。`);
  }
  return { reply: summary.join('\n'), refs: top, drafts: [] };
}

/**
 * 基于多群待办库的自然语言流式日程助手。
 */
export async function runAssistantStream({
  message,
  items = [],
  groups = [],
  activeGroupId = 'default',
  history = [],
  customAI = null,
  config = {},
  onEvent = () => {},
  fetchImpl = globalThis.fetch,
  lookupImpl = null,
  signal = null,
  timeoutMs = 30000,
  allowLoopback = true,
  forcedFallbackReason = '',
  now = new Date()
} = {}) {
  const userMsg = String(message || '').trim();
  if (!userMsg) {
    throw new Error('提问内容不能为空');
  }

  const ctx = buildContextSummary(items, groups, now);
  const resolved = forcedFallbackReason
    ? { ok: false, provider: null, error: forcedFallbackReason }
    : resolveLLMProvider(customAI, config, { allowLoopback });
  const provider = resolved.ok ? resolved.provider : null;
  let fallbackReason = resolved.error || '';

  if (provider && typeof fetchImpl === 'function') {
    const timedAbort = createTimedAbort(signal, timeoutMs, '日程助手请求超时');
    try {
      const groupNamesText = ctx.groups.map((g) => g.name).join('、') || '默认群聊';
      const systemPrompt = [
        '你是「话里有事」的日程助手。你可以：',
        'A. 基于下面提供的真实待办清单回答查询、优先级与冲突问题（严禁编造清单里不存在的任务或截止日期）。',
        'B. 当用户明确表达要记录新日程/待办时（如「我周三下午3点要交实验报告」「帮我记一下周五开会，周日去还书」），帮用户拆出待办草案，提示用户在下方卡片确认加入。',
        `今天日期：${ctx.today}（${ctx.todayWeekday}）。`,
        `已有群聊空间：${groupNamesText}。`,
        '回答要求：',
        '1. 结论先行，简洁实用；提到清单中已有待办时顺手带上编号（如 #1、#2）。',
        '2. 仅当用户确实在新增待办/安排日程时，在自然语言回复最后另起一行附上草案块（普通查询绝对不要附带）：',
        `${DRAFT_START}[{\"text\":\"简洁事项（可含具体时刻）\",\"deadline\":\"原时间表达或null\",\"dueDate\":\"YYYY-MM-DD或null\",\"groupName\":\"匹配到的群名或null\"}]${DRAFT_END}`,
        '3. 多件事请拆成数组里的多条；不要在正文里解释草案块格式。',
        '',
        '当前未完成待办清单：',
        ctx.summaryText
      ].join('\n');

      const trimmedHistory = Array.isArray(history)
        ? history
          .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
          .slice(-6)
          .map((h) => ({ role: h.role, content: h.content.slice(0, 600) }))
        : [];

      const headers = { 'Content-Type': 'application/json' };
      if (provider.key) headers.Authorization = `Bearer ${provider.key}`;

      if (fetchImpl === globalThis.fetch || typeof lookupImpl === 'function') {
        await assertSafeRemoteHost(provider.endpoint, {
          allowLoopback,
          ...(typeof lookupImpl === 'function' ? { lookupImpl } : {})
        });
      }

      const resp = await fetchImpl(provider.endpoint, {
        method: 'POST',
        headers,
        redirect: 'manual',
        signal: timedAbort.signal,
        body: JSON.stringify({
          model: provider.model,
          stream: true,
          temperature: 0.3,
          messages: [
            { role: 'system', content: systemPrompt },
            ...trimmedHistory,
            { role: 'user', content: userMsg.slice(0, 1000) }
          ]
        })
      });

      if (!resp.ok) {
        let detail = '';
        try {
          const j = await resp.json();
          detail = j?.error?.message || j?.error?.code || '';
        } catch { /* 非 JSON 错误体 */ }
        throw new Error(formatUpstreamHttpError(resp.status, detail));
      }

      let visibleReply = '';
      let pending = '';
      let inDrafts = false;
      let draftBuf = '';

      await consumeOpenAIChatStream(resp, {
        onContent: (delta) => {
          if (inDrafts) {
            draftBuf += delta;
            return;
          }
          pending += delta;
          const markerIdx = pending.indexOf(DRAFT_START);
          if (markerIdx !== -1) {
            const safe = pending.slice(0, markerIdx).replace(/\s+$/, '');
            if (safe) {
              visibleReply += safe;
              onEvent('delta', { delta: safe });
            }
            draftBuf = pending.slice(markerIdx + DRAFT_START.length);
            pending = '';
            inDrafts = true;
            return;
          }
          // 仅在末尾可能构成 DRAFT_START 前缀时暂存，其余字符立即流式输出
          let keep = 0;
          const maxKeep = Math.min(pending.length, DRAFT_START.length - 1);
          for (let k = maxKeep; k >= 1; k--) {
            if (DRAFT_START.startsWith(pending.slice(-k))) {
              keep = k;
              break;
            }
          }
          const flushLen = pending.length - keep;
          if (flushLen > 0) {
            const chunk = pending.slice(0, flushLen);
            visibleReply += chunk;
            onEvent('delta', { delta: chunk });
            pending = pending.slice(flushLen);
          }
        }
      });

      if (!inDrafts && pending) {
        visibleReply += pending;
        onEvent('delta', { delta: pending });
        pending = '';
      }

      const finalReply = visibleReply.trim();
      let drafts = inDrafts
        ? parseDraftsFromBlock(draftBuf, { groups: ctx.groups, activeGroupId, now, rawMessage: userMsg })
        : [];
      if (!drafts.length) {
        // 若小模型未按标记输出但用户明确要求记待办，自动用本地规则补出确认卡片
        const localFallbackDrafts = extractLocalDrafts(userMsg, ctx.groups, activeGroupId, now);
        if (localFallbackDrafts.length && (EXPLICIT_ADD_RE.test(userMsg) || /已为你|帮你记|添加到待办|确认加入/.test(finalReply))) {
          drafts = localFallbackDrafts;
        }
      }

      if (finalReply || drafts.length) {
        const replyOut = finalReply || `已为你整理出 ${drafts.length} 条待办草案，请核对下方卡片后确认加入。`;
        if (!finalReply) onEvent('delta', { delta: replyOut });
        const refs = pickReferencedItems(replyOut, ctx.indexed, userMsg);
        onEvent('refs', { refs });
        if (drafts.length) onEvent('drafts', { drafts });
        const result = { reply: replyOut, refs, drafts, usedModel: provider.model, fallback: false };
        onEvent('done', result);
        return result;
      }
      fallbackReason = '上游模型返回内容为空，已切换本地日程顾问';
    } catch (err) {
      if (timedAbort.isClientAborted()) {
        return { reply: '', refs: [], drafts: [], usedModel: provider.model, fallback: false, aborted: true };
      }
      const msg = (timedAbort.isTimedOut() || err?.name === 'AbortError')
        ? '日程助手请求超时'
        : (err?.message || '上游模型调用失败');
      fallbackReason = `${msg}，已切换本地日程顾问`;
    } finally {
      timedAbort.cleanup();
    }
  }

  // 本地规则兜底路径
  if (fallbackReason) {
    onEvent('fallback', { reason: fallbackReason });
  }
  const local = buildLocalFallbackReply(userMsg, ctx, activeGroupId, now);
  const refs = local.refs.map((x) => ({
    id: x.id,
    refTag: x.refTag,
    text: x.text,
    dueDate: x.dueDate,
    deadline: x.deadline,
    state: x.state,
    groupId: x.groupId,
    groupName: x.groupName
  }));
  const drafts = Array.isArray(local.drafts) ? local.drafts : [];

  const parts = local.reply.split('\n');
  for (let i = 0; i < parts.length; i++) {
    const piece = parts[i] + (i < parts.length - 1 ? '\n' : '');
    onEvent('delta', { delta: piece });
  }
  onEvent('refs', { refs });
  if (drafts.length) onEvent('drafts', { drafts });
  const result = {
    reply: local.reply,
    refs,
    drafts,
    usedModel: 'local-rules',
    fallback: true,
    fallbackReason
  };
  onEvent('done', result);
  return result;
}
