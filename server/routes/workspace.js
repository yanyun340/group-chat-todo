// 工作区持久化、健康检查、.ics 导出、行动简报与外部 Webhook 推送路由
import { sendJSON, readBody, verifyIngestAuth, hasCustomAIInput, mergeWorkspaceWithServer } from '../http-utils.js';
import { MAX_VISION_IMAGES_FREE, MAX_VISION_IMAGES_CUSTOM, validateImageBatch, runMultiVisionPipeline } from '../vision.js';
import { generateICS } from '../ics.js';
import { generateDigest } from '../digest.js';
import { extractAll } from '../../src/rules/extractor.js';
import { findDuplicateTodo } from '../../src/rules/changes.js';
import { ensureCreatedHistory } from '../../src/rules/lifecycle.js';
import { ensureDueDates, resolveClientAnchorNow } from '../../src/rules/dates.js';

export async function handleWorkspaceRoutes(req, res, pathname, method, ctx) {
  const {
    config,
    storage,
    limiter,
    fetchImpl,
    ip,
    allowLoopback,
    MAX_WORKSPACE_FILES,
    parseWorkspaceHeader,
    resolveWorkspaceStorage,
    readWorkspaceForRequest,
    pruneWorkspaceFilesIfNeeded
  } = ctx;

  if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
    await (async () => {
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
    })();
    return true;
  }

  if (pathname === '/api/workspaces' && method === 'GET') {
    await (async () => {
      const ws = await readWorkspaceForRequest(req, { allowLoopback, endpointName: '/api/workspaces' });
      if (!ws.ok) return sendJSON(res, ws.status || 400, { ok: false, error: ws.error });
      return sendJSON(res, 200, ws.data);
    })();
    return true;
  }

  if (pathname === '/api/workspaces' && method === 'PUT') {
    await (async () => {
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
    })();
    return true;
  }

  if (pathname === '/api/export/ics' && method === 'POST') {
    await (async () => {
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
    })();
    return true;
  }

  if (pathname === '/api/digest' && method === 'POST') {
    await (async () => {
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

      let digestNow = null;
      if (typeof payload.now === 'number' && Number.isFinite(payload.now) && payload.now > 0) {
        digestNow = new Date(payload.now);
      } else if (typeof payload.now === 'string' && payload.now.trim()) {
        const parsedNow = new Date(payload.now.trim());
        if (!Number.isNaN(parsedNow.getTime())) digestNow = parsedNow;
      }
      if (!digestNow) {
        digestNow = new Date(resolveClientAnchorNow(payload.clientDate));
      }

      const result = generateDigest(items, {
        scope,
        groupId,
        groups,
        now: digestNow
      });
      return sendJSON(res, 200, { ok: true, ...result });
    })();
    return true;
  }

  if (pathname === '/api/ingest' && method === 'POST') {
    await (async () => {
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
          const globalCost = rawImages.length > 1 ? rawImages.length + 1 : 1;
          const check = limiter.consume(ip, { ipCost: 1, globalCost });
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

        addedItems = [];
        skipped = 0;
        for (const it of extracted) {
          if (findDuplicateTodo(store.items, it, { groupId: targetGroupId })) {
            skipped++;
            continue;
          }
          ensureCreatedHistory(it, { now });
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
    })();
    return true;
  }

  return false;
}
