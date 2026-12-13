// 自然语言流式日程助手（复用 server/llm.js 安全调用与流式超时 + 可控 Action Agent + 无 Key 本地规则兜底）
import { TIME_RE } from '../src/rules/constants.js';
import { addDays, dayKey, isValidDateKey, keyToDate, resolveDeadline, startOfDay } from '../src/rules/dates.js';
import { normalize } from '../src/rules/extractor.js';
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
const ACTION_START = '[[TODO_ACTIONS]]';
const ACTION_END = '[[/TODO_ACTIONS]]';
const STREAM_MARKERS = [
  { kind: 'actions', start: ACTION_START, end: ACTION_END },
  { kind: 'drafts', start: DRAFT_START, end: DRAFT_END }
];
const MAX_MARKER_PREFIX = Math.max(DRAFT_START.length, ACTION_START.length) - 1;

const EXPLICIT_ADD_RE = /(?:帮我|请帮我|麻烦)?(?:记一下|记下来|记个待办|记一条|记入待办|记入日历|添加到待办|加入待办|加进待办|加到待办|加到日历|加入日历|新建待办|创建待办|加一条|提醒我|安排一下|放进待办|放到日历)/;
const QUERY_INTENT_RE = /(?:[？?]\s*$|^(?:请问|查一下|看看|帮我看看|帮我查)|(?:什么|啥|哪些|哪天|有没有|是不是|几项|几个|多少|吗|呢|怎么排|冲突|扎堆|优先级|待确认|汇总|总结|列出|列一下|整理一下|分析一下|排一下|统计一下|盘点))/;
const PLAN_ACTION_RE = /(?:要|得|需要|打算|准备|记得|别忘|去|交|提交|开会|开组会|开班会|参加|报名|完成|汇报|答辩|体检|考试|排练|打球|打篮球|打羽毛球|跑步|健身|聚餐|值班|面试|复查|看病|拿|取|买|发|寄|还|写|做|复习|约了|有个|有场|有一)/;
const LEAD_ADD_CMD_RE = /^(?:请|麻烦)?(?:帮我)?(?:把下面(?:这些)?|把这(?:个|些|条)?)?(?:记一下|记下来|记个待办|记一条|记入待办和日历|记入待办|记入日历|添加到待办和日历|添加到待办|加入待办和日历|加入待办|加进待办|加到待办和日历|加到待办|加到日历|加入日历|新建待办|创建待办|加一条待办|加一条|提醒我|安排一下|放进待办|放到日历)[：:，,\s]*/;
const TRAIL_ADD_CMD_RE = /[，,\s]*(?:请|麻烦)?(?:帮我)?(?:记一下|记下来|记入待办(?:和日历)?|加到待办(?:和日历)?|加入待办(?:和日历)?|添加到待办(?:和日历)?|加进待办|加到日历|加入日历|放到日历|放进待办)[。！!]*$/;

const STAGGER_INTENT_RE = /(?:错峰|分流|挪开|散开|排开|调开|错开)/;
const COMPLETE_CMD_RE = /^(?:请|麻烦)?(?:帮我)?(?:把|将)?(.+?)(?:标为|标记为|标记成|标记|设为|改成|打勾|勾掉|划掉|勾选为)(?:已)?完成[。！!\s]*$/;
const COMPLETE_DONE_LEAD_RE = /^(?:我)?(?:已经|已|刚才|刚刚)?(?:(?:交完|做完|写完|填完|提交完|完成|搞定)了?|交了)(.+?)[。！!啦了呢呀\s]*$/;
const COMPLETE_DONE_TRAIL_RE = /^(?:我的)?(.+?)(?:已经|已)(?:(?:交完|做完|写完|填完|提交完|完成|搞定)了?)[。！!啦了呢呀\s]*$/;
const RESCHEDULE_CMD_RE = /(?:把|将)?(.+?)(?:改期到|改期至|改到|改为|延期到|延期至|延至|推迟到|推迟至|推到|挪到|调整到|调整为|提前到|提前至)(.+)$/;
const PROMOTE_CMD_RE = /^(?:请|麻烦)?(?:帮我)?(?:把|将)?(.+?)(?:全部|都)?(?:转正|转为正式待办|转为待办|确认为正式待办|确认为待办|确认成正式待办|确认转正)[。！!\s]*$/;
const PROMOTE_ALL_RE = /(?:所有|全部|这些).{0,4}待确认/;
const EXPORT_ICS_INTENT_RE = /(?:导出|下载|发给我|发我|生成|给我|来一份|做一份|转成|转换成|存成|打包).{0,16}(?:\.?ics|日历文件|日程文件|日历导入)|(?:\.?ics|日历文件|日程文件).{0,10}(?:导出|下载|发给我|发我|生成|给我)/i;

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

function cleanTargetQuery(text) {
  return String(text || '')
    .replace(/^(?:请|麻烦)?(?:帮我)?(?:把|将|那个|这个|这条|那条|我的|待办|任务|事项|里|中|的)+/g, '')
    .replace(/(?:这个|那个|这条|那条|待办|任务|事项|的|一下|了吧|了|啦)+$/g, '')
    .trim();
}

