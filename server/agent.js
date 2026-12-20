// 话里有事 v2 三步流式 Agent 管线（规则预筛 -> AI SSE 流式提取 -> 逐字原文证据校验）
import { extractAll, parseHeaderLine, normalize, looksLikePromptInjection } from '../src/rules/extractor.js';
import { parseChatTimestampLine } from '../src/rules/dates.js';
import { detectChatChanges, filterRedundantExtractedItems } from '../src/rules/changes.js';
import { verifyAIItem, parseAndVerifyAIItems } from '../src/rules/evidence.js';
import { buildAIExtractPrompt } from '../src/rules/prompts.js';
import {
  resolveLLMProvider,
  assertSafeRemoteHost,
  createTimedAbort,
  consumeOpenAIChatStream,
  formatUpstreamHttpError
} from './llm.js';

export { buildAIExtractPrompt as buildAgentExtractPrompt };

/**
 * 统一 SSE 写帧工具（供 M2 / M3 vision / M5 assistant 共用）。
 */
export function sendSSE(res, event, data) {
  if (!res || res.writableEnded || res.destroyed) return false;
  const payload = typeof data === 'string' ? data : JSON.stringify(data ?? {});
  res.write(`event: ${event}\ndata: ${payload}\n\n`);
  return true;
}

function countMessageLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  let count = 0;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (parseChatTimestampLine(trimmed)) continue;
    if (parseHeaderLine(trimmed)) continue;
    count += 1;
  }
  return count;
}

/**
 * 增量扫描流式 JSON 字符串中 "items": [ ... ] 内已闭合的完整对象，
 * 使前端可以在大模型仍在生成时逐条收到通过原文校验的待办。
 */
function createIncrementalItemScanner() {
  let cursor = 0;
  let inItemsArray = false;
  let finished = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  return function scan(buffer) {
    const completed = [];
    if (finished) return completed;
    if (!inItemsArray) {
      const idx = buffer.indexOf('"items"');
      if (idx < 0) return completed;
      const bracket = buffer.indexOf('[', idx + 7);
      if (bracket < 0) return completed;
      inItemsArray = true;
      cursor = bracket + 1;
    }

    for (let i = cursor; i < buffer.length; i++) {
      const ch = buffer[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        if (depth === 0) objStart = i;
        depth += 1;
      } else if (ch === '}') {
        if (depth > 0) depth -= 1;
        if (depth === 0 && objStart >= 0) {
          const slice = buffer.slice(objStart, i + 1);
          try {
            completed.push(JSON.parse(slice));
          } catch { /* 等待最终全量解析 */ }
          objStart = -1;
        }
      } else if (ch === ']' && depth === 0) {
        finished = true;
        cursor = i + 1;
        return completed;
      }
    }
    cursor = buffer.length;
    return completed;
  };
}

/**
 * 三步流式提取管线：
 * Step 1 规则预筛 -> Step 2 deepseek-flash SSE 流式提取 -> Step 3 逐字证据校验
 * 支持 onEvent(event, data) 实时推流，同时返回汇总对象供 M5 eval / mcp 复用。
 */
