import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStorage } from '../server/storage.js';
import { handleMcpRequest, MCP_TOOLS } from '../server/mcp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_SCRIPT = path.resolve(__dirname, '..', 'server', 'mcp.js');

async function withTempStorage(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-mcp-test-'));
  const dataFile = path.join(dir, 'store.json');
  const storage = createStorage(dataFile);
  try {
    await fn({ storage, dataFile, dir });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('MCP 协议握手：initialize、ping、notifications/initialized 与 tools/list', async () => {
  await withTempStorage(async ({ storage }) => {
    const initResp = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { storage }
    );
    assert.equal(initResp.jsonrpc, '2.0');
    assert.equal(initResp.id, 1);
    assert.equal(initResp.result.serverInfo.name, 'group-chat-todo-mcp');
    assert.ok(initResp.result.capabilities.tools);

    const notifResp = await handleMcpRequest(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { storage }
    );
    assert.equal(notifResp, null);

    const pingResp = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { storage }
    );
    assert.deepEqual(pingResp.result, {});

    const listResp = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { storage }
    );
    const names = listResp.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['list_todos', 'extract_from_text', 'update_todo', 'generate_digest']);
    assert.equal(MCP_TOOLS.length, 4);
  });
});

test('MCP 四个工具端到端闭环：extract_from_text -> list_todos -> update_todo -> generate_digest', async () => {
  await withTempStorage(async ({ storage }) => {
    // 1. extract_from_text
    const extResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'extract_from_text',
          arguments: {
            text: '班长 09:15 明天下午5点前交高数作业，别忘\n文体委员 09:20 周五之前报名运动会，@全体成员'
          }
        }
      },
      { storage }
    );
    const extData = extResp.result.structuredContent;
    assert.equal(extData.addedCount, 2);
    assert.equal(extData.items.length, 2);

    const firstId = extData.items[0].id;

    // 2. list_todos
    const listResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'list_todos',
          arguments: { status: 'open' }
        }
      },
      { storage }
    );
    assert.equal(listResp.result.structuredContent.total, 2);

    // 3. update_todo（标记完成 + 手动排期）
    const updResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'update_todo',
          arguments: { id: firstId, done: true, dueDate: '2026-12-10' }
        }
      },
      { storage }
    );
    assert.equal(updResp.result.structuredContent.ok, true);
    assert.equal(updResp.result.structuredContent.item.done, true);
    assert.equal(updResp.result.structuredContent.item.dueDate, '2026-12-10');

    // 验证 status=done 筛选
    const doneResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'list_todos',
          arguments: { status: 'done', fromDate: '2026-12-09', toDate: '2026-12-12' }
        }
      },
      { storage }
    );
    assert.equal(doneResp.result.structuredContent.total, 1);

    // 4. generate_digest（默认内置兜底）
    const digResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'generate_digest',
          arguments: { scope: 'week' }
        }
      },
      { storage }
    );
    assert.match(digResp.result.structuredContent.markdown, /话里有事 · 行动简报/);
    assert.equal(digResp.result.structuredContent.stats.total, 1);

    // 5. generate_digest 支持外部注入 M4 digestFn
    let injectedCalled = false;
    const customDigResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'generate_digest',
          arguments: { scope: 'all' }
        }
      },
      {
        storage,
        digestFn: () => {
          injectedCalled = true;
          return { markdown: '# 注入的 M4 简报', stats: { total: 1, urgent: 0, today: 0, week: 1, confirm: 0, conflicts: 0 } };
        }
      }
    );
    assert.equal(injectedCalled, true);
    assert.equal(customDigResp.result.structuredContent.markdown, '# 注入的 M4 简报');
  });
});

test('MCP JSON-RPC 2.0 错误码规范：未知方法与非法参数', async () => {
  await withTempStorage(async ({ storage }) => {
    const unknownMethod = await handleMcpRequest(
      { jsonrpc: '2.0', id: 20, method: 'unknown/method' },
      { storage }
    );
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await handleMcpRequest(
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
      { storage }
    );
    assert.equal(unknownTool.error.code, -32602);

    const badDate = await handleMcpRequest(
      { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'update_todo', arguments: { id: 'x', dueDate: 'not-a-date' } } },
      { storage }
    );
    assert.equal(badDate.error.code, -32602);
  });
});

test('node server/mcp.js 作为独立 stdio 进程可正常响应 JSON-RPC 2.0 消息', async () => {
  await withTempStorage(async ({ dataFile }) => {
    const child = spawn(process.execPath, [MCP_SCRIPT], {
      env: { ...process.env, MCP_DATA_FILE: dataFile },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const lines = [];
    let buf = '';
    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('stdio MCP 响应超时'));
      }, 5000);

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const p of parts) {
          if (p.trim()) lines.push(JSON.parse(p));
        }
        if (lines.length >= 2) {
          clearTimeout(timer);
          child.stdin.end();
          resolve();
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');

    await donePromise;

    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, 1);
    assert.equal(lines[0].result.serverInfo.name, 'group-chat-todo-mcp');
    assert.equal(lines[1].id, 2);
    assert.equal(lines[1].result.tools.length, 4);
  });
});

test('P3-1 终审回归：MCP extract_from_text 零提取与非零提取分支返回一致字段 Schema', async () => {
  await withTempStorage(async ({ storage }) => {
    const emptyResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'extract_from_text', arguments: { text: '小明 10:00 哈哈收到' } }
    }, { storage });
    const emptyData = JSON.parse(emptyResp.result.content[0].text);

    const filledResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'extract_from_text', arguments: { text: '班长 10:00 明天下午5点前交实验报告' } }
    }, { storage });
    const filledData = JSON.parse(filledResp.result.content[0].text);

    const expectedKeys = ['addedCount', 'dedupedCount', 'droppedHallucinations', 'extractedCount', 'fallback', 'groupId', 'items', 'usedModel'];
    assert.deepEqual(Object.keys(emptyData).sort(), expectedKeys);
    assert.deepEqual(Object.keys(filledData).sort(), expectedKeys);
    assert.equal(emptyData.extractedCount, 0);
    assert.equal(filledData.extractedCount, 1);
    assert.equal(filledData.addedCount, 1);
  });
});
