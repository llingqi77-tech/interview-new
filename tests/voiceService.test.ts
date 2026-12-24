import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceService, detectCapabilities } from '../src/services/voiceService.ts';

/**
 * 语音服务测试（PRD 4.1.5 / 4.1.6 / 附录 G / TC-04 / TC-10 / TC-12 / TC-13）
 * mock WebSocket / AudioContext / MediaRecorder / fetch，不触真实 StepFun。
 */

const originalFetch = globalThis.fetch;

// ---------- mock 基础设施 ----------

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  sent: any[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.onclose?.();
  }
  /** 测试辅助：投递一帧 */
  deliver(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

class MockAudioSource {
  buffer: any = null;
  startedAt: number | null = null;
  stopped = false;
  onended: (() => void) | null = null;
  connect() {
    return this;
  }
  start(t: number) {
    this.startedAt = t;
    // 模拟播放结束（真实 AudioBufferSource 播完触发 onended）；按 buffer 时长调度
    setTimeout(() => this.onended?.(), ((this.buffer?.duration ?? 0) * 1000));
  }
  stop() {
    this.stopped = true;
  }
}

class MockAudioContext {
  static sources: MockAudioSource[] = [];
  static loud = true;
  async decodeAudioData(_data: ArrayBuffer) {
    return { duration: 0.01, getChannelData: () => new Float32Array(240) };
  }
  state = 'running';
  currentTime = 0;
  destination = {};
  async resume() {
    this.state = 'running';
  }
  createBuffer(_ch: number, len: number) {
    return { duration: len / 24000, getChannelData: () => new Float32Array(len) };
  }
  createBufferSource() {
    const s = new MockAudioSource();
    MockAudioContext.sources.push(s);
    return s;
  }
  createMediaStreamSource(_stream: unknown) { return { connect() {} }; }
  createAnalyser() {
    return { fftSize: 512, getByteTimeDomainData: (data: Uint8Array) => data.fill(MockAudioContext.loud ? 150 : 128) };
  }
  async close() {}
}

class MockOfflineAudioContext {
  destination = {};
  length: number;
  constructor(_channels: number, length: number, _sampleRate: number) {
    this.length = length;
  }
  async decodeAudioData(_data: ArrayBuffer) {
    return { duration: 1, getChannelData: () => new Float32Array(24000) };
  }
  createBufferSource() {
    return { buffer: null as unknown, connect() {}, start() {} };
  }
  async startRendering() {
    return { getChannelData: () => new Float32Array(this.length) };
  }
}

class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  stream: unknown;
  constructor(stream: unknown) {
    this.stream = stream;
    MockMediaRecorder.instances.push(this);
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(900)]) });
    this.onstop?.();
  }
}

function installBrowserMocks() {
  (globalThis as any).WebSocket = MockWebSocket;
  (globalThis as any).AudioContext = MockAudioContext;
  (globalThis as any).OfflineAudioContext = MockOfflineAudioContext;
  (globalThis as any).MediaRecorder = MockMediaRecorder;
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
  });
}

beforeEach(() => {
  MockWebSocket.instances = [];
  MockAudioContext.sources = [];
  MockAudioContext.loud = true;
  MockMediaRecorder.instances = [];
  installBrowserMocks();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------- 能力探测与降级 ----------
test('TC-14/2.3: 无 Web Speech 环境降级纯文字（iOS Safari 场景）', () => {
  const caps = detectCapabilities();
  // node 环境无 window.SpeechRecognition
  assert.equal(caps.hasWebSpeech, false);
  assert.equal(caps.isIOS, false);
});

test('TC-14/2.3: 无 mediaDevices（旧设备/受限浏览器）→ 纯文字输入 + 纯文字输出', () => {
  const prev = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');
  Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: undefined });
  const caps = detectCapabilities();
  assert.equal(caps.hasMediaDevices, false);
  assert.equal(caps.inputMode, 'text');
  assert.equal(caps.outputMode, 'text-only');
  if (prev) Object.defineProperty(globalThis.navigator, 'mediaDevices', prev);
});

