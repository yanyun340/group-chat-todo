// HTTP 响应、代理 IP 解析、鉴权、请求体读取、静态路径安全校验与工作区双写合并工具（零外部依赖）
import path from 'node:path';
import crypto from 'node:crypto';
import { normalize } from '../src/rules/extractor.js';

export const MIME_TYPES = {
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

export function sendJSON(res, status, data) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

export const ALLOWED_TRUST_PROXY_HEADERS = new Set(['cf-connecting-ip', 'true-client-ip']);

export function getClientIp(req, trustProxy = false, trustProxyHops = 1, trustProxyHeader = '') {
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

export function timingSafeEqualStr(a, b) {
  const aBuf = Buffer.from(String(a || ''), 'utf8');
  const bBuf = Buffer.from(String(b || ''), 'utf8');
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

export function verifyIngestAuth(req, config, allowLoopback, endpointName) {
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

export function hasCustomAIInput(customAI) {
  return Boolean(
    customAI && typeof customAI === 'object' && (
      String(customAI.baseUrl || '').trim() ||
      String(customAI.model || '').trim() ||
      String(customAI.key || '').trim()
    )
  );
}

export async function readBody(req, maxBytes = 2 * 1024 * 1024) {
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

export function resolveStaticPath(rootDir, pathname) {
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
export function mergeWorkspaceWithServer(current, payload) {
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
        if (it.cancelled === true) localIt.cancelled = true;
        else delete localIt.cancelled;
        if (it.state === 'todo' || it.state === 'confirm') localIt.state = it.state;
        if (typeof it.text === 'string' && it.text.trim()) localIt.text = it.text;
        if (it.deadline !== undefined) localIt.deadline = it.deadline;
        if (typeof it.messageDate === 'string') localIt.messageDate = it.messageDate;
        else if (it.messageDate === undefined) delete localIt.messageDate;
        if (typeof it.messageTimeLabel === 'string') localIt.messageTimeLabel = it.messageTimeLabel;
        else if (it.messageTimeLabel === undefined) delete localIt.messageTimeLabel;
        if (Array.isArray(it.reasons)) localIt.reasons = it.reasons.slice();
        if (typeof it.evidence === 'string') localIt.evidence = it.evidence;
        if (Array.isArray(it.history)) localIt.history = it.history.slice();
        else delete localIt.history;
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

