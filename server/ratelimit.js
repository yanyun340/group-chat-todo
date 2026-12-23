// 单 IP / 全局每日额度硬熔断（防止线上免费体验被刷爆账单）

function currentDayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function createRateLimiter({ dailyIpLimit = 8, dailyGlobalLimit = 100, maxTrackedIps = 5000 } = {}) {
  let day = currentDayKey();
  let globalCount = 0;
  const ipCounts = new Map();

  function ensureFreshDay(now = new Date()) {
    const today = currentDayKey(now);
    if (today !== day) {
      day = today;
      globalCount = 0;
      ipCounts.clear();
    }
  }

  function normalizeIp(ip) {
    return String(ip || 'unknown').split(',')[0].trim() || 'unknown';
  }

  function getQuota(ip, now = new Date()) {
    ensureFreshDay(now);
    const key = normalizeIp(ip);
    const usedIp = ipCounts.get(key) || 0;
    return {
      day,
      ipUsed: usedIp,
      ipLimit: dailyIpLimit,
      ipRemaining: Math.max(0, dailyIpLimit - usedIp),
      globalUsed: globalCount,
      globalLimit: dailyGlobalLimit,
      globalRemaining: Math.max(0, dailyGlobalLimit - globalCount)
    };
  }

  function consume(ip, optsOrNow = new Date()) {
    const isDate = optsOrNow instanceof Date;
    const now = isDate ? optsOrNow : (optsOrNow?.now instanceof Date ? optsOrNow.now : new Date());
    const ipCost = isDate ? 1 : (Number.isInteger(optsOrNow?.ipCost) && optsOrNow.ipCost > 0 ? optsOrNow.ipCost : 1);
    const globalCost = isDate ? 1 : (Number.isInteger(optsOrNow?.globalCost) && optsOrNow.globalCost > 0 ? optsOrNow.globalCost : ipCost);
    ensureFreshDay(now);
    const key = normalizeIp(ip);
    const usedIp = ipCounts.get(key) || 0;

    if (globalCount + globalCost > dailyGlobalLimit) {
      return {
        allowed: false,
        status: 429,
        reason: '今日全站免费体验额度已用完，请填写自己的 API Key 或继续使用离线本地规则',
        quota: getQuota(key, now)
      };
    }
    if (usedIp + ipCost > dailyIpLimit) {
      return {
        allowed: false,
        status: 429,
        reason: `你今日的 ${dailyIpLimit} 次免费体验额度已用完，可填写自己的 API Key 或继续使用离线本地规则`,
        quota: getQuota(key, now)
      };
    }

    globalCount += globalCost;
    if (ipCounts.has(key)) {
      ipCounts.delete(key);
    } else if (ipCounts.size >= maxTrackedIps) {
      const oldest = ipCounts.keys().next().value;
      if (oldest !== undefined) ipCounts.delete(oldest);
    }
    ipCounts.set(key, usedIp + ipCost);
    return {
      allowed: true,
      status: 200,
      reason: '',
      quota: getQuota(key, now)
    };
  }

  return { getQuota, consume };
}