test('TC-10: StepFun 凭证不可用时 init() 降级（Web Speech / 文字）', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'STEPFUN_NOT_CONFIGURED' }), { status: 503 })) as any;
  const voice = new VoiceService({ inputMode: 'stepfun-asr', outputMode: 'qwen-tts' });
  const caps = await voice.init();
  // 无 Web Speech → 直接纯文字
  assert.equal(caps.inputMode, 'text');
  assert.equal(caps.outputMode, 'text-only');
});

test('TC-10: 凭证可用时保持 StepFun 模式', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ token: 't', endpoint: 'wss://api.stepfun.com/v1/realtime/audio', model: 'stepaudio-3-tts' }), { status: 200 })) as any;
  const voice = new VoiceService({ inputMode: 'stepfun-asr', outputMode: 'qwen-tts' });
  const caps = await voice.init();
  assert.equal(caps.inputMode, 'stepfun-asr');
  assert.equal(caps.outputMode, 'qwen-tts');
});

test('MiniMax ASR provider probe selects segmented ASR without StepFun realtime', async () => {
  let posts=0;
  globalThis.fetch=(async(url:string)=>{posts++;return new Response(JSON.stringify({provider:'minimax',model:'asr-1.0',segmented:true,realtime:false}),{status:200})}) as any;
  const voice=new VoiceService({inputMode:'stepfun-asr',outputMode:'text-only'});
  const caps=await voice.init();
  assert.equal(caps.inputMode,'minimax-asr');
  assert.equal(caps.asrProvider,'minimax');
  assert.equal(caps.realtimeAvailable,false);
  assert.equal(posts,1);
});

