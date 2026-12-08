// 自然语言流式日程助手（复用 server/llm.js 安全调用与流式超时 + 无 Key 本地规则兜底）
import { addDays, dayKey, resolveDeadline, startOfDay } from '../src/rules/dates.js';
import {
  resolveLLMProvider,
  createTimedAbort,
  consumeOpenAIChatStream,
  formatUpstreamHttpError
} from './llm.js';

function resolveItemDueDate(it, fallbackTs) {
  if (typeof it?.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(it.dueDate)) {
    return it.dueDate;
  }
  if (typeof it?.deadline === 'string' && it.deadline.trim()) {
    const anchor = typeof it.importedAt === 'number' && Number.isFinite(it.importedAt) ? it.importedAt : fallbackTs;
    const r = resolveDeadline(it.deadline, anchor);
    if (r && r.date) return r.date;
  }
  return null;
}

function buildContextSummary(items, groups, now = new Date()) {
  const baseDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const todayBase = startOfDay(baseDate);
  const today = dayKey(todayBase);
  const weekEnd = dayKey(addDays(todayBase, 6));
  const nowTs = baseDate.getTime();
  const groupMap = new Map((groups || []).map((g) => [g.id, g.name]));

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
    weekEnd,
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

function buildLocalFallbackReply(message, ctx) {
  const q = String(message || '').trim();
  const { today, weekEnd, open } = ctx;

  if (!open.length) {
    return {
      reply: '当前待办清单里没有未完成的事项，你可以先粘贴群聊记录提取待办，或在月历里手动添加。',
      refs: []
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
        refs: open.slice(0, 3)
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
    return { reply: parts.join('\n'), refs: refs.slice(0, 6) };
  }

  if (/待确认|不确定|拿不准|confirm/.test(q)) {
    if (!confirms.length) {
      return { reply: '当前没有「待确认」状态的模糊事项，所有未完成待办都已明确。', refs: [] };
    }
    return {
      reply: [`当前共有 ${confirms.length} 项待确认事项，建议核实后在详情面板一键转正或删除：`, ...confirms.map(fmt)].join('\n'),
      refs: confirms.slice(0, 6)
    };
  }

  if (/今天|今日|紧急|优先|先做|逾期|过期/.test(q)) {
    const priority = [...overdue, ...dueToday, ...dueWeek.filter((x) => x.state === 'todo')];
    const top = (priority.length ? priority : open).slice(0, 5);
    const lines = [`基于当前 ${open.length} 项未完成待办（今天是 ${today}），建议按以下顺序优先处理：`];
    if (overdue.length) lines.push(`⚠️ 有 ${overdue.length} 项已过期，请最先收尾。`);
    if (dueToday.length) lines.push(`📌 今天有 ${dueToday.length} 项截止。`);
    lines.push(...top.map(fmt));
    return { reply: lines.join('\n'), refs: top };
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
        refs: matched.slice(0, 6)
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
  return { reply: summary.join('\n'), refs: top };
}

/**
 * 基于多群待办库的自然语言流式日程助手。
 */
export async function runAssistantStream({
  message,
  items = [],
  groups = [],
  history = [],
  customAI = null,
  config = {},
  onEvent = () => {},
  fetchImpl = globalThis.fetch,
  signal = null,
  timeoutMs = 30000,
  allowLoopback = true,
  now = new Date()
} = {}) {
  const userMsg = String(message || '').trim();
  if (!userMsg) {
    throw new Error('提问内容不能为空');
  }

  const ctx = buildContextSummary(items, groups, now);
  const resolved = resolveLLMProvider(customAI, config, { allowLoopback });
  const provider = resolved.ok ? resolved.provider : null;
  let fallbackReason = resolved.error || '';

  if (provider && typeof fetchImpl === 'function') {
    const timedAbort = createTimedAbort(signal, timeoutMs, '日程助手请求超时');
    try {
      const systemPrompt = [
        '你是「话里有事」的校园日程助手。你只能基于下面提供的真实待办清单回答用户，严禁编造清单里不存在的任务或截止日期。',
        `今天日期：${ctx.today}。`,
        '回答要求：',
        '1. 结论先行，简洁实用，给出明确的优先级或错峰建议。',
        '2. 提到具体待办时，请顺手带上它的编号（例如 #1、#2），方便前端高亮定位。',
        '3. 如果清单里没有相关事项，请直接说明，不要猜测。',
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
        throw new Error(formatUpstreamHttpError(resp.status));
      }

      let fullReply = '';
      await consumeOpenAIChatStream(resp, {
        onContent: (delta) => {
          fullReply += delta;
          onEvent('delta', { delta });
        }
      });

      if (fullReply.trim()) {
        const refs = pickReferencedItems(fullReply, ctx.indexed, userMsg);
        onEvent('refs', { refs });
        const result = { reply: fullReply, refs, usedModel: provider.model, fallback: false };
        onEvent('done', result);
        return result;
      }
      fallbackReason = '上游模型返回内容为空，已切换本地日程顾问';
    } catch (err) {
      if (timedAbort.isClientAborted()) {
        return { reply: '', refs: [], usedModel: provider.model, fallback: false, aborted: true };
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
  const local = buildLocalFallbackReply(userMsg, ctx);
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

  const parts = local.reply.split('\n');
  for (let i = 0; i < parts.length; i++) {
    const piece = parts[i] + (i < parts.length - 1 ? '\n' : '');
    onEvent('delta', { delta: piece });
  }
  onEvent('refs', { refs });
  const result = {
    reply: local.reply,
    refs,
    usedModel: 'local-rules',
    fallback: true,
    fallbackReason
  };
  onEvent('done', result);
  return result;
}
