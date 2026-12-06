// 话里有事 v2 轻量全栈 Node.js 后端入口（零外部依赖）
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, getConfig } from './env.js';
import { createStorage } from './storage.js';
import { createRateLimiter } from './ratelimit.js';
import { sendSSE, runExtractPipeline } from './agent.js';
import { runVisionPipeline } from './vision.js';
import { extractAll } from '../src/rules/extractor.js';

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
  'config.example.json'
]);
const ALLOWED_DIRS = new Set(['src']);

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || '127.0.0.1';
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

export function createAppServer(options = {}) {
  const rootDir = path.resolve(options.rootDir || DEFAULT_ROOT);
  const config = getConfig(options.config);
  const dataFile = options.dataFile || path.join(rootDir, 'data', 'store.json');
  const storage = createStorage(dataFile);
  const limiter = createRateLimiter({
    dailyIpLimit: config.dailyIpLimit,
    dailyGlobalLimit: config.dailyGlobalLimit
  });
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // ---- API 路由 ----
      if (pathname === '/api/health' && method === 'GET') {
        const ip = getClientIp(req);
        return sendJSON(res, 200, {
          ok: true,
          version: '2.0.0',
          hasServerKey: Boolean(config.deepseekApiKey),
          defaultModel: config.aiModel,
          quota: limiter.getQuota(ip)
        });
      }

      if (pathname === '/api/workspaces' && method === 'GET') {
        const data = await storage.read();
        return sendJSON(res, 200, data);
      }

      if (pathname === '/api/workspaces' && method === 'PUT') {
        const raw = await readBody(req, 2 * 1024 * 1024);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }
        const saved = await storage.write(payload);
        return sendJSON(res, 200, { ok: true, data: saved });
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
        const customAI = payload.customAI && typeof payload.customAI === 'object' ? payload.customAI : null;
        const hasValidCustomAI = Boolean(
          customAI && customAI.baseUrl && customAI.model && (customAI.key || customAI.provider === 'ollama')
        );

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        const ip = getClientIp(req);
        let quotaRemaining = limiter.getQuota(ip).ipRemaining;

        // 仅在使用服务端 Key 时消耗免费体验额度；用户自填 Key 不受服务端限流
        if (!hasValidCustomAI && config.deepseekApiKey) {
          const check = limiter.consume(ip);
          quotaRemaining = check.quota.ipRemaining;
          if (!check.allowed) {
            const local = extractAll(text);
            const items = local.items.map((it) => ({ ...it, groupId, origin: it.origin || 'rule' }));
            sendSSE(res, 'step', {
              stage: 'prefilter',
              status: 'done',
              summary: `本地规则预筛命中 ${items.length} 条候选`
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
            sendSSE(res, 'step', {
              stage: 'verify',
              status: 'done',
              summary: `本地规则直接提取 ${items.length} 条待办`
            });
            sendSSE(res, 'done', {
              total: items.length,
              dropped: 0,
              dupes: local.deduped,
              usedModel: 'local-rules',
              fallback: true,
              quotaRemaining: 0
            });
            res.end();
            return;
          }
        }

        const abortCtrl = new AbortController();
        req.on('close', () => abortCtrl.abort());

        const result = await runExtractPipeline({
          text,
          groupId,
          customAI: hasValidCustomAI ? customAI : null,
          config,
          fetchImpl,
          signal: abortCtrl.signal,
          onEvent: (event, data) => sendSSE(res, event, data)
        });

        sendSSE(res, 'done', {
          total: result.items.length,
          dropped: result.dropped,
          dupes: result.dupes,
          usedModel: result.usedModel,
          fallback: result.fallback,
          quotaRemaining
        });
        res.end();
        return;
      }

      if (pathname === '/api/extract/vision' && method === 'POST') {
        const maxBodyBytes = Math.ceil(config.maxImageBytes * 1.6) + 128 * 1024;
        const raw = await readBody(req, maxBodyBytes);
        let payload;
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          return sendJSON(res, 400, { ok: false, error: '无效的 JSON 数据' });
        }
        const imageDataUrl = String(payload.imageDataUrl || '');
        if (!imageDataUrl.trim()) {
          return sendJSON(res, 400, { ok: false, error: '缺少截图数据 imageDataUrl' });
        }
        const groupId = String(payload.groupId || 'default').trim() || 'default';
        const customAI = payload.customAI && typeof payload.customAI === 'object' ? payload.customAI : null;
        const hasValidCustomAI = Boolean(
          customAI && customAI.baseUrl && customAI.model && (customAI.key || customAI.provider === 'ollama')
        );

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        const ip = getClientIp(req);
        let quotaRemaining = limiter.getQuota(ip).ipRemaining;

        if (!hasValidCustomAI && config.deepseekApiKey) {
          const check = limiter.consume(ip);
          quotaRemaining = check.quota.ipRemaining;
          if (!check.allowed) {
            sendSSE(res, 'step', { stage: 'prefilter', status: 'done', summary: '截图已接收' });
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
        req.on('close', () => abortCtrl.abort());

        const result = await runVisionPipeline({
          imageDataUrl,
          groupId,
          customAI: hasValidCustomAI ? customAI : null,
          config,
          fetchImpl,
          signal: abortCtrl.signal,
          onEvent: (event, data) => sendSSE(res, event, data)
        });

        sendSSE(res, 'done', {
          total: result.items.length,
          dropped: result.dropped,
          dupes: result.dupes,
          usedModel: result.usedModel,
          fallback: result.fallback,
          transcript: result.transcript,
          quotaRemaining
        });
        res.end();
        return;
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
