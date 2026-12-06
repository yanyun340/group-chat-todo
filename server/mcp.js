// 轻量 JSON-RPC 2.0 MCP Server（stdio 与 HTTP POST /api/mcp 共用，零外部依赖）
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createStorage } from './storage.js';
import { extractAll, normalize } from '../src/rules/extractor.js';
import { ensureDueDates, todayKey, addDays, dayKey } from '../src/rules/dates.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'list_todos',
    description: '查询「话里有事」中的多群待办列表，支持按群组、完成状态和截止日期区间筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: '群聊空间 ID（不传或传 all 表示全部群）' },
        status: {
          type: 'string',
          enum: ['all', 'open', 'done', 'todo', 'confirm'],
          description: '状态筛选：all 全部 / open 未完成 / done 已完成 / todo 确定待办 / confirm 待确认'
        },
        fromDate: { type: 'string', description: '起始截止日期（YYYY-MM-DD）' },
        toDate: { type: 'string', description: '结束截止日期（YYYY-MM-DD）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'extract_from_text',
    description: '从群聊文本中提取待办事项并去重写入指定群空间。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '原始群聊文字记录' },
        groupId: { type: 'string', description: '目标群聊空间 ID，默认 default' }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'update_todo',
    description: '更新单条待办的完成状态或排期日期（YYYY-MM-DD，传 null 清空排期）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办条目 ID' },
        done: { type: 'boolean', description: '是否已完成' },
        dueDate: {
          type: ['string', 'null'],
          description: '手动排期日期 YYYY-MM-DD，传 null 或空字符串清空'
        }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'generate_digest',
    description: '生成适合复制到微信文件传输助手的 Markdown 行动简报（含紧急/本周/待确认/扎堆冲突）。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['today', 'week', 'all'],
          description: '简报范围：today 今日 / week 本周 / all 全部，默认 week'
        },
        groupId: { type: 'string', description: '群聊空间 ID（默认 all）' }
      },
      additionalProperties: false
    }
  }
];