test('MiniMax VAD segments are normalized to WAV before streaming', async () => {
  let calls=0;
  const payloads:string[]=[];
  const formats:string[]=[];
  globalThis.fetch=(async(url:string,init?:any)=>{
    if(String(url)==='/api/asr'){
      calls++;const payload=JSON.parse(init.body);payloads.push(payload.audio);formats.push(payload.format.type);
      const word=calls===1?'第一段观点':'第二段补充';
      return new Response(`event: delta\ndata: ${JSON.stringify({delta:word})}\n\nevent: done\ndata: ${JSON.stringify({text:word})}\n\n`,{status:200,headers:{'Content-Type':'text/event-stream'}});
    }
    return new Response(JSON.stringify({provider:'minimax',model:'asr-1.0',segmented:true,realtime:false}),{status:200});
  }) as any;
  const voice=new VoiceService({inputMode:'minimax-asr',outputMode:'text-only'});
  const partials:string[]=[];let final='';
  await voice.startAsr(text=>partials.push(text),text=>{final=text});
  const poll=setInterval(()=>{},1000);
  try{
    // Exercise two utterance/silence cycles so the VAD closes two complete container segments.
    for (let segment = 0; segment < 2; segment++) {
      MockAudioContext.loud=true;
      await new Promise(resolve=>setTimeout(resolve,1050));
      MockAudioContext.loud=false;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    const result=await voice.stopAsr();
    assert.ok(calls>=2,`expected two VAD segments, got ${calls}`);
    assert.ok(payloads.every(Boolean));
    assert.ok(formats.every(format=>format==='wav'),`expected WAV normalization, got ${formats.join(',')}`);
    const wav=Buffer.from(payloads[0],'base64');
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    assert.equal(wav.toString('ascii',8,12),'WAVE');
    assert.ok(partials.length>=2,'SSE deltas should update the live subtitle');
    assert.match(result,/第一段观点/);assert.match(result,/第二段补充/);
    assert.equal(final,result);
  }finally{clearInterval(poll);voice.dispose()}
});

test('MiniMax continuous mode emits VAD boundaries and every completed segment', async () => {
  let calls=0;
  const segments:string[]=[];
  let vadStarts=0;
  let vadStops=0;
  globalThis.fetch=(async(url:string,init?:any)=>{
    if(String(url)==='/api/asr'){
      calls++;
      const payload=JSON.parse(init.body);
      assert.equal(payload.format.type,'wav');
      const word=calls===1?'第一段观点':'第二段补充';
      return new Response(`event: delta\ndata: ${JSON.stringify({delta:word})}\n\nevent: done\ndata: ${JSON.stringify({text:word})}\n\n`,{status:200,headers:{'Content-Type':'text/event-stream'}});
    }
    return new Response(JSON.stringify({provider:'minimax',model:'asr-1.0',segmented:true,realtime:false}),{status:200});
  }) as any;
  const voice=new VoiceService({inputMode:'minimax-asr',outputMode:'text-only'});
  await voice.startAsr(()=>{},()=>{},text=>segments.push(text),()=>{vadStarts++},()=>{vadStops++});
  const poll=setInterval(()=>{},1000);
  try{
    for (let segment=0;segment<2;segment++) {
      MockAudioContext.loud=true;
      await new Promise(resolve=>setTimeout(resolve,1050));
      MockAudioContext.loud=false;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    await voice.stopAsr();
    assert.deepEqual(segments,['第一段观点','第二段补充']);
    assert.ok(vadStarts>=2,`expected two VAD starts, got ${vadStarts}`);
    assert.ok(vadStops>=2,`expected two VAD stops, got ${vadStops}`);
  }finally{clearInterval(poll);voice.dispose()}
});

// ---------- TC-12：TTS 流式协议 ----------

test('TC-12/G.1: TTS 代理 SSE 流式（/api/tts：voice/rate/instruction 透传 + audio.delta 播放）', async () => {
  const pcm1 = Buffer.from([0x00, 0x01]).toString('base64');
  const pcm2 = Buffer.from([0x02, 0x03]).toString('base64');
  let captured: { url: string; body: any } | null = null;
  globalThis.fetch = (async (url: string, init?: any) => {
    captured = { url: String(url), body: JSON.parse(init?.body ?? '{}') };
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode(`event: delta\ndata: {"audio":"${pcm1}"}\n\n`));
        controller.enqueue(enc.encode(`event: delta\ndata: {"audio":"${pcm2}"}\n\n`));
        controller.enqueue(enc.encode('event: done\ndata: {}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as any;

  const voice = new VoiceService({ outputMode: 'qwen-tts' });
  await voice.speak('我认为应该先做用户调研', {
    voiceId: 'zhengpaiqingnian',
    rate: 1.25,
    emotion: 'serious',
    instruction: '语速稍快、坚定有力',
  });

  assert.ok(captured, '未调用 /api/tts');
  assert.equal(captured!.url, '/api/tts');
  assert.equal(captured!.body.text, '我认为应该先做用户调研');
  assert.equal(captured!.body.voice_id, 'zhengpaiqingnian');
  assert.equal(captured!.body.rate, 1.25);
  assert.equal(captured!.body.instruction, '语速稍快、坚定有力');
  assert.equal(MockAudioContext.sources.length, 2, 'PCM 分片未全部入队播放');

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(voice.isSpeaking(), false, '播完后仍在说话态');
});

test('首次播报等待初始化，初始化期间取消的开场不得迟到播放', async () => {
  let finishProbe!: (response: Response) => void;
  let ttsCalls = 0;
  globalThis.fetch = (async (url: string) => {
    if (url === '/api/tts-token') return new Promise<Response>((resolve) => { finishProbe = resolve; });
    ttsCalls++;
    return new Response('', { status: 200 });
  }) as typeof fetch;
  const voice = new VoiceService({ inputMode: 'text', outputMode: 'qwen-tts' });
  const ready = voice.init();
  const opening = voice.speak('主持人开场', { voiceId: 'zhengpaiqingnian' });
  assert.equal(ttsCalls, 0);
  voice.bargeIn();
  finishProbe(new Response('{}', { status: 200 }));
  await ready;
  await opening;
  assert.equal(ttsCalls, 0, '被取消的旧开场不得在初始化完成后重新出声');
  await voice.speak('新的开场', { voiceId: 'zhengpaiqingnian' });
  assert.equal(ttsCalls, 1);
  voice.dispose();
});

test('网关返回MP3时按编码音频解码播放，不当作PCM噪声', async () => {
  globalThis.fetch = (async () => new Response('event: delta\ndata: {"audio":"SUQz","encoding":"encoded"}\n\nevent: done\ndata: {}\n\n')) as typeof fetch;
  const voice = new VoiceService({ outputMode: 'qwen-tts' });
  await voice.speak('主持人开场', { voiceId: 'Cherry' });
  assert.equal(MockAudioContext.sources.length, 1);
  assert.equal(MockAudioContext.sources[0].buffer.duration, 0.01);
  voice.dispose();
});

test('TC-04: barge-in —— 用户抢话时同步停止播报（≤300ms）', async () => {
  globalThis.fetch = (async () => {
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`event: delta\ndata: {"audio":"${Buffer.alloc(48000).toString('base64')}"}\n\n`)
        );
        // 不关闭：模拟长播报
      },
    });
    return new Response(stream, { status: 200 });
  }) as any;

  const voice = new VoiceService({ outputMode: 'qwen-tts' });
  const speakPromise = voice.speak('我同意你的思路，补充一点样本量要足够。', { voiceId: 'shenchennanyin', emotion: 'neutral' });

  await new Promise((r) => setTimeout(r, 20));
  const source = MockAudioContext.sources[0];
  assert.ok(source, 'PCM 未入队播放');
  assert.equal(source.stopped, false);

  // barge-in：同步生效
  const t0 = Date.now();
  voice.bargeIn();
  assert.equal(source.stopped, true, 'barge-in 未立即停止音频');
  assert.equal(voice.isSpeaking(), false);
  assert.ok(Date.now() - t0 < 300, 'barge-in 超过 300ms');

  await speakPromise; // reader.cancel 使流正常结束，promise 不悬挂
});

