// 多模态输入：Ctrl+V 群聊截图 Canvas 压缩预览 + 图片/.txt/.json 文件拖入与选择

function formatRecordLine(rec) {
  if (typeof rec === 'string') return rec.trim();
  if (!rec || typeof rec !== 'object') return '';
  const content = String(
    rec.content ?? rec.text ?? rec.message ?? rec.body ?? rec.msg ?? ''
  ).trim();
  if (!content) return '';
  const speaker = String(
    rec.speaker ?? rec.sender ?? rec.name ?? rec.author ?? rec.from ?? rec.nick ?? ''
  ).trim();
  const time = String(
    rec.time ?? rec.timestamp ?? rec.date ?? rec.createdAt ?? ''
  ).trim();
  if (speaker && time) return `${speaker} ${time} ${content}`;
  if (speaker) return `${speaker}: ${content}`;
  return content;
}

/**
 * 解析拖入或选择的 .txt / .json 聊天记录文件，转为标准多行群聊文本。
 */
export function parseImportedChatFile(filename, rawContent) {
  const name = String(filename || '').toLowerCase();
  const content = String(rawContent || '').replace(/^\uFEFF/, '');
  if (!content.trim()) {
    throw new Error('文件内容为空');
  }

  const looksJson = name.endsWith('.json') || /^\s*[\[{]/.test(content);
  if (!looksJson) {
    const normalized = content.replace(/\r\n/g, '\n').trim();
    const lines = normalized.split('\n').filter((l) => l.trim());
    return { text: normalized, lineCount: lines.length, format: 'txt' };
  }

  let data;
  try {
    data = JSON.parse(content);
  } catch {
    throw new Error('JSON 文件格式不合法，无法解析');
  }

  let lines = [];
  if (typeof data === 'string') {
    lines = data.replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(data)) {
    lines = data.map(formatRecordLine).filter(Boolean);
  } else if (data && typeof data === 'object') {
    if (typeof data.chat === 'string' && data.chat.trim()) {
      lines = data.chat.replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
    } else if (typeof data.rawChat === 'string' && data.rawChat.trim()) {
      lines = data.rawChat.replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
    } else {
      const arr = data.messages || data.records || data.list || data.items;
      if (Array.isArray(arr)) {
        lines = arr.map(formatRecordLine).filter(Boolean);
      }
    }
  }

  if (!lines.length) {
    throw new Error('未在 JSON 文件中找到聊天记录（支持数组或 messages/records/chat 字段）');
  }

  return { text: lines.join('\n'), lineCount: lines.length, format: 'json' };
}

function estimateDataUrlBytes(dataUrl) {
  const idx = dataUrl.indexOf(',');
  if (idx < 0) return 0;
  const b64 = dataUrl.slice(idx + 1);
  return Math.floor((b64.length * 3) / 4);
}

function loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法读取该图片文件'));
    };
    img.src = url;
  });
}

async function compressImageBlob(blob, { maxEdge = 1600, maxBytes = 1350000 } = {}) {
  const img = await loadImageElement(blob);
  const srcW = img.naturalWidth || img.width || 1;
  const srcH = img.naturalHeight || img.height || 1;
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));

  const renderAt = (targetW, targetH, quality) => {
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx2d = canvas.getContext('2d');
    // 白底填充避免透明 PNG 转 JPEG 变黑
    ctx2d.fillStyle = '#FFFFFF';
    ctx2d.fillRect(0, 0, targetW, targetH);
    ctx2d.drawImage(img, 0, 0, targetW, targetH);
    const url = canvas.toDataURL('image/jpeg', quality);
    return { dataUrl: url, width: targetW, height: targetH, bytes: estimateDataUrlBytes(url) };
  };

  let curW = w;
  let curH = h;
  let out = renderAt(curW, curH, 0.84);
  if (out.bytes > maxBytes) out = renderAt(curW, curH, 0.68);
  if (out.bytes > maxBytes) out = renderAt(curW, curH, 0.52);

  // 若三档画质仍超过体积上限（例如极长高清长截图），按 0.75 倍继续缩放分辨率
  let attempts = 0;
  while (out.bytes > maxBytes && attempts < 3 && Math.max(curW, curH) > 480) {
    attempts += 1;
    curW = Math.max(1, Math.round(curW * 0.75));
    curH = Math.max(1, Math.round(curH * 0.75));
    out = renderAt(curW, curH, 0.68);
  }
  return out;
}

/**
 * 纯几何切片计算：供前端 Canvas 切片与单元测试共用。
 */
