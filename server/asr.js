// 云端语音转写层（零外部依赖，复用 server/llm.js 安全校验、重定向拦截与超时控制）
// 默认对接硅基流动免费模型 FunAudioLLM/SenseVoiceSmall，兼容 OpenAI /audio/transcriptions 标准接口。
import { validateBaseUrl, assertSafeRemoteHost, createTimedAbort, formatUpstreamHttpError } from './llm.js';

const ALLOWED_AUDIO_MIMES = new Map([
  ['audio/webm', { mime: 'audio/webm', ext: 'webm' }],
  ['audio/ogg', { mime: 'audio/ogg', ext: 'ogg' }],
  ['audio/mp4', { mime: 'audio/mp4', ext: 'm4a' }],
  ['audio/x-m4a', { mime: 'audio/mp4', ext: 'm4a' }],
  ['audio/mpeg', { mime: 'audio/mpeg', ext: 'mp3' }],
  ['audio/mp3', { mime: 'audio/mpeg', ext: 'mp3' }],
  ['audio/wav', { mime: 'audio/wav', ext: 'wav' }],
  ['audio/wave', { mime: 'audio/wav', ext: 'wav' }],
  ['audio/x-wav', { mime: 'audio/wav', ext: 'wav' }]
]);

const CUSTOM_ASR_DEFAULTS = {
  siliconflow: {
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/SenseVoiceSmall'
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1'
  }
};

export function buildTranscriptionEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/audio\/transcriptions$/.test(base)) return base;
  return `${base}/audio/transcriptions`;
}

/**
 * 校验并解码前端传来的 Base64 音频载荷。
 */
export function validateAudioPayload({ audioBase64, mimeType, maxBytes = 2 * 1024 * 1024 } = {}) {
  const rawMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
  const mimeInfo = ALLOWED_AUDIO_MIMES.get(rawMime);
  if (!mimeInfo) {
    return {
      ok: false,
      status: 400,
      error: `不支持的音频格式（${rawMime || '未知'}），仅支持 webm / ogg / m4a / mp3 / wav`
    };
  }

  let b64 = String(audioBase64 || '').trim();
  if (!b64) {
    return { ok: false, status: 400, error: '未收到录音数据，请重新录制' };
  }
  const commaIdx = b64.indexOf(',');
  if (b64.startsWith('data:') && commaIdx !== -1) {
    b64 = b64.slice(commaIdx + 1).trim();
  }
  b64 = b64.replace(/\s+/g, '');
  if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return { ok: false, status: 400, error: '录音数据编码格式无效' };
  }

  // 先做长度粗估，避免超大 Base64 占用过多解码内存
  const estBytes = Math.floor((b64.length * 3) / 4);
  if (estBytes > maxBytes + 16) {
    return {
      ok: false,
      status: 413,
      error: `录音体积超过上限（最大 ${Math.round(maxBytes / (1024 * 1024) * 10) / 10} MB），请缩短录音时长后重试`
    };
  }

  const buffer = Buffer.from(b64, 'base64');
  if (!buffer.length) {
    return { ok: false, status: 400, error: '录音内容为空，请靠近麦克风重试' };
  }
  if (buffer.length > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `录音体积超过上限（最大 ${Math.round(maxBytes / (1024 * 1024) * 10) / 10} MB），请缩短录音时长后重试`
    };
  }

  return {
    ok: true,
    buffer,
    mime: mimeInfo.mime,
    ext: mimeInfo.ext,
    bytes: buffer.length
  };
}

/**
 * 解析云端 ASR 服务商配置。
 * 安全红线：
 * 1. 绝不借用 config.deepseekApiKey（DeepSeek 不提供音频转写且密钥须隔离）。
 * 2. 一旦用户使用自定义 siliconflow/openai Key，优先按用户配置并严格过 validateBaseUrl SSRF 校验；
 *    未传可用自定义 ASR Key 时，回退服务端独立配置的 ASR_API_KEY。
 */