test('TC-04: barge-in 发生在 TTS 建流阶段 → 迟到的流不得开始播放', async () => {
  let resolveFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    resolveFetchStarted = resolve;
  });
  let resolveFetchResponse!: (res: Response) => void;
  const fetchResponse = new Promise<Response>((resolve) => {
    resolveFetchResponse = resolve;
  });
  globalThis.fetch = (() => {
    resolveFetchStarted();
    return fetchResponse;
  }) as unknown as typeof fetch;

  const voice = new VoiceService({ outputMode: 'qwen-tts' });
  const speakPromise = voice.speak('这句台词应该被抢话取消', { voiceId: 'zhengpaiqingnian' });
  await fetchStarted;

  // 用户抢话时 fetch 还没返回，ttsReader 尚不存在
  voice.bargeIn();
  const pcm = Buffer.alloc(4800).toString('base64');
  resolveFetchResponse(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`event: delta\ndata: {"audio":"${pcm}"}\n\n`)
          );
          controller.close();
        },
      }),
      { status: 200 }
    )
  );

  await speakPromise;
  assert.equal(MockAudioContext.sources.length, 0, '抢话后迟到的 TTS 流仍入队播放');
  assert.equal(voice.isSpeaking(), false, '抢话后说话态应保持关闭');
});

test('TC-12: TTS 失败自动降级文字播报（不阻断群面）', async () => {
  globalThis.fetch = (async () => new Response('{}', { status: 503 })) as any;
  const voice = new VoiceService({ outputMode: 'qwen-tts' });
  await voice.speak('测试发言', { voiceId: 'stepfun_voice_01' });
  assert.equal(voice.getCapabilities().outputMode, 'text-only');
  // 降级后再次 speak 为 no-op 且不抛错
  await voice.speak('第二次发言', { voiceId: 'stepfun_voice_01' });
});

// ---------- TC-13：ASR SSE 流式 ----------

test('cancelAsr：迟到的 getUserMedia 轨道被回收，不启动录音（realtime 接管）', async () => {
  let resolvePermission!: (stream: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    resolvePermission = resolve;
  });
  let stopped = 0;
  const stream = {
    getTracks: () => [{ stop: () => { stopped += 1; } }],
  } as unknown as MediaStream;
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: () => permission },
  });

  const voice = new VoiceService({ inputMode: 'stepfun-asr' });
  const startPromise = voice.startAsr(
    () => {},
    () => {}
  );
  voice.cancelAsr(); // 等价于 realtime 耳会话建好后 controller 的取消动作
  resolvePermission(stream);
  await startPromise;

  assert.equal(stopped, 1, '迟到流的轨道未被回收');
  assert.equal(MockMediaRecorder.instances.length, 0, '取消后仍启动了录音');
});

