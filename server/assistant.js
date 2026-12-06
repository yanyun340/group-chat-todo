// 自然语言流式日程助手（支持 OpenAI 兼容 SSE 流 + 无 Key 本地规则兜底，零外部依赖）
import { todayKey, addDays, dayKey } from '../src/rules/dates.js';

function resolveEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/chat\/completions$/.test(clean)) return clean;
  return clean + '/chat/completions';
}

function buildContextSummary(items, groups, now = new Date()) {
  const today = todayKey();
  const weekEnd = dayKey(addDays(now, 7));
  const groupMap = new Map((groups || []).map((g) => [g.id, g.name]));
  const indexed = (items || []).slice(0, 80).map((it, idx) => ({
    refTag: `#${idx + 1}`,
    id: it.id,
    text: it.text,
    dueDate: it.dueDate || null,
    deadline: it.deadline || null,
    state: it.state || 'todo',
    done: Boolean(it.done),
    groupName: groupMap.get(it.groupId || 'default') || '默认群聊',
    source: it.source || ''
  }));

  const open = indexed.filter((x) => !x.done);
  const lines = open.map((x) => {
    const due = x.dueDate || x.deadline || '未排期';
    const tag = x.state === 'confirm' ? '待确认' : (x.dueDate && x.dueDate < today ? '已过期' : '待办');
    return `${x.refTag} [${tag}] ${x.text} | 截止:${due} | 群:${x.groupName}`;
  });

  return {
    today,
    weekEnd,
    indexed,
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

  // 场景 1：冲突 / 扎堆查询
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

  // 场景 2：待确认事项
  if (/待确认|不确定|拿不准|confirm/.test(q)) {
    if (!confirms.length) {
      return { reply: '当前没有「待确认」状态的模糊事项，所有未完成待办都已明确。', refs: [] };
    }
    return {
      reply: [`当前共有 ${confirms.length} 项待确认事项，建议核实后在详情面板一键转正或删除：`, ...confirms.map(fmt)].join('\n'),
      refs: confirms.slice(0, 6)
    };
  }

  // 场景 3：逾期 / 今日 / 紧急 / 优先级
  if (/今天|今日|紧急|优先|先做|逾期|过期/.test(q)) {
    const priority = [...overdue, ...dueToday, ...dueWeek.filter((x) => x.state === 'todo')];
    const top = (priority.length ? priority : open).slice(0, 5);
    const lines = [`基于当前 ${open.length} 项未完成待办（今天是 ${today}），建议按以下顺序优先处理：`];
    if (overdue.length) lines.push(`⚠️ 有 ${overdue.length} 项已过期，请最先收尾。`);
    if (dueToday.length) lines.push(`📌 今天有 ${dueToday.length} 项截止。`);
    lines.push(...top.map(fmt));
    return { reply: lines.join('\n'), refs: top };
  }

  // 场景 4：关键词检索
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

  // 默认总览建议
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
 * 契约: export async function runAssistantStream({ message, items, groups, history = [], customAI = null, config, onEvent = () => {} })
 * 返回: { reply, refs, usedModel, fallback }
 */
export async function runAssistantStream({
  message,
  items = [],
  groups = [],
  history = [],
  customAI = null,
  config = {},
  onEvent = () => {},
  fetchImpl = globalThis.fetch
} = {}) {
  const userMsg = String(message || '').trim();
  if (!userMsg) {
    throw new Error('提问内容不能为空');
  }

  const ctx = buildContextSummary(items, groups);

  const apiKey = String(customAI?.key || config?.deepseekApiKey || '').trim();
  const provider = String(customAI?.provider || 'deepseek').trim();
  const baseUrl = String(customAI?.baseUrl || config?.aiBaseUrl || 'https://api.deepseek.com/v1').trim();
  const model = String(customAI?.model || config?.aiModel || 'deepseek-flash').trim();
  const endpoint = resolveEndpoint(baseUrl);
  const canCallAI = Boolean(endpoint && model && (apiKey || provider === 'ollama') && typeof fetchImpl === 'function');

  if (canCallAI) {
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
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      let resp;
      try {
        resp = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          signal: ctrl.signal,
          body: JSON.stringify({
            model,
            stream: true,
            temperature: 0.3,
            messages: [
              { role: 'system', content: systemPrompt },
              ...trimmedHistory,
              { role: 'user', content: userMsg.slice(0, 1000) }
            ]
          })
        });
      } finally {
        clearTimeout(timer);
      }

      if (!resp.ok) {
        throw new Error(`上游模型返回 HTTP ${resp.status}`);
      }

      let fullReply = '';
      const contentType = String(resp.headers?.get?.('content-type') || '');

      if (contentType.includes('text/event-stream') && resp.body) {
        const decoder = new TextDecoder();
        let buf = '';
        for await (const chunk of resp.body) {
          buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const parsed = JSON.parse(payload);
              const delta = parsed?.choices?.[0]?.delta?.content || '';
              if (delta) {
                fullReply += delta;
                onEvent('delta', { delta });
              }
            } catch {
              // 忽略非 JSON SSE 注释帧
            }
          }
        }
      } else {
        const json = await resp.json();
        const text = json?.choices?.[0]?.message?.content || '';
        if (text) {
          fullReply = text;
          onEvent('delta', { delta: text });
        }
      }

      if (fullReply.trim()) {
        const refs = pickReferencedItems(fullReply, ctx.indexed, userMsg);
        onEvent('refs', { refs });
        const result = { reply: fullReply, refs, usedModel: model, fallback: false };
        onEvent('done', result);
        return result;
      }
    } catch {
      // 上游失败或超时，平滑降级至本地规则日程顾问
    }
  }

  // 本地规则兜底路径（按段落模拟流式推送，保持前端 SSE 消费体验一致）
  const local = buildLocalFallbackReply(userMsg, ctx);
  const refs = local.refs.map((x) => ({
    id: x.id,
    refTag: x.refTag,
    text: x.text,
    dueDate: x.dueDate,
    deadline: x.deadline,
    state: x.state,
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
    usedModel: 'local-rule',
    fallback: true
  };
  onEvent('done', result);
  return result;
}
