// 公共 LLM 调用与安全校验层（供 agent / vision / assistant / ai-test 共用，零外部依赖）
import dns from 'node:dns/promises';

const BLOCKED_HOSTS = new Set([
  '0.0.0.0',
  '::',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254'
]);

function normalizeHost(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isLoopbackHost(host) {
  const h = normalizeHost(host);
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

function extractMappedIpv4(host) {
  const h = normalizeHost(host);
  // IPv4-mapped (::ffff:a.b.c.d / ::ffff:xxxx:xxxx)、IPv4-translated (::ffff:0:a.b.c.d / ::ffff:0:xxxx:xxxx)、
  // IPv4-compatible (::a.b.c.d) 与 NAT64 (64:ff9b::a.b.c.d / 64:ff9b::xxxx:xxxx)
  const dotted = h.match(/^(?:::ffff:(?:0:)?|::|64:ff9b::)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  const hex = h.match(/^(?:::ffff:(?:0:)?|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

function isLinkLocalOrMetadataHost(host) {
  const h = normalizeHost(host);
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  // IPv6 Link-Local 全段 fe80::/10（fe80 ~ febf）与 AWS IPv6 IMDS
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const mappedV4 = extractMappedIpv4(h);
  if (mappedV4) return isLinkLocalOrMetadataHost(mappedV4);
  return false;
}

function isPrivateNetworkHost(host) {
  const h = normalizeHost(host);
  if (isLoopbackHost(h)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  // CGNAT 共享地址空间 100.64.0.0/10（100.64.0.0 ~ 100.127.255.255，含阿里云元数据）
  const m100 = h.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m100) {
    const second = Number(m100[1]);
    if (second >= 64 && second <= 127) return true;
  }
  const mappedV4 = extractMappedIpv4(h);
  if (mappedV4) return isPrivateNetworkHost(mappedV4);
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(h)) return true;
  return false;
}

export function formatUpstreamHttpError(status, detail = '') {
  if (status >= 300 && status < 400) {
    return `HTTP ${status}：上游接口返回重定向，出于安全限制已拦截，请直接填写最终 HTTPS 地址`;
  }
  return `HTTP ${status}${detail ? '：' + String(detail).slice(0, 120) : ''}`;
}

export function isLoopbackIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

export function buildChatEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/chat\/completions$/.test(base)) return base;
  return `${base}/chat/completions`;
}

/**
 * 校验自定义模型接口地址，防止 SSRF 访问云元数据与非法协议。
 * 本地访问允许 localhost/127.0.0.1（兼容本地 Ollama）；远端访问拦截内网与回环地址。
 */
export function validateBaseUrl(baseUrl, { allowLoopback = true } = {}) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return { ok: false, error: '接口地址不能为空' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: '接口地址不是合法的 URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '接口地址仅支持 http 或 https 协议' };
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) return { ok: false, error: '接口地址缺少主机名' };
  if (isLinkLocalOrMetadataHost(host)) {
    return { ok: false, error: '出于安全限制，不允许访问链路本地或云元数据地址' };
  }
  if (!allowLoopback && isPrivateNetworkHost(host)) {
    return { ok: false, error: '云端服务不允许转发到本机或内网地址，请填写公网可访问的模型接口' };
  }
  return { ok: true, url: raw.replace(/\/+$/, '') };
}

/**
 * 在发起真实上游网络请求前校验 DNS 解析出的所有 IP，拦截 nip.io 等域名指向内网/云元数据。
 */
export async function assertSafeRemoteHost(urlStr, { allowLoopback = true, lookupImpl = dns.lookup } = {}) {
  const check = validateBaseUrl(urlStr, { allowLoopback });
  if (!check.ok) throw new Error(check.error);
  const parsed = new URL(check.url);
  const host = normalizeHost(parsed.hostname);
  // 字面 IP 已由 validateBaseUrl 校验，直接放行
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return check.url;
  }
  let records;
  try {
    records = await lookupImpl(host, { all: true, verbatim: true });
  } catch {
    return check.url;
  }
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  for (const rec of list) {
    const addr = normalizeHost(rec?.address || rec);
    if (!addr) continue;
    if (isLinkLocalOrMetadataHost(addr)) {
      throw new Error('出于安全限制，该域名解析到了链路本地或云元数据地址，已拦截');
    }
    if (!allowLoopback && isPrivateNetworkHost(addr)) {
      throw new Error('出于安全限制，该域名解析到了本机或内网地址，已拦截');
    }
  }
  return check.url;
}

/**
 * 统一解析 LLM 服务商配置。
 * 安全红线：一旦传入了 customAI（无论是否填写 key），绝不回落借用服务端 config.deepseekApiKey。
 */
export function resolveLLMProvider(customAI, config = {}, { allowLoopback = true } = {}) {
  const hasCustomInput = Boolean(
    customAI && typeof customAI === 'object' && (
      String(customAI.baseUrl || '').trim() ||
      String(customAI.key || '').trim() ||
      String(customAI.model || '').trim()
    )
  );

  if (hasCustomInput) {
    const baseUrl = String(customAI.baseUrl || '').trim();
    const model = String(customAI.model || '').trim();
    const key = String(customAI.key || '').trim();
    const provider = String(customAI.provider || 'custom').trim() || 'custom';

    if (!baseUrl || !model) {
      return { ok: false, provider: null, error: '自定义 AI 的接口地址和模型名不能为空' };
    }
    if (!key && provider !== 'ollama') {
      return { ok: false, provider: null, error: '自定义 AI 缺少 API Key' };
    }
    const urlCheck = validateBaseUrl(baseUrl, { allowLoopback });
    if (!urlCheck.ok) {
      return { ok: false, provider: null, error: urlCheck.error };
    }
    return {
      ok: true,
      provider: {
        provider,
        endpoint: buildChatEndpoint(urlCheck.url),
        model,
        key,
        isCustom: true
      },
      error: ''
    };
  }

  const serverKey = String(config?.deepseekApiKey || '').trim();
  if (serverKey) {
    const serverBase = String(config?.aiBaseUrl || 'https://api.deepseek.com/v1').trim();
    const serverModel = String(config?.aiModel || 'deepseek-flash').trim() || 'deepseek-flash';
    return {
      ok: true,
      provider: {
        provider: 'deepseek',
        endpoint: buildChatEndpoint(serverBase),
        model: serverModel,
        key: serverKey,
        isCustom: false
      },
      error: ''
    };
  }

  return { ok: false, provider: null, error: '' };
}

/**
 * 绑定外部 AbortSignal 与超时定时器，并区分客户端主动断开与超时。
 */
export function createTimedAbort(externalSignal, timeoutMs = 45000, timeoutMsg = 'AI 请求超时') {
  const ctrl = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    ctrl.abort(new Error('客户端已断开'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(timeoutMsg);
    err.name = 'AbortError';
    ctrl.abort(err);
  }, timeoutMs);

  return {
    signal: ctrl.signal,
    isClientAborted: () => Boolean(externalSignal?.aborted) && !timedOut,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

/**
 * 统一消费 OpenAI 兼容的 SSE 流或普通 JSON 响应（支持 reasoning_content 与 content）。
 */
export async function consumeOpenAIChatStream(res, { onReasoning = () => {}, onContent = () => {} } = {}) {
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('application/json') && !ct.includes('text/event-stream')) {
    const data = await res.json();
    if (data?.error) {
      const msg = data.error?.message || data.error?.code || String(data.error);
      throw new Error(`上游模型报错：${String(msg).slice(0, 120)}`);
    }
    const msg = data?.choices?.[0]?.message;
    if (msg?.reasoning_content) onReasoning(String(msg.reasoning_content));
    if (msg?.content) onContent(String(msg.content));
    return;
  }

  if (!res.body) {
    const text = await res.text();
    if (text) onContent(text);
    return;
  }

  const decoder = new TextDecoder('utf-8');
  let sseBuf = '';

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk?.error) {
      const msg = chunk.error?.message || chunk.error?.code || String(chunk.error);
      throw new Error(`上游模型流报错：${String(msg).slice(0, 120)}`);
    }
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      onReasoning(delta.reasoning_content);
    }
    if (typeof delta.content === 'string' && delta.content) {
      onContent(delta.content);
    }
  };

  const reader = typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
        const lines = sseBuf.split(/\r?\n/);
        sseBuf = lines.pop() || '';
        for (const line of lines) processLine(line);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    for await (const value of res.body) {
      sseBuf += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      const lines = sseBuf.split(/\r?\n/);
      sseBuf = lines.pop() || '';
      for (const line of lines) processLine(line);
    }
  }

  sseBuf += decoder.decode();
  if (sseBuf.trim()) {
    for (const line of sseBuf.split(/\r?\n/)) processLine(line);
  }
}
