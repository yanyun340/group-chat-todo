// 轻量 JSON-RPC 2.0 MCP Server（stdio 与 HTTP POST /api/mcp 共用，零外部依赖）
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, getConfig } from './env.js';
import { createStorage } from './storage.js';
import { generateDigest } from './digest.js';
import { runExtractPipeline } from './agent.js';
import { extractAll, normalize } from '../src/rules/extractor.js';
import { findDuplicateTodo } from '../src/rules/changes.js';
import {
  applyDueDateChange,
  applyReschedule,
  applyToggleDone,
  ensureCreatedHistory
} from '../src/rules/lifecycle.js';
import { ensureDueDates, isValidDateKey } from '../src/rules/dates.js';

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
    usedModel: 'local-rules',
    fallback: true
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
  // 统一默认复用 M4 server/digest.js，消除 stdio 与 HTTP MCP 简报行为分裂
  const digestFn = typeof deps.digestFn === 'function' ? deps.digestFn : generateDigest;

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
    const maxTextChars = Number.isInteger(deps.maxTextChars) && deps.maxTextChars > 0 ? deps.maxTextChars : 6000;
    if (text.length > maxTextChars) {
      return { invalidParams: `text 超过长度上限（最多 ${maxTextChars} 字）` };
    }
    const requestedGroup = args.groupId ? String(args.groupId).trim() : '';
    const initialStore = await storage.read();
    const previewGroupId = initialStore.groups.some((g) => g.id === requestedGroup)
      ? requestedGroup
      : initialStore.groups[0].id;

    // 先完成可能耗时的提取调用，再进入串行事务写盘，避免阻塞并发写队列
    const extracted = await extractFn(text, { groupId: previewGroupId });
    const now = Date.now();

    let targetGroupId = previewGroupId;
    let added = [];
    let mergedDupes = Number(extracted?.dupes) || 0;

    // 零提取条目时不进入写盘事务，避免在公网新工作区下产生空写或触发无意义文件淘汰
    if (!Array.isArray(extracted?.items) || !extracted.items.length) {
      return toolResult({
        groupId: targetGroupId,
        extractedCount: 0,
        addedCount: 0,
        dedupedCount: mergedDupes,
        droppedHallucinations: Number(extracted?.dropped) || 0,
        usedModel: extracted?.usedModel || 'local-rules',
        fallback: Boolean(extracted?.fallback),
        items: []
      });
    }

    const applyUpdate = async (store) => {
      const targetGroup = store.groups.find((g) => g.id === requestedGroup) || store.groups[0];
      targetGroupId = targetGroup ? targetGroup.id : 'default';

      const incoming = ensureDueDates(
        (extracted?.items || []).map((it) => ({
          ...it,
          groupId: targetGroupId,
          importedAt: it.importedAt || now,
          updatedAt: now,
          origin: 'mcp'
        })),
        now
      );

      const pool = store.items.slice();
      added = [];
      mergedDupes = Number(extracted?.dupes) || 0;
      for (const it of incoming) {
        if (findDuplicateTodo(pool, it, { groupId: targetGroupId })) {
          mergedDupes++;
          continue;
        }
        ensureCreatedHistory(it, { now });
        pool.push(it);
        added.push(it);
      }

      if (!added.length) return null;

      store.items = [...added, ...store.items];
      store.importedAt = now;
      if (targetGroup) {
        const existingRaw = (targetGroup.rawChat || '').trim();
        targetGroup.rawChat = existingRaw ? `${existingRaw}\n${text}` : text;
        targetGroup.updatedAt = now;
      }
      return store;
    };

    if (typeof storage.update === 'function') {
      await storage.update(applyUpdate);
    } else {
      const next = await applyUpdate(await storage.read());
      if (next) await storage.write(next);
    }

    return toolResult({
      groupId: targetGroupId,
      extractedCount: Array.isArray(extracted?.items) ? extracted.items.length : 0,
      addedCount: added.length,
      dedupedCount: mergedDupes,
      droppedHallucinations: Number(extracted?.dropped) || 0,
      usedModel: extracted?.usedModel || 'local-rules',
      fallback: Boolean(extracted?.fallback),
      items: added
    });
  }

  if (name === 'update_todo') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { invalidParams: 'id 参数必须为非空字符串' };
    }
    if (args.dueDate !== undefined && args.dueDate !== null && args.dueDate !== '') {
      if (!isValidDateKey(String(args.dueDate))) {
        return { invalidParams: 'dueDate 必须为合法日历日期 YYYY-MM-DD 或 null' };
      }
    }

    let updatedTarget = null;
    let blockedReason = '';
    const applyUpdate = (store) => {
      const target = store.items.find((it) => it.id === id);
      if (!target) return null;
      const now = Date.now();
      let mutated = false;
      if (typeof args.done === 'boolean') {
        const res = applyToggleDone(target, args.done, {
          source: 'system',
          detail: args.done ? '通过 MCP 标记完成' : (target.cancelled ? '通过 MCP 从取消态恢复为待办' : '通过 MCP 重新打开待办'),
          now
        });
        if (res.blocked === 'cancelled') {
          blockedReason = 'cancelled';
          return null;
        }
        if (res.changed) mutated = true;
      }
      if (args.dueDate !== undefined) {
        if (args.dueDate === null || args.dueDate === '') {
          const res = applyDueDateChange(target, null, {
            source: 'system',
            detail: '通过 MCP 清除日历排期',
            now
          });
          if (res.changed) mutated = true;
        } else {
          const cleanDue = String(args.dueDate).trim();
          const res = target.cancelled
            ? applyReschedule(target, { dueDate: cleanDue, source: 'system', detail: `通过 MCP 改期并恢复至 ${cleanDue}`, now })
            : applyDueDateChange(target, cleanDue, { source: 'system', detail: `通过 MCP 调整排期至 ${cleanDue}`, now });
          if (res.changed) mutated = true;
        }
      }
      if (!mutated) {
        target.updatedAt = now;
      }
      updatedTarget = target;
      return store;
    };

    let savedStore = null;
    if (typeof storage.update === 'function') {
      savedStore = await storage.update(applyUpdate);
    } else {
      const next = applyUpdate(await storage.read());
      if (next) {
        savedStore = await storage.write(next);
      }
    }

    if (blockedReason === 'cancelled') {
      return toolResult({ ok: false, error: '该条目已由群聊取消，请先传 done: false 恢复后再标记完成' }, true);
    }
    if (!updatedTarget) {
      return toolResult({ ok: false, error: `未找到 ID 为 ${id} 的待办条目` }, true);
    }
    const persistedItem = savedStore?.items?.find((it) => it.id === id) || updatedTarget;
    return toolResult({ ok: true, item: { ...persistedItem } });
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
 */