export async function runExtractPipeline({
  text,
  groupId = 'default',
  existingItems = [],
  customAI = null,
  config = {},
  onEvent = () => {},
  fetchImpl = globalThis.fetch,
  lookupImpl = null,
  signal = null,
  timeoutMs = 65000,
  allowLoopback = true,
  now = Date.now()
} = {}) {
  const anchorNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const maxChars = Number(config.maxTextChars) > 0 ? Number(config.maxTextChars) : 6000;
  let chat = String(text || '');
  let truncated = false;
  if (chat.length > maxChars) {
    chat = chat.slice(0, maxChars);
    truncated = true;
  }

  // ---- Step 1: 本地规则预筛 ----
  onEvent('step', {
    stage: 'prefilter',
    status: 'running',
    summary: '正在扫描群聊并预筛闲聊/取消通知…'
  });

  const totalLines = countMessageLines(chat);
  const local = extractAll(chat, { now: anchorNow });
  const candidateCount = local.items.length;
  const filteredCount = Math.max(0, totalLines - candidateCount);
  const prefilterStats = {
    totalLines,
    candidateCount,
    filteredCount,
    deduped: local.deduped,
    truncated,
    maxChars
  };

  onEvent('step', {
    stage: 'prefilter',
    status: 'done',
    summary: `扫描 ${totalLines} 行 → 筛除 ${filteredCount} 条闲聊/取消，保留 ${candidateCount} 条规则候选${truncated ? `（已截取前 ${maxChars} 字）` : ''}`,
    stats: prefilterStats
  });

  const detectedChanges = detectChatChanges(chat, existingItems, { groupId, now: anchorNow });

  const emitLocalFallback = (reason, { resetStream = false } = {}) => {
    const rawItems = local.items.map((it) => ({ ...it, groupId, origin: it.origin || 'rule' }));
    const items = filterRedundantExtractedItems(rawItems, detectedChanges);
    onEvent('step', {
      stage: 'llm',
      status: 'skipped',
      summary: '已切换本地规则引擎'
    });
    onEvent('fallback', resetStream ? { reason, resetStream: true } : { reason });
    for (const item of items) {
      onEvent('item', { item });
    }
    if (detectedChanges.length) {
      onEvent('changes', { changes: detectedChanges });
    }
    onEvent('step', {
      stage: 'verify',
      status: 'done',
      summary: detectedChanges.length
        ? `本地规则提取 ${items.length} 条待办，并检测到 ${detectedChanges.length} 条群聊变更`
        : `本地规则直接提取 ${items.length} 条待办`
    });
    return {
      items,
      changes: detectedChanges,
      dropped: 0,
      dupes: local.deduped,
      droppedSamples: [],
      usedModel: 'local-rules',
      fallback: true,
      resetStream,
      prefilterStats
    };
  };

  // ---- Step 2: AI 流式推理 ----
  const resolved = resolveLLMProvider(customAI, config, { allowLoopback });
  if (!resolved.ok || !resolved.provider) {
    return emitLocalFallback(resolved.error || '未配置 API Key，已自动切回本地规则引擎');
  }
  const provider = resolved.provider;

  onEvent('step', {
    stage: 'llm',
    status: 'running',
    summary: `正在调用 ${provider.model} 流式整理待办…`
  });

  // Step 1 防注入清洗：置空命中提示词注入攻击的整行再送入 LLM（保留行号位置，Step 3 仍按原 chat 双重兜底校验）
  const sanitizedChat = chat
    .split(/\r?\n/)
    .map((ln) => (looksLikePromptInjection(ln) ? '' : ln))
    .join('\n');
  const { system, user } = buildAIExtractPrompt(sanitizedChat);
  const reqBody = {
    model: provider.model,
    temperature: 0,
    stream: true,
    max_tokens: 8192,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]
  };
  if (provider.provider !== 'ollama') {
    reqBody.response_format = { type: 'json_object' };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (provider.key) headers.Authorization = `Bearer ${provider.key}`;

  const timedAbort = createTimedAbort(signal, timeoutMs, 'AI 请求超时');

  let fullContent = '';
  let sawReasoning = false;
  let finishReason = '';
  let thoughtBuf = '';
  const emittedByKey = new Map();
  const scanner = createIncrementalItemScanner();

  const flushThought = (force = false) => {
    if (!thoughtBuf) return;
    if (force || thoughtBuf.length >= 16 || /[。！？\n；;]/.test(thoughtBuf)) {
      onEvent('thought', { delta: thoughtBuf });
      thoughtBuf = '';
    }
  };

  try {
    if (fetchImpl === globalThis.fetch || typeof lookupImpl === 'function') {
      await assertSafeRemoteHost(provider.endpoint, {
        allowLoopback,
        ...(typeof lookupImpl === 'function' ? { lookupImpl } : {})
      });
    }
    const res = await fetchImpl(provider.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      redirect: 'manual',
      signal: timedAbort.signal
    });

    if (!res.ok) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = errJson?.error?.message || errJson?.error?.code || '';
      } catch { /* 非 JSON 错误体 */ }
      throw new Error(formatUpstreamHttpError(res.status, detail));
    }

    await consumeOpenAIChatStream(res, {
      onReasoning: (delta) => {
        sawReasoning = true;
        thoughtBuf += delta;
        flushThought(false);
      },
      onFinishReason: (reason) => {
        finishReason = reason;
      },
      onContent: (delta) => {
        fullContent += delta;
        const objs = scanner(fullContent);
        for (const obj of objs) {
          const verified = verifyAIItem(obj, chat, { origin: 'ai-text', now: anchorNow });
          if (!verified) continue;
          if (detectedChanges.length && !filterRedundantExtractedItems([verified], detectedChanges).length) {
            continue;
          }
          const key = `${verified.messageDate || ''}::${normalize(verified.text)}`;
          if (emittedByKey.has(key)) continue;
          verified.groupId = groupId;
          emittedByKey.set(key, verified);
          if (!sawReasoning) {
            onEvent('thought', {
              delta: `已识别待办「${verified.text.slice(0, 28)}」${verified.deadline ? '（' + verified.deadline + '）' : ''}…\n`
            });
          }
          onEvent('item', { item: verified });
        }
      }
    });

    flushThought(true);

    if (!fullContent.trim()) {
      if (finishReason === 'length' || sawReasoning) {
        throw new Error('模型思考过程过长触发输出上限，未返回 JSON（建议缩短单次粘贴字数或分段提取）');
      }
      throw new Error('模型返回内容为空');
    }

    onEvent('step', {
      stage: 'llm',
      status: 'done',
      summary: `${provider.model} 流式生成完成`
    });
  } catch (err) {
    if (timedAbort.isClientAborted()) {
      return {
        items: Array.from(emittedByKey.values()),
        dropped: 0,
        dupes: 0,
        droppedSamples: [],
        usedModel: provider.model,
        fallback: false,
        aborted: true,
        prefilterStats
      };
    }
    const msg = (timedAbort.isTimedOut() || err?.name === 'AbortError')
      ? 'AI 请求超时'
      : (err?.message || '上游模型调用失败');
    return emitLocalFallback(`AI 调用失败（${msg}），已自动切回本地规则引擎`, { resetStream: emittedByKey.size > 0 });
  } finally {
    timedAbort.cleanup();
  }

  // ---- Step 3: 逐字原文证据校验与幻觉拦截 ----
  onEvent('step', {
    stage: 'verify',
    status: 'running',
    summary: '正在逐字核对原文证据并拦截无依据条目…'
  });

  let parsed;
  try {
    parsed = parseAndVerifyAIItems(fullContent, chat, { origin: 'ai-text', now: anchorNow });
  } catch (err) {
    return emitLocalFallback(`AI 输出格式异常（${err.message}），已自动切回本地规则引擎`, { resetStream: emittedByKey.size > 0 });
  }

  // 复用增量阶段已推送条目的同一 id，避免 SSE 下发 id 与返回值 id 分裂
  const verifiedFiltered = filterRedundantExtractedItems(parsed.items, detectedChanges);
  const finalItems = verifiedFiltered.map((it) => {
    const key = `${it.messageDate || ''}::${normalize(it.text)}`;
    const prev = emittedByKey.get(key);
    const item = prev ? { ...it, id: prev.id, groupId } : { ...it, groupId };
    if (!prev) {
      emittedByKey.set(key, item);
      onEvent('item', { item });
    }
    return item;
  });

  if (detectedChanges.length) {
    onEvent('changes', { changes: detectedChanges });
  }

  if (parsed.dropped > 0) {
    onEvent('hallucination', {
      dropped: parsed.dropped,
      samples: parsed.droppedSamples
    });
  }

  onEvent('step', {
    stage: 'verify',
    status: 'done',
    summary: parsed.dropped > 0
      ? `校验通过 ${finalItems.length} 条，已拦截 ${parsed.dropped} 条无依据幻觉${detectedChanges.length ? `，另检测到 ${detectedChanges.length} 条变更` : ''}`
      : `全部 ${finalItems.length} 条均通过逐字原文校验${detectedChanges.length ? `，另检测到 ${detectedChanges.length} 条群聊变更` : ''}`,
    passed: finalItems.length,
    dropped: parsed.dropped
  });

  return {
    items: finalItems,
    changes: detectedChanges,
    dropped: parsed.dropped,
    dupes: parsed.dupes,
    droppedSamples: parsed.droppedSamples,
    usedModel: provider.model,
    fallback: false,
    prefilterStats
  };
}
