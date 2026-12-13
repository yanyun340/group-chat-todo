// 零依赖 .env 加载与配置读取
import fs from 'node:fs';
import path from 'node:path';

export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function getConfig(overrides = {}) {
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    port: num(overrides.port ?? process.env.PORT, 3000),
    deepseekApiKey: String(overrides.deepseekApiKey ?? process.env.DEEPSEEK_API_KEY ?? '').trim(),
    aiBaseUrl: String(overrides.aiBaseUrl ?? process.env.AI_BASE_URL ?? 'https://api.deepseek.com/v1').trim().replace(/\/+$/, ''),
    aiModel: String(overrides.aiModel ?? process.env.AI_MODEL ?? 'deepseek-flash').trim(),
    asrApiKey: String(overrides.asrApiKey ?? process.env.ASR_API_KEY ?? '').trim(),
    asrBaseUrl: String(overrides.asrBaseUrl ?? process.env.ASR_BASE_URL ?? 'https://api.siliconflow.cn/v1').trim().replace(/\/+$/, ''),
    asrModel: String(overrides.asrModel ?? process.env.ASR_MODEL ?? 'FunAudioLLM/SenseVoiceSmall').trim(),
    dailyIpLimit: num(overrides.dailyIpLimit ?? process.env.DAILY_IP_LIMIT, 8),
    dailyGlobalLimit: num(overrides.dailyGlobalLimit ?? process.env.DAILY_GLOBAL_LIMIT, 100),
    maxTextChars: num(overrides.maxTextChars ?? process.env.MAX_TEXT_CHARS, 6000),
    maxImageBytes: num(overrides.maxImageBytes ?? process.env.MAX_IMAGE_BYTES, 1572864),
    maxAudioBytes: num(overrides.maxAudioBytes ?? process.env.MAX_AUDIO_BYTES, 2 * 1024 * 1024),
    ingestToken: String(overrides.ingestToken ?? process.env.INGEST_TOKEN ?? '').trim(),
    trustProxy: overrides.trustProxy !== undefined
      ? Boolean(overrides.trustProxy)
      : (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true'),
    trustProxyHops: num(overrides.trustProxyHops ?? process.env.TRUST_PROXY_HOPS, 1),
    trustProxyHeader: String(overrides.trustProxyHeader ?? process.env.TRUST_PROXY_HEADER ?? '').trim().toLowerCase(),
    evalServerSampleSize: num(overrides.evalServerSampleSize ?? process.env.EVAL_SERVER_SAMPLE_SIZE, 6)
  };
}
