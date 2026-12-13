import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { validateAudioPayload, resolveASRProvider, transcribeAudio } from '../server/asr.js';
import { createAppServer } from '../server/index.js';
import { createCloudVoiceController } from '../src/ui/assistant.js';

const SAMPLE_B64 = Buffer.from('fake-webm-audio-payload').toString('base64');

test('validateAudioPayload 校验 MIME 白名单、空数据与体积上限', () => {
  const ok = validateAudioPayload({ audioBase64: SAMPLE_B64, mimeType: 'audio/webm;codecs=opus', maxBytes: 1024 });
  assert.equal(ok.ok, true);
  assert.equal(ok.mime, 'audio/webm');
  assert.equal(ok.ext, 'webm');

  const badMime = validateAudioPayload({ audioBase64: SAMPLE_B64, mimeType: 'application/pdf' });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.status, 400);

  const empty = validateAudioPayload({ audioBase64: '', mimeType: 'audio/webm' });
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 400);

  for (const malformed of ['ab=cd', 'A', '====']) {
    const r = validateAudioPayload({ audioBase64: malformed, mimeType: 'audio/webm' });
    assert.equal(r.ok, false, `畸形 Base64 应被拒绝: ${malformed}`);
    assert.equal(r.status, 400);
  }

  const tooBig = validateAudioPayload({
    audioBase64: Buffer.alloc(200, 1).toString('base64'),
    mimeType: 'audio/webm',
    maxBytes: 64
  });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.status, 413);
});

