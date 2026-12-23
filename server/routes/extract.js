// 模型连接测试、文本三步流式提取与多模态截图/长图分片识图路由
import { sendJSON, readBody, hasCustomAIInput } from '../http-utils.js';
import { resolveLLMProvider, assertSafeRemoteHost, createTimedAbort, formatUpstreamHttpError } from '../llm.js';
import { sendSSE, runExtractPipeline } from '../agent.js';
import { validateImageDataUrl, validateImageBatch, runVisionPipeline, runMultiVisionPipeline, MAX_VISION_IMAGES_FREE, MAX_VISION_IMAGES_CUSTOM } from '../vision.js';
import { extractAll } from '../../src/rules/extractor.js';
import { resolveClientAnchorNow } from '../../src/rules/dates.js';
import { detectChatChanges, filterRedundantExtractedItems } from '../../src/rules/changes.js';

function sanitizeExistingItems(raw, maxCount = 200) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, maxCount)
    .filter((it) => it && typeof it === 'object'
      && typeof it.id === 'string' && it.id.trim()
      && typeof it.text === 'string' && it.text.trim())
    .map((it) => ({
      id: it.id.trim().slice(0, 64),
      text: it.text.trim().slice(0, 200),
      deadline: typeof it.deadline === 'string' ? it.deadline.slice(0, 40) : null,
      dueDate: typeof it.dueDate === 'string' ? it.dueDate.slice(0, 16) : null,
      groupId: typeof it.groupId === 'string' ? it.groupId.slice(0, 48) : 'default',
      done: it.done === true,
      cancelled: it.cancelled === true
    }));
}

export async function handleExtractRoutes(req, res, pathname, method, ctx) {
  const {
    config,
    limiter,
    fetchImpl,
    ip,
    allowLoopback,
    checkAiTestRateLimit,
    visionUploadGate
  } = ctx;

  if (pathname === '/api/ai/test' && method === 'POST') {
    await (async () => {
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
        max_tokens: 256,
        messages: [
          { role: 'system', content: '你是连通性测试。只输出一个 json 对象 {"ok":true}。' },
          { role: 'user', content: '请回复 {"ok":true}' }
        ]
      };
      if (provider.provider !== 'ollama') body.response_format = { type: 'json_object' };

      const clientAbort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) clientAbort.abort();
      });
      const timedAbort = createTimedAbort(clientAbort.signal, 15000, '连接测试超时');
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
    })();
    return true;
  }

  if (pathname === '/api/extract/stream' && method === 'POST') {
    await (async () => {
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
      const anchorNow = resolveClientAnchorNow(payload.clientDate);
      const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;
      const existingItems = sanitizeExistingItems(payload.existingItems, 200);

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
          const local = extractAll(clipped, { now: anchorNow });
          const changes = detectChatChanges(clipped, existingItems, { groupId, now: anchorNow });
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
            quotaRemaining: check.quota.ipRemaining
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
        now: anchorNow,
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
    })();
    return true;
  }

  if (pathname === '/api/extract/vision' && method === 'POST') {
    await (async () => {
      const maxBodyBytes = Math.min(
        12 * 1024 * 1024,
        Math.ceil(config.maxImageBytes * 1.35 * MAX_VISION_IMAGES_CUSTOM) + 256 * 1024
      );
      const contentLen = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(contentLen) && contentLen > maxBodyBytes) {
        return sendJSON(res, 413, { ok: false, error: '截图请求体超过上限（最多 12 MB），请减少截图数量或压缩后重试' });
      }
      if (!visionUploadGate.tryAcquire()) {
        return sendJSON(res, 429, { ok: false, error: '当前识图请求较多，请稍候片刻重试' });
      }
      let raw;
      try {
        raw = await readBody(req, maxBodyBytes);
      } finally {
        visionUploadGate.release();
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
      const anchorNow = resolveClientAnchorNow(payload.clientDate);
      const customAI = hasCustomAIInput(payload.customAI) ? payload.customAI : null;
      const existingItems = sanitizeExistingItems(payload.existingItems, 80);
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
        // 单 IP 仍仅扣 1 额保留长截图体验，全局额度按真实上游调用次数（slices + 1）扣减以严格封顶日账单
        const globalCost = rawImages.length > 1 ? rawImages.length + 1 : 1;
        const check = limiter.consume(ip, { ipCost: 1, globalCost });
        quotaRemaining = check.quota.ipRemaining;
        if (!check.allowed) {
          sendSSE(res, 'step', { stage: 'prefilter', status: 'done', summary: `已接收 ${rawImages.length} 张截图` });
          sendSSE(res, 'step', { stage: 'llm', status: 'skipped', summary: '今日免费体验额度已用完' });
          sendSSE(res, 'fallback', { reason: check.reason, quota: check.quota });
          sendSSE(res, 'step', { stage: 'verify', status: 'done', summary: '请填写自有 API Key 后重试识图，或改用文字粘贴' });
          sendSSE(res, 'done', {
            total: 0,
            changes: 0,
            dropped: 0,
            dupes: 0,
            usedModel: 'none',
            fallback: true,
            quotaRemaining: check.quota.ipRemaining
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
          existingItems,
          customAI,
          config,
          fetchImpl,
          signal: abortCtrl.signal,
          allowLoopback,
          now: anchorNow,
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
          now: anchorNow,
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
          transcript: result.transcript,
          sliceCount: rawImages.length,
          dedupedLines: result.dedupedLines || 0,
          quotaRemaining
        });
      }
      res.end();
      return;
    })();
    return true;
  }

  return false;
}
