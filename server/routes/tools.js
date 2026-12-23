// 基准评测、自然语言流式日程助手、云端语音转写与 MCP JSON-RPC 2.0 路由
import path from 'node:path';
import { createDefaultStore } from '../storage.js';
import { sendJSON, readBody, verifyIngestAuth, hasCustomAIInput } from '../http-utils.js';
import { resolveLLMProvider } from '../llm.js';
import { sendSSE, runExtractPipeline } from '../agent.js';
import { generateDigest } from '../digest.js';
import { runBenchmark } from '../eval.js';
import { handleMcpRequest } from '../mcp.js';
import { runAssistantStream } from '../assistant.js';
import { validateAudioPayload, resolveASRProvider, transcribeAudio } from '../asr.js';
import { extractAll } from '../../src/rules/extractor.js';
import { resolveClientAnchorNow } from '../../src/rules/dates.js';

export async function handleToolRoutes(req, res, pathname, method, ctx) {
  const {
    rootDir,
    config,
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

  if (pathname === '/api/eval/run' && method === 'POST') {
    await (async () => {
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
    })();
    return true;
  }

  if (pathname === '/api/assistant/chat' && method === 'POST') {
    await (async () => {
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

      const anchorNow = new Date(resolveClientAnchorNow(payload.clientDate));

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
        now: anchorNow,
        onEvent: (event, data) => sendSSE(res, event, data)
      });
      res.end();
      return;
    })();
    return true;
  }

  if (pathname === '/api/assistant/transcribe' && method === 'POST') {
    await (async () => {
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
    })();
    return true;
  }

  if (pathname === '/api/mcp' && method === 'POST') {
    await (async () => {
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
    })();
    return true;
  }

  return false;
}
