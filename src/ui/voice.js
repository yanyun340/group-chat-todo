// 双轨语音输入控制器（浏览器 Web Speech API + 云端 MediaRecorder ASR，纯前端零依赖）

export function mapVoiceError(code) {
  switch (String(code || '')) {
    case 'not-allowed':
    case 'service-not-allowed':
      return '未获得麦克风权限，请在浏览器地址栏允许麦克风访问。';
    case 'no-speech':
      return '没有听到声音，请靠近麦克风重试。';
    case 'audio-capture':
      return '未检测到可用麦克风设备。';
    case 'network':
      return '浏览器内置语音服务不可用，可在 .env 配置免费硅基流动 ASR_API_KEY 启用云端语音，或按 Win+H 听写。';
    case 'aborted':
      return '';
    default:
      return '语音识别未能完成，请重试或直接打字输入。';
  }
}

export function createVoiceController({
  RecognitionCtor = null,
  getBaseText = () => '',
  onTranscript = () => {},
  onStateChange = () => {},
  onError = () => {},
  lang = 'zh-CN',
  maxLength = 300
} = {}) {
  const supported = typeof RecognitionCtor === 'function';
  let recording = false;
  let rec = null;
  let baseText = '';
  let hadError = false;
  let sessionId = 0;

  function start() {
    if (!supported || recording) return false;
    const sid = ++sessionId;
    baseText = String(getBaseText ? getBaseText() : '');
    hadError = false;

    let instance;
    try {
      instance = new RecognitionCtor();
      instance.lang = lang;
      instance.continuous = true;
      instance.interimResults = true;
    } catch (err) {
      onError('无法初始化语音识别，请重试或直接打字输入。', err?.name || 'init-failed');
      return false;
    }

    instance.onresult = (event) => {
      if (sid !== sessionId) return;
      const results = event?.results || [];
      let finalPart = '';
      let interimPart = '';
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        const piece = r && r[0] && typeof r[0].transcript === 'string' ? r[0].transcript : '';
        if (!piece) continue;
        if (r.isFinal) finalPart += piece;
        else interimPart += piece;
      }
      const combined = (baseText + finalPart + interimPart).slice(0, maxLength);
      onTranscript(combined, { finalText: finalPart, interimText: interimPart });
    };

    instance.onerror = (event) => {
      if (sid !== sessionId) return;
      const msg = mapVoiceError(event?.error);
      if (!msg) return;
      sessionId += 1;
      hadError = true;
      const cur = rec;
      rec = null;
      recording = false;
      if (cur) {
        cur.onresult = null;
        cur.onerror = null;
        cur.onend = null;
        try {
          if (typeof cur.abort === 'function') cur.abort();
          else if (typeof cur.stop === 'function') cur.stop();
        } catch { /* 忽略 */ }
      }
      onError(msg, event?.error);
      onStateChange(false, { hadError: true });
    };

    instance.onend = () => {
      if (sid !== sessionId) return;
      recording = false;
      rec = null;
      onStateChange(false, { hadError });
    };

    try {
      rec = instance;
      recording = true;
      instance.start();
      onStateChange(true, { hadError: false });
      return true;
    } catch (err) {
      rec = null;
      recording = false;
      hadError = true;
      onError('无法启动语音输入，请检查麦克风权限后重试。', err?.name || 'start-failed');
      onStateChange(false, { hadError: true });
      return false;
    }
  }

  function stop() {
    if (!recording && !rec) return;
    sessionId += 1;
    const cur = rec;
    rec = null;
    recording = false;
    if (cur) {
      cur.onresult = null;
      cur.onerror = null;
      cur.onend = null;
      try {
        if (typeof cur.abort === 'function') cur.abort();
        else if (typeof cur.stop === 'function') cur.stop();
      } catch {
        try { cur.stop?.(); } catch { /* 忽略 */ }
      }
    }
    onStateChange(false, { hadError });
  }

  function toggle() {
    return recording ? (stop(), false) : start();
  }

  return {
    supported,
    start,
    stop,
    toggle,
    isRecording: () => recording
  };
}

export function formatDurationMMSS(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    if (typeof FileReader !== 'undefined') {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('读取录音数据失败'));
      reader.readAsDataURL(blob);
      return;
    }
    if (typeof blob?.arrayBuffer === 'function') {
      blob.arrayBuffer().then((buf) => {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        resolve(typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64'));
      }).catch(reject);
      return;
    }
    reject(new Error('当前环境无法编码录音数据'));
  });
}