function scoreItemMatch(queryRaw, itemText) {
  const q = normalize(cleanTargetQuery(queryRaw));
  const t = normalize(itemText);
  if (q.length < 2 || t.length < 2) return 0;
  if (t === q) return 1;
  if (t.includes(q)) return 0.78 + Math.min(0.2, q.length * 0.03);
  if (q.includes(t) && t.length >= 2) return 0.72 + Math.min(0.2, t.length * 0.03);

  const bgA = new Set();
  const bgB = new Set();
  for (let i = 0; i < q.length - 1; i++) bgA.add(q.slice(i, i + 2));
  for (let i = 0; i < t.length - 1; i++) bgB.add(t.slice(i, i + 2));
  if (!bgA.size || !bgB.size) return 0;
  let inter = 0;
  for (const g of bgA) {
    if (bgB.has(g)) inter += 1;
  }
  if (!inter) return 0;
  return (2 * inter) / (bgA.size + bgB.size);
}

function findBestMatchingItem(hint, indexed = [], { onlyConfirm = false } = {}) {
  const pool = onlyConfirm
    ? indexed.filter((it) => it && it.state === 'confirm' && !it.done)
    : indexed.filter((it) => it && !it.done);
  if (!pool.length) return null;

  const raw = String(hint || '').trim();
  if (!raw) return null;

  // 1. 优先精确命中 ID 或 #N 编号
  const byId = pool.find((it) => it.id === raw);
  if (byId) return byId;

  const tagMatch = raw.match(/#(\d+)/);
  if (tagMatch) {
    const refTag = `#${Number(tagMatch[1])}`;
    const byTag = pool.find((it) => it.refTag === refTag);
    if (byTag) return byTag;
  }

  // 2. 关键词相似度匹配（阈值 >= 0.45 防误伤）
  let best = null;
  let bestScore = 0;
  for (const it of pool) {
    const score = scoreItemMatch(raw, it.text);
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 0.45 ? best : null;
}

function draftToAction(d) {
  return {
    type: 'create',
    text: d.text,
    deadline: d.deadline || null,
    dueDate: d.dueDate || null,
    groupId: d.groupId,
    groupName: d.groupName,
    raw: d.raw || d.text
  };
}

function actionsToDrafts(actions) {
  return (actions || [])
    .filter((a) => a && a.type === 'create')
    .map((a) => ({
      text: a.text,
      deadline: a.deadline || null,
      dueDate: a.dueDate || null,
      groupId: a.groupId,
      groupName: a.groupName,
      raw: a.raw || a.text
    }));
}

function buildExportIcsAction(raw, ctx, nowTs) {
  const open = Array.isArray(ctx?.open) ? ctx.open : [];
  if (!open.length) return null;
  const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];
  const todayBase = keyToDate(ctx.today) || startOfDay(new Date(nowTs));
  const tomorrow = dayKey(addDays(todayBase, 1));

  let scope = String(raw?.scope || 'all').trim().toLowerCase();
  let date = typeof raw?.date === 'string' && isValidDateKey(raw.date) ? raw.date.trim() : null;
  if (!['today', 'tomorrow', 'week', 'date', 'all', 'items'].includes(scope)) {
    scope = date ? 'date' : 'all';
  }
  if (scope === 'today') date = ctx.today;
  if (scope === 'tomorrow') date = tomorrow;
  if (scope === 'date' && !date) scope = 'all';

  let group = null;
  if (typeof raw?.groupId === 'string' && raw.groupId.trim() && raw.groupId.trim() !== 'all') {
    group = groups.find((g) => g.id === raw.groupId.trim()) || null;
  }
  if (!group && typeof raw?.groupName === 'string' && raw.groupName.trim()) {
    group = groups.find((g) => g.name === raw.groupName.trim()) || null;
  }

  let matched = open.slice();
  if (group) {
    matched = matched.filter((it) => it.groupId === group.id);
  }

  const explicitRefTags = Array.isArray(raw?.refTags) ? raw.refTags.map((t) => String(t || '').trim()).filter(Boolean) : [];
  const explicitTargetIds = Array.isArray(raw?.targetIds) ? raw.targetIds.map((t) => String(t || '').trim()).filter(Boolean) : [];
  if (explicitRefTags.length || explicitTargetIds.length) {
    const tagSet = new Set(explicitRefTags);
    const idSet = new Set(explicitTargetIds);
    const picked = matched.filter((it) => idSet.has(String(it.id)) || tagSet.has(String(it.refTag)));
    if (picked.length) {
      matched = picked;
      if (scope === 'all') scope = 'items';
    }
  }

  if (scope === 'today' || scope === 'tomorrow' || scope === 'date') {
    matched = matched.filter((it) => it.dueDate === date);
  } else if (scope === 'week') {
    matched = matched.filter((it) => it.dueDate && it.dueDate >= ctx.today && it.dueDate <= ctx.weekEnd);
  } else if (scope === 'all') {
    const scheduled = matched.filter((it) => Boolean(it.dueDate));
    matched = scheduled.length ? scheduled : matched;
  }

  if (!matched.length) return null;

  let rangeLabel = '全部已排期待办';
  let fileSlug = '全部待办';
  if (scope === 'today') {
    rangeLabel = `今日（${ctx.today}）`;
    fileSlug = ctx.today;
  } else if (scope === 'tomorrow') {
    rangeLabel = `明日（${tomorrow}）`;
    fileSlug = tomorrow;
  } else if (scope === 'date' && date) {
    rangeLabel = date;
    fileSlug = date;
  } else if (scope === 'week') {
    rangeLabel = `本周（${ctx.today} ~ ${ctx.weekEnd}）`;
    fileSlug = `本周-${ctx.today}`;
  } else if (scope === 'items') {
    rangeLabel = `指定 ${matched.length} 项待办`;
    fileSlug = `精选-${ctx.today}`;
  }
  if (group) {
    rangeLabel = `${group.name} · ${rangeLabel}`;
  }

  const filename = `话里有事-${fileSlug}.ics`;
  const calendarName = group ? `话里有事 · ${group.name}` : `话里有事 · ${rangeLabel}`;

  return {
    type: 'export_ics',
    scope,
    date: date || null,
    groupId: group ? group.id : 'all',
    groupName: group ? group.name : '全部群',
    itemIds: matched.map((it) => it.id),
    itemCount: matched.length,
    rangeLabel,
    filename,
    calendarName,
    previewTitles: matched.slice(0, 4).map((it) => ({
      refTag: it.refTag,
      text: it.text,
      dueDate: it.dueDate || null
    })),
    reason: String(raw?.reason || `标准 RFC 5545 日历文件，可直接导入手机或电脑系统日历`).trim().slice(0, 120)
  };
}

function normalizeActions(rawList, { ctx, activeGroupId = 'default', now = new Date(), rawMessage = '' } = {}) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const baseDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowTs = baseDate.getTime();
  const indexed = Array.isArray(ctx?.indexed) ? ctx.indexed : [];
  const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];
  const actions = [];
  const seen = new Set();

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const type = String(raw.type || '').trim().toLowerCase();

    if (type === 'export_ics') {
      const built = buildExportIcsAction(raw, ctx, nowTs);
      if (built) {
        const key = `export_ics::${built.scope}::${built.date || ''}::${built.groupId}`;
        if (!seen.has(key)) {
          seen.add(key);
          actions.push(built);
        }
      }
      if (actions.length >= 8) break;
      continue;
    }

    if (type === 'create') {
      const normalized = normalizeDrafts([raw], { groups, activeGroupId, now: baseDate, rawMessage });
      for (const d of normalized) {
        const key = `create::${d.groupId}::${d.text}::${d.dueDate || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        actions.push(draftToAction(d));
      }
      if (actions.length >= 8) break;
      continue;
    }

    if (type !== 'complete' && type !== 'reschedule' && type !== 'promote') continue;

    // 仅允许命中真实存在于当前清单中的未完成条目，严禁伪造 targetId
    const target =
      (typeof raw.targetId === 'string' && raw.targetId.trim()
        ? indexed.find((it) => it.id === raw.targetId.trim())
        : null)
      || (typeof raw.refTag === 'string' && raw.refTag.trim()
        ? indexed.find((it) => it.refTag === raw.refTag.trim())
        : null)
      || findBestMatchingItem(raw.targetText || raw.text || '', indexed, { onlyConfirm: type === 'promote' });

    if (!target) continue;

    if (type === 'promote' && target.state !== 'confirm') continue;

    if (type === 'complete') {
      const key = `complete::${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      actions.push({
        type: 'complete',
        targetId: target.id,
        targetText: target.text,
        refTag: target.refTag,
        groupId: target.groupId,
        groupName: target.groupName,
        dueDate: target.dueDate || null,
        done: true,
        reason: String(raw.reason || '按对话指令标记已完成').trim().slice(0, 120)
      });
    } else if (type === 'promote') {
      const key = `promote::${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      actions.push({
        type: 'promote',
        targetId: target.id,
        targetText: target.text,
        refTag: target.refTag,
        groupId: target.groupId,
        groupName: target.groupName,
        dueDate: target.dueDate || null,
        reason: String(raw.reason || '核实后转为正式待办').trim().slice(0, 120)
      });
    } else if (type === 'reschedule') {
      const newDeadline = typeof raw.newDeadline === 'string' && raw.newDeadline.trim()
        ? raw.newDeadline.trim().slice(0, 40)
        : (typeof raw.deadline === 'string' && raw.deadline.trim() ? raw.deadline.trim().slice(0, 40) : null);

      let newDueDate = typeof raw.newDueDate === 'string' && isValidDateKey(raw.newDueDate)
        ? raw.newDueDate.trim()
        : (typeof raw.dueDate === 'string' && isValidDateKey(raw.dueDate) ? raw.dueDate.trim() : null);

      if (!newDueDate && newDeadline) {
        const resolved = resolveDeadline(newDeadline, nowTs);
        if (resolved && resolved.date) newDueDate = resolved.date;
      }
      if (!newDueDate || newDueDate === target.dueDate) continue;

      const key = `reschedule::${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      actions.push({
        type: 'reschedule',
        targetId: target.id,
        targetText: target.text,
        refTag: target.refTag,
        groupId: target.groupId,
        groupName: target.groupName,
        oldDueDate: target.dueDate || null,
        newDueDate,
        newDeadline: newDeadline || newDueDate,
        reason: String(raw.reason || `调整排期至 ${newDueDate}`).trim().slice(0, 120)
      });
    }

    if (actions.length >= 8) break;
  }

  return actions;
}

function parseActionsFromBlock(rawBlock, opts) {
  const body = String(rawBlock || '')
    .split(ACTION_END)[0]
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
  if (!body) return [];
  try {
    const parsed = JSON.parse(body);
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.actions) ? parsed.actions : []);
    return normalizeActions(arr, opts);
  } catch {
    const m = body.match(/\[[\s\S]*\]/);
    if (!m) return [];
    try {
      return normalizeActions(JSON.parse(m[0]), opts);
    } catch {
      return [];
    }
  }
}