export function resolveASRProvider(customAI, config = {}, { allowLoopback = true } = {}) {
  const customProvider = String(customAI?.provider || '').trim().toLowerCase();
  const customKey = String(customAI?.key || '').trim();
  const customDefault = CUSTOM_ASR_DEFAULTS[customProvider];

  if (customDefault && customKey) {
    const rawBase = String(customAI?.baseUrl || customDefault.baseUrl).trim();
    const urlCheck = validateBaseUrl(rawBase, { allowLoopback });
    if (!urlCheck.ok) {
      return { ok: false, provider: null, error: urlCheck.error };
    }
    return {
      ok: true,
      provider: {
        provider: customProvider,
        endpoint: buildTranscriptionEndpoint(urlCheck.url),
        model: customDefault.model,
        key: customKey,
        isCustom: true
      },
      error: ''
    };
  }

  const serverKey = String(config?.asrApiKey || '').trim();
  if (serverKey) {
    const serverBase = String(config?.asrBaseUrl || 'https://api.siliconflow.cn/v1').trim();
    const urlCheck = validateBaseUrl(serverBase, { allowLoopback: true });
    if (!urlCheck.ok) {
      return { ok: false, provider: null, error: `服务端 ASR 地址无效：${urlCheck.error}` };
    }
    const serverModel = String(config?.asrModel || 'FunAudioLLM/SenseVoiceSmall').trim() || 'FunAudioLLM/SenseVoiceSmall';
    return {
      ok: true,
      provider: {
        provider: 'server-asr',
        endpoint: buildTranscriptionEndpoint(urlCheck.url),
        model: serverModel,
        key: serverKey,
        isCustom: false
      },
      error: ''
    };
  }

  return {
    ok: false,
    provider: null,
    error: '服务端未配置 ASR_API_KEY，且未填写硅基流动 / OpenAI Key，暂无法使用云端语音转写'
  };
}

/**
 * 调用上游 OpenAI 兼容 /audio/transcriptions 接口将语音转为文字。
 */
export async function transcribeAudio({
  audioBase64,
  mimeType,
  customAI = null,
  config = {},
  fetchImpl = globalThis.fetch,
  lookupImpl = null,
  signal = null,
  allowLoopback = true,
  timeoutMs = 25000
} = {}) {
  const maxBytes = Number(config?.maxAudioBytes) > 0 ? Number(config.maxAudioBytes) : 2 * 1024 * 1024;
  const audio = validateAudioPayload({ audioBase64, mimeType, maxBytes });
  if (!audio.ok) {
    const err = new Error(audio.error);
    err.status = audio.status;
    throw err;
  }

  const resolved = resolveASRProvider(customAI, config, { allowLoopback });
  if (!resolved.ok || !resolved.provider) {
    const err = new Error(resolved.error || '未配置云端语音转写服务');
    err.status = 400;
    throw err;
  }

  if (typeof fetchImpl !== 'function') {
    const err = new Error('当前运行时不支持网络请求');
    err.status = 500;
    throw err;
  }

  const provider = resolved.provider;
  const form = new FormData();
  const blob = new Blob([audio.buffer], { type: audio.mime });
  form.append('file', blob, `voice.${audio.ext}`);
  form.append('model', provider.model);

  const timedAbort = createTimedAbort(signal, timeoutMs, '语音转写请求超时');
  try {
    if (fetchImpl === globalThis.fetch || typeof lookupImpl === 'function') {
      await assertSafeRemoteHost(provider.endpoint, {
        allowLoopback: provider.isCustom ? allowLoopback : true,
        ...(typeof lookupImpl === 'function' ? { lookupImpl } : {})
      });
    }
    const resp = await fetchImpl(provider.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${provider.key}`
      },
      body: form,
      redirect: 'manual',
      signal: timedAbort.signal
    });

    if (!resp.ok) {
      let detail = '';
      try {
        const j = await resp.json();
        detail = j?.error?.message || j?.message || '';
      } catch { /* 非 JSON */ }
      const err = new Error(formatUpstreamHttpError(resp.status, detail));
      err.status = 502;
      throw err;
    }

    let data;
    try {
      data = await resp.json();
    } catch {
      const err = new Error('语音转写服务返回了非 JSON 响应');
      err.status = 502;
      throw err;
    }

    const text = String(data?.text || '').trim();
    return {
      text,
      usedModel: provider.model,
      isCustom: provider.isCustom
    };
  } catch (err) {
    if (err?.status) throw err;
    if (timedAbort.isTimedOut() || err?.name === 'AbortError') {
      const e = new Error('语音转写超时，请稍后重试');
      e.status = 504;
      throw e;
    }
    const e = new Error(err?.message || '语音转写服务连接失败');
    e.status = 502;
    throw e;
  } finally {
    timedAbort.cleanup();
  }
}