export function createCloudVoiceController({
  mediaDevices = null,
  MediaRecorderCtor = null,
  transcribe = null,
  onTranscript = () => {},
  onStateChange = () => {},
  onError = () => {},
  maxDurationMs = 60000
} = {}) {
  const supported = Boolean(
    mediaDevices &&
    typeof mediaDevices.getUserMedia === 'function' &&
    typeof MediaRecorderCtor === 'function'
  );

  let phase = 'idle'; // 'idle' | 'recording' | 'transcribing'
  let sessionId = 0;
  let stream = null;
  let recorder = null;
  let tickTimer = null;
  let stopTimer = null;
  let fetchCtrl = null;

  function releaseMedia() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    if (stream && typeof stream.getTracks === 'function') {
      stream.getTracks().forEach((t) => {
        try { t.stop(); } catch { /* 忽略 */ }
      });
    }
    stream = null;
    recorder = null;
  }

  function pickMimeType() {
    if (typeof MediaRecorderCtor?.isTypeSupported !== 'function') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4'
    ];
    for (const c of candidates) {
      try {
        if (MediaRecorderCtor.isTypeSupported(c)) return c;
      } catch { /* 忽略 */ }
    }
    return '';
  }

  async function start() {
    if (!supported || phase !== 'idle') return false;
    const sid = ++sessionId;
    phase = 'recording';
    onStateChange('recording', { elapsedSec: 0 });

    let acquired;
    try {
      acquired = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (sid !== sessionId) return false;
      phase = 'idle';
      const name = String(err?.name || '');
      const msg = (name === 'NotAllowedError' || name === 'PermissionDeniedError')
        ? '未获得麦克风权限，请在浏览器地址栏允许麦克风访问。'
        : (name === 'NotFoundError' || name === 'DevicesNotFoundError')
          ? '未检测到可用麦克风设备。'
          : '无法访问麦克风，请检查设备权限后重试。';
      onError(msg);
      onStateChange('idle', { hadError: true });
      return false;
    }

    if (sid !== sessionId) {
      acquired?.getTracks?.().forEach((t) => { try { t.stop(); } catch { /* 忽略 */ } });
      return false;
    }

    stream = acquired;
    const chosenMime = pickMimeType();
    const chunks = [];
    let rec;
    try {
      rec = chosenMime
        ? new MediaRecorderCtor(stream, { mimeType: chosenMime })
        : new MediaRecorderCtor(stream);
    } catch {
      releaseMedia();
      phase = 'idle';
      onError('浏览器无法启动录音器，请重试。');
      onStateChange('idle', { hadError: true });
      return false;
    }

    recorder = rec;
    rec.ondataavailable = (ev) => {
      if (ev?.data && ev.data.size > 0) chunks.push(ev.data);
    };

    rec.onerror = () => {
      if (sid !== sessionId) return;
      sessionId += 1;
      releaseMedia();
      phase = 'idle';
      onError('录音过程中发生异常，请重试。');
      onStateChange('idle', { hadError: true });
    };

    rec.onstop = async () => {
      const actualMime = rec.mimeType || chosenMime || 'audio/webm';
      releaseMedia();
      if (sid !== sessionId) return;

      if (!chunks.length) {
        phase = 'idle';
        onError('录音时间太短，请按住节奏再试一次。');
        onStateChange('idle', { hadError: true });
        return;
      }

      phase = 'transcribing';
      onStateChange('transcribing', {});

      try {
        const blob = new Blob(chunks, { type: actualMime });
        const audioBase64 = await blobToBase64(blob);
        if (sid !== sessionId) return;

        fetchCtrl = new AbortController();
        const text = await transcribe({
          audioBase64,
          mimeType: actualMime,
          signal: fetchCtrl.signal
        });
        if (sid !== sessionId) return;

        phase = 'idle';
        fetchCtrl = null;
        if (text && String(text).trim()) {
          onTranscript(String(text).trim());
          onStateChange('idle', { hadError: false });
        } else {
          onError('没有识别到清晰的语音内容，请靠近麦克风重试。');
          onStateChange('idle', { hadError: true });
        }
      } catch (err) {
        if (sid !== sessionId) return;
        phase = 'idle';
        fetchCtrl = null;
        onError(err?.message || '语音转写失败，请稍后重试。');
        onStateChange('idle', { hadError: true });
      }
    };

    const startTs = Date.now();
    tickTimer = setInterval(() => {
      if (sid !== sessionId || phase !== 'recording') return;
      const elapsedSec = Math.floor((Date.now() - startTs) / 1000);
      onStateChange('recording', { elapsedSec });
    }, 1000);
    stopTimer = setTimeout(() => {
      if (sid === sessionId && phase === 'recording') stop();
    }, maxDurationMs);

    try {
      rec.start();
      return true;
    } catch {
      releaseMedia();
      phase = 'idle';
      onError('无法启动录音，请重试。');
      onStateChange('idle', { hadError: true });
      return false;
    }
  }

  function stop() {
    if (phase !== 'recording') return;
    if (!recorder) {
      // 正处于 getUserMedia 权限等待期，直接取消并释放后续可能到达的流
      cancel();
      return;
    }
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {
      cancel();
    }
  }

  function cancel() {
    if (phase === 'idle' && !stream && !recorder && !fetchCtrl) return;
    sessionId += 1;
    if (fetchCtrl) {
      try { fetchCtrl.abort(); } catch { /* 忽略 */ }
      fetchCtrl = null;
    }
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch { /* 忽略 */ }
    }
    releaseMedia();
    phase = 'idle';
    onStateChange('idle', { hadError: false });
  }

  return {
    supported,
    start,
    stop,
    cancel,
    getPhase: () => phase,
    isActive: () => phase !== 'idle',
    isRecording: () => phase === 'recording'
  };
}
