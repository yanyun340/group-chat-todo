import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createAppServer } from '../server/index.js';
import { createRateLimiter } from '../server/ratelimit.js';

test('限流器按单 IP 与全局上限硬熔断', () => {
  const limiter = createRateLimiter({ dailyIpLimit: 2, dailyGlobalLimit: 3 });
  assert.equal(limiter.consume('1.1.1.1').allowed, true);
  assert.equal(limiter.consume('1.1.1.1').allowed, true);
  const blockedIp = limiter.consume('1.1.1.1');
  assert.equal(blockedIp.allowed, false);
  assert.equal(blockedIp.status, 429);

  assert.equal(limiter.consume('2.2.2.2').allowed, true);
  const blockedGlobal = limiter.consume('3.3.3.3');
  assert.equal(blockedGlobal.allowed, false);
  assert.equal(blockedGlobal.status, 429);
});

test('Node.js 轻量后端 API：/api/health、/api/workspaces 持久化与静态安全隔离', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-test-'));
  const dataFile = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({
    dataFile,
    config: { deepseekApiKey: '', aiModel: 'deepseek-flash', dailyIpLimit: 8, dailyGlobalLimit: 100 }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. /api/health
    const hRes = await fetch(`${base}/api/health`);
    assert.equal(hRes.status, 200);
    const health = await hRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.defaultModel, 'deepseek-flash');
    assert.equal(health.quota.ipLimit, 8);

    // 2. GET /api/workspaces 默认空库
    const g1 = await (await fetch(`${base}/api/workspaces`)).json();
    assert.equal(g1.groups.length, 1);
    assert.equal(g1.groups[0].id, 'default');

    // 3. PUT /api/workspaces 写入多群并重启读取验证
    const payload = {
      activeGroupId: 'club',
      groups: [
        { id: 'default', name: '默认群聊', tag: '班级群', rawChat: '班长 09:15 交作业' },
        { id: 'club', name: '社团干事群', tag: '社团群', rawChat: '社长 20:00 周五前报活动预算' }
      ],
      items: [
        { id: 'it1', text: '周五前报活动预算', groupId: 'club', state: 'todo', done: false }
      ],
      importedAt: Date.now()
    };
    const putRes = await fetch(`${base}/api/workspaces`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(putRes.status, 200);

    const g2 = await (await fetch(`${base}/api/workspaces`)).json();
    assert.equal(g2.groups.length, 2);
    assert.equal(g2.activeGroupId, 'club');
    assert.equal(g2.items.length, 1);
    assert.equal(g2.items[0].groupId, 'club');

    // 4. 静态资源正常返回且 MIME 正确
    const jsRes = await fetch(`${base}/src/main.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /application\/javascript/);

    // 5. 敏感文件/目录必须拦截（403）
    for (const forbidden of ['/.env', '/server/index.js', '/package.json', '/data/store.json']) {
      const r = await fetch(`${base}${forbidden}`);
      assert.equal(r.status, 403, `敏感路径未被拦截: ${forbidden}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
