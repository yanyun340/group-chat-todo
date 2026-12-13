// 话里有事 v2 多模态群聊截图识图管线（deepseek-flash Vision + 逐字转写证据校验）
import { extractAll } from '../src/rules/extractor.js';
import { parseAndVerifyAIItems } from '../src/rules/evidence.js';
import {
  resolveLLMProvider,
  assertSafeRemoteHost,
  createTimedAbort,
  consumeOpenAIChatStream,
  formatUpstreamHttpError
} from './llm.js';

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

export function validateImageDataUrl(imageDataUrl, maxImageBytes = 1572864) {
  const raw = String(imageDataUrl || '').trim();
  const m = raw.match(IMAGE_DATA_URL_RE);
  if (!m) {
    return { ok: false, error: '图片格式不支持，请粘贴或上传 PNG / JPG / WebP 截图' };
  }
  const mime = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
  const b64 = m[2].replace(/\s+/g, '');
  const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  const bytes = Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  if (bytes <= 0) {
    return { ok: false, error: '图片内容为空' };
  }
  if (bytes > maxImageBytes) {
    const limitKB = Math.round(maxImageBytes / 1024);
    const actualKB = Math.round(bytes / 1024);
    return { ok: false, error: `截图体积过大（${actualKB} KB，上限 ${limitKB} KB），请压缩或裁剪后再试` };
  }
  return {
    ok: true,
    mime: `image/${mime}`,
    bytes,
    normalizedUrl: `data:image/${mime};base64,${b64}`
  };
}

export function buildVisionPrompt() {
  return [
    '你是「话里有事」的群聊截图多模态待办提取器。',
    '请先忠实转写截图里的群聊文字为多行 transcript（格式：昵称 时间 内容，没有时间可只写昵称或正文），再严格从 transcript 中提取待办 items。',
    '',
    '硬性规则：',
    '1. transcript 必须忠实还原截图里可见的中文文字，不得凭空脑补截图外的内容。',
    '2. 每条 item 的 evidence 必须逐字复制自 transcript 中的一段连续文字，改写过的不算。',
    '3. text 为不超过 60 字的可执行中文待办；deadline 原样保留完整时间表达（如「12月16号（周三）15:00-18:00」，没有则留空）；source 填消息顶部的发言人昵称，绝不要填正文里的字段标签（如「⏰时间」「📍地点」）。',
    '4. type 只能是 task / reminder / request / note；relevant 仅在 @我/@全体成员/我班/全班 时为 true。state 只能是 todo 或 confirm：',
    '   - todo：必须完成或明确要求参加的任务/通知/会议，或群友明确约好且带时间的活动。',
    '   - confirm：拿不准/待定/个人随口表态，以及自愿/可选的宣传推广或开放式活动（如社团游园会、摊位打卡、集章领礼品、活动预告等含「欢迎前来」「等你来拿」「放松一下」「感兴趣可参加」「自愿报名」类招揽通知）——即使有明确时间、地点或「面向全体师生」，只要非强制参加一律放 confirm。',
    '5. 同一发言人紧接着发送的补充说明（如补充地点、携带物品、转发配套卡片或地图）应合并进前一条主待办的 text 中，不要单独拆成「地点补充」类零碎待办；问候、收到、闲聊、已取消事项不要提取。',
    '6. 只输出一个合法 JSON 对象，不要 markdown 代码块，不要额外解释。',
    '',
    '输出格式：',
    '{"transcript":"班长 09:15 明天下午5点前交高数作业\\n...","items":[{"text":"…","deadline":"","source":"…","type":"task","state":"todo","relevant":false,"evidence":"…","reasons":["…"],"reasoning":"…"}]}'
  ].join('\n');
}