test('resolveASRProvider 优先用户可用 ASR Key、回退服务端 ASR_API_KEY，且绝不借用 DEEPSEEK_API_KEY 并拦截 SSRF', () => {
  // 1. 仅配 DEEPSEEK_API_KEY 时不能用于 ASR
  const noAsr = resolveASRProvider(null, { deepseekApiKey: 'sk-deepseek-only', asrApiKey: '' });
  assert.equal(noAsr.ok, false);

  // 2. 服务端独立配置 ASR_API_KEY
  const serverAsr = resolveASRProvider(null, {
    asrApiKey: 'sk-sf-server',
    asrBaseUrl: 'https://api.siliconflow.cn/v1',
    asrModel: 'FunAudioLLM/SenseVoiceSmall'
  });
  assert.equal(serverAsr.ok, true);
  assert.equal(serverAsr.provider.isCustom, false);
  assert.equal(serverAsr.provider.endpoint, 'https://api.siliconflow.cn/v1/audio/transcriptions');
  assert.equal(serverAsr.provider.model, 'FunAudioLLM/SenseVoiceSmall');

  // 3. 用户自填硅基流动 Key 优先使用自定义通道
  const customSf = resolveASRProvider(
    { provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', key: 'sk-user-sf' },
    { asrApiKey: 'sk-sf-server' }
  );
  assert.equal(customSf.ok, true);
  assert.equal(customSf.provider.isCustom, true);
  assert.equal(customSf.provider.key, 'sk-user-sf');

  // 4. 公网拦截内网及 IPv6 映射云元数据 SSRF 地址
  for (const badUrl of ['http://127.0.0.1:8080/v1', 'http://[::ffff:169.254.169.254]/v1']) {
    const ssrf = resolveASRProvider(
      { provider: 'openai', baseUrl: badUrl, key: 'sk-user' },
      {},
      { allowLoopback: false }
    );
    assert.equal(ssrf.ok, false, `应拦截 SSRF 地址: ${badUrl}`);
  }
});

test('transcribeAudio 组装标准 multipart/form-data 并拦截 3xx 重定向', async () => {
  let seenUrl = '';
  let seenRedirect = '';
  let seenAuth = '';
  let seenModel = '';
  let seenFileName = '';

  const mockFetch = async (url, init) => {
    seenUrl = url;
    seenRedirect = init.redirect;
    seenAuth = init.headers.Authorization;
    seenModel = init.body.get('model');
    seenFileName = init.body.get('file')?.name || '';
    return new Response(JSON.stringify({ text: '周三下午三点交实验报告' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const r = await transcribeAudio({
    audioBase64: SAMPLE_B64,
    mimeType: 'audio/webm;codecs=opus',
    config: { asrApiKey: 'sk-sf-test', asrBaseUrl: 'https://api.siliconflow.cn/v1', asrModel: 'FunAudioLLM/SenseVoiceSmall' },
    fetchImpl: mockFetch
  });

  assert.equal(r.text, '周三下午三点交实验报告');
  assert.equal(seenUrl, 'https://api.siliconflow.cn/v1/audio/transcriptions');
  assert.equal(seenRedirect, 'manual');
  assert.equal(seenAuth, 'Bearer sk-sf-test');
  assert.equal(seenModel, 'FunAudioLLM/SenseVoiceSmall');
  assert.equal(seenFileName, 'voice.webm');

  // 3xx 重定向必须被拦截报错
  await assert.rejects(
    () => transcribeAudio({
      audioBase64: SAMPLE_B64,
      mimeType: 'audio/webm',
      config: { asrApiKey: 'sk-sf-test' },
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
    }),
    /重定向/
  );
});

test('POST /api/assistant/transcribe 端到端转写、健康检查 hasAsr 与服务端限流 429', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-asr-'));
  const { server } = createAppServer({
    dataFile: path.join(tmpDir, 'store.json'),
    config: {
      deepseekApiKey: '',
      asrApiKey: 'sk-sf-demo',
      asrBaseUrl: 'https://api.siliconflow.cn/v1',
      asrModel: 'FunAudioLLM/SenseVoiceSmall',
      dailyIpLimit: 1,
      dailyGlobalLimit: 10
    },
    fetchImpl: async () => new Response(JSON.stringify({ text: '明天上午十点开组会' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.hasAsr, true);
    assert.ok(health.limits.maxAudioBytes > 0);

    // 先发非法请求（空音频 400 与超大音频 413），绝不能白扣免费额度
    const badEmpty = await fetch(`${base}/api/assistant/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: '', mimeType: 'audio/webm' })
    });
    assert.equal(badEmpty.status, 400);

    // 首次合法请求仍应成功（说明前面 400 未消耗额度）
    const r1 = await fetch(`${base}/api/assistant/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: SAMPLE_B64, mimeType: 'audio/webm' })
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.text, '明天上午十点开组会');

    // 第二次触达单 IP 限流 429
    const r2 = await fetch(`${base}/api/assistant/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: SAMPLE_B64, mimeType: 'audio/webm' })
    });
    assert.equal(r2.status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/assistant/transcribe：客户端断开中止上游、上游 500 返回 502、超时返回 504', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gct-asr-err-'));
  let mode = 'hang';
  let upstreamAborted = false;

  const { server } = createAppServer({
    dataFile: path.join(tmpDir, 'store.json'),
    config: {
      deepseekApiKey: '',
      asrApiKey: 'sk-sf-demo',
      dailyIpLimit: 10,
      dailyGlobalLimit: 100
    },
    fetchImpl: async (_url, init) => {
      if (mode === 'hang') {
        return await new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            upstreamAborted = true;
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        });
      }
      if (mode === '500') {
        return new Response(JSON.stringify({ error: { message: 'upstream boom' } }), { status: 500 });
      }
      return new Response('not-json', { status: 200 });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. 客户端断开应传播到上游 signal
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(() => fetch(`${base}/api/assistant/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({ audioBase64: SAMPLE_B64, mimeType: 'audio/webm' })
    }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upstreamAborted, true, '客户端断开必须通过 res.on(close) 中止上游请求');

    // 2. 上游 500 -> 502
    mode = '500';
    const r502 = await fetch(`${base}/api/assistant/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: SAMPLE_B64, mimeType: 'audio/webm' })
    });
    assert.equal(r502.status, 502);

    // 3. transcribeAudio 超时 -> 504
    await assert.rejects(
      () => transcribeAudio({
        audioBase64: SAMPLE_B64,
        mimeType: 'audio/webm',
        config: { asrApiKey: 'sk-sf-demo' },
        timeoutMs: 30,
        fetchImpl: (_u, init) => new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => {
            const e = new Error('timeout');
            e.name = 'AbortError';
            rej(e);
          }, { once: true });
        })
      }),
      (err) => err?.status === 504
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createCloudVoiceController 完整状态机：录音 -> 停止释放音轨 -> 转写上屏 -> cancel 中止', async () => {
  let trackStopped = 0;
  let lastRecorder = null;
  const fakeStream = {
    getTracks: () => [{ stop: () => { trackStopped += 1; } }]
  };
  const fakeMediaDevices = {
    getUserMedia: async () => fakeStream
  };
  class FakeMediaRecorder {
    static isTypeSupported(t) { return t === 'audio/webm;codecs=opus'; }
    constructor(stream, opts) {
      this.stream = stream;
      this.mimeType = opts?.mimeType || 'audio/webm';
      this.state = 'inactive';
      lastRecorder = this;
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob(['hello-audio'], { type: this.mimeType }) });
      this.onstop?.();
    }
  }

  const phases = [];
  const transcripts = [];
  const ctrl = createCloudVoiceController({
    mediaDevices: fakeMediaDevices,
    MediaRecorderCtor: FakeMediaRecorder,
    transcribe: async ({ audioBase64, mimeType }) => {
      assert.ok(audioBase64.length > 0);
      assert.match(mimeType, /^audio\/webm/);
      return '周五下午交报告';
    },
    onTranscript: (t) => transcripts.push(t),
    onStateChange: (p) => phases.push(p)
  });

  assert.equal(ctrl.supported, true);
  assert.equal(await ctrl.start(), true);
  assert.equal(ctrl.isRecording(), true);
  assert.ok(lastRecorder);

  ctrl.stop();
  // 等待异步 Blob 编码与转写完成
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(trackStopped, 1, '停止录音后必须释放麦克风音轨');
  assert.deepEqual(transcripts, ['周五下午交报告']);
  assert.deepEqual(phases, ['recording', 'transcribing', 'idle']);

  // cancel 中止不应触发转写
  let transcribeCalledAfterCancel = false;
  const ctrl2 = createCloudVoiceController({
    mediaDevices: fakeMediaDevices,
    MediaRecorderCtor: FakeMediaRecorder,
    transcribe: async () => { transcribeCalledAfterCancel = true; return 'x'; }
  });
  await ctrl2.start();
  ctrl2.cancel();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl2.getPhase(), 'idle');
  assert.equal(transcribeCalledAfterCancel, false);

  // getUserMedia 权限弹窗等待期间调用 stop() 应立即取消并在流到达后自动释放音轨
  let resolveGUM = null;
  let deferredTrackStopped = 0;
  const ctrl3 = createCloudVoiceController({
    mediaDevices: {
      getUserMedia: () => new Promise((resolve) => { resolveGUM = resolve; })
    },
    MediaRecorderCtor: FakeMediaRecorder,
    transcribe: async () => 'should-not-run'
  });
  const startPromise = ctrl3.start();
  ctrl3.stop();
  assert.equal(ctrl3.getPhase(), 'idle');
  resolveGUM({ getTracks: () => [{ stop: () => { deferredTrackStopped += 1; } }] });
  await startPromise;
  assert.equal(deferredTrackStopped, 1, '延迟到达的音轨必须立即释放');

  // 非取消导致的 AbortError 必须复位 phase='idle' 并报错，不能永久卡死在 transcribing
  const errs4 = [];
  const ctrl4 = createCloudVoiceController({
    mediaDevices: fakeMediaDevices,
    MediaRecorderCtor: FakeMediaRecorder,
    transcribe: async () => {
      const e = new Error('网络中断');
      e.name = 'AbortError';
      throw e;
    },
    onError: (m) => errs4.push(m)
  });
  await ctrl4.start();
  ctrl4.stop();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl4.getPhase(), 'idle');
  assert.equal(errs4.length, 1);
});