function buildConflictStaggerActions(ctx, requestedDate = null) {
  const open = Array.isArray(ctx?.open) ? ctx.open : [];
  if (!open.length) return { targetDate: null, totalOnDay: 0, actions: [] };

  const loadMap = new Map();
  const byDate = new Map();
  for (const it of open) {
    if (!it.dueDate) continue;
    loadMap.set(it.dueDate, (loadMap.get(it.dueDate) || 0) + 1);
    const arr = byDate.get(it.dueDate) || [];
    arr.push(it);
    byDate.set(it.dueDate, arr);
  }

  let targetDate = null;
  if (requestedDate && byDate.has(requestedDate) && byDate.get(requestedDate).length >= 2) {
    targetDate = requestedDate;
  } else {
    const conflicts = Array.from(byDate.entries())
      .filter(([, list]) => list.length >= 3)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (conflicts.length) targetDate = conflicts[0][0];
  }

  if (!targetDate) return { targetDate: null, totalOnDay: 0, actions: [] };

  const dayList = byDate.get(targetDate) || [];
  const keepCount = dayList.length >= 3 ? 2 : 1;
  const moveCount = Math.max(1, dayList.length - keepCount);

  // 优先保留有明确具体时刻或正式 todo 条目在原日，把待确认/较宽松的条目挪至空闲日
  const ranked = dayList.slice().sort((a, b) => {
    const aConfirm = a.state === 'confirm' ? 1 : 0;
    const bConfirm = b.state === 'confirm' ? 1 : 0;
    if (aConfirm !== bConfirm) return aConfirm - bConfirm;
    const aClock = /(?:\d{1,2}[:：]\d{2}|点)/.test(a.deadline || '') ? 1 : 0;
    const bClock = /(?:\d{1,2}[:：]\d{2}|点)/.test(b.deadline || '') ? 1 : 0;
    if (aClock !== bClock) return bClock - aClock;
    return 0;
  });

  const toMove = ranked.slice(dayList.length - moveCount);
  const anchorBase = keyToDate(targetDate) || startOfDay(new Date());
  const todayBase = keyToDate(ctx.today) || startOfDay(new Date());
  const searchStart = anchorBase.getTime() < todayBase.getTime() ? todayBase : anchorBase;

  const actions = [];
  for (const item of toMove) {
    let pickedDate = null;
    let pickedLoad = Infinity;
    for (let offset = 1; offset <= 7; offset++) {
      const candKey = dayKey(addDays(searchStart, offset));
      if (candKey === targetDate) continue;
      const load = loadMap.get(candKey) || 0;
      if (load < pickedLoad) {
        pickedLoad = load;
        pickedDate = candKey;
        if (load === 0) break;
      }
    }
    if (!pickedDate) continue;
    loadMap.set(targetDate, Math.max(0, (loadMap.get(targetDate) || 1) - 1));
    loadMap.set(pickedDate, (loadMap.get(pickedDate) || 0) + 1);
    actions.push({
      type: 'reschedule',
      targetId: item.id,
      targetText: item.text,
      refTag: item.refTag,
      groupId: item.groupId,
      groupName: item.groupName,
      oldDueDate: targetDate,
      newDueDate: pickedDate,
      newDeadline: pickedDate,
      reason: `错峰避开 ${targetDate} 扎堆（当日原 ${dayList.length} 项 → 挪至空闲日 ${pickedDate}）`
    });
  }

  return { targetDate, totalOnDay: dayList.length, actions };
}