export async function handleMcpRequest(rpcPayload, { storage, extractFn, digestFn, maxTextChars } = {}) {
  if (!rpcPayload || typeof rpcPayload !== 'object' || Array.isArray(rpcPayload)) {
    return rpcErr(null, -32600, 'Invalid Request');
  }

  const { jsonrpc, id, method, params } = rpcPayload;
  if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
    return rpcErr(id ?? null, -32600, 'Invalid Request: 缺少 jsonrpc 2.0 或 method');
  }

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
      const outcome = await execTool(toolName, toolArgs, { storage, extractFn, digestFn, maxTextChars });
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
 * 自动加载 .env 并与 HTTP /api/mcp 共享相同的提取管线与 M4 行动简报引擎。
 */
export function startStdioMcpServer(options = {}) {
  loadDotEnv(path.join(DEFAULT_ROOT, '.env'));
  const config = getConfig(options.config);
  const dataFile = options.dataFile
    || process.env.MCP_DATA_FILE
    || path.join(DEFAULT_ROOT, 'data', 'store.json');
  const storage = options.storage || createStorage(dataFile);
  const extractFn = options.extractFn || (async (text, opts = {}) => {
    if (config.deepseekApiKey) {
      return runExtractPipeline({
        text,
        groupId: opts.groupId || 'default',
        config
      });
    }
    return defaultExtractFn(text);
  });
  const deps = {
    storage,
    extractFn,
    digestFn: options.digestFn || generateDigest,
    maxTextChars: config.maxTextChars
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