test('TC-13/G.2: ASR 录音提交 → SSE 增量 + 最终转写', async () => {
  globalThis.fetch = (async (url: string) => {
    assert.ok(String(url).includes('/api/asr'), '应调用 /api/asr 代理');
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('event: delta\ndata: {"delta":"我认为"}\n\n'));
        controller.enqueue(enc.encode('event: delta\ndata: {"delta":"应该先做用户调研"}\n\n'));
        controller.enqueue(enc.encode('event: done\ndata: {"text":"我认为应该先做用户调研"}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as any;

  const voice = new VoiceService({ inputMode: 'stepfun-asr' });
  const partials: string[] = [];
  let finalText = '';
  await voice.startAsr(
    (p) => partials.push(p),
    (f) => {
      finalText = f;
    }
  );
  assert.equal(MockMediaRecorder.instances.length, 1, '未开始录音');

  const result = await voice.stopAsr();
  assert.equal(result, '我认为应该先做用户调研');
  assert.equal(finalText, '我认为应该先做用户调研');
  assert.deepEqual(partials, ['我认为', '我认为应该先做用户调研']);
});

test('TC-13: ASR 请求失败返回空串（前端保持手动输入，不崩溃）', async () => {
  globalThis.fetch = (async () => new Response('{}', { status: 500 })) as any;
  const voice = new VoiceService({ inputMode: 'stepfun-asr' });
  await voice.startAsr(
    () => {},
    () => {}
  );
  const result = await voice.stopAsr();
  assert.equal(result, '');
});

test('4.1.6: 无麦克风权限时 ASR 降级', async () => {
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => {
        throw new Error('Permission denied');
      },
    },
  });
  const voice = new VoiceService({ inputMode: 'stepfun-asr' });
  await voice.startAsr(
    () => {},
    () => {}
  );
  // 无 Web Speech → 降级纯文字
  assert.equal(voice.getCapabilities().inputMode, 'text');
});

// ---------- dispose ----------

test('dispose 释放资源不抛错', async () => {
  const voice = new VoiceService({ inputMode: 'stepfun-asr', outputMode: 'qwen-tts' });
  await voice.startAsr(
    () => {},
    () => {}
  );
  voice.dispose();
  assert.ok(true);
});

// ---------- webspeech-tts 兜底链：barge-in 必须掐断整条链 ----------
// 真实浏览器 speechSynthesis.cancel() 会对正在播报的 utterance 触发 onend；
// 若链在 onend 里继续 speakNext，被打断台词的后续句子会被接着读出去（TC-04 失效）。

class MockSynth {
  static spoken: string[] = [];
  current: MockUtterance | null = null;
  speak(u: MockUtterance) {
    MockSynth.spoken.push(u.text);
    this.current = u;
    u.onstart?.();
  }
  cancel() {
    // 复刻真实浏览器：取消当前 utterance 并触发其 onend
    const u = this.current;
    this.current = null;
    u?.onend?.();
  }
}