/**
 * 本地规则识别针对已有待办的操作意图（错峰 / 转正 / 改期 / 标记完成）与新建待办意图。
 */
export function extractLocalActions(message, itemsOrCtx = [], groups = [], activeGroupId = 'default', now = new Date()) {
  const msg = String(message || '').trim();
  if (!msg) return [];

  const ctx = (itemsOrCtx && !Array.isArray(itemsOrCtx) && Array.isArray(itemsOrCtx.indexed))
    ? itemsOrCtx
    : buildContextSummary(Array.isArray(itemsOrCtx) ? itemsOrCtx : [], groups, now);
  const baseDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const nowTs = baseDate.getTime();

  // 0. 导出标准 .ics 日历文件
  if (EXPORT_ICS_INTENT_RE.test(msg)) {
    const matchedGroup = matchGroupInText(msg, ctx.groups);
    let scope = 'all';
    let date = null;
    if (/今天|今日|当天/.test(msg)) {
      scope = 'today';
    } else if (/明天|明日/.test(msg)) {
      scope = 'tomorrow';
    } else if (/本周|这周|这一周|未来7天|未来七天|近期|最近一周/.test(msg)) {
      scope = 'week';
    } else {
      const isoMatch = msg.match(/\b(\d{4}-\d{2}-\d{2})\b/);
      if (isoMatch && isValidDateKey(isoMatch[1])) {
        scope = 'date';
        date = isoMatch[1];
      } else {
        const tm = msg.match(TIME_RE);
        if (tm) {
          const r = resolveDeadline(tm[0], nowTs);
          if (r && r.date) {
            scope = 'date';
            date = r.date;
          }
        }
      }
    }
    const targetItem = scope === 'all' && !/全部|所有|整个/.test(msg)
      ? findBestMatchingItem(msg, ctx.indexed)
      : null;
    const act = buildExportIcsAction({
      scope: targetItem ? 'items' : scope,
      date,
      groupId: matchedGroup ? matchedGroup.id : 'all',
      targetIds: targetItem ? [targetItem.id] : [],
      reason: '由本地标准 RFC 5545 引擎生成，点击即可直接下载并导入系统日历'
    }, ctx, nowTs);
    if (act) return [act];
  }

  // 1. 冲突日一键错峰
  if (STAGGER_INTENT_RE.test(msg)) {
    let reqDate = null;
    const isoMatch = msg.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (isoMatch && isValidDateKey(isoMatch[1])) {
      reqDate = isoMatch[1];
    } else {
      const tm = msg.match(TIME_RE);
      if (tm) {
        const r = resolveDeadline(tm[0], nowTs);
        if (r && r.date) reqDate = r.date;
      }
    }
    const { actions } = buildConflictStaggerActions(ctx, reqDate);
    if (actions.length) return actions;
  }

  // 2. 待确认转正（支持单条与全部）
  if (PROMOTE_ALL_RE.test(msg) && /(?:转正|转为待办|转为正式|确认为|确认正式)/.test(msg)) {
    const confirms = ctx.open.filter((it) => it.state === 'confirm').slice(0, 8);
    if (confirms.length) {
      return confirms.map((it) => ({
        type: 'promote',
        targetId: it.id,
        targetText: it.text,
        refTag: it.refTag,
        groupId: it.groupId,
        groupName: it.groupName,
        dueDate: it.dueDate || null,
        reason: '批量核实为正式待办'
      }));
    }
  }
  const promoteMatch = msg.match(PROMOTE_CMD_RE);
  if (promoteMatch) {
    const target = findBestMatchingItem(promoteMatch[1], ctx.indexed, { onlyConfirm: true });
    if (target) {
      return [{
        type: 'promote',
        targetId: target.id,
        targetText: target.text,
        refTag: target.refTag,
        groupId: target.groupId,
        groupName: target.groupName,
        dueDate: target.dueDate || null,
        reason: '按对话指令转为正式待办'
      }];
    }
  }

  // 3. 单条改期 / 延期 / 提前（不含问句）
  if (!/[？?]\s*$/.test(msg)) {
    const reschedMatch = msg.match(RESCHEDULE_CMD_RE);
    if (reschedMatch) {
      const targetHint = reschedMatch[1];
      const timePart = reschedMatch[2].trim();
      let newDueDate = null;
      let newDeadline = null;
      const isoMatch = timePart.match(/\b(\d{4}-\d{2}-\d{2})\b/);
      if (isoMatch && isValidDateKey(isoMatch[1])) {
        newDueDate = isoMatch[1];
        newDeadline = isoMatch[1];
      } else {
        const tm = timePart.match(TIME_RE);
        if (tm) {
          newDeadline = tm[0].trim();
          const r = resolveDeadline(newDeadline, nowTs);
          if (r && r.date) newDueDate = r.date;
        }
      }
      if (newDueDate) {
        const target = findBestMatchingItem(targetHint, ctx.indexed);
        if (target && target.dueDate !== newDueDate) {
          return [{
            type: 'reschedule',
            targetId: target.id,
            targetText: target.text,
            refTag: target.refTag,
            groupId: target.groupId,
            groupName: target.groupName,
            oldDueDate: target.dueDate || null,
            newDueDate,
            newDeadline: newDeadline || newDueDate,
            reason: `按对话指令改期至 ${newDueDate}`
          }];
        }
      }
    }
  }

  // 4. 标记完成（不含问句）
  if (!/[？?]\s*$/.test(msg)) {
    const compMatch = msg.match(COMPLETE_CMD_RE) || msg.match(COMPLETE_DONE_LEAD_RE) || msg.match(COMPLETE_DONE_TRAIL_RE);
    if (compMatch) {
      const target = findBestMatchingItem(compMatch[1], ctx.indexed);
      if (target) {
        return [{
          type: 'complete',
          targetId: target.id,
          targetText: target.text,
          refTag: target.refTag,
          groupId: target.groupId,
          groupName: target.groupName,
          dueDate: target.dueDate || null,
          done: true,
          reason: '按对话指令标记已完成'
        }];
      }
    }
  }

  // 5. 回落到自然语言新建待办草案
  const drafts = extractLocalDrafts(msg, ctx.groups, activeGroupId, baseDate);
  if (drafts.length) {
    return drafts.map(draftToAction);
  }

  return [];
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

function pickReferencedItems(replyText, indexed, query, actions = []) {
  const found = [];
  const seen = new Set();
  const pushIfNew = (it) => {
    if (!it || !it.id || seen.has(it.id)) return;
    seen.add(it.id);
    found.push(it);
  };

  // 1. 优先纳入本次结构化动作明确关联的待办条目
  for (const act of Array.isArray(actions) ? actions : []) {
    if (!act) continue;
    if (act.targetId) {
      pushIfNew(indexed.find((it) => it.id === act.targetId));
    }
    if (Array.isArray(act.itemIds)) {
      for (const id of act.itemIds) {
        pushIfNew(indexed.find((it) => it.id === id));
        if (found.length >= 6) break;
      }
    }
  }

  // 2. 兼容回答中若出现的 #N 编号
  const tagMatches = String(replyText || '').matchAll(/#(\d+)/g);
  for (const m of tagMatches) {
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < indexed.length) {
      pushIfNew(indexed[idx]);
    }
  }

  // 3. 按正文与提问中的待办名称/核心词召回（支持去掉 #N 后自然语言提及）
  if (found.length < 6) {
    const hay = `${replyText || ''} ${query || ''}`;
    const normHay = normalize(hay);
    for (const it of indexed) {
      if (it.done || seen.has(it.id)) continue;
      const rawText = String(it.text || '').trim();
      const snippet = rawText.slice(0, 12);
      const normTitle = normalize(rawText);
      const coreHit = normTitle.length >= 4 && (
        normHay.includes(normTitle)
        || normHay.includes(normTitle.slice(0, Math.min(8, normTitle.length)))
      );
      if ((snippet.length >= 3 && hay.includes(snippet)) || coreHit) {
        pushIfNew(it);
        if (found.length >= 6) break;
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
  const { today, weekEnd, open } = ctx;

  // 优先识别可控动作意图（导出ICS / 错峰 / 改期 / 完成 / 转正 / 新增待办）
  const actions = extractLocalActions(q, ctx, ctx.groups, activeGroupId, now);
  if (actions.length) {
    const drafts = actionsToDrafts(actions);
    const allCreate = actions.every((a) => a.type === 'create');
    if (allCreate) {
      const lines = [
        drafts.length === 1
          ? '已为你整理出 1 条待办草案，核对下方卡片后点「确认加入」即可同步到待办清单和日历：'
          : `已为你拆出 ${drafts.length} 条待办草案，核对下方卡片后点「确认加入」即可同步到待办清单和日历：`
      ];
      for (const d of drafts) {
        lines.push(`- ${d.text}（${d.dueDate || d.deadline || '未排期'} · ${d.groupName}）`);
      }
      return { reply: lines.join('\n'), refs: [], drafts, actions };
    }

    if (actions.length === 1 && actions[0].type === 'export_ics') {
      const act = actions[0];
      const lines = [
        `已为你准备好 **${act.rangeLabel}** 的标准日历文件 \`${act.filename}\`（共 ${act.itemCount} 项待办），直接点击下方卡片的「下载 .ics 文件」即可导入系统日历：`
      ];
      for (const p of act.previewTitles || []) {
        lines.push(`- ${p.text}${p.dueDate ? `（${p.dueDate}）` : ''}`);
      }
      if (act.itemCount > (act.previewTitles || []).length) {
        lines.push(`- … 等共 ${act.itemCount} 项`);
      }
      const refs = ctx.indexed.filter((x) => act.itemIds.includes(x.id)).slice(0, 6);
      return { reply: lines.join('\n'), refs, drafts: [], actions };
    }

    const lines = [
      STAGGER_INTENT_RE.test(q)
        ? `已生成 ${actions.length} 条错峰排期建议，核对下方动作卡后点确认即可同步调整清单与日历：`
        : `已为你准备好 ${actions.length} 条操作建议，核对下方动作卡后点确认即可生效：`
    ];
    const refs = [];
    for (const act of actions) {
      if (act.type === 'complete') {
        lines.push(`- 标记完成「${act.targetText}」`);
      } else if (act.type === 'reschedule') {
        lines.push(`- 「${act.targetText}」：${act.oldDueDate || '未排期'} → **${act.newDueDate}**`);
      } else if (act.type === 'promote') {
        lines.push(`- 将「${act.targetText}」转为正式待办`);
      }
      const matched = ctx.indexed.find((x) => x.id === act.targetId);
      if (matched) refs.push(matched);
    }
    return { reply: lines.join('\n'), refs: refs.slice(0, 6), drafts, actions };
  }

  if (!open.length) {
    return {
      reply: '当前待办清单里没有未完成的事项。你可以粘贴群聊记录提取，或直接告诉我「我周五下午3点要交实验报告」让我帮你记入待办和日历。',
      refs: [],
      drafts: [],
      actions: []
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

  const fmt = (it) => `- ${it.text}（${it.dueDate || it.deadline || '未排期'} · ${it.groupName}）`;

  if (/冲突|扎堆|哪天最忙|挤/.test(q)) {
    if (!conflicts.length) {
      return {
        reply: `目前没有单日扎堆 ≥3 项的冲突日期（共有 ${open.length} 项未完成待办），整体节奏较均衡。`,
        refs: open.slice(0, 3),
        drafts: [],
        actions: []
      };
    }
    const parts = ['检测到以下同日扎堆日期，建议提前错峰处理（也可以直接说「帮我错峰安排」让我生成一键改期卡）：'];
    const refs = [];
    for (const [date, list] of conflicts) {
      parts.push(`\n**${date}（${list.length} 项扎堆）**`);
      list.forEach((it) => {
        parts.push(fmt(it));
        refs.push(it);
      });
    }
    return { reply: parts.join('\n'), refs: refs.slice(0, 6), drafts: [], actions: [] };
  }

  if (/待确认|不确定|拿不准|confirm/.test(q)) {
    if (!confirms.length) {
      return { reply: '当前没有「待确认」状态的模糊事项，所有未完成待办都已明确。', refs: [], drafts: [], actions: [] };
    }
    return {
      reply: [`当前共有 ${confirms.length} 项待确认事项，建议核实后在详情面板一键转正或直接对我说「把所有待确认转为正式待办」：`, ...confirms.map(fmt)].join('\n'),
      refs: confirms.slice(0, 6),
      drafts: [],
      actions: []
    };
  }

  if (/今天|今日|紧急|优先|先做|逾期|过期/.test(q)) {
    const priority = [...overdue, ...dueToday, ...dueWeek.filter((x) => x.state === 'todo')];
    const top = (priority.length ? priority : open).slice(0, 5);
    const lines = [`基于当前 ${open.length} 项未完成待办（今天是 ${today}），建议按以下顺序优先处理：`];
    if (overdue.length) lines.push(`⚠️ 有 ${overdue.length} 项已过期，请最先收尾。`);
    if (dueToday.length) lines.push(`📌 今天有 ${dueToday.length} 项截止。`);
    lines.push(...top.map(fmt));
    return { reply: lines.join('\n'), refs: top, drafts: [], actions: [] };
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
        drafts: [],
        actions: []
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
  return { reply: summary.join('\n'), refs: top, drafts: [], actions: [] };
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
        '你是「话里有事」的可控日程 Action Agent。你可以：',
        'A. 基于下面提供的真实待办清单回答查询、优先级与冲突问题（严禁编造清单里不存在的任务或截止日期）。',
        'B. 当用户明确要求执行操作（新增待办、标记完成、改期/错峰排期、待确认转正、导出标准 .ics 日历文件）时，给出简明建议并在回复末尾附上动作卡片块，由用户点击确认后才生效。',
        `今天日期：${ctx.today}（${ctx.todayWeekday}）。`,
        `已有群聊空间：${groupNamesText}。`,
        '回答要求：',
        '1. 结论先行，简洁实用；在自然语言正文里直接写待办名称即可，不要输出 #1、#2 这类内部编号（编号仅用于末尾动作块的 refTag 字段）。',
        '2. 仅当用户明确要求新增/完成/改期/错峰/转正/导出ICS时，在回复最后另起一行附上动作块（普通查询绝对不要附带）：',
        `${ACTION_START}[` +
          `{"type":"create","text":"简洁事项","deadline":"原时间表达或null","dueDate":"YYYY-MM-DD或null","groupName":"群名或null"},` +
          `{"type":"complete","refTag":"#1","reason":"已完成说明"},` +
          `{"type":"reschedule","refTag":"#2","newDueDate":"YYYY-MM-DD","reason":"改期/错峰原因"},` +
          `{"type":"promote","refTag":"#3","reason":"转为正式待办原因"},` +
          `{"type":"export_ics","scope":"today|tomorrow|week|date|all","date":"YYYY-MM-DD或null","groupName":"群名或null","refTags":["#1"],"reason":"导出说明"}` +
        `]${ACTION_END}`,
        '3. 针对已有待办的操作必须引用下方清单中真实存在的 refTag（如 #1）；多条操作放进同一数组；不要在正文里解释动作块格式。',
        '4. 当用户要求导出 .ics / 日历文件时，严禁在正文里手写 BEGIN:VCALENDAR 源码，只需用 1-2 句话说明包含哪些待办并在末尾附上 export_ics 动作块，系统会自动生成可直接下载的标准 .ics 卡片。',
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
      let activeMarker = null; // null | 'actions' | 'drafts'
      let blockBuf = '';

      await consumeOpenAIChatStream(resp, {
        onContent: (delta) => {
          if (activeMarker) {
            blockBuf += delta;
            return;
          }
          pending += delta;
          let earliest = null;
          for (const mk of STREAM_MARKERS) {
            const idx = pending.indexOf(mk.start);
            if (idx !== -1 && (!earliest || idx < earliest.idx)) {
              earliest = { idx, mk };
            }
          }
          if (earliest) {
            const safe = pending.slice(0, earliest.idx).replace(/\s+$/, '');
            if (safe) {
              visibleReply += safe;
              onEvent('delta', { delta: safe });
            }
            blockBuf = pending.slice(earliest.idx + earliest.mk.start.length);
            pending = '';
            activeMarker = earliest.mk.kind;
            return;
          }
          // 仅在末尾可能构成 [[TODO_ACTIONS]] 或 [[TODO_DRAFTS]] 前缀时暂存，其余字符立即流式输出
          let keep = 0;
          const maxKeep = Math.min(pending.length, MAX_MARKER_PREFIX);
          for (let k = maxKeep; k >= 1; k--) {
            const tail = pending.slice(-k);
            if (STREAM_MARKERS.some((mk) => mk.start.startsWith(tail))) {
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

      if (!activeMarker && pending) {
        visibleReply += pending;
        onEvent('delta', { delta: pending });
        pending = '';
      }

      const finalReply = visibleReply.trim();
      let actions = [];
      if (activeMarker === 'actions') {
        actions = parseActionsFromBlock(blockBuf, { ctx, activeGroupId, now, rawMessage: userMsg });
      } else if (activeMarker === 'drafts') {
        const parsedDrafts = parseDraftsFromBlock(blockBuf, { groups: ctx.groups, activeGroupId, now, rawMessage: userMsg });
        actions = parsedDrafts.map(draftToAction);
      }

      if (!actions.length) {
        // 若小模型未按标记输出但用户明确要求执行动作（新增/错峰/改期/完成/转正），用本地规则补出确认卡片
        const localFallbackActions = extractLocalActions(userMsg, ctx, ctx.groups, activeGroupId, now);
        const explicitActionSignal = EXPLICIT_ADD_RE.test(userMsg)
          || EXPORT_ICS_INTENT_RE.test(userMsg)
          || STAGGER_INTENT_RE.test(userMsg)
          || COMPLETE_CMD_RE.test(userMsg)
          || COMPLETE_DONE_LEAD_RE.test(userMsg)
          || COMPLETE_DONE_TRAIL_RE.test(userMsg)
          || RESCHEDULE_CMD_RE.test(userMsg)
          || PROMOTE_CMD_RE.test(userMsg)
          || PROMOTE_ALL_RE.test(userMsg)
          || /已为你|帮你记|添加到待办|确认加入|错峰|改期|标记完成|转为正式待办|BEGIN:VCALENDAR|\.ics/i.test(finalReply);
        if (localFallbackActions.length && explicitActionSignal) {
          actions = localFallbackActions;
        }
      }

      const drafts = actionsToDrafts(actions);

      if (finalReply || actions.length) {
        const replyOut = finalReply || `已为你整理出 ${actions.length} 条待确认操作，请核对下方卡片后确认执行。`;
        if (!finalReply) onEvent('delta', { delta: replyOut });
        const refs = pickReferencedItems(replyOut, ctx.indexed, userMsg, actions);
        onEvent('refs', { refs });
        if (drafts.length) onEvent('drafts', { drafts });
        if (actions.length) onEvent('actions', { actions });
        const result = { reply: replyOut, refs, drafts, actions, usedModel: provider.model, fallback: false };
        onEvent('done', result);
        return result;
      }
      fallbackReason = '上游模型返回内容为空，已切换本地日程顾问';
    } catch (err) {
      if (timedAbort.isClientAborted()) {
        return { reply: '', refs: [], drafts: [], actions: [], usedModel: provider.model, fallback: false, aborted: true };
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
  const actions = Array.isArray(local.actions) ? local.actions : [];
  const drafts = Array.isArray(local.drafts) ? local.drafts : actionsToDrafts(actions);

  const parts = local.reply.split('\n');
  for (let i = 0; i < parts.length; i++) {
    const piece = parts[i] + (i < parts.length - 1 ? '\n' : '');
    onEvent('delta', { delta: piece });
  }
  onEvent('refs', { refs });
  if (drafts.length) onEvent('drafts', { drafts });
  if (actions.length) onEvent('actions', { actions });
  const result = {
    reply: local.reply,
    refs,
    drafts,
    actions,
    usedModel: 'local-rules',
    fallback: true,
    fallbackReason
  };
  onEvent('done', result);
  return result;
}
