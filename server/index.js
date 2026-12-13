// 话里有事 v2 轻量全栈 Node.js 后端入口（零外部依赖）
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, getConfig } from './env.js';
import { createStorage, createDefaultStore } from './storage.js';
import { createRateLimiter } from './ratelimit.js';
import { isLoopbackIp, resolveLLMProvider, assertSafeRemoteHost, createTimedAbort, formatUpstreamHttpError } from './llm.js';
import { sendSSE, runExtractPipeline } from './agent.js';
import {
  validateImageDataUrl,
  validateImageBatch,
  runVisionPipeline,
  runMultiVisionPipeline,
  MAX_VISION_IMAGES_FREE,
  MAX_VISION_IMAGES_CUSTOM
} from './vision.js';
import { generateICS } from './ics.js';
import { generateDigest } from './digest.js';
import { runBenchmark } from './eval.js';
import { handleMcpRequest } from './mcp.js';
import { runAssistantStream } from './assistant.js';
import { validateAudioPayload, resolveASRProvider, transcribeAudio } from './asr.js';
import { extractAll, normalize } from '../src/rules/extractor.js';
import { detectChatChanges, filterRedundantExtractedItems } from '../src/rules/changes.js';
import { ensureDueDates } from '../src/rules/dates.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ics': 'text/calendar; charset=utf-8'
};

// 允许公开访问的静态根文件与子目录（明确隔离 .env / server / data / tests / .git）
const ALLOWED_ROOT_FILES = new Set([
  'index.html',
  'styles.css',
  'bg-shader.js',
  'sample-chat.txt',
  'demo.png',
  'config.example.json',
  'manifest.json',
  'sw.js'
]);
const ALLOWED_DIRS = new Set(['src', 'icons']);

function sendJSON(res, status, data) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

const ALLOWED_TRUST_PROXY_HEADERS = new Set(['cf-connecting-ip', 'true-client-ip']);

