// 自然语言流式日程助手（复用 server/llm.js 安全调用与流式超时 + 可控 Action Agent + 无 Key 本地规则兜底）
import { normalize } from '../src/rules/extractor.js';
import {
  resolveLLMProvider,
  assertSafeRemoteHost,
  createTimedAbort,
  consumeOpenAIChatStream,
  formatUpstreamHttpError
} from './llm.js';
import {
  DRAFT_START,
  DRAFT_END,
  ACTION_START,
  ACTION_END,
  EXPLICIT_ADD_RE,
  STAGGER_INTENT_RE,
  COMPLETE_CMD_RE,
  COMPLETE_DONE_LEAD_RE,
  COMPLETE_DONE_TRAIL_RE,
  RESCHEDULE_CMD_RE,
  PROMOTE_CMD_RE,
  PROMOTE_ALL_RE,
  EXPORT_ICS_INTENT_RE,
  extractLocalDrafts,
  parseDraftsFromBlock,
  draftToAction,
  actionsToDrafts,
  parseActionsFromBlock,
  extractLocalActions,
  buildContextSummary
} from './assistant-actions.js';

export { extractLocalDrafts, extractLocalActions } from './assistant-actions.js';

const STREAM_MARKERS = [
  { kind: 'actions', start: ACTION_START, end: ACTION_END },
  { kind: 'drafts', start: DRAFT_START, end: DRAFT_END }
];
const MAX_MARKER_PREFIX = Math.max(DRAFT_START.length, ACTION_START.length) - 1;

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