function extractJSONObject(rawText) {
  let s = String(rawText || '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  return JSON.parse(s);
}

/**
 * 多模态群聊截图三步流式识别管线（复用 M2 SSE 事件契约）。
 */
export async function runVisionPipeline({
  imageDataUrl,
  groupId = 'default',
  customAI = null,
  config = {},
  onEvent = () => {},
  fetchImpl = globalThis.fetch,
  lookupImpl = null,
  signal = null,
  timeoutMs = 60000,
  allowLoopback = true
} = {}) {
  const maxBytes = Number(config.maxImageBytes) > 0 ? Number(config.maxImageBytes) : 1572864;

  // Step 1: 截图体积与格式预检
  onEvent('step', {
    stage: 'prefilter',
    status: 'running',
    summary: '正在校验截图格式与压缩体积…'
  });

  const check = validateImageDataUrl(imageDataUrl, maxBytes);
  if (!check.ok) {
    onEvent('step', { stage: 'prefilter', status: 'skipped', summary: check.error });
    onEvent('step', { stage: 'llm', status: 'skipped', summary: '截图预检未通过' });
    onEvent('fallback', { reason: check.error });
    onEvent('step', { stage: 'verify', status: 'done', summary: '未提取待办' });
    return {
      items: [],
      transcript: '',
      dropped: 0,
      dupes: 0,
      droppedSamples: [],
      usedModel: 'none',
      fallback: true
    };
  }

  const sizeKB = Math.max(1, Math.round(check.bytes / 1024));
  onEvent('step', {
    stage: 'prefilter',
    status: 'done',
    summary: `截图校验通过（${check.mime.replace('image/', '').toUpperCase()} · ${sizeKB} KB）`
  });

  const emitVisionFallback = (reason) => {
    onEvent('step', { stage: 'llm', status: 'skipped', summary: '未能调用视觉模型' });
    onEvent('fallback', { reason });
    onEvent('step', { stage: 'verify', status: 'done', summary: '离线模式请改用文字粘贴或拖入 .txt/.json 文件' });
    return {
      items: [],
      transcript: '',
      dropped: 0,
      dupes: 0,
      droppedSamples: [],
      usedModel: 'none',
      fallback: true
    };
  };

  // Step 2: 视觉模型流式识图
  const resolved = resolveLLMProvider(customAI, config, { allowLoopback });
  if (!resolved.ok || !resolved.provider) {
    return emitVisionFallback(
      resolved.error || '截图识图需要视觉模型 API Key（当前未配置 Key，离线时可复制文字或拖入 .txt/.json 文件）'
    );
  }
  const provider = resolved.provider;

  onEvent('step', {
    stage: 'llm',
    status: 'running',
    summary: `正在调用 ${provider.model} 识别截图文字与待办…`
  });

  const reqBody = {
    model: provider.model,
    temperature: 0,
    stream: true,
    max_tokens: 4000,
    messages: [
      { role: 'system', content: buildVisionPrompt() },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请识别这张群聊截图中的文字并提取待办，严格按 JSON 格式返回 transcript 与 items。' },
          { type: 'image_url', image_url: { url: check.normalizedUrl } }
        ]
      }
    ]
  };
  if (provider.provider !== 'ollama') {
    reqBody.response_format = { type: 'json_object' };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (provider.key) headers.Authorization = `Bearer ${provider.key}`;

  const timedAbort = createTimedAbort(signal, timeoutMs, '视觉模型请求超时');

  let fullContent = '';
  let thoughtBuf = '';
  let sawReasoning = false;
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
        const j = await res.json();
        detail = j?.error?.message || j?.error?.code || '';
      } catch { /* 非 JSON */ }
      throw new Error(formatUpstreamHttpError(res.status, detail));
    }

    await consumeOpenAIChatStream(res, {
      onReasoning: (delta) => {
        sawReasoning = true;
        thoughtBuf += delta;
        flushThought(false);
      },
      onContent: (delta) => {
        fullContent += delta;
      }
    });
    flushThought(true);

    if (!fullContent.trim()) {
      throw new Error('视觉模型返回内容为空');
    }

    onEvent('step', {
      stage: 'llm',
      status: 'done',
      summary: `${provider.model} 截图识别完成`
    });
  } catch (err) {
    if (timedAbort.isClientAborted()) {
      return {
        items: [],
        transcript: '',
        dropped: 0,
        dupes: 0,
        droppedSamples: [],
        usedModel: provider.model,
        fallback: false,
        aborted: true
      };
    }
    const msg = (timedAbort.isTimedOut() || err?.name === 'AbortError')
      ? '视觉模型请求超时'
      : (err?.message || '视觉模型调用失败');
    return emitVisionFallback(`截图识图失败（${msg}），可改用复制文字或拖入 .txt/.json 文件提取`);
  } finally {
    timedAbort.cleanup();
  }

  // Step 3: 转写文本核验 + 逐字原文证据校验
  onEvent('step', {
    stage: 'verify',
    status: 'running',
    summary: '正在核对截图转写原文并拦截无依据幻觉…'
  });

  let parsedObj;
  try {
    parsedObj = extractJSONObject(fullContent);
  } catch {
    return emitVisionFallback('视觉模型返回非 JSON 格式，请重试或改用文字粘贴');
  }

  const transcript = typeof parsedObj?.transcript === 'string' ? parsedObj.transcript.trim() : '';
  if (transcript) {
    onEvent('transcript', { text: transcript });
    if (!sawReasoning) {
      const lineCount = transcript.split(/\r?\n/).filter((l) => l.trim()).length;
      onEvent('thought', { delta: `已从截图转写 ${lineCount} 行群聊记录，正在逐字核对每条待办证据…` });
    }
  }

  let verified = { items: [], dropped: 0, dupes: 0, droppedSamples: [] };
  if (Array.isArray(parsedObj?.items) && transcript) {
    verified = parseAndVerifyAIItems(JSON.stringify({ items: parsedObj.items }), transcript, {
      origin: 'ai-vision'
    });
  } else if (transcript) {
    const local = extractAll(transcript);
    verified = {
      items: local.items.map((it) => ({ ...it, origin: 'ai-vision' })),
      dropped: 0,
      dupes: local.deduped,
      droppedSamples: []
    };
  }

  const finalItems = verified.items.map((it) => ({ ...it, groupId, origin: 'ai-vision' }));
  for (const item of finalItems) {
    onEvent('item', { item });
  }

  if (verified.dropped > 0) {
    onEvent('hallucination', {
      dropped: verified.dropped,
      samples: verified.droppedSamples
    });
  }

  onEvent('step', {
    stage: 'verify',
    status: 'done',
    summary: verified.dropped > 0
      ? `截图核验通过 ${finalItems.length} 条，已拦截 ${verified.dropped} 条无依据幻觉`
      : `截图核验通过 ${finalItems.length} 条待办`,
    passed: finalItems.length,
    dropped: verified.dropped
  });

  return {
    items: finalItems,
    transcript,
    dropped: verified.dropped,
    dupes: verified.dupes,
    droppedSamples: verified.droppedSamples,
    usedModel: provider.model,
    fallback: false
  };
}