function getClientIp(req, trustProxy = false, trustProxyHops = 1, trustProxyHeader = '') {
  if (trustProxy) {
    // 仅在部署运维显式指定信任的单值边缘头（如 Cloudflare 场景）时才读取该头，避免客户端伪造绕过限流与鉴权
    const customHeader = String(trustProxyHeader || '').trim().toLowerCase();
    if (ALLOWED_TRUST_PROXY_HEADERS.has(customHeader)) {
      const val = req.headers[customHeader];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) {
        const hops = Number.isInteger(trustProxyHops) && trustProxyHops > 0 ? trustProxyHops : 1;
        return parts[Math.max(0, parts.length - hops)];
      }
    }
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

function timingSafeEqualStr(a, b) {
  const aBuf = Buffer.from(String(a || ''), 'utf8');
  const bBuf = Buffer.from(String(b || ''), 'utf8');
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

function verifyIngestAuth(req, config, allowLoopback, endpointName) {
  if (config.ingestToken) {
    const auth = String(req.headers.authorization || '').trim();
    const headerToken = String(req.headers['x-ingest-token'] || '').trim();
    const bearerOk = timingSafeEqualStr(auth, `Bearer ${config.ingestToken}`);
    const headerOk = Boolean(headerToken) && timingSafeEqualStr(headerToken, config.ingestToken);
    if (!bearerOk && !headerOk) {
      return { ok: false, status: 401, error: '未授权：缺少或无效的 Bearer / X-Ingest-Token' };
    }
    return { ok: true };
  }
  if (!allowLoopback) {
    return { ok: false, status: 403, error: `公网调用 ${endpointName} 访问全局默认空间必须先在服务端配置 INGEST_TOKEN` };
  }
  return { ok: true };
}

function hasCustomAIInput(customAI) {
  return Boolean(
    customAI && typeof customAI === 'object' && (
      String(customAI.baseUrl || '').trim() ||
      String(customAI.model || '').trim() ||
      String(customAI.key || '').trim()
    )
  );
}

async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('请求体过大');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function resolveStaticPath(rootDir, pathname) {
  let clean = pathname === '/' ? '/index.html' : pathname;
  try {
    clean = decodeURIComponent(clean);
  } catch {
    return null;
  }
  if (clean.includes('\0') || clean.includes('..')) return null;
  const rel = clean.replace(/^\/+/, '');
  const parts = rel.split('/');
  if (parts.length === 1) {
    if (!ALLOWED_ROOT_FILES.has(parts[0])) return null;
  } else if (!ALLOWED_DIRS.has(parts[0])) {
    return null;
  }
  const full = path.resolve(rootDir, rel);
  if (!full.startsWith(rootDir + path.sep) && full !== rootDir) return null;
  return full;
}

/**
 * 合并服务端并发外部写入（/api/ingest 或 /api/mcp），防止前端全量 PUT 覆盖丢失数据。
 */
function mergeWorkspaceWithServer(current, payload) {
  const clientGroups = Array.isArray(payload.groups) ? payload.groups.map((g) => (g && typeof g === 'object' ? { ...g } : g)) : [];
  const deletedGroupSet = new Set(Array.isArray(payload.deletedGroupIds) ? payload.deletedGroupIds.map(String) : []);
  const clientGroupById = new Map(clientGroups.filter((g) => g && g.id).map((g) => [g.id, g]));
  const mergedGroups = clientGroups.slice();
  const clientSyncedAt = typeof payload.syncedAt === 'number' && Number.isFinite(payload.syncedAt)
    ? payload.syncedAt
    : 0;

  for (const g of current.groups || []) {
    if (!g || !g.id || deletedGroupSet.has(String(g.id))) continue;
    const localG = clientGroupById.get(g.id);
    if (!localG) {
      clientGroupById.set(g.id, g);
      mergedGroups.push(g);
    } else if (typeof g.updatedAt === 'number' && g.updatedAt > clientSyncedAt && g.rawChat) {
      const srvRaw = String(g.rawChat).trim();
      const cliRaw = String(localG.rawChat || '').trim();
      if (srvRaw && srvRaw !== cliRaw && !cliRaw.includes(srvRaw)) {
        localG.rawChat = cliRaw ? `${cliRaw}\n${srvRaw}` : srvRaw;
        localG.updatedAt = Math.max(localG.updatedAt || 0, g.updatedAt);
      }
    }
  }

  const clientItems = Array.isArray(payload.items) ? payload.items.map((it) => (it && typeof it === 'object' ? { ...it } : it)) : [];
  const deletedSet = new Set(Array.isArray(payload.deletedIds) ? payload.deletedIds.map(String) : []);
  const clientById = new Map(clientItems.filter((it) => it && it.id).map((it) => [String(it.id), it]));
  const clientKeys = new Set(
    clientItems.map((it) => (it?.groupId || 'default') + '::' + normalize(it?.text || ''))
  );

  let mergedExternal = 0;
  const extras = [];
  for (const it of current.items || []) {
    if (!it || !it.id) continue;
    const idStr = String(it.id);
    if (deletedSet.has(idStr)) continue;
    const localIt = clientById.get(idStr);
    if (localIt) {
      // 合并外部 MCP update_todo 对已有条目的更新（避免旧快照覆写）
      const srvUpdated = typeof it.updatedAt === 'number' && Number.isFinite(it.updatedAt) ? it.updatedAt : 0;
      const cliUpdated = typeof localIt.updatedAt === 'number' && Number.isFinite(localIt.updatedAt) ? localIt.updatedAt : 0;
      if (srvUpdated > clientSyncedAt && srvUpdated > cliUpdated) {
        if (typeof it.done === 'boolean') localIt.done = it.done;
        if (it.doneAt !== undefined) localIt.doneAt = it.doneAt;
        if (it.dueDate !== undefined) {
          localIt.dueDate = it.dueDate;
          localIt.dueDateSource = it.dueDateSource;
          localIt.manualDue = it.manualDue;
          localIt.dueDateInferred = it.dueDateInferred;
        }
        localIt.updatedAt = srvUpdated;
        mergedExternal += 1;
      }
      continue;
    }
    const key = (it.groupId || 'default') + '::' + normalize(it.text || '');
    if (clientKeys.has(key)) continue;

    const isExternalOrigin = it.origin === 'ingest' || it.origin === 'mcp';
    const isNewerThanClient = typeof it.importedAt === 'number' && it.importedAt > clientSyncedAt;
    if (isExternalOrigin || isNewerThanClient) {
      clientById.set(idStr, it);
      clientKeys.add(key);
      extras.push(it);
      mergedExternal += 1;
    }
  }

  return {
    merged: {
      ...payload,
      groups: mergedGroups,
      items: extras.length ? [...extras, ...clientItems] : clientItems
    },
    mergedExternal
  };
}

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
      if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end();
          return;
        }
        return sendJSON(res, 200, {
          ok: true,
          version: '2.0.0',
          hasServerKey: Boolean(config.deepseekApiKey),
          hasAsr: Boolean(config.asrApiKey),
          defaultModel: config.aiModel,
          quota: limiter.getQuota(ip),
          limits: {
            maxTextChars: config.maxTextChars,
            maxImageBytes: config.maxImageBytes,
            maxVisionImagesFree: MAX_VISION_IMAGES_FREE,
            maxVisionImagesCustom: MAX_VISION_IMAGES_CUSTOM,
            maxAudioBytes: config.maxAudioBytes,
            evalServerSampleSize: config.evalServerSampleSize
          }
        });
      }

      if (pathname === '/api/workspaces' && method === 'GET') {
        const ws = await readWorkspaceForRequest(req, { allowLoopback, endpointName: '/api/workspaces' });
        if (!ws.ok) return sendJSON(res, ws.status || 400, { ok: false, error: ws.error });
        return sendJSON(res, 200, ws.data);
      }

      if (pathname === '/api/workspaces' && method === 'PUT') {
        // 先校验工作区头、鉴权与请求体 JSON，再按需创建/淘汰磁盘文件，防止非法请求驱逐他人工作区
        const wsHead = parseWorkspaceHeader(req);
        if (!wsHead.ok) return sendJSON(res, 400, { ok: false, error: wsHead.error });
        if (wsHead.isGlobal && !allowLoopback) {
          const authCheck = verifyIngestAuth(req, config, allowLoopback, '/api/workspaces');
          if (!authCheck.ok) return sendJSON(res, authCheck.status, { ok: false, error: authCheck.error });
        }
        const raw = await readBody(req, 2 * 1024 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return sendJSON(res, 400, { ok: false, error: '工作区载荷必须为 JSON 对象' });
        }

        const ws = await resolveWorkspaceStorage(req, { createIfMissing: true });
        if (!ws.ok) return sendJSON(res, 400, { ok: false, error: ws.error });

        const hasBaseRev = Number.isInteger(payload.baseRevision) && payload.baseRevision >= 0;
        let mergedExternal = 0;
        const saved = await ws.storage.update((current) => {
          if (hasBaseRev && (current.revision || 0) > payload.baseRevision) {
            const r = mergeWorkspaceWithServer(current, payload);
            mergedExternal = r.mergedExternal;
            return r.merged;
          }
          return payload;
        });
        if (ws.id) {
          await pruneWorkspaceFilesIfNeeded(ws.id, { targetCount: MAX_WORKSPACE_FILES });
        }
        return sendJSON(res, 200, { ok: true, data: saved, mergedExternal });
      }

      if (pathname === '/api/ai/test' && method === 'POST') {
        if (!allowLoopback && !checkAiTestRateLimit(ip)) {
          return sendJSON(res, 429, { ok: false, error: '连接测试过于频繁，请 1 分钟后再试' });
        }
        const raw = await readBody(req, 64 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }
        const customAI = payload.customAI && typeof payload.customAI === 'object' ? payload.customAI : null;
        // 测试连接仅测用户填入的配置，绝不借用服务端 Key
        const resolved = resolveLLMProvider(customAI, { deepseekApiKey: '' }, { allowLoopback });
        if (!resolved.ok || !resolved.provider) {
          return sendJSON(res, 400, { ok: false, error: resolved.error || '缺少有效的自定义 AI 配置' });
        }
        const provider = resolved.provider;
        const headers = { 'Content-Type': 'application/json' };
        if (provider.key) headers.Authorization = `Bearer ${provider.key}`;
        const body = {
          model: provider.model,
          temperature: 0,
          max_tokens: 24,
          messages: [
            { role: 'system', content: '你是连通性测试。只输出一个 json 对象 {"ok":true}。' },
            { role: 'user', content: '请回复 {"ok":true}' }
          ]
        };
        if (provider.provider !== 'ollama') body.response_format = { type: 'json_object' };

        const timedAbort = createTimedAbort(null, 15000, '连接测试超时');
        try {
          if (fetchImpl === globalThis.fetch) {
            await assertSafeRemoteHost(provider.endpoint, { allowLoopback });
          }
          const upstream = await fetchImpl(provider.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            redirect: 'manual',
            signal: timedAbort.signal
          });
          if (!upstream.ok) {
            let detail = '';
            try {
              const j = await upstream.json();
              detail = j?.error?.message || j?.error?.code || '';
            } catch { /* 非 JSON */ }
            return sendJSON(res, 502, {
              ok: false,
              error: formatUpstreamHttpError(upstream.status, detail)
            });
          }
          const data = await upstream.json();
          const content = data?.choices?.[0]?.message?.content;
          if (!content) {
            return sendJSON(res, 502, { ok: false, error: '模型返回内容为空' });
          }
          return sendJSON(res, 200, { ok: true, model: provider.model });
        } catch (err) {
          const msg = (timedAbort.isTimedOut() || err?.name === 'AbortError')
            ? '连接测试超时'
            : (err?.message || '上游请求失败');
          return sendJSON(res, 502, { ok: false, error: msg });
        } finally {
          timedAbort.cleanup();
        }
      }

      if (pathname === '/api/extract/stream' && method === 'POST') {
        const raw = await readBody(req, 512 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }
        const text = String(payload.text || '');
        if (!text.trim()) {
          return sendJSON(res, 400, { ok: false, error: '群聊内容不能为空' });
        }
        const groupId = String(payload.groupId || 'default').trim() || 'default';
        const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;
        const existingItems = Array.isArray(payload.existingItems)
          ? payload.existingItems
            .slice(0, 200)
            .filter((it) => it && typeof it === 'object' && typeof it.id === 'string' && typeof it.text === 'string')
            .map((it) => ({
              id: String(it.id).slice(0, 64),
              text: String(it.text).slice(0, 200),
              deadline: typeof it.deadline === 'string' ? it.deadline.slice(0, 40) : null,
              dueDate: typeof it.dueDate === 'string' ? it.dueDate.slice(0, 16) : null,
              groupId: typeof it.groupId === 'string' ? it.groupId.slice(0, 48) : 'default',
              done: it.done === true
            }))
          : [];

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        let quotaRemaining = null;
        // 仅在使用服务端 Key 时消耗免费体验额度；用户自填 Key 不受服务端限流
        if (!customAI && config.deepseekApiKey) {
          const check = limiter.consume(ip);
          quotaRemaining = check.quota.ipRemaining;
          if (!check.allowed) {
            const maxChars = Number(config.maxTextChars) > 0 ? Number(config.maxTextChars) : 6000;
            const truncated = text.length > maxChars;
            const clipped = truncated ? text.slice(0, maxChars) : text;
            const local = extractAll(clipped);
            const changes = detectChatChanges(clipped, existingItems, { groupId });
            const items = filterRedundantExtractedItems(
              local.items.map((it) => ({ ...it, groupId, origin: it.origin || 'rule' })),
              changes
            );
            sendSSE(res, 'step', {
              stage: 'prefilter',
              status: 'done',
              summary: `本地规则预筛命中 ${items.length} 条候选${truncated ? `（已截取前 ${maxChars} 字）` : ''}`
            });
            sendSSE(res, 'step', {
              stage: 'llm',
              status: 'skipped',
              summary: '今日免费体验额度已用完，自动切回本地规则'
            });
            sendSSE(res, 'fallback', { reason: check.reason, quota: check.quota });
            for (const item of items) {
              sendSSE(res, 'item', { item });
            }
            if (changes.length) {
              sendSSE(res, 'changes', { changes });
            }
            sendSSE(res, 'step', {
              stage: 'verify',
              status: 'done',
              summary: changes.length
                ? `本地规则提取 ${items.length} 条待办，并检测到 ${changes.length} 条群聊变更`
                : `本地规则直接提取 ${items.length} 条待办`
            });
            sendSSE(res, 'done', {
              total: items.length,
              changes: changes.length,
              dropped: 0,
              dupes: local.deduped,
              usedModel: 'local-rules',
              fallback: true,
              truncated,
              quotaRemaining: 0
            });
            res.end();
            return;
          }
        }

        const abortCtrl = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortCtrl.abort();
        });

        const result = await runExtractPipeline({
          text,
          groupId,
          existingItems,
          customAI,
          config,
          fetchImpl,
          signal: abortCtrl.signal,
          allowLoopback,
          onEvent: (event, data) => sendSSE(res, event, data)
        });

        if (!result.aborted) {
          sendSSE(res, 'done', {
            total: result.items.length,
            changes: Array.isArray(result.changes) ? result.changes.length : 0,
            dropped: result.dropped,
            dupes: result.dupes,
            usedModel: result.usedModel,
            fallback: result.fallback,
            truncated: Boolean(result.prefilterStats?.truncated),
            quotaRemaining
          });
        }
        res.end();
        return;
      }

      if (pathname === '/api/extract/vision' && method === 'POST') {
        const maxBodyBytes = Math.min(
          12 * 1024 * 1024,
          Math.ceil(config.maxImageBytes * 1.35 * MAX_VISION_IMAGES_CUSTOM) + 256 * 1024
        );
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > maxBodyBytes) {
          return sendJSON(res, 413, { ok: false, error: '截图请求体超过上限（最多 12 MB），请减少截图数量或压缩后重试' });
        }
        if (activeVisionUploads >= MAX_CONCURRENT_VISION_UPLOADS) {
          return sendJSON(res, 429, { ok: false, error: '当前识图请求较多，请稍候片刻重试' });
        }
        activeVisionUploads += 1;
        let raw;
        try {
          raw = await readBody(req, maxBodyBytes);
        } finally {
          activeVisionUploads = Math.max(0, activeVisionUploads - 1);
        }
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }
        const rawImages = Array.isArray(payload.images)
          ? payload.images.map((s) => String(s || '')).filter((s) => s.trim())
          : (String(payload.imageDataUrl || '').trim() ? [String(payload.imageDataUrl)] : []);
        if (!rawImages.length) {
          return sendJSON(res, 400, { ok: false, error: '缺少截图数据 imageDataUrl 或 images' });
        }
        const groupId = String(payload.groupId || 'default').trim() || 'default';
        const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;
        const existingItems = Array.isArray(payload.existingItems) ? payload.existingItems.slice(0, 80) : [];
        const usesServerKey = Boolean(!customAI && config.deepseekApiKey);
        const maxCount = usesServerKey ? MAX_VISION_IMAGES_FREE : MAX_VISION_IMAGES_CUSTOM;

        // 先校验所有图片格式、体积与片数上限，不合法时直接降级返回，绝不白烧免费额度
        const batchCheck = rawImages.length === 1
          ? validateImageDataUrl(rawImages[0], config.maxImageBytes)
          : validateImageBatch(rawImages, { maxImageBytes: config.maxImageBytes, maxCount });

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        let quotaRemaining = null;
        if (batchCheck.ok && usesServerKey) {
          const check = limiter.consume(ip);
          quotaRemaining = check.quota.ipRemaining;
          if (!check.allowed) {
            sendSSE(res, 'step', { stage: 'prefilter', status: 'done', summary: `已接收 ${rawImages.length} 张截图` });
            sendSSE(res, 'step', { stage: 'llm', status: 'skipped', summary: '今日免费体验额度已用完' });
            sendSSE(res, 'fallback', { reason: check.reason, quota: check.quota });
            sendSSE(res, 'step', { stage: 'verify', status: 'done', summary: '请填写自有 API Key 后重试识图，或改用文字粘贴' });
            sendSSE(res, 'done', {
              total: 0,
              dropped: 0,
              dupes: 0,
              usedModel: 'none',
              fallback: true,
              quotaRemaining: 0
            });
            res.end();
            return;
          }
        }

        const abortCtrl = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortCtrl.abort();
        });

        const result = rawImages.length === 1
          ? await runVisionPipeline({
            imageDataUrl: rawImages[0],
            groupId,
            customAI,
            config,
            fetchImpl,
            signal: abortCtrl.signal,
            allowLoopback,
            onEvent: (event, data) => sendSSE(res, event, data)
          })
          : await runMultiVisionPipeline({
            images: rawImages,
            groupId,
            existingItems,
            customAI,
            config,
            maxCount,
            fetchImpl,
            signal: abortCtrl.signal,
            allowLoopback,
            onEvent: (event, data) => sendSSE(res, event, data)
          });

        if (!result.aborted) {
          sendSSE(res, 'done', {
            total: result.items.length,
            dropped: result.dropped,
            dupes: result.dupes,
            usedModel: result.usedModel,
            fallback: result.fallback,
            transcript: result.transcript,
            sliceCount: rawImages.length,
            dedupedLines: result.dedupedLines || 0,
            quotaRemaining
          });
        }
        res.end();
        return;
      }

      if (pathname === '/api/export/ics' && method === 'POST') {
        const raw = await readBody(req, 2 * 1024 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }

        const groupId = typeof payload.groupId === 'string' && payload.groupId.trim()
          ? payload.groupId.trim()
          : 'all';
        const hasCalendarName = typeof payload.calendarName === 'string' && Boolean(payload.calendarName.trim());
        const readStore = !Array.isArray(payload.items) || (groupId !== 'all' && !hasCalendarName);
        const ws = await readWorkspaceForRequest(req, { allowLoopback, endpointName: '/api/export/ics', readStore });
        if (!ws.ok) return sendJSON(res, ws.status || 400, { ok: false, error: ws.error });
        const store = ws.data;
        let items = Array.isArray(payload.items) ? payload.items : store.items;
        if (groupId !== 'all') {
          items = items.filter((it) => it && (it.groupId || 'default') === groupId);
        }
        if (Array.isArray(payload.itemIds) && payload.itemIds.length) {
          const idSet = new Set(payload.itemIds.map(String));
          items = items.filter((it) => it && idSet.has(String(it.id)));
        }

        const groupObj = groupId !== 'all'
          ? (store.groups || []).find((g) => g.id === groupId)
          : null;
        const calendarName = typeof payload.calendarName === 'string' && payload.calendarName.trim()
          ? payload.calendarName.trim()
          : (groupObj ? `话里有事 · ${groupObj.name}` : '话里有事 · 群聊待办');

        const icsText = generateICS(items, {
          calendarName,
          includeDone: payload.includeDone === true
        });
        res.writeHead(200, {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'attachment; filename="hualiyoushi-todos.ics"',
          'Cache-Control': 'no-store'
        });
        res.end(icsText);
        return;
      }

      if (pathname === '/api/digest' && method === 'POST') {
        const raw = await readBody(req, 2 * 1024 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }

        const readStore = !Array.isArray(payload.items) || !Array.isArray(payload.groups);
        const ws = await readWorkspaceForRequest(req, { allowLoopback, endpointName: '/api/digest', readStore });
        if (!ws.ok) return sendJSON(res, ws.status || 400, { ok: false, error: ws.error });
        const store = ws.data;
        const items = Array.isArray(payload.items) ? payload.items : store.items;
        const groups = Array.isArray(payload.groups) ? payload.groups : store.groups;
        const scope = typeof payload.scope === 'string' ? payload.scope : 'week';
        const groupId = typeof payload.groupId === 'string' && payload.groupId.trim()
          ? payload.groupId.trim()
          : 'all';

        const result = generateDigest(items, {
          scope,
          groupId,
          groups,
          now: payload.now || new Date()
        });
        return sendJSON(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/ingest' && method === 'POST') {
        const authCheck = verifyIngestAuth(req, config, allowLoopback, '/api/ingest');
        if (!authCheck.ok) {
          return sendJSON(res, authCheck.status, { ok: false, error: authCheck.error });
        }

        const ingestMaxBody = Math.min(
          12 * 1024 * 1024,
          Math.ceil(config.maxImageBytes * 1.35 * MAX_VISION_IMAGES_CUSTOM) + 256 * 1024
        );
        const ingestContentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(ingestContentLen) && ingestContentLen > ingestMaxBody) {
          return sendJSON(res, 413, { ok: false, error: '推送请求体超过上限（最多 12 MB）' });
        }
        const raw = await readBody(req, ingestMaxBody);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }

        const text = String(payload.text || '');
        const rawImages = Array.isArray(payload.images)
          ? payload.images.map((s) => String(s || '')).filter((s) => s.trim())
          : (String(payload.imageDataUrl || '').trim() ? [String(payload.imageDataUrl)] : []);

        if (!text.trim() && !rawImages.length) {
          return sendJSON(res, 400, { ok: false, error: '推送内容 text 或 images 不能为空' });
        }
        if (text.trim() && text.length > config.maxTextChars) {
          return sendJSON(res, 413, { ok: false, error: `推送文本超过上限（最多 ${config.maxTextChars} 字）` });
        }

        const reqGroupId = typeof payload.groupId === 'string' ? payload.groupId.trim() : '';
        const fallbackSource = typeof payload.source === 'string' ? payload.source.trim().slice(0, 40) : '';
        const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;
        const now = Date.now();

        let ingestedText = text;
        let extractedItems = [];
        let dedupedInBatch = 0;
        let usedModel = 'local-rules';
        let sliceCount = 0;
        let originTag = 'ingest';

        if (!text.trim() && rawImages.length) {
          const usesServerKey = Boolean(!customAI && config.deepseekApiKey);
          const maxCount = usesServerKey ? MAX_VISION_IMAGES_FREE : MAX_VISION_IMAGES_CUSTOM;
          const batchCheck = validateImageBatch(rawImages, { maxImageBytes: config.maxImageBytes, maxCount });
          if (!batchCheck.ok) {
            return sendJSON(res, 400, { ok: false, error: batchCheck.error });
          }
          if (usesServerKey) {
            const check = limiter.consume(ip);
            if (!check.allowed) {
              return sendJSON(res, check.status || 429, {
                ok: false,
                error: check.reason || '今日免费体验额度已用完',
                quota: check.quota
              });
            }
          }

          const currentStore = await storage.read();
          const previewGroup = currentStore.groups.find((g) => g.id === reqGroupId)
            || (!reqGroupId ? currentStore.groups.find((g) => g.id === currentStore.activeGroupId) : null)
            || currentStore.groups[0];
          const previewGroupId = previewGroup ? previewGroup.id : 'default';

          const abortCtrl = new AbortController();
          res.on('close', () => {
            if (!res.writableEnded) abortCtrl.abort();
          });

          // /api/ingest 为无交互弹窗的自动化推送通道，不传 existingItems 以避免延期/变更条目被静默过滤
          const visionRes = await runMultiVisionPipeline({
            images: rawImages,
            groupId: previewGroupId,
            customAI,
            config,
            maxCount,
            fetchImpl,
            signal: abortCtrl.signal,
            allowLoopback
          });
          if (visionRes.aborted || res.writableEnded) {
            return;
          }
          if (visionRes.fallback && !visionRes.transcript) {
            return sendJSON(res, 503, {
              ok: false,
              error: visionRes.fallbackReason || '图片推送需要视觉模型 API Key（请在本机 .env 配置 DEEPSEEK_API_KEY 或传入 customAI）'
            });
          }
          ingestedText = visionRes.transcript || '';
          extractedItems = visionRes.items || [];
          dedupedInBatch = visionRes.dupes || 0;
          usedModel = visionRes.usedModel || 'deepseek-flash';
          sliceCount = rawImages.length;
          originTag = 'ai-vision';
        } else {
          const local = extractAll(text);
          extractedItems = local.items;
          dedupedInBatch = local.deduped;
        }

        let targetGroupId = 'default';
        let extractedCount = 0;
        let addedItems = [];
        let skipped = 0;

        const saved = await storage.update((store) => {
          const targetGroup = store.groups.find((g) => g.id === reqGroupId)
            || (!reqGroupId ? store.groups.find((g) => g.id === store.activeGroupId) : null)
            || store.groups[0];
          targetGroupId = targetGroup ? targetGroup.id : 'default';

          const extracted = extractedItems.map((it) => ({
            ...it,
            groupId: targetGroupId,
            source: it.source || fallbackSource,
            origin: originTag,
            importedAt: now
          }));
          ensureDueDates(extracted, now);
          extractedCount = extracted.length;

          const known = new Set(
            store.items.map((it) => (it.groupId || 'default') + '::' + normalize(it.text || ''))
          );
          addedItems = [];
          skipped = 0;
          for (const it of extracted) {
            const key = targetGroupId + '::' + normalize(it.text || '');
            if (known.has(key)) {
              skipped++;
              continue;
            }
            known.add(key);
            store.items.push(it);
            addedItems.push(it);
          }

          if (targetGroup && ingestedText.trim()) {
            const existing = (targetGroup.rawChat || '').trim();
            targetGroup.rawChat = existing ? `${existing}\n${ingestedText.trim()}` : ingestedText.trim();
            targetGroup.updatedAt = now;
          }
          store.importedAt = now;
          return store;
        });

        return sendJSON(res, 200, {
          ok: true,
          groupId: targetGroupId,
          revision: saved.revision,
          extracted: extractedCount,
          added: addedItems.length,
          skipped,
          dedupedInBatch,
          total: saved.items.length,
          items: addedItems,
          ...(sliceCount > 0 ? { transcript: ingestedText, usedModel, sliceCount } : {})
        });
      }

      if (pathname === '/api/eval/run' && method === 'POST') {
        const raw = await readBody(req, 128 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }

        const mode = ['rule', 'ai', 'both'].includes(payload.mode) ? payload.mode : 'rule';
        const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;

        if (customAI) {
          const check = resolveLLMProvider(customAI, { deepseekApiKey: '' }, { allowLoopback });
          if (!check.ok) {
            return sendJSON(res, 400, { ok: false, error: check.error || '自定义 AI 配置不合法' });
          }
        }

        let extractAI = null;
        let aiSampleLimit = 0;
        let aiConcurrency = 1;
        let notice = '';
        let quotaExhausted = false;

        const abortCtrl = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortCtrl.abort();
        });

        if (mode === 'ai' || mode === 'both') {
          if (customAI) {
            // 用户自填自有 Key：跑全量样本（3 并发提速）
            aiSampleLimit = 0;
            aiConcurrency = 3;
            extractAI = async (chat) => runExtractPipeline({
              text: chat,
              groupId: 'eval',
              customAI,
              config,
              fetchImpl,
              signal: abortCtrl.signal,
              allowLoopback
            });
          } else if (config.deepseekApiKey) {
            // 方案 A：服务端免费体验 Key 抽样运行（最多 evalServerSampleSize 条且按实际调用扣额）
            const q = limiter.getQuota(ip);
            const allowedSlots = Math.min(config.evalServerSampleSize, q.ipRemaining, q.globalRemaining);
            if (allowedSlots <= 0) {
              quotaExhausted = true;
              notice = '今日免费体验额度已用完，已仅返回全量本地规则评测；填入自有 API Key 可运行全量 AI 对比。';
            } else {
              aiSampleLimit = allowedSlots;
              aiConcurrency = 2;
              notice = `免费体验模式已按场景代表性抽样 ${allowedSlots} 条运行 AI 对比（按实际调用扣减额度）；填入自有 API Key 可解锁全量对比。`;
              extractAI = async (chat) => {
                if (abortCtrl.signal.aborted) {
                  return { items: [], dropped: 0, dupes: 0, droppedSamples: [], usedModel: 'aborted', fallback: false, aborted: true };
                }
                const check = limiter.consume(ip);
                if (!check.allowed) {
                  return runExtractPipeline({
                    text: chat,
                    groupId: 'eval',
                    customAI: null,
                    config: { ...config, deepseekApiKey: '' },
                    fetchImpl,
                    signal: abortCtrl.signal,
                    allowLoopback
                  });
                }
                return runExtractPipeline({
                  text: chat,
                  groupId: 'eval',
                  customAI: null,
                  config,
                  fetchImpl,
                  signal: abortCtrl.signal,
                  allowLoopback
                });
              };
            }
          } else {
            // 无服务端 Key 且无自定义 Key：允许优雅降级本地规则运行
            aiSampleLimit = config.evalServerSampleSize;
            notice = '当前未配置 API Key，AI 管线已自动降级为本地规则演示；填入自有 API Key 可运行全量真实 AI 对比。';
            extractAI = async (chat) => runExtractPipeline({
              text: chat,
              groupId: 'eval',
              customAI: null,
              config: { ...config, deepseekApiKey: '' },
              fetchImpl,
              signal: abortCtrl.signal,
              allowLoopback
            });
          }
        }

        const effectiveMode = (mode === 'both' && quotaExhausted) ? 'rule' : mode;
        if (effectiveMode === 'ai' && quotaExhausted) {
          return sendJSON(res, 429, { ok: false, error: notice, quotaExhausted: true, quota: limiter.getQuota(ip) });
        }

        const result = await runBenchmark({
          mode: effectiveMode,
          benchmarkPath: path.join(rootDir, 'eval', 'benchmark.json'),
          extractAI: effectiveMode === 'rule' ? null : extractAI,
          aiSampleLimit,
          aiConcurrency,
          signal: abortCtrl.signal
        });
        if (abortCtrl.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        return sendJSON(res, 200, {
          ok: true,
          data: {
            ...result,
            requestedMode: mode,
            notice,
            quotaExhausted,
            quota: limiter.getQuota(ip)
          }
        });
      }

      if (pathname === '/api/assistant/chat' && method === 'POST') {
        const raw = await readBody(req, 1024 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }

        const message = String(payload.message || '').trim();
        if (!message) {
          return sendJSON(res, 400, { ok: false, error: '提问内容不能为空' });
        }

        const readStore = !Array.isArray(payload.items) || !Array.isArray(payload.groups);
        const ws = await readWorkspaceForRequest(req, { allowLoopback, endpointName: '/api/assistant/chat', readStore });
        if (!ws.ok) return sendJSON(res, ws.status || 400, { ok: false, error: ws.error });
        const store = ws.data;
        const groupId = typeof payload.groupId === 'string' && payload.groupId.trim()
          ? payload.groupId.trim()
          : 'all';
        const allItems = Array.isArray(payload.items) ? payload.items : store.items;
        const groups = Array.isArray(payload.groups) ? payload.groups : store.groups;
        const scopedItems = groupId === 'all'
          ? allItems
          : allItems.filter((it) => it && (it.groupId || 'default') === groupId);
        const history = Array.isArray(payload.history) ? payload.history : [];
        const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;

        let assistantConfig = config;
        let forcedFallbackReason = '';
        if (!customAI && config.deepseekApiKey) {
          const check = limiter.consume(ip);
          if (!check.allowed) {
            assistantConfig = { ...config, deepseekApiKey: '' };
            forcedFallbackReason = check.reason || '今日免费体验额度已用完，已自动切回本地日程顾问';
          }
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        const abortCtrl = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortCtrl.abort();
        });

        await runAssistantStream({
          message,
          items: scopedItems,
          groups,
          activeGroupId: groupId,
          history,
          customAI,
          config: assistantConfig,
          fetchImpl,
          signal: abortCtrl.signal,
          allowLoopback,
          forcedFallbackReason,
          onEvent: (event, data) => sendSSE(res, event, data)
        });
        res.end();
        return;
      }

      if (pathname === '/api/assistant/transcribe' && method === 'POST') {
        const bodyLimit = Math.ceil((config.maxAudioBytes || 2 * 1024 * 1024) * 1.5) + 64 * 1024;
        const raw = await readBody(req, bodyLimit);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }

        const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;
        // 先校验音频载荷与 ASR 配置，确认合法再扣减免费额度（避免非法请求白烧额度）
        const audioCheck = validateAudioPayload({
          audioBase64: payload.audioBase64,
          mimeType: payload.mimeType,
          maxBytes: config.maxAudioBytes
        });
        if (!audioCheck.ok) {
          return sendJSON(res, audioCheck.status || 400, { ok: false, error: audioCheck.error });
        }

        const resolved = resolveASRProvider(customAI, config, { allowLoopback });
        if (!resolved.ok || !resolved.provider) {
          return sendJSON(res, 400, { ok: false, error: resolved.error || '未配置云端语音转写服务' });
        }

        // 消耗服务端 ASR_API_KEY 时统一计入限流，防止公网刷接口
        if (!resolved.provider.isCustom) {
          const check = limiter.consume(ip);
          if (!check.allowed) {
            return sendJSON(res, check.status || 429, {
              ok: false,
              error: check.reason || '今日免费语音体验额度已用完，可在 AI 设置填入自有硅基流动 Key 继续使用',
              quota: check.quota
            });
          }
        }

        const abortCtrl = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortCtrl.abort();
        });

        try {
          const result = await transcribeAudio({
            audioBase64: payload.audioBase64,
            mimeType: payload.mimeType,
            customAI,
            config,
            fetchImpl,
            signal: abortCtrl.signal,
            allowLoopback
          });
          return sendJSON(res, 200, {
            ok: true,
            text: result.text,
            usedModel: result.usedModel
          });
        } catch (err) {
          return sendJSON(res, err?.status || 502, {
            ok: false,
            error: err?.message || '语音转写失败'
          });
        }
      }

      if (pathname === '/api/mcp' && method === 'POST') {
        const raw = await readBody(req, 512 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          });
        }

        // 先校验工作区头、全局鉴权与基础 JSON-RPC 结构，确认真实写工具且参数有效再 createIfMissing 淘汰
        const wsHead = parseWorkspaceHeader(req);
        if (!wsHead.ok) {
          return sendJSON(res, 400, {
            jsonrpc: '2.0',
            id: payload?.id ?? null,
            error: { code: -32602, message: wsHead.error }
          });
        }
        if (wsHead.isGlobal) {
          const authCheck = verifyIngestAuth(req, config, allowLoopback, '/api/mcp');
          if (!authCheck.ok) {
            return sendJSON(res, authCheck.status, {
              jsonrpc: '2.0',
              id: payload?.id ?? null,
              error: { code: -32001, message: authCheck.error }
            });
          }
        }

        const toolName = payload?.method === 'tools/call' ? payload?.params?.name : '';
        const toolArgs = payload?.params?.arguments && typeof payload?.params?.arguments === 'object'
          ? payload.params.arguments
          : {};
        const validWriteExtract = payload?.jsonrpc === '2.0'
          && toolName === 'extract_from_text'
          && typeof toolArgs.text === 'string'
          && Boolean(toolArgs.text.trim())
          && toolArgs.text.trim().length <= config.maxTextChars;

        // 绝不因 update_todo 或零新增的 extract_from_text 提前创建并淘汰磁盘访客空间；
        // 先以 createIfMissing: false 读取，仅在 extract_from_text 真正写入新条目时惰性创建工作区。
        const ws = await resolveWorkspaceStorage(req, { createIfMissing: false });
        if (!ws.ok) {
          return sendJSON(res, 400, {
            jsonrpc: '2.0',
            id: payload?.id ?? null,
            error: { code: -32602, message: ws.error }
          });
        }

        let didLazyWrite = false;
        const mcpStorage = ws.storage || {
          read: async () => createDefaultStore(),
          update: async (mutator) => {
            if (!validWriteExtract) {
              const draft = createDefaultStore();
              const next = await mutator(draft);
              return next || draft;
            }
            const created = await resolveWorkspaceStorage(req, { createIfMissing: true });
            if (!created.ok || !created.storage) {
              throw new Error(created.error || '无法初始化工作区');
            }
            didLazyWrite = true;
            return created.storage.update(mutator);
          }
        };

        const mcpAbortCtrl = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) mcpAbortCtrl.abort();
        });

        const resp = await handleMcpRequest(payload, {
          storage: mcpStorage,
          maxTextChars: config.maxTextChars,
          extractFn: async (text, opts = {}) => {
            if (config.deepseekApiKey) {
              const check = limiter.consume(ip);
              if (check.allowed) {
                return runExtractPipeline({
                  text,
                  groupId: opts.groupId || 'default',
                  config,
                  fetchImpl,
                  signal: mcpAbortCtrl.signal,
                  allowLoopback
                });
              }
            }
            const local = extractAll(text);
            return { items: local.items, dupes: local.deduped || 0, dropped: 0, usedModel: 'local-rules', fallback: true };
          },
          digestFn: generateDigest
        });

        if (didLazyWrite && ws.id) {
          await pruneWorkspaceFilesIfNeeded(ws.id, { targetCount: MAX_WORKSPACE_FILES });
        }

        if (resp === null) {
          res.writeHead(204);
          res.end();
          return;
        }
        return sendJSON(res, 200, resp);
      }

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