export function computeLongImageSlices(srcW, srcH, {
  maxSlices = 6,
  minLongHeight = 1800,
  minAspectRatio = 2.0,
  targetMaxWidth = 1120,
  sliceAspect = 1.45,
  overlapRatio = 0.12
} = {}) {
  const w = Math.max(1, Math.round(Number(srcW) || 1));
  const h = Math.max(1, Math.round(Number(srcH) || 1));
  const limit = Math.max(1, Math.round(Number(maxSlices) || 6));

  if (h < minLongHeight || (h / w) < minAspectRatio || limit <= 1) {
    return { isLong: false, slices: [{ sy: 0, sh: h, targetW: w, targetH: h }] };
  }

  const targetW = Math.min(w, targetMaxWidth);
  const scale = targetW / w;
  let sliceSrcH = Math.max(400, Math.round((targetW * sliceAspect) / scale));
  const calcCount = (sh) => {
    const step = Math.max(120, Math.round(sh * (1 - overlapRatio)));
    if (h <= sh) return 1;
    return Math.ceil((h - sh) / step) + 1;
  };

  let count = calcCount(sliceSrcH);
  if (count > limit) {
    // 动态拉高单片覆盖范围，尽量在 maxSlices 上限内覆盖整张超长图
    const denom = 1 + (limit - 1) * (1 - overlapRatio);
    sliceSrcH = Math.ceil(h / denom);
    count = limit;
  }

  const step = Math.max(120, Math.round(sliceSrcH * (1 - overlapRatio)));
  const slices = [];
  for (let i = 0; i < count; i++) {
    const sy = i === count - 1 ? Math.max(0, h - sliceSrcH) : Math.min(h - 1, i * step);
    const sh = Math.max(1, Math.min(sliceSrcH, h - sy));
    const targetH = Math.max(1, Math.round(sh * scale));
    slices.push({ sy, sh, targetW, targetH });
    if (sy + sh >= h) break;
  }
  return { isLong: slices.length > 1, slices };
}

function renderCanvasCrop(img, { sy, sh, targetW, targetH }, maxBytes = 1350000) {
  const srcW = img.naturalWidth || img.width || 1;
  const renderAt = (w, h, quality) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx2d = canvas.getContext('2d');
    ctx2d.fillStyle = '#FFFFFF';
    ctx2d.fillRect(0, 0, w, h);
    ctx2d.drawImage(img, 0, sy, srcW, sh, 0, 0, w, h);
    const url = canvas.toDataURL('image/jpeg', quality);
    return { dataUrl: url, width: w, height: h, bytes: estimateDataUrlBytes(url) };
  };

  let curW = targetW;
  let curH = targetH;
  let out = renderAt(curW, curH, 0.85);
  if (out.bytes > maxBytes) out = renderAt(curW, curH, 0.72);
  if (out.bytes > maxBytes) out = renderAt(curW, curH, 0.58);
  let attempts = 0;
  while (out.bytes > maxBytes && attempts < 3 && Math.max(curW, curH) > 480) {
    attempts += 1;
    curW = Math.max(1, Math.round(curW * 0.78));
    curH = Math.max(1, Math.round(curH * 0.78));
    out = renderAt(curW, curH, 0.68);
  }
  return out;
}

async function processImageBlobToSlices(blob, { maxSlices = 6, maxBytes = 1350000 } = {}) {
  const img = await loadImageElement(blob);
  const srcW = img.naturalWidth || img.width || 1;
  const srcH = img.naturalHeight || img.height || 1;
  const plan = computeLongImageSlices(srcW, srcH, { maxSlices });
  if (!plan.isLong) {
    const single = await compressImageBlob(blob, { maxEdge: 1600, maxBytes });
    return { slices: [single], wasLongSliced: false, srcWidth: srcW, srcHeight: srcH };
  }
  const slices = plan.slices.map((s) => renderCanvasCrop(img, s, maxBytes));
  return { slices, wasLongSliced: true, srcWidth: srcW, srcHeight: srcH };
}

export function computeFrameDiffMetrics(sigA, sigB, pixelThreshold = 12) {
  if (!sigA || !sigB || sigA.length !== sigB.length || sigA.length === 0) {
    return { meanDiff: 999, changedRatio: 1 };
  }
  let sum = 0;
  let changed = 0;
  for (let i = 0; i < sigA.length; i++) {
    const d = Math.abs(sigA[i] - sigB[i]);
    sum += d;
    if (d >= pixelThreshold) changed += 1;
  }
  return {
    meanDiff: sum / sigA.length,
    changedRatio: changed / sigA.length
  };
}

export function computeFrameMeanDiff(sigA, sigB) {
  return computeFrameDiffMetrics(sigA, sigB).meanDiff;
}

/**
 * 判断窗口连拍是否应当自动抓拍当前帧：
 * 针对微信/QQ 等含大面积固定侧边栏与浅灰底色的聊天窗口，
 * 使用「明显变化像素占比 + 全图平均差」复合判断，避免高阈值漏拍。
 */
export function shouldAutoCaptureFrame(lastCapturedSig, lastPollSig, curSig, {
  minScrollDiff = 3.0,
  minChangedRatio = 0.03,
  maxSettleDiff = 2.5,
  maxSettleRatio = 0.025,
  pixelThreshold = 12
} = {}) {
  if (!curSig || !curSig.length) return false;
  if (!lastCapturedSig) return true;
  const fromCaptured = computeFrameDiffMetrics(lastCapturedSig, curSig, pixelThreshold);
  const movedEnough = fromCaptured.changedRatio >= minChangedRatio || fromCaptured.meanDiff >= minScrollDiff;
  if (!movedEnough) return false;
  if (!lastPollSig) return true;
  const fromLastPoll = computeFrameDiffMetrics(lastPollSig, curSig, pixelThreshold);
  return fromLastPoll.meanDiff <= maxSettleDiff && fromLastPoll.changedRatio <= maxSettleRatio;
}