function rpcOk(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcErr(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function defaultExtractFn(text) {
  const res = extractAll(text);
  return {
    items: res.items,
    dupes: res.deduped || 0,
    dropped: 0,
    usedModel: 'local-rule',
    fallback: true
  };
}

function defaultDigestFn(items, { scope = 'week', groupId = 'all', groups = [], now = new Date() } = {}) {
  const today = todayKey();
  const weekEnd = dayKey(addDays(now, 7));
  const groupMap = new Map(groups.map((g) => [g.id, g.name]));
  const open = (items || []).filter((it) => !it.done && (groupId === 'all' || (it.groupId || 'default') === groupId));

  const urgent = [];
  const todayList = [];
  const weekList = [];
  const confirmList = [];
  const dayCounts = new Map();

  for (const it of open) {
    if (it.dueDate) {
      dayCounts.set(it.dueDate, (dayCounts.get(it.dueDate) || 0) + 1);
    }
    if (it.state === 'confirm') {
      confirmList.push(it);
      continue;
    }
    if (it.dueDate && it.dueDate < today) {
      urgent.push(it);
    } else if (it.dueDate === today) {
      todayList.push(it);
    } else if (!it.dueDate || it.dueDate <= weekEnd || scope === 'all') {
      weekList.push(it);
    }
  }

  const conflicts = Array.from(dayCounts.entries())
    .filter(([, count]) => count >= 3)
    .map(([date, count]) => ({ date, count }));

  const fmtLine = (it) => {
    const gName = groupMap.get(it.groupId || 'default');
    const due = it.dueDate || it.deadline || '未排期';
    return `- [ ] ${it.text}（${due}${gName ? ' · ' + gName : ''}）`;
  };

  const lines = [`# 话里有事 · 行动简报（${today}）`, ''];
  if (urgent.length) {
    lines.push(`## 已过期紧急（${urgent.length}）`, ...urgent.map(fmtLine), '');
  }
  if (todayList.length) {
    lines.push(`## 今日待办（${todayList.length}）`, ...todayList.map(fmtLine), '');
  }
  if (scope !== 'today' && weekList.length) {
    lines.push(`## 近期/本周待办（${weekList.length}）`, ...weekList.map(fmtLine), '');
  }
  if (confirmList.length) {
    lines.push(`## 待确认事项（${confirmList.length}）`, ...confirmList.map(fmtLine), '');
  }
  if (conflicts.length) {
    lines.push(
      '## 同日扎堆提醒',
      ...conflicts.map((c) => `- ${c.date} 共有 ${c.count} 项待办扎堆，建议提前错峰安排`),
      ''
    );
  }
  if (!urgent.length && !todayList.length && !weekList.length && !confirmList.length) {
    lines.push('当前没有未完成待办。');
  }

  return {
    markdown: lines.join('\n').trim(),
    stats: {
      total: open.length,
      urgent: urgent.length,
      today: todayList.length,
      week: weekList.length,
      confirm: confirmList.length,
      conflicts: conflicts.length
    }
  };
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    structuredContent: typeof payload === 'string' ? { message: payload } : payload,
    ...(isError ? { isError: true } : {})
  };
}

async function execTool(name, args = {}, deps = {}) {
  const storage = deps.storage;
  const extractFn = typeof deps.extractFn === 'function' ? deps.extractFn : defaultExtractFn;
  const digestFn = typeof deps.digestFn === 'function' ? deps.digestFn : defaultDigestFn;

  if (name === 'list_todos') {
    const store = await storage.read();
    const groupId = args.groupId && args.groupId !== 'all' ? String(args.groupId) : 'all';
    const status = String(args.status || 'all');
    const fromDate = args.fromDate ? String(args.fromDate).trim() : '';
    const toDate = args.toDate ? String(args.toDate).trim() : '';

    const items = store.items.filter((it) => {
      if (groupId !== 'all' && (it.groupId || 'default') !== groupId) return false;
      if (status === 'open' && it.done) return false;
      if (status === 'done' && !it.done) return false;
      if (status === 'todo' && (it.done || it.state !== 'todo')) return false;
      if (status === 'confirm' && (it.done || it.state !== 'confirm')) return false;
      if (fromDate && (!it.dueDate || it.dueDate < fromDate)) return false;
      if (toDate && (!it.dueDate || it.dueDate > toDate)) return false;
      return true;
    });

    return toolResult({
      total: items.length,
      activeGroupId: store.activeGroupId,
      groups: store.groups.map((g) => ({ id: g.id, name: g.name, tag: g.tag })),
      items
    });
  }

  if (name === 'extract_from_text') {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text) {
      return { invalidParams: 'text 参数必须为非空字符串' };
    }
    const store = await storage.read();
    const requestedGroup = args.groupId ? String(args.groupId).trim() : '';
    const targetGroupId = store.groups.some((g) => g.id === requestedGroup)
      ? requestedGroup
      : store.groups[0].id;

    const extracted = await extractFn(text, { groupId: targetGroupId });
    const now = Date.now();
    const incoming = ensureDueDates(
      (extracted?.items || []).map((it) => ({
        ...it,
        groupId: targetGroupId,
        importedAt: it.importedAt || now,
        origin: it.origin || 'rule'
      })),
      now
    );

    const existingKeys = new Set(
      store.items
        .filter((it) => (it.groupId || 'default') === targetGroupId)
        .map((it) => normalize(it.text))
    );

    const added = [];
    let mergedDupes = Number(extracted?.dupes) || 0;
    for (const it of incoming) {
      const key = normalize(it.text);
      if (existingKeys.has(key)) {
        mergedDupes++;
        continue;
      }
      existingKeys.add(key);
      added.push(it);
    }

    if (added.length) {
      store.items = [...added, ...store.items];
      store.importedAt = now;
      await storage.write(store);
    }

    return toolResult({
      groupId: targetGroupId,
      addedCount: added.length,
      dedupedCount: mergedDupes,
      droppedHallucinations: Number(extracted?.dropped) || 0,
      usedModel: extracted?.usedModel || 'local-rule',
      items: added
    });
  }

  if (name === 'update_todo') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { invalidParams: 'id 参数必须为非空字符串' };
    }
    if (args.dueDate !== undefined && args.dueDate !== null && args.dueDate !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(args.dueDate))) {
        return { invalidParams: 'dueDate 格式必须为 YYYY-MM-DD 或 null' };
      }
    }

    const store = await storage.read();
    const target = store.items.find((it) => it.id === id);
    if (!target) {
      return toolResult({ ok: false, error: `未找到 ID 为 ${id} 的待办条目` }, true);
    }

    if (typeof args.done === 'boolean') {
      target.done = args.done;
    }
    if (args.dueDate !== undefined) {
      if (args.dueDate === null || args.dueDate === '') {
        target.dueDate = null;
        target.manualDue = false;
      } else {
        target.dueDate = String(args.dueDate);
        target.manualDue = true;
      }
    }

    await storage.write(store);
    return toolResult({ ok: true, item: target });
  }

  if (name === 'generate_digest') {
    const scope = ['today', 'week', 'all'].includes(args.scope) ? args.scope : 'week';
    const groupId = args.groupId ? String(args.groupId) : 'all';
    const store = await storage.read();
    const res = await digestFn(store.items, {
      scope,
      groupId,
      groups: store.groups,
      now: new Date()
    });
    return toolResult({
      scope,
      groupId,
      markdown: res.markdown,
      stats: res.stats
    });
  }

  return { unknownTool: name };
}

