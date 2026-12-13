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

  let pendingImage = null;
  let dragDepth = 0;

  function clearPreview() {
    pendingImage = null;
    if (dom.ingestPreviewEl) dom.ingestPreviewEl.hidden = true;
    if (dom.ingestThumbEl) dom.ingestThumbEl.removeAttribute('src');
    if (dom.ingestMetaEl) dom.ingestMetaEl.textContent = '';
    if (dom.ingestFileEl) dom.ingestFileEl.value = '';
  }

  function showPreview(imgInfo, label) {
    pendingImage = imgInfo;
    if (dom.ingestThumbEl) dom.ingestThumbEl.src = imgInfo.dataUrl;
    const kb = Math.max(1, Math.round(imgInfo.bytes / 1024));
    if (dom.ingestMetaEl) {
      dom.ingestMetaEl.textContent = `${label || '已粘贴截图'} · ${imgInfo.width}×${imgInfo.height} · ${kb} KB`;
    }
    if (dom.ingestPreviewEl) dom.ingestPreviewEl.hidden = false;
    setHint('截图已就绪，点「识别截图」提取待办。', 'ok');
    announce('已载入群聊截图预览');
  }

  async function handleImageFile(file, label) {
    try {
      setHint('正在压缩截图以加快识别…');
      const compressed = await compressImageBlob(file);
      showPreview(compressed, label || file.name || '剪贴板截图');
    } catch (e) {
      setHint('截图处理失败：' + (e?.message || '不支持的图片格式'), 'warn');
    }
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

  async function handleFile(file) {
    if (!file) return;
    const type = String(file.type || '').toLowerCase();
    const name = String(file.name || '').toLowerCase();
    if (type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(name)) {
      await handleImageFile(file, file.name);
      return;
    }
    if (type.includes('text') || type.includes('json') || /\.(txt|json)$/i.test(name)) {
      await handleTextFile(file);
      return;
    }
    setHint('仅支持 PNG/JPG/WebP 截图，或 .txt / .json 聊天记录文件。', 'warn');
  }

  // 1. Ctrl+V 粘贴截图（不干扰普通文本粘贴；打开弹窗/抽屉时不误截获）
  document.addEventListener('paste', (e) => {
    if (document.querySelector('.dialog:not([hidden]), .assistant-drawer:not([hidden])')) return;
    const dt = e.clipboardData;
    if (!dt || !dt.items) return;
    const imgItem = Array.from(dt.items).find((it) => it.kind === 'file' && /^image\//i.test(it.type));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    // 若右侧正处于「解析」详情视图，自动切回输入台让用户立即看到截图预览
    if (dom.consoleEl && dom.consoleEl.hidden) ctx.closeDetail?.();
    handleImageFile(file, '剪贴板截图');
  });

  // 2. 拖拽截图或 .txt / .json 文件到输入台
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
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFile(file);
  });

  // 3. 按钮选图 / 选文件
  if (dom.ingestPickBtn && dom.ingestFileEl) {
    dom.ingestPickBtn.addEventListener('click', () => dom.ingestFileEl.click());
    dom.ingestFileEl.addEventListener('change', () => {
      const file = dom.ingestFileEl.files?.[0];
      if (file) handleFile(file);
      dom.ingestFileEl.value = '';
    });
  }

  if (dom.ingestSampleBtn) {
    dom.ingestSampleBtn.addEventListener('click', () => {
      try {
        if (dom.consoleEl && dom.consoleEl.hidden) ctx.closeDetail?.();
        const sample = renderSyntheticWeChatCanvas();
        showPreview(sample, '合成示例截图');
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
      if (!pendingImage || !pendingImage.dataUrl) {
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
        await ctx.ai.visionExtract(pendingImage.dataUrl);
      } finally {
        dom.ingestRunBtn.disabled = Boolean(ctx.ai.isBusy?.());
      }
    });
  }

  return { clearPreview };
}
