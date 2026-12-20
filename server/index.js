// 话里有事 v2 轻量全栈 Node.js 后端入口（零外部依赖：装配、工作区解析、路由分发与静态文件托管）
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, getConfig } from './env.js';
import { createStorage, createDefaultStore } from './storage.js';
import { createRateLimiter } from './ratelimit.js';
import { isLoopbackIp } from './llm.js';
import { sendSSE } from './agent.js';
import {
  MIME_TYPES,
  ALLOWED_TRUST_PROXY_HEADERS,
  sendJSON,
  getClientIp,
  verifyIngestAuth,
  resolveStaticPath
} from './http-utils.js';
import { handleWorkspaceRoutes } from './routes/workspace.js';
import { handleExtractRoutes } from './routes/extract.js';
import { handleToolRoutes } from './routes/tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

export function createAppServer(options = {}) {
  const rootDir = path.resolve(options.rootDir || DEFAULT_ROOT);
  const config = getConfig(options.config);
  const dataFile = options.dataFile || path.join(rootDir, 'data', 'store.json');
  const storage = createStorage(dataFile);
  const workspaceDir = path.join(path.dirname(dataFile), 'workspaces');
  const workspaceStorages = new Map();
  const pendingWorkspaceLoads = new Map();
  const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
  const MAX_WORKSPACE_FILES = Number.isInteger(options.maxWorkspaces) && options.maxWorkspaces > 0
    ? options.maxWorkspaces
    : 200;
  let pruneQueue = Promise.resolve();
  const aiTestWindowHits = new Map();
  function checkAiTestRateLimit(ip) {
    const now = Date.now();
    const cutoff = now - 60_000;
    const list = (aiTestWindowHits.get(ip) || []).filter((ts) => ts > cutoff);
    if (list.length >= 12) {
      aiTestWindowHits.set(ip, list);
      return false;
    }
    list.push(now);
    aiTestWindowHits.set(ip, list);
    if (aiTestWindowHits.size > 500) {
      for (const [k, v] of aiTestWindowHits.entries()) {
        if (!v.some((ts) => ts > cutoff)) aiTestWindowHits.delete(k);
      }
    }
    return true;
  }

  function pruneWorkspaceFilesIfNeeded(keepId, { targetCount = MAX_WORKSPACE_FILES } = {}) {
    const task = pruneQueue.then(async () => {
      try {
        const names = (await fs.readdir(workspaceDir)).filter((n) => n.endsWith('.json'));
        if (names.length <= targetCount) return;
        const entries = [];
        for (const name of names) {
          const id = name.slice(0, -5);
          if (id === keepId) continue;
          const full = path.join(workspaceDir, name);
          try {
            const st = await fs.stat(full);
            entries.push({ id, full, mtimeMs: st.mtimeMs });
          } catch { /* ignore */ }
        }
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = names.length - targetCount;
        for (const old of entries.slice(0, Math.max(0, excess))) {
          const oldStorage = workspaceStorages.get(old.id);
          workspaceStorages.delete(old.id);
          if (oldStorage && typeof oldStorage.flush === 'function') {
            await oldStorage.flush().catch(() => {});
          }
          await fs.unlink(old.full).catch(() => {});
        }
      } catch { /* 目录尚未创建时忽略 */ }
    });
    pruneQueue = task.catch(() => {});
    return task;
  }

  function parseWorkspaceHeader(req) {
    const rawId = String(req.headers['x-workspace-id'] || '').trim();
    if (!rawId || rawId === 'default') return { ok: true, id: null, isGlobal: true };
    if (!WORKSPACE_ID_RE.test(rawId)) {
      return { ok: false, error: '无效的 X-Workspace-Id 格式' };
    }
    return { ok: true, id: rawId, isGlobal: false };
  }

  async function resolveWorkspaceStorage(req, { createIfMissing = false } = {}) {
    const parsed = parseWorkspaceHeader(req);
    if (!parsed.ok) return parsed;
    if (parsed.isGlobal) return { ok: true, id: null, isGlobal: true, storage };
    const rawId = parsed.id;

    const existing = workspaceStorages.get(rawId);
    if (existing) {
      // 刷新 LRU 顺序
      workspaceStorages.delete(rawId);
      workspaceStorages.set(rawId, existing);
      return { ok: true, id: rawId, isGlobal: false, storage: existing };
    }

    // 单飞初始化：避免同一 rawId 并发触发双 createStorage 实例绕过串行锁
    const pendingKey = `${rawId}:${createIfMissing ? 'w' : 'r'}`;
    if (pendingWorkspaceLoads.has(pendingKey)) {
      return pendingWorkspaceLoads.get(pendingKey);
    }

    const loadTask = (async () => {
      // 写路径等待同 rawId 已有的读/写初始化任务，防止竞态创建
      const otherKey = `${rawId}:${createIfMissing ? 'r' : 'w'}`;
      if (pendingWorkspaceLoads.has(otherKey)) {
        await pendingWorkspaceLoads.get(otherKey).catch(() => {});
      }
      const cachedAfterWait = workspaceStorages.get(rawId);
      if (cachedAfterWait) {
        workspaceStorages.delete(rawId);
        workspaceStorages.set(rawId, cachedAfterWait);
        return { ok: true, id: rawId, isGlobal: false, storage: cachedAfterWait };
      }

      const wsFile = path.join(workspaceDir, `${rawId}.json`);
      const exists = await fs.access(wsFile).then(() => true, () => false);
      if (!exists && !createIfMissing) {
        return { ok: true, id: rawId, isGlobal: false, storage: null };
      }
      if (!exists && createIfMissing) {
        await pruneWorkspaceFilesIfNeeded(rawId, { targetCount: Math.max(0, MAX_WORKSPACE_FILES - 1) });
      }
      const cachedAgain = workspaceStorages.get(rawId);
      if (cachedAgain) {
        workspaceStorages.delete(rawId);
        workspaceStorages.set(rawId, cachedAgain);
        return { ok: true, id: rawId, isGlobal: false, storage: cachedAgain };
      }
      if (workspaceStorages.size >= MAX_WORKSPACE_FILES) {
        const oldestKey = workspaceStorages.keys().next().value;
        if (oldestKey) {
          const evicted = workspaceStorages.get(oldestKey);
          workspaceStorages.delete(oldestKey);
          if (evicted && typeof evicted.flush === 'function') {
            await evicted.flush().catch(() => {});
          }
        }
      }
      const wsStorage = createStorage(wsFile);
      workspaceStorages.set(rawId, wsStorage);
      return { ok: true, id: rawId, isGlobal: false, storage: wsStorage };
    })().finally(() => {
      pendingWorkspaceLoads.delete(pendingKey);
    });

    pendingWorkspaceLoads.set(pendingKey, loadTask);
    return loadTask;
  }

  async function readWorkspaceForRequest(req, { allowLoopback = true, endpointName = '/api/workspaces', readStore = true } = {}) {
    const ws = await resolveWorkspaceStorage(req, { createIfMissing: false });
    if (!ws.ok) return { ok: false, status: 400, error: ws.error };
    if (!readStore) return { ok: true, data: createDefaultStore() };
    if (ws.isGlobal && !allowLoopback) {
      const authCheck = verifyIngestAuth(req, config, allowLoopback, endpointName);
      if (!authCheck.ok) return authCheck;
    }
    const data = ws.storage ? await ws.storage.read() : createDefaultStore();
    return { ok: true, data };
  }
  const limiter = createRateLimiter({
    dailyIpLimit: config.dailyIpLimit,
    dailyGlobalLimit: config.dailyGlobalLimit
  });
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  let activeVisionUploads = 0;
  const MAX_CONCURRENT_VISION_UPLOADS = 4;
  const visionUploadGate = {
    tryAcquire() {
      if (activeVisionUploads >= MAX_CONCURRENT_VISION_UPLOADS) return false;
      activeVisionUploads += 1;
      return true;
    },
    release() {
      activeVisionUploads = Math.max(0, activeVisionUploads - 1);
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      let url;
      try {
        const host = String(req.headers.host || 'localhost').trim() || 'localhost';
        url = new URL(req.url || '/', `http://${host}`);
      } catch {
        return sendJSON(res, 400, { ok: false, error: '无效的请求路径或 Host 头' });
      }
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();
      const ip = getClientIp(req, config.trustProxy, config.trustProxyHops, config.trustProxyHeader);
      const hasForwardedHeader = config.trustProxy && Boolean(
        req.headers['x-forwarded-for'] ||
        (ALLOWED_TRUST_PROXY_HEADERS.has(config.trustProxyHeader) && req.headers[config.trustProxyHeader])
      );
      // 仅物理直连本机环回且未携带反代转发头时允许环回特权；经反代转发的公网流量一律禁止 loopback 特权
      const allowLoopback = isLoopbackIp(req.socket?.remoteAddress) && !hasForwardedHeader;

      // ---- API 路由 ----
      // ---- API 路由分发（按领域拆分，仅处理请求/鉴权/响应）----
      const routeCtx = {
        rootDir,
        config,
        storage,
        limiter,
        fetchImpl,
        ip,
        allowLoopback,
        MAX_WORKSPACE_FILES,
        checkAiTestRateLimit,
        parseWorkspaceHeader,
        resolveWorkspaceStorage,
        readWorkspaceForRequest,
        pruneWorkspaceFilesIfNeeded,
        visionUploadGate
      };
      if (await handleWorkspaceRoutes(req, res, pathname, method, routeCtx)) return;
      if (await handleExtractRoutes(req, res, pathname, method, routeCtx)) return;
      if (await handleToolRoutes(req, res, pathname, method, routeCtx)) return;

      if (pathname.startsWith('/api/')) {
        return sendJSON(res, 404, { ok: false, error: `未知接口: ${method} ${pathname}` });
      }

      // ---- 静态文件托管 ----
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const filePath = resolveStaticPath(rootDir, pathname);
      if (!filePath) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      let buf;
      try {
        buf = await fs.readFile(filePath);
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'EISDIR')) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        throw e;
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(buf);
      }
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) {
          sendSSE(res, 'fallback', { reason: err?.message || '服务器内部错误' });
          res.end();
        }
        return;
      }
      const status = err && err.status ? err.status : 500;
      sendJSON(res, status, { ok: false, error: err?.message || '服务器内部错误' });
    }
  });

  return { server, storage, limiter, config };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  loadDotEnv(path.join(DEFAULT_ROOT, '.env'));
  const { server, config } = createAppServer();
  server.listen(config.port, () => {
    console.log(`[话里有事 v2] 服务已启动: http://localhost:${config.port}`);
    console.log(`[话里有事 v2] 服务端默认 AI Key: ${config.deepseekApiKey ? '已配置 (' + config.aiModel + ')' : '未配置（支持本地规则离线运行，或前端自填 Key）'}`);
  });
}