/**
 * 处理单条 JSON-RPC 2.0 MCP 请求（stdio 与 HTTP POST /api/mcp 共用）。
 * 契约: export async function handleMcpRequest(rpcPayload, { storage, extractFn, digestFn })
 * 返回: JSON-RPC 2.0 response object（通知消息返回 null）
 */
export async function handleMcpRequest(rpcPayload, { storage, extractFn, digestFn } = {}) {
  if (!rpcPayload || typeof rpcPayload !== 'object' || Array.isArray(rpcPayload)) {
    return rpcErr(null, -32600, 'Invalid Request');
  }

  const { jsonrpc, id, method, params } = rpcPayload;
  if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
    return rpcErr(id ?? null, -32600, 'Invalid Request: 缺少 jsonrpc 2.0 或 method');
  }

  // JSON-RPC 通知（无 id）无需返回响应
  const isNotification = id === undefined;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'initialize') {
    return rpcOk(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false }
      },
      serverInfo: {
        name: 'group-chat-todo-mcp',
        version: '2.0.0'
      }
    });
  }

  if (method === 'ping') {
    return rpcOk(id, {});
  }

  if (method === 'tools/list') {
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = params && typeof params.name === 'string' ? params.name : '';
    const toolArgs = params && typeof params.arguments === 'object' && params.arguments !== null
      ? params.arguments
      : {};
    if (!toolName) {
      return rpcErr(id, -32602, 'Invalid params: 缺少 tools/call 的 name 参数');
    }
    if (!storage) {
      return rpcErr(id, -32603, 'Internal error: storage 未初始化');
    }
    try {
      const outcome = await execTool(toolName, toolArgs, { storage, extractFn, digestFn });
      if (outcome && outcome.unknownTool) {
        return rpcErr(id, -32602, `未知工具: ${outcome.unknownTool}`);
      }
      if (outcome && outcome.invalidParams) {
        return rpcErr(id, -32602, `Invalid params: ${outcome.invalidParams}`);
      }
      return isNotification ? null : rpcOk(id, outcome);
    } catch (err) {
      return rpcErr(id, -32603, err?.message || '工具执行失败');
    }
  }

  if (isNotification) return null;
  return rpcErr(id, -32601, `Method not found: ${method}`);
}

/**
 * 作为独立 stdio MCP Server 运行：node server/mcp.js
 */
export function startStdioMcpServer(options = {}) {
  const dataFile = options.dataFile
    || process.env.MCP_DATA_FILE
    || path.join(DEFAULT_ROOT, 'data', 'store.json');
  const storage = options.storage || createStorage(dataFile);
  const deps = {
    storage,
    extractFn: options.extractFn,
    digestFn: options.digestFn
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  rl.on('line', async (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let payload;
    try {
      payload = JSON.parse(line);
    } catch {
      const errResp = rpcErr(null, -32700, 'Parse error');
      process.stdout.write(JSON.stringify(errResp) + '\n');
      return;
    }
    const resp = await handleMcpRequest(payload, deps);
    if (resp !== null) {
      process.stdout.write(JSON.stringify(resp) + '\n');
    }
  });

  return rl;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  startStdioMcpServer();
}
