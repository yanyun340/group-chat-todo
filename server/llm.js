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

function parseIpv4Octets(ip) {
  const m = String(ip || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n < 0 || n > 255)) return null;
  return parts;
}

/**
 * 将任意合法 IPv6 字面量（含内嵌 IPv4 与 :: 压缩）展开为 8 个 16-bit 无符号整数，
 * 用于精确匹配 RFC 4291 / 6052 / 8215 / 3879 等全段地址，彻底堵死正则漏网。
 */
function expandIpv6Groups(raw) {
  let s = normalizeHost(raw);
  if (!s.includes(':')) return null;
  // 去掉 zone id（如 fe80::1%eth0）
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);

  // 若尾段带内嵌 IPv4（如 ::ffff:127.0.0.1 或 64:ff9b:1::169.254.169.254），转为两组 16-bit hex
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = s.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  if (parts.length === 1 && left.length !== 8) return null;
  if (parts.length === 2 && left.length + right.length > 8) return null;

  const missing = 8 - left.length - right.length;
  const all = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (all.length !== 8) return null;
  const nums = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

function groupsToTailIpv4(g) {
  return `${(g[6] >> 8) & 255}.${g[6] & 255}.${(g[7] >> 8) & 255}.${g[7] & 255}`;
}

function extractMappedIpv4(host) {
  const g = expandIpv6Groups(host);
  if (!g) return null;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return groupsToTailIpv4(g);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return groupsToTailIpv4(g);
  }
  // 0:0:0:0:0:0::/96 (IPv4-compatible / ::0.0.x.y，排除 :: 与 ::1)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    if (g[6] === 0 && (g[7] === 0 || g[7] === 1)) return null;
    return groupsToTailIpv4(g);
  }
  // 64:ff9b::/96 (RFC 6052 Well-Known NAT64) 与 64:ff9b:1::/48 (RFC 8215 Local-Use NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0 || g[2] === 1)) {
    return groupsToTailIpv4(g);
  }
  // 2002::/16 (RFC 3056 6to4，前 32 位之后的 32 位 g[1]:g[2] 即内嵌 IPv4)
  if (g[0] === 0x2002) {
    return `${(g[1] >> 8) & 255}.${g[1] & 255}.${(g[2] >> 8) & 255}.${g[2] & 255}`;
  }
  return null;
}

function isLinkLocalOrMetadataHost(host) {
  const h = normalizeHost(host);
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  const v4 = parseIpv4Octets(h);
  if (v4) {
    if (v4[0] === 0) return true; // 0.0.0.0/8
    if (v4[0] === 169 && v4[1] === 254) return true; // 169.254.0.0/16 云元数据 & 链路本地
    return false;
  }
  const g = expandIpv6Groups(h);
  if (g) {
    // ::/128 未指定地址
    if (g.every((x) => x === 0)) return true;
    // fe80::/10 链路本地（fe80 ~ febf）
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 组播地址
    if ((g[0] & 0xff00) === 0xff00) return true;
    // 2001:0000::/32 Teredo 隧道段（RFC 4380 内嵌按位取反 IPv4，可编码云元数据，一律拦截）
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    // AWS IPv6 IMDS fd00:ec2::254
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
      return true;
    }
    const mappedV4 = extractMappedIpv4(h);
    if (mappedV4) return isLinkLocalOrMetadataHost(mappedV4);
  }
  return false;
}

function isPrivateNetworkHost(host) {
  const h = normalizeHost(host);
  if (isLoopbackHost(h)) return true;
  const v4 = parseIpv4Octets(h);
  if (v4) {
    if (v4[0] === 0 || v4[0] === 10 || v4[0] === 127) return true;
    if (v4[0] === 169 && v4[1] === 254) return true;
    if (v4[0] === 192 && v4[1] === 168) return true;
    if (v4[0] === 192 && v4[1] === 0 && v4[2] === 0) return true; // 192.0.0.0/24
    if (v4[0] === 192 && v4[1] === 0 && v4[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
    if (v4[0] === 198 && v4[1] === 51 && v4[2] === 100) return true; // 198.51.100.0/24 TEST-NET-2
    if (v4[0] === 203 && v4[1] === 0 && v4[2] === 113) return true; // 203.0.113.0/24 TEST-NET-3
    if (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) return true;
    if (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127) return true; // CGNAT 100.64.0.0/10
    if (v4[0] === 198 && (v4[1] === 18 || v4[1] === 19)) return true; // 198.18.0.0/15
    if (v4[0] >= 224) return true; // 组播与保留段
    return false;
  }
  const g = expandIpv6Groups(h);
  if (g) {
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 Site-Local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (g[0] === 0x2001 && g[1] === 0x0000) return true; // 2001:0000::/32 Teredo 隧道段
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 文档保留
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) return true; // RFC 8215 64:ff9b:1::/48 本地 NAT64
    const mappedV4 = extractMappedIpv4(h);
    if (mappedV4) return isPrivateNetworkHost(mappedV4);
  }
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
  if (parsed.username || parsed.password) {
    return { ok: false, error: '接口地址不允许包含用户名或密码凭证' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: '接口地址不允许包含查询参数或锚点片段（? / #）' };
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) return { ok: false, error: '接口地址缺少主机名' };
  if (isLinkLocalOrMetadataHost(host)) {
    return { ok: false, error: '出于安全限制，不允许访问链路本地或云元数据地址' };
  }
  if (!allowLoopback && isPrivateNetworkHost(host)) {
    return { ok: false, error: '云端服务不允许转发到本机或内网地址，请填写公网可访问的模型接口' };
  }
  const cleanUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return { ok: true, url: cleanUrl };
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
export async function consumeOpenAIChatStream(res, { onReasoning = () => {}, onContent = () => {}, onFinishReason = () => {} } = {}) {
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('application/json') && !ct.includes('text/event-stream')) {
    const data = await res.json();
    if (data?.error) {
      const msg = data.error?.message || data.error?.code || String(data.error);
      throw new Error(`上游模型报错：${String(msg).slice(0, 120)}`);
    }
    const choice = data?.choices?.[0];
    const msg = choice?.message;
    if (msg?.reasoning_content) onReasoning(String(msg.reasoning_content));
    if (msg?.content) onContent(String(msg.content));
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      onFinishReason(choice.finish_reason);
    }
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
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      onFinishReason(choice.finish_reason);
    }
    const delta = choice.delta;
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