class MockUtterance {
  text: string;
  lang = '';
  rate = 1;
  pitch = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

test('TC-04/webspeech: barge-in 掐断兜底 TTS 链（cancel 触发 onend 后不得续播下一句）', async () => {
  MockSynth.spoken = [];
  const synth = new MockSynth();
  (globalThis as any).window = { speechSynthesis: synth };
  (globalThis as any).SpeechSynthesisUtterance = MockUtterance;
  try {
    const voice = new VoiceService({ inputMode: 'text', outputMode: 'webspeech-tts' });
    const p = voice.speak('第一句话。第二句话。第三句话。', { voiceId: 'host-voice' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(MockSynth.spoken.length, 1, '应先播第一句');
    assert.ok(voice.isSpeaking(), '播报中');

    voice.bargeIn();
    assert.equal(MockSynth.spoken.length, 1, 'barge-in 后不得把被打断台词的下一句续播出去');
    assert.equal(voice.isSpeaking(), false, 'barge-in 后应立即停止说话态');
    await p; // 旧链的 promise 必须收束，不能悬挂
    assert.equal(MockSynth.spoken.length, 1, 'await 收束过程中也不得续播');
  } finally {
    delete (globalThis as any).window;
    delete (globalThis as any).SpeechSynthesisUtterance;
  }
});

test('WebM 转写遇到 502 后，同一段录音转成 16k WAV 重试一次', async () => {
  let calls = 0;
  const prev = globalThis.OfflineAudioContext;
  (globalThis as any).OfflineAudioContext = class {
    async decodeAudioData() { return {duration:1, getChannelData:()=>new Float32Array([0,-1,1])}; }
  };
  globalThis.fetch = async (_url, init) => {
    if (++calls === 1) return new Response('',{status:502});
    const data = Buffer.from(JSON.parse(String(init?.body)).audio,'base64');
    assert.equal(data.toString('ascii',0,4),'RIFF');
    assert.equal(data.readUInt32LE(24),16000);
    assert.equal(data.readInt16LE(46),-32768);
    return new Response('event: done\ndata: {"text":"测试"}\n\n');
  };
  const voice = new VoiceService({inputMode:'stepfun-asr'});
  try {
    await voice.startAsr(()=>{},()=>{});
    assert.equal(await voice.stopAsr(),'测试');
    assert.equal(calls,2);
  } finally { voice.dispose(); globalThis.OfflineAudioContext = prev; }
});

test('preloaded candidate speech is cached by voice and speed as well as text',async()=>{
 const voices:string[]=[];
 globalThis.fetch=(async (_url,init)=>{
  voices.push(JSON.parse(String(init?.body)).voice_id);
  return new Response('data: {"audio":"AAE="}\n\ndata: {}\n\n');
 }) as typeof fetch;
 const voice=new VoiceService({outputMode:'qwen-tts'});
 voice.prepareIntro('大家好',{voiceId:'Ethan',rate:1});
 voice.prepareIntro('大家好',{voiceId:'Serena',rate:1});
 voice.prepareIntro('大家好',{voiceId:'Ethan',rate:1});
 voice.prepareIntro('大家好',{voiceId:'Ethan',rate:1.2});
 await new Promise(r=>setTimeout(r,0));
 assert.deepEqual(voices,['Ethan','Serena','Ethan']);
 voice.dispose();
});

test('interrupt preserves only the prefix covered by the decoded audio clock',async()=>{
 let clock!:MockAudioContext;
 class ClockContext extends MockAudioContext {
  constructor(){super();clock=this}
  async decodeAudioData(){return {duration:10,getChannelData:()=>new Float32Array(240000)}}
  createBufferSource(){
   const source=new MockAudioSource();
   source.start=()=>{};
   source.stop=()=>{source.stopped=true;source.onended?.()};
   MockAudioContext.sources.push(source);
   return source;
  }
 }
 (globalThis as any).AudioContext=ClockContext;
 globalThis.fetch=(async()=>new Response('event: delta\ndata: {"audio":"SUQzYXVkaW8=","encoding":"encoded"}\n\nevent: done\ndata: {}\n\n')) as typeof fetch;
 const voice=new VoiceService({outputMode:'qwen-tts'});
 const heard:string[]=[];
 const speaking=voice.speak('甲乙丙丁戊己庚辛壬癸',{voiceId:'Ethan',onProgress:p=>heard.push(p)});
 while(MockAudioContext.sources.length===0) await new Promise(r=>setTimeout(r,0));
 await new Promise(r=>setTimeout(r,0));
 clock.currentTime=4;
 voice.bargeIn();
 await speaking;
 assert.equal(heard.at(-1),'甲乙丙丁');
 voice.dispose();
});


test('streaming PCM interruption snapshots the prefix without completing unreceived text',async()=>{
 let clock!:MockAudioContext;
 class StreamingContext extends MockAudioContext {
  constructor(){super();clock=this}
  createBufferSource(){const source=new MockAudioSource();source.start=()=>{};source.stop=()=>{source.onended?.()};MockAudioContext.sources.push(source);return source}
 }
 (globalThis as any).AudioContext=StreamingContext;
 const pcm=Buffer.alloc(48000).toString('base64');
 globalThis.fetch=(async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('event: delta\ndata: '+JSON.stringify({audio:pcm})+'\n\n'))}}))) as typeof fetch;
 const voice=new VoiceService({outputMode:'qwen-tts'});const heard:string[]=[];
 const speaking=voice.speak('甲乙丙丁戊己庚辛壬癸',{voiceId:'wenrounansheng',onProgress:p=>heard.push(p)});
 while(MockAudioContext.sources.length===0)await new Promise(r=>setTimeout(r,0));
 clock.currentTime=.7;voice.bargeIn();const atStop=heard.at(-1);await speaking;
 assert.ok(atStop&&atStop.length>0&&atStop.length<10);
 assert.equal(heard.at(-1),atStop,'a cancelled stream must not certify the full draft');
 voice.dispose();
});