function sampleVideoSignature(videoEl, sampleCanvas) {
  const ctx2d = sampleCanvas.getContext('2d', { willReadFrequently: true });
  const w = sampleCanvas.width;
  const h = sampleCanvas.height;
  ctx2d.drawImage(videoEl, 0, 0, w, h);
  const data = ctx2d.getImageData(0, 0, w, h).data;
  const sig = new Float32Array(w * h);
  for (let i = 0, p = 0; i < sig.length; i++, p += 4) {
    sig[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return sig;
}

function captureVideoFrameToJpeg(videoEl, { maxWidth = 1120, maxBytes = 1350000 } = {}) {
  const srcW = videoEl.videoWidth || 1;
  const srcH = videoEl.videoHeight || 1;
  const scale = Math.min(1, maxWidth / srcW);
  const targetW = Math.max(1, Math.round(srcW * scale));
  const targetH = Math.max(1, Math.round(srcH * scale));
  const renderAt = (w, h, q) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx2d = canvas.getContext('2d');
    ctx2d.fillStyle = '#FFFFFF';
    ctx2d.fillRect(0, 0, w, h);
    ctx2d.drawImage(videoEl, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', q);
    return { dataUrl, width: w, height: h, bytes: estimateDataUrlBytes(dataUrl) };
  };
  let out = renderAt(targetW, targetH, 0.84);
  if (out.bytes > maxBytes) out = renderAt(targetW, targetH, 0.68);
  if (out.bytes > maxBytes) out = renderAt(targetW, targetH, 0.54);
  return out;
}

function renderSyntheticWeChatCanvas() {
  const width = 760;
  const height = 540;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');

  // 背景（微信聊天气泡经典浅灰底）
  g.fillStyle = '#EDEDED';
  g.fillRect(0, 0, width, height);

  // 顶部群栏
  g.fillStyle = '#F7F7F7';
  g.fillRect(0, 0, width, 64);
  g.fillStyle = '#D9D9D9';
  g.fillRect(0, 63, width, 1);
  g.fillStyle = '#181818';
  g.font = 'bold 22px "Microsoft YaHei", "PingFang SC", sans-serif';
  g.fillText('计科2401班群（48）', 24, 41);
  g.fillStyle = '#888888';
  g.font = '14px "Microsoft YaHei", sans-serif';
  g.fillText('100% 合成演示截图', width - 165, 39);

  // 时间分割条
  g.fillStyle = '#9A9A9A';
  g.font = '14px sans-serif';
  g.fillText('今天 10:15', width / 2 - 36, 98);

  const msgs = [
    {
      who: '学习委员',
      avatarBg: '#4E79A7',
      avatarChar: '学',
      lines: ['@全体成员 明天下午5点前把《数据结构》实验报告', 'PDF发到学习通，命名格式：学号-姓名。'],
      y: 120
    },
    {
      who: '班长',
      avatarBg: '#59A14F',
      avatarChar: '班',
      lines: ['本周五中午12点前统计蓝桥杯校内选拔报名名单，', '想报名的同学请填一下群接龙。'],
      y: 262
    },
    {
      who: '同学甲',
      avatarBg: '#E15759',
      avatarChar: '甲',
      lines: ['哈哈哈食堂二楼新开的麻辣烫还不错，周末有人去吗？'],
      y: 404
    }
  ];

  const drawRoundRect = (x, y, w, h, r) => {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  };

  for (const m of msgs) {
    // 头像
    g.fillStyle = m.avatarBg;
    drawRoundRect(24, m.y, 48, 48, 8);
    g.fill();
    g.fillStyle = '#FFFFFF';
    g.font = 'bold 22px "Microsoft YaHei", sans-serif';
    g.fillText(m.avatarChar, 37, m.y + 32);

    // 昵称
    g.fillStyle = '#737373';
    g.font = '14px "Microsoft YaHei", sans-serif';
    g.fillText(m.who, 86, m.y + 14);

    // 白底气泡
    const boxH = m.lines.length * 30 + 26;
    const boxW = 610;
    g.fillStyle = '#FFFFFF';
    drawRoundRect(86, m.y + 22, boxW, boxH, 10);
    g.fill();
    g.strokeStyle = '#E2E2E2';
    g.lineWidth = 1;
    g.stroke();

    g.fillStyle = '#191919';
    g.font = '19px "Microsoft YaHei", "PingFang SC", sans-serif';
    m.lines.forEach((line, idx) => {
      g.fillText(line, 104, m.y + 52 + idx * 30);
    });
  }

  const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
  return {
    dataUrl,
    width,
    height,
    bytes: estimateDataUrlBytes(dataUrl)
  };
}

export function initIngest(ctx) {
  const { dom, save, setHint, announce, doExtract } = ctx;
  const consoleEl = dom.consoleEl;
  if (!consoleEl) return { clearPreview() {} };

  let pendingImages = [];
  let pendingSummaryLabel = '';
  let lastWasLongSliced = false;
  let dragDepth = 0;
  let ingestQueue = Promise.resolve();
  let liveCapture = null;
  let lightboxIndex = -1;

  function getMaxImages() {
    if (ctx.ai && typeof ctx.ai.getMaxVisionImages === 'function') {
      return ctx.ai.getMaxVisionImages();
    }
    return 6;
  }

  function closeLightbox() {
    lightboxIndex = -1;
    if (dom.ingestLightboxEl) dom.ingestLightboxEl.hidden = true;
    if (dom.lightboxImgEl) dom.lightboxImgEl.removeAttribute('src');
    if (dom.lightboxMetaEl) dom.lightboxMetaEl.textContent = '';
  }

  function renderLightbox() {
    if (!dom.ingestLightboxEl || lightboxIndex < 0 || !pendingImages.length) {
      closeLightbox();
      return;
    }
    if (lightboxIndex >= pendingImages.length) lightboxIndex = pendingImages.length - 1;
    const item = pendingImages[lightboxIndex];
    const kb = Math.max(1, Math.round((item.bytes || 0) / 1024));
    if (dom.lightboxImgEl) {
      dom.lightboxImgEl.src = item.dataUrl;
      dom.lightboxImgEl.alt = `${item.label || `第 ${lightboxIndex + 1} 张截图`}（点击关闭或按方向键切换）`;
    }
    if (dom.lightboxMetaEl) {
      const posText = pendingImages.length > 1 ? `${lightboxIndex + 1} / ${pendingImages.length} · ` : '';
      dom.lightboxMetaEl.textContent = `${posText}${item.label || '群聊截图'} · ${item.width}×${item.height} · ${kb} KB`;
    }
    const showNav = pendingImages.length > 1;
    if (dom.lightboxPrevBtn) {
      dom.lightboxPrevBtn.hidden = !showNav;
      dom.lightboxPrevBtn.disabled = lightboxIndex <= 0;
    }
    if (dom.lightboxNextBtn) {
      dom.lightboxNextBtn.hidden = !showNav;
      dom.lightboxNextBtn.disabled = lightboxIndex >= pendingImages.length - 1;
    }
    dom.ingestLightboxEl.hidden = false;
  }

  function openLightbox(idx = 0) {
    if (!pendingImages.length || !dom.ingestLightboxEl) return;
    lightboxIndex = Math.max(0, Math.min(pendingImages.length - 1, idx));
    renderLightbox();
    dom.lightboxCloseBtn?.focus();
  }

  function removePendingImageAt(idx) {
    if (idx < 0 || idx >= pendingImages.length) return;
    pendingImages.splice(idx, 1);
    if (!pendingImages.length) {
      closeLightbox();
      clearPreview();
      setHint('已移除全部待识别截图。');
      return;
    }
    lastWasLongSliced = false;
    renderPreview();
    if (lightboxIndex >= 0) {
      if (lightboxIndex >= pendingImages.length) lightboxIndex = pendingImages.length - 1;
      renderLightbox();
    }
    setHint(`已移除 1 张，当前队列剩余 ${pendingImages.length} 张截图。`);
  }

  function updateLiveUI() {
    const active = Boolean(liveCapture);
    if (dom.ingestLiveEl) dom.ingestLiveEl.hidden = !active;
    if (dom.ingestCaptureBtn) {
      const labelEl = dom.ingestCaptureBtn.querySelector('.btn__capture-label');
      if (labelEl) {
        labelEl.textContent = active ? '停止连拍' : '窗口连拍';
      } else {
        dom.ingestCaptureBtn.textContent = active ? '停止连拍' : '窗口连拍';
      }
      dom.ingestCaptureBtn.classList.toggle('is-recording', active);
      dom.ingestCaptureBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (active && dom.ingestLiveTextEl) {
      const maxImages = getMaxImages();
      const statusHint = liveCapture.isMoving
        ? '检测到滚动，停手即自动抓拍…'
        : '请滑动微信/QQ 滚轮，停手自动抓拍';
      dom.ingestLiveTextEl.textContent = `连拍中 · 已抓 ${pendingImages.length}/${maxImages} 张（${statusHint}）`;
    }
  }

  function stopWindowCapture({ silent = false, reachedLimit = false } = {}) {
    if (!liveCapture) return;
    const session = liveCapture;
    if (session.timer) clearInterval(session.timer);

    // 结束前兜底：若浏览器后台节流漏了最后一拍，且当前画面与上一张已有明显变化，自动补抓尾帧
    if (!silent && !reachedLimit && session.video && session.video.readyState >= 2 && session.video.videoWidth > 0) {
      const maxImages = getMaxImages();
      if (pendingImages.length < maxImages) {
        try {
          const finalSig = sampleVideoSignature(session.video, session.sampleCanvas);
          const diff = computeFrameDiffMetrics(session.lastCapturedSig, finalSig);
          if (!session.lastCapturedSig || diff.changedRatio >= 0.03 || diff.meanDiff >= 3.0) {
            const frame = captureVideoFrameToJpeg(session.video);
            const capId = `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            session.capturedIds.push(capId);
            pendingImages.push({
              ...frame,
              _capId: capId,
              label: `窗口连拍 · 第 ${session.capturedIds.length} 帧`
            });
            lastWasLongSliced = false;
          }
        } catch { /* 忽略已结束视频流读取异常 */ }
      }
    }

    liveCapture = null;
    try {
      session.stream?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    } catch { /* 忽略已停止轨道 */ }
    if (session.video) {
      session.video.pause();
      session.video.srcObject = null;
    }

    // 若勾选「向上翻(旧→新)」，将本次连拍新增的那一段帧原地反转为时间正序
    const reverseChecked = dom.ingestLiveReverseEl ? dom.ingestLiveReverseEl.checked : true;
    const capturedIds = session.capturedIds || [];
    if (reverseChecked && capturedIds.length > 1) {
      const indices = [];
      const items = [];
      pendingImages.forEach((it, idx) => {
        if (it._capId && capturedIds.includes(it._capId)) {
          indices.push(idx);
          items.push(it);
        }
      });
      items.reverse();
      indices.forEach((pos, k) => {
        pendingImages[pos] = items[k];
      });
    }

    updateLiveUI();
    renderPreview();
    if (!silent) {
      if (pendingImages.length > 0) {
        const orderNote = reverseChecked && capturedIds.length > 1 ? '（已按旧→新时间正序排列）' : '';
        const limitNote = reachedLimit ? '已达单次上限并自动结束，' : '窗口连拍已完成，';
        setHint(`${limitNote}共 ${pendingImages.length} 张截图${orderNote}，点「识别全部 ${pendingImages.length} 张」提取待办。`, 'ok');
        announce(`窗口连拍已完成，共 ${pendingImages.length} 张截图`);
      } else {
        setHint('已停止窗口连拍。');
      }
    }
  }

  function snapLiveFrame(force = false) {
    if (!liveCapture) return false;
    const { video, sampleCanvas } = liveCapture;
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
    const maxImages = getMaxImages();
    if (pendingImages.length >= maxImages) {
      stopWindowCapture({ reachedLimit: true });
      return false;
    }
    const curSig = sampleVideoSignature(video, sampleCanvas);
    const now = Date.now();
    const fromCaptured = liveCapture.lastCapturedSig
      ? computeFrameDiffMetrics(liveCapture.lastCapturedSig, curSig)
      : { meanDiff: 999, changedRatio: 1 };
    const movedEnough = fromCaptured.changedRatio >= 0.03 || fromCaptured.meanDiff >= 3.0;
    const canAutoSnap = !liveCapture.lastSnapAt || (now - liveCapture.lastSnapAt) >= 650;
    const shouldSnap = force || (canAutoSnap && shouldAutoCaptureFrame(liveCapture.lastCapturedSig, liveCapture.lastPollSig, curSig));

    const prevMoving = liveCapture.isMoving;
    liveCapture.isMoving = !shouldSnap && movedEnough;
    liveCapture.lastPollSig = curSig;
    if (!shouldSnap) {
      if (prevMoving !== liveCapture.isMoving) updateLiveUI();
      return false;
    }

    const frame = captureVideoFrameToJpeg(video);
    const capId = `cap-${now}-${Math.random().toString(36).slice(2, 6)}`;
    liveCapture.capturedIds.push(capId);
    liveCapture.lastCapturedSig = curSig;
    liveCapture.lastSnapAt = now;
    liveCapture.isMoving = false;
    pendingImages.push({
      ...frame,
      _capId: capId,
      label: `窗口连拍 · 第 ${liveCapture.capturedIds.length} 帧`
    });
    lastWasLongSliced = false;
    renderPreview();
    updateLiveUI();

    if (pendingImages.length >= maxImages) {
      stopWindowCapture({ reachedLimit: true });
    }
    return true;
  }

  async function startWindowCapture() {
    if (liveCapture) {
      stopWindowCapture();
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      setHint('当前浏览器或协议不支持窗口连拍（请在 Chrome/Edge 的 HTTPS 或 localhost 页面中使用）。', 'warn');
      return;
    }
    const maxImages = getMaxImages();
    if (pendingImages.length >= maxImages) {
      setHint(`当前队列已满（${maxImages} 张），请先移除部分截图或填写自有 Key 放宽至 12 张。`, 'warn');
      return;
    }
    if (dom.consoleEl && dom.consoleEl.hidden) ctx.closeDetail?.();

    let stream;
    try {
      setHint('请在浏览器弹窗中选择要连拍的微信/QQ 群聊窗口…');
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 10, max: 15 } },
        audio: false
      });
    } catch (e) {
      if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') {
        setHint('已取消窗口选择。');
      } else {
        setHint('无法开启窗口连拍：' + (e?.message || '权限被拒绝'), 'warn');
      }
      return;
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;

    try {
      await new Promise((resolve, reject) => {
        const onLoaded = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error('视频流初始化失败')); };
        const cleanup = () => {
          video.removeEventListener('loadedmetadata', onLoaded);
          video.removeEventListener('error', onErr);
        };
        video.addEventListener('loadedmetadata', onLoaded);
        video.addEventListener('error', onErr);
      });
      await video.play();
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      setHint('窗口视频流未能启动：' + (e?.message || '请重试'), 'warn');
      return;
    }

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 64;
    sampleCanvas.height = 48;

    liveCapture = {
      stream,
      video,
      sampleCanvas,
      lastCapturedSig: null,
      lastPollSig: null,
      lastSnapAt: 0,
      isMoving: false,
      capturedIds: [],
      timer: null
    };

    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      videoTrack.onended = () => stopWindowCapture();
    }

    updateLiveUI();
    // 立即抓拍首帧作为起点
    snapLiveFrame(true);
    if (liveCapture) {
      liveCapture.timer = setInterval(() => snapLiveFrame(false), 450);
      setHint('窗口连拍已启动：现在切到微信/QQ 慢慢滑滚轮，画面停稳即自动抓帧，滑完点「完成连拍」。', 'ok');
      announce('窗口连拍已启动');
    }
  }

  function clearPreview() {
    if (liveCapture) stopWindowCapture({ silent: true });
    closeLightbox();
    pendingImages = [];
    pendingSummaryLabel = '';
    lastWasLongSliced = false;
    if (dom.ingestPreviewEl) {
      dom.ingestPreviewEl.hidden = true;
      dom.ingestPreviewEl.classList.remove('ingest-preview--multi');
    }
    if (dom.ingestThumbEl) {
      dom.ingestThumbEl.hidden = false;
      dom.ingestThumbEl.removeAttribute('src');
    }
    if (dom.ingestStripEl) {
      dom.ingestStripEl.hidden = true;
      dom.ingestStripEl.innerHTML = '';
    }
    if (dom.ingestMetaEl) dom.ingestMetaEl.textContent = '';
    if (dom.ingestRunBtn) dom.ingestRunBtn.textContent = '识别截图';
    if (dom.ingestFileEl) dom.ingestFileEl.value = '';
  }

  function renderPreview() {
    if (!pendingImages.length) {
      clearPreview();
      return;
    }
    const totalBytes = pendingImages.reduce((sum, it) => sum + (it.bytes || 0), 0);
    const totalKB = Math.max(1, Math.round(totalBytes / 1024));
    const isMulti = pendingImages.length > 1;

    if (dom.ingestPreviewEl) {
      dom.ingestPreviewEl.hidden = false;
      dom.ingestPreviewEl.classList.toggle('ingest-preview--multi', isMulti);
    }

    if (!isMulti) {
      const first = pendingImages[0];
      if (dom.ingestThumbEl) {
        dom.ingestThumbEl.hidden = false;
        dom.ingestThumbEl.src = first.dataUrl;
        dom.ingestThumbEl.title = '点击查看大图';
        dom.ingestThumbEl.setAttribute('role', 'button');
        dom.ingestThumbEl.tabIndex = 0;
      }
      if (dom.ingestStripEl) {
        dom.ingestStripEl.hidden = true;
        dom.ingestStripEl.innerHTML = '';
      }
      if (dom.ingestMetaEl) {
        dom.ingestMetaEl.textContent = `${first.label || '已粘贴截图'} · ${first.width}×${first.height} · ${totalKB} KB`;
      }
      if (dom.ingestRunBtn) dom.ingestRunBtn.textContent = '识别截图';
      return;
    }

    if (dom.ingestThumbEl) {
      dom.ingestThumbEl.hidden = true;
      dom.ingestThumbEl.removeAttribute('src');
    }
    if (dom.ingestStripEl) {
      dom.ingestStripEl.hidden = false;
      dom.ingestStripEl.innerHTML = '';
      pendingImages.forEach((imgItem, idx) => {
        const card = document.createElement('div');
        card.className = 'ingest-strip__item';
        card.setAttribute('role', 'listitem');
        card.title = `${imgItem.label || `第 ${idx + 1} 张`} (${imgItem.width}×${imgItem.height})`;

        const imgEl = document.createElement('img');
        imgEl.className = 'ingest-strip__img';
        imgEl.src = imgItem.dataUrl;
        imgEl.alt = `待识别截图 ${idx + 1}（点击查看大图）`;
        imgEl.title = `点击查看大图 · ${imgItem.label || `第 ${idx + 1} 张`}`;
        imgEl.setAttribute('role', 'button');
        imgEl.tabIndex = 0;
        imgEl.addEventListener('click', () => openLightbox(idx));
        imgEl.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            openLightbox(idx);
          }
        });

        const badge = document.createElement('span');
        badge.className = 'ingest-strip__index mono';
        badge.textContent = String(idx + 1);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'ingest-strip__remove';
        rmBtn.setAttribute('aria-label', `移除第 ${idx + 1} 张截图`);
        rmBtn.textContent = '×';
        rmBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          removePendingImageAt(idx);
        });

        card.appendChild(imgEl);
        card.appendChild(badge);
        card.appendChild(rmBtn);
        dom.ingestStripEl.appendChild(card);
      });
    }

    if (dom.ingestMetaEl) {
      const prefix = lastWasLongSliced
        ? `长图已无损切分为 ${pendingImages.length} 片`
        : `共 ${pendingImages.length} 张截图（可继续 Ctrl+V 追加）`;
      dom.ingestMetaEl.textContent = `${prefix} · 共 ${totalKB} KB`;
    }
    if (dom.ingestRunBtn) {
      dom.ingestRunBtn.textContent = `识别全部 ${pendingImages.length} 张`;
    }
  }

  function showPreview(imgInfo, label, { append = false } = {}) {
    const entry = { ...imgInfo, label: label || '已粘贴截图' };
    if (append) {
      const maxImages = getMaxImages();
      if (pendingImages.length >= maxImages) {
        setHint(`单次最多排队 ${maxImages} 张截图（填写自有 API Key 可放宽至 12 张）。`, 'warn');
        return;
      }
      pendingImages.push(entry);
      lastWasLongSliced = false;
    } else {
      pendingImages = [entry];
      lastWasLongSliced = false;
    }
    pendingSummaryLabel = label || '已粘贴截图';
    renderPreview();
    setHint(
      pendingImages.length > 1
        ? `已加入截图队列（共 ${pendingImages.length} 张），可继续 Ctrl+V 追加或点「识别全部 ${pendingImages.length} 张」。`
        : '截图已就绪，可继续 Ctrl+V 追加更多截图，或点「识别截图」提取待办。',
      'ok'
    );
    announce('已载入群聊截图预览');
  }

  function handleImageFiles(files, defaultLabel, { append = true } = {}) {
    const task = async () => {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length) return;
      const maxImages = getMaxImages();
      if (!append) {
        pendingImages = [];
        lastWasLongSliced = false;
      }
      if (pendingImages.length >= maxImages) {
        setHint(`单次最多支持 ${maxImages} 张截图/切片（填写自有 API Key 可放宽至 12 张）。`, 'warn');
        return;
      }

      try {
        setHint(list.length > 1 ? `正在处理 ${list.length} 张群聊截图…` : '正在处理截图（超长图将自动无损分片）…');
        let addedCount = 0;
        let slicedLong = false;
        let truncated = false;

        for (const file of list) {
          const slotsLeft = maxImages - pendingImages.length;
          if (slotsLeft <= 0) {
            truncated = true;
            break;
          }
          const label = file.name || defaultLabel || '剪贴板截图';
          const res = await processImageBlobToSlices(file, { maxSlices: slotsLeft });
          const currentSlots = maxImages - pendingImages.length;
          if (currentSlots <= 0) {
            truncated = true;
            break;
          }
          if (res.wasLongSliced) {
            slicedLong = true;
            const take = res.slices.slice(0, currentSlots);
            if (take.length < res.slices.length) truncated = true;
            take.forEach((slice, idx) => {
              pendingImages.push({ ...slice, label: `${label} · 第 ${idx + 1}/${res.slices.length} 片` });
              addedCount += 1;
            });
          } else {
            pendingImages.push({ ...res.slices[0], label });
            addedCount += 1;
          }
        }

        lastWasLongSliced = slicedLong && list.length === 1 && addedCount === pendingImages.length;
        renderPreview();

        if (truncated) {
          setHint(`已载入前 ${pendingImages.length} 张（当前上限 ${maxImages} 张，填写自有 Key 可放宽至 12 张）。`, 'warn');
        } else if (lastWasLongSliced) {
          setHint(`检测到超长群聊截图，已无损切分为 ${pendingImages.length} 片（带重叠防腰斩），点「识别全部 ${pendingImages.length} 张」开始提取。`, 'ok');
        } else if (pendingImages.length > 1) {
          setHint(`已载入 ${pendingImages.length} 张截图，可继续 Ctrl+V 追加或点「识别全部 ${pendingImages.length} 张」。`, 'ok');
        } else {
          setHint('截图已就绪，可继续 Ctrl+V 追加更多截图，或点「识别截图」提取待办。', 'ok');
        }
        announce(`已载入 ${pendingImages.length} 张群聊截图预览`);
      } catch (e) {
        setHint('截图处理失败：' + (e?.message || '不支持的图片格式'), 'warn');
      }
    };

    ingestQueue = ingestQueue.then(task, task);
    return ingestQueue;
  }

  async function handleTextFile(file) {
    try {
      const content = await file.text();
      const parsed = parseImportedChatFile(file.name, content);
      dom.chatEl.value = parsed.text;
      save?.();
      setHint(`已导入「${file.name}」（${parsed.lineCount} 行），正在提取待办…`, 'ok');
      announce(`已导入 ${file.name}，共 ${parsed.lineCount} 行`);
      await doExtract();
    } catch (e) {
      setHint(`导入「${file.name}」失败：${e?.message || '格式不受支持'}`, 'warn');
    }
  }

  async function handleFiles(fileList, { append = true } = {}) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const isImageFile = (f) => {
      const type = String(f.type || '').toLowerCase();
      const name = String(f.name || '').toLowerCase();
      return type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(name);
    };
    const imgFiles = files.filter(isImageFile);
    if (imgFiles.length) {
      // 多图拖入/多选时按文件名自然排序，确保微信截图序号顺序正确
      imgFiles.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true }));
      await handleImageFiles(imgFiles, '群聊截图', { append });
      return;
    }
    const first = files[0];
    const type = String(first.type || '').toLowerCase();
    const name = String(first.name || '').toLowerCase();
    if (type.includes('text') || type.includes('json') || /\.(txt|json)$/i.test(name)) {
      await handleTextFile(first);
      return;
    }
    setHint('仅支持 PNG/JPG/WebP 截图，或 .txt / .json 聊天记录文件。', 'warn');
  }

  // 1. Ctrl+V 粘贴截图（支持连续多次粘贴自动追加；打开弹窗/抽屉时不误截获）
  document.addEventListener('paste', (e) => {
    if (document.querySelector('.dialog:not([hidden]), .assistant-drawer:not([hidden])')) return;
    const dt = e.clipboardData;
    if (!dt || !dt.items) return;
    const imgFiles = Array.from(dt.items)
      .filter((it) => it.kind === 'file' && /^image\//i.test(it.type))
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!imgFiles.length) return;
    e.preventDefault();
    if (dom.consoleEl && dom.consoleEl.hidden) ctx.closeDetail?.();
    handleImageFiles(imgFiles, '剪贴板截图', { append: true });
  });

  // 2. 拖拽截图（支持多张）或 .txt / .json 文件到输入台
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

  consoleEl.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    consoleEl.classList.add('console--dragover');
  });

  consoleEl.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });

  consoleEl.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) consoleEl.classList.remove('console--dragover');
  });

  consoleEl.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    consoleEl.classList.remove('console--dragover');
    if (e.dataTransfer?.files?.length) {
      handleFiles(e.dataTransfer.files, { append: true });
    }
  });

  // 3. 按钮选图（支持多选） / 选文件
  if (dom.ingestPickBtn && dom.ingestFileEl) {
    dom.ingestPickBtn.addEventListener('click', () => dom.ingestFileEl.click());
    dom.ingestFileEl.addEventListener('change', () => {
      if (dom.ingestFileEl.files?.length) {
        handleFiles(dom.ingestFileEl.files, { append: true });
      }
      dom.ingestFileEl.value = '';
    });
  }

  if (dom.ingestThumbEl) {
    dom.ingestThumbEl.addEventListener('click', () => openLightbox(0));
    dom.ingestThumbEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openLightbox(0);
      }
    });
  }
  if (dom.ingestLightboxEl) {
    dom.ingestLightboxEl.querySelectorAll('[data-lightbox-close]').forEach((el) => {
      el.addEventListener('click', closeLightbox);
    });
  }
  if (dom.lightboxCloseBtn) {
    dom.lightboxCloseBtn.addEventListener('click', closeLightbox);
  }
  if (dom.lightboxPrevBtn) {
    dom.lightboxPrevBtn.addEventListener('click', () => {
      if (lightboxIndex > 0) {
        lightboxIndex -= 1;
        renderLightbox();
      }
    });
  }
  if (dom.lightboxNextBtn) {
    dom.lightboxNextBtn.addEventListener('click', () => {
      if (lightboxIndex >= 0 && lightboxIndex < pendingImages.length - 1) {
        lightboxIndex += 1;
        renderLightbox();
      }
    });
  }
  if (dom.lightboxRemoveBtn) {
    dom.lightboxRemoveBtn.addEventListener('click', () => {
      if (lightboxIndex >= 0) removePendingImageAt(lightboxIndex);
    });
  }
  document.addEventListener('keydown', (e) => {
    if (!dom.ingestLightboxEl || dom.ingestLightboxEl.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeLightbox();
    } else if (e.key === 'ArrowLeft' && lightboxIndex > 0) {
      e.preventDefault();
      lightboxIndex -= 1;
      renderLightbox();
    } else if (e.key === 'ArrowRight' && lightboxIndex < pendingImages.length - 1) {
      e.preventDefault();
      lightboxIndex += 1;
      renderLightbox();
    }
  });

  if (dom.ingestCaptureBtn) {
    dom.ingestCaptureBtn.addEventListener('click', () => {
      startWindowCapture();
    });
  }
  if (dom.ingestLiveSnapBtn) {
    dom.ingestLiveSnapBtn.addEventListener('click', () => {
      const ok = snapLiveFrame(true);
      if (ok) setHint(`已手动补拍，当前队列共 ${pendingImages.length} 张截图。`, 'ok');
    });
  }
  if (dom.ingestLiveStopBtn) {
    dom.ingestLiveStopBtn.addEventListener('click', () => {
      stopWindowCapture();
    });
  }
  window.addEventListener('beforeunload', () => {
    if (liveCapture) stopWindowCapture({ silent: true });
  });

  if (dom.ingestSampleBtn) {
    dom.ingestSampleBtn.addEventListener('click', () => {
      try {
        if (dom.consoleEl && dom.consoleEl.hidden) ctx.closeDetail?.();
        const sample = renderSyntheticWeChatCanvas();
        showPreview(sample, '合成示例截图', { append: false });
      } catch (e) {
        setHint('无法生成示例截图：' + (e?.message || '浏览器不支持 Canvas'), 'warn');
      }
    });
  }

  // 4. 识别截图 / 移除预览
  if (dom.ingestClearBtn) {
    dom.ingestClearBtn.addEventListener('click', () => {
      clearPreview();
      setHint('已移除待识别截图。');
    });
  }

  if (dom.ingestRunBtn) {
    dom.ingestRunBtn.addEventListener('click', async () => {
      if (!pendingImages.length) {
        setHint('请先粘贴或选择一张群聊截图。', 'warn');
        return;
      }
      if (!ctx.ai || typeof ctx.ai.visionExtract !== 'function') {
        setHint('视觉识别模块未就绪，请刷新重试。', 'warn');
        return;
      }
      if (ctx.ai.isBusy?.()) {
        setHint('当前正在提取待办，请稍候完成后再识别截图。', 'warn');
        return;
      }
      dom.ingestRunBtn.disabled = true;
      try {
        const urls = pendingImages.map((it) => it.dataUrl);
        await ctx.ai.visionExtract(urls.length === 1 ? urls[0] : urls);
      } finally {
        dom.ingestRunBtn.disabled = Boolean(ctx.ai.isBusy?.());
      }
    });
  }

  return { clearPreview };
}
