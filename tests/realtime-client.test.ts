import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  REALTIME_INPUT_SAMPLE_RATE,
  RealtimeClient,
  RealtimeUnavailableError,
  type RealtimeEvents,
  type WsLike,
} from '../src/services/realtimeClient.ts';

/**
 * M7 P2：RealtimeClient 适配层测试（mock WS / mock mic / mock fetch）
 * - VAD start → 400ms 确认窗 → onVadStart；response.cancel 立即发出
 * - 确认窗内 speech_stopped = 咳嗽/键盘误触，不上报
 * - 800ms 冷却期内第二次 VAD 被忽略
 * - 转写 completed → onUserTranscript(isFinal)
 * - response.* 事件全部忽略（本项目把 Realtime 当流式 ASR+VAD 用）
 * - 断线指数退避重连，耗尽 → REALTIME_RECONNECT_FAILED + onClose（503 降级在 create 层）
 */

class MockWs implements WsLike {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: { code?: number }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  // 测试驱动
  /** confirm=true 模拟上游 session.created；代理先 101 后 429 时用 confirm=false */
  open(confirm = true): void {
    this.readyState = 1;
    this.onopen?.();
    if (confirm) {this.emit({ type: 'session.created', session: {} });this.emit({type:'session.updated',session:{}})}
  }
  emit(obj: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  sentJson(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Harness {
  events: RealtimeEvents & { log: string[] };
  sockets: MockWs[];
  frames: string[];
  urls: string[];
  client: RealtimeClient;
}

async function makeClient(overrides: Record<string, unknown> = {}): Promise<Harness> {
  const log: string[] = [];
  const events = {
    log,
    onVadStart: () => log.push('vadStart'),
    onVadStop: () => log.push('vadStop'),
    onUserTranscript: (p: { text: string; isFinal: boolean }) => log.push(`transcript:${p.text}:${p.isFinal}`),
    onAssistantTextDelta: (text: string) => log.push(`assistantDelta:${text}`),
    onAssistantTextDone: (text: string) => log.push(`assistantDone:${text}`),
    onError: (e: { code: string; message: string }) => log.push(`error:${e.code}`),
    onClose: () => log.push('close'),
  };
  const sockets: MockWs[] = [];
  const frames: string[] = [];
  const urls: string[] = [];
  const fetchFn = (async () =>
    new Response(JSON.stringify({ token: 't.token.sig', model: 'stepaudio-3-realtime-preview' }), { status: 200 })) as typeof fetch;
  const client = await RealtimeClient.create({
    events,
    fetchFn,
    wsFactory: (url) => {
      urls.push(url);
      const ws = new MockWs();
      sockets.push(ws);
      return ws;
    },
    micFactory: async (onFrame: (b64: string) => void) => {
      frames.push('__mic_started__');
      (makeClient as unknown as { lastOnFrame: (b64: string) => void }).lastOnFrame = onFrame;
      return { stop: () => frames.push('__mic_stopped__') };
    },
    confirmWindowMs: 20,
    cooldownMs: 40,
    reconnectDelaysMs: [10, 20, 30],
    ...overrides,
  });
  return { events, sockets, frames, urls, client };
}

function emitFrame(h: Harness, b64: string): void {
  (makeClient as unknown as { lastOnFrame: (b64: string) => void }).lastOnFrame?.(b64);
}

test('create：凭证 503 → RealtimeUnavailableError(fallback=push-to-talk)', async () => {
  const fetchFn = (async () => new Response(JSON.stringify({ fallback: 'push-to-talk' }), { status: 503 })) as typeof fetch;
  await assert.rejects(
    RealtimeClient.create({
      events: { onVadStart() {}, onVadStop() {}, onUserTranscript() {}, onError() {}, onClose() {} },
      fetchFn,
    }),
    (err: unknown) => err instanceof RealtimeUnavailableError && err.fallback === 'push-to-talk'
  );
});

test('上行采样率与 StepFun cookbook 一致：24kHz pcm16', () => {
  assert.equal(REALTIME_INPUT_SAMPLE_RATE, 24000);
});

test('asr-stream：专用凭证端点、16k session.update、累计文本 delta', async () => {
  const tokenUrls: string[] = [];
  const h = await makeClient({
    protocol: 'asr-stream',
    fetchFn: (async (url: string) => {
      tokenUrls.push(String(url));
      return new Response(JSON.stringify({ token: 'asr.token.sig', model: 'stepaudio-2.5-asr-stream' }), { status: 200 });
    }) as typeof fetch,
  });
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  assert.deepEqual(tokenUrls, ['/api/asr-stream-token']);
  const update = h.sockets[0].sentJson().find((m) => m.type === 'session.update') as {
    event_id: string;
    session: { audio: { input: { format: { rate: number }; transcription: { model: string }; turn_detection: { type: string } } } };
  };
  assert.ok(update.event_id);
  assert.equal(update.session.audio.input.format.rate, 16000);
  assert.equal(update.session.audio.input.transcription.model, 'stepaudio-2.5-asr-stream');
  assert.equal(update.session.audio.input.turn_detection.type, 'server_vad');
  emitFrame(h, 'QUJD');
  const append = h.sockets[0].sentJson().find((m) => m.type === 'input_audio_buffer.append') as { event_id?: string; audio: string };
  assert.ok(append.event_id, 'ASR Stream append 必须带 event_id');
  assert.equal(append.audio, 'QUJD');
  h.sockets[0].emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', text: '你好' });
  h.sockets[0].emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', text: '你好世界' });
  assert.deepEqual(h.events.log.filter((entry) => entry.startsWith('transcript:')), [
    'transcript:你好:false',
    'transcript:你好世界:false',
  ]);
  h.client.dispose();
});

test('start：open 即发 session.update(server_vad)，麦克风流 → append 帧', async () => {
  const h = await makeClient();
  h.client.start();
  assert.equal(h.client.state, 'connecting');
  h.sockets[0].open();
  await sleep(5);
  assert.equal(h.client.state, 'open');
  const sessionUpdate = h.sockets[0].sentJson().find((m) => m.type === 'session.update') as {
    session: { turn_detection: { type: string }; input_audio_format: string };
  };
  assert.ok(sessionUpdate, '未发送 session.update');
  assert.equal(sessionUpdate.session.turn_detection.type, 'server_vad');
  assert.equal(sessionUpdate.session.input_audio_format, 'pcm16');
  // 麦克风帧 → input_audio_buffer.append
  emitFrame(h, 'QUJD');
  const append = h.sockets[0].sentJson().find((m) => m.type === 'input_audio_buffer.append');
  assert.ok(append, '未发送音频 append');
  assert.equal((append as { audio: string }).audio, 'QUJD');
  // 静音后不再上行
  h.client.setMuted(true);
  const before = h.sockets[0].sentJson().length;
  emitFrame(h, 'REVG');
  assert.equal(h.sockets[0].sentJson().length, before);
  h.client.dispose();
});

test('音频背压：WebSocket 缓冲过高时暂停上行帧', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  const before = h.sockets[0].sentJson().length;
  h.sockets[0].bufferedAmount = 600 * 1024;
  emitFrame(h, 'QUJD');
  assert.equal(h.sockets[0].sentJson().length, before, '高 backlog 时不应继续追加音频');
  h.sockets[0].bufferedAmount = 0;
  emitFrame(h, 'REVG');
  assert.equal(h.sockets[0].sentJson().length, before + 1, '缓冲恢复后继续上行');
  h.client.dispose();
});

test('VAD start：立即 response.cancel；400ms 确认窗后 onVadStart；speech_stopped → onVadStop', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_started', item_id: 'm1' });
  // 同步：response.cancel 已发出，onVadStart 尚未触发（确认窗）
  assert.ok(h.sockets[0].sentJson().some((m) => m.type === 'response.cancel'));
  assert.deepEqual(h.events.log, []);
  await sleep(40); // 过 20ms 确认窗
  assert.deepEqual(h.events.log, ['vadStart']);
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'm1' });
  assert.deepEqual(h.events.log, ['vadStart', 'vadStop']);
  h.client.dispose();
});

test('咳嗽/键盘：确认窗内 speech_stopped → 不上报任何 VAD 事件（E2E-3）', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_started', item_id: 'm1' });
  await sleep(5); // 窗内
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'm1' });
  await sleep(40);
  assert.deepEqual(h.events.log, []);
  h.client.dispose();
});

test('冷却期：onVadStart 后 cooldownMs 内第二次 speech_started 被忽略', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_started', item_id: 'm1' });
  await sleep(30); // 确认窗过 → vadStart
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'm1' });
  // 冷却 40ms 内再次开口 → 忽略
  h.sockets[0].emit({ type: 'input_audio_buffer.speech_started', item_id: 'm2' });
  await sleep(30);
  assert.deepEqual(h.events.log, ['vadStart', 'vadStop']);
  h.client.dispose();
});

test('耳会话不在 speech_started 提前 cancel；等 response.created 再取消；嘴会话不取消', async () => {
  const ear = await makeClient({ channel: 'ear' });
  ear.client.start();
  ear.sockets[0].open();
  await sleep(5);
  // 2026-12 实测：耳会话在 speech_started 立刻 cancel 会让输入轮停在 delta，
  // 收不到 speech_stopped/committed/completed；只能在 response.created 取消。
  ear.sockets[0].emit({ type: 'input_audio_buffer.speech_started', item_id: 'm1' });
  assert.equal(ear.sockets[0].sentJson().filter((m) => m.type === 'response.cancel').length, 0);
  ear.sockets[0].emit({type:'input_audio_buffer.speech_stopped',item_id:'m1'});
  assert.equal(ear.sockets[0].sentJson().filter(m=>m.type==='response.cancel').length,0);
  const before = ear.sockets[0].sentJson().filter((m) => m.type === 'response.cancel').length;
  ear.sockets[0].emit({ type: 'response.created' });
  assert.equal(ear.sockets[0].sentJson().filter((m) => m.type === 'response.cancel').length, before + 1);
  ear.client.dispose();

  const mouth = await makeClient({ channel: 'mouth', voice: 'zhengpaiqingnian' });
  mouth.client.start();
  mouth.sockets[0].open();
  await sleep(5);
  mouth.sockets[0].emit({ type: 'response.created' });
  assert.equal(mouth.sockets[0].sentJson().filter((m) => m.type === 'response.cancel').length, 0);
  mouth.client.dispose();
});

test('转写：completed → onUserTranscript(isFinal=true)；AI 字幕走 transcript/text 事件', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].emit({ type: 'response.audio.delta', delta: 'xxx' });
  h.sockets[0].emit({ type: 'response.text.delta', delta: '你好' });
  h.sockets[0].emit({ type: 'response.audio_transcript.done', transcript: '模型回复' });
  h.sockets[0].emit({ type: 'session.created', session: {} });
  assert.deepEqual(h.events.log, ['assistantDelta:你好', 'assistantDone:模型回复']);
  h.sockets[0].emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我认为应该先做调研' });
  assert.deepEqual(h.events.log, [
    'assistantDelta:你好',
    'assistantDone:模型回复',
    'transcript:我认为应该先做调研:true',
  ]);
  h.client.dispose();
});

test('AI 字幕：text.done 兜底；同一 response 的重复 done 只上报一次', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].emit({ type: 'response.created' });
  h.sockets[0].emit({ type: 'response.text.delta', delta: '完整' });
  h.sockets[0].emit({ type: 'response.text.done', text: '完整回复' });
  h.sockets[0].emit({ type: 'response.audio_transcript.done', transcript: '完整回复' });
  assert.deepEqual(h.events.log, ['assistantDelta:完整', 'assistantDone:完整回复']);

  // 新 response 可以再次上报完结
  h.sockets[0].emit({ type: 'response.created' });
  h.sockets[0].emit({ type: 'response.text.done', text: '第二句' });
  assert.deepEqual(h.events.log, ['assistantDelta:完整', 'assistantDone:完整回复', 'assistantDone:第二句']);
  h.client.dispose();
});

test('断线重连：非主动断线 → 退避重连成功；连续失败耗尽 → REALTIME_RECONNECT_FAILED + onClose', async () => {
  // 成功路径：断开后按退避重连，open 后计数复位
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].drop();
  await sleep(25); // 第一次退避 10ms
  assert.equal(h.sockets.length, 2, '应发起第一次重连');
  h.sockets[1].open();
  await sleep(5);
  assert.equal(h.client.state, 'open');
  h.client.dispose();

  // 耗尽路径：持续未 open 的掉线 → 3 次退避后 error + close
  const h2 = await makeClient();
  h2.client.start();
  h2.sockets[0].open();
  await sleep(5);
  h2.sockets[0].drop();
  await sleep(25); // → sockets[1]
  assert.equal(h2.sockets.length, 2);
  h2.sockets[1].drop();
  await sleep(35); // → sockets[2]
  assert.equal(h2.sockets.length, 3);
  h2.sockets[2].drop();
  await sleep(45); // → sockets[3]
  assert.equal(h2.sockets.length, 4);
  h2.sockets[3].drop();
  await sleep(10);
  assert.equal(h2.client.state, 'error');
  assert.ok(h2.events.log.includes('error:REALTIME_RECONNECT_FAILED'));
  assert.ok(h2.events.log.includes('close'));
  h2.client.dispose();
});
test('stop→start：旧 socket 迟到的 close/message 不得影响新连接', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const h = await makeClient({ reconnectDelaysMs: [10] });
    h.client.start();
    h.sockets[0].open();

    // 主动停 → 立刻重启：两个 socket 短暂并存，旧 socket 的事件必须被忽略
    h.client.stop();
    h.client.start();
    assert.equal(h.sockets.length, 2, 'restart 应创建新连接');
    h.sockets[1].open();
    assert.equal(h.client.state, 'open');

    h.sockets[0].drop(); // 旧连接迟到的 close
    h.sockets[0].emit({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '旧连接幽灵转写',
    }); // 旧连接迟到的 message
    mock.timers.tick(30); // 超过 reconnectDelaysMs[0]

    assert.equal(h.client.state, 'open', '旧 close 把新连接状态改掉了');
    assert.equal(h.sockets.length, 2, '旧 close 触发了重复重连');
    assert.ok(!h.events.log.includes('transcript:旧连接幽灵转写:true'), '旧连接消息泄漏进当前会话');
    h.client.dispose();
  } finally {
    mock.timers.reset();
  }
});

test('代理先 101 后上游 429：onopen 不得清零退避，有限次后必须降级', async () => {
  const h = await makeClient({ initialRetryDelaysMs: [1], reconnectDelaysMs: [10] });
  h.client.start();
  // 代理先给浏览器 101（open），但上游握手失败 → 没有 session.created
  h.sockets[0].open(false);
  h.sockets[0].drop();
  await sleep(5);
  assert.equal(h.sockets.length, 2, '应快速重试一次');
  h.sockets[1].open(false);
  h.sockets[1].drop();
  await sleep(5);
  assert.equal(h.client.state, 'error', '101 后 429 的循环必须在有限次内降级');
  assert.ok(h.events.log.includes('close'), '未触发 onClose，控制器不会退回按键说话');
  h.client.dispose();
});

test('初始建连即失败：按 initialRetryDelaysMs 有界重试，耗尽后降级', async () => {
  const h = await makeClient({ initialRetryDelaysMs: [1, 1] });
  h.client.start();
  assert.equal(h.sockets.length, 1);
  // 从未 open 就断（ws 连接被拒）→ 继续重试
  h.sockets[0].drop();
  await sleep(5);
  assert.equal(h.sockets.length, 2, '第一次重试');
  h.sockets[1].drop();
  await sleep(5);
  assert.equal(h.sockets.length, 3, '第二次重试');
  // 最后一次仍失败 → error + close，不再无限重试
  h.sockets[2].drop();
  await sleep(5);
  assert.equal(h.sockets.length, 3, '重试耗尽后不应再建连');
  assert.equal(h.client.state, 'error');
  assert.ok(h.events.log.includes('error:REALTIME_RECONNECT_FAILED'));
  assert.ok(h.events.log.includes('close'));
  h.client.dispose();
});


test('create：只使用明确配置并验证过的备用 WS URL，不按 Vercel hostname 推导 ECS 端口', async () => {
  const hadWindow = 'window' in globalThis;
  const winDescriptor = hadWindow ? Object.getOwnPropertyDescriptor(globalThis, 'window') : null;
  Object.defineProperty(globalThis, 'window', {
    value: { location: { href: 'https://interview.example/app', protocol: 'https:', host: 'interview.example' } },
    configurable: true,
  });
  try {
    const h = await makeClient({
      initialRetryDelaysMs: [1, 1],
      fetchFn: async () =>
        new Response(JSON.stringify({ token: 't.token.sig', model: 'stepaudio-3-realtime-preview', ws_port: 8443 }), {
          status: 200,
        }),
    });
    h.client.start();
    assert.equal(h.urls[0], 'wss://interview.example/api/realtime?token=t.token.sig');
    h.sockets[0].drop();
    await sleep(5);
    assert.equal(h.urls[1], 'wss://interview.example/api/realtime?token=t.token.sig');
    assert.equal(h.urls.some(url => url.includes(':8443/')), false);
    h.client.dispose();
  } finally {
    if (winDescriptor) Object.defineProperty(globalThis, 'window', winDescriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('初始建连失败：有备用 WS 地址时先换端口重试，成功后不再降级', async () => {
  const fallback = 'wss://backup.example/api/realtime?token=t.token.sig';
  const h = await makeClient({ initialRetryDelaysMs: [1], wsFallbackUrl: fallback });
  h.client.start();
  assert.equal(h.urls[0], '/api/realtime?token=t.token.sig');

  // 同源 WS 握手被重置（Firefox 报 1006）→ 下一次必须换备用地址。
  h.sockets[0].drop();
  await sleep(5);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.urls[1], fallback);

  h.sockets[1].open();
  await sleep(5);
  assert.equal(h.client.state, 'open');
  assert.ok(!h.events.log.includes('error:REALTIME_RECONNECT_FAILED'));
  assert.ok(!h.events.log.includes('close'));
  h.client.dispose();
});

test('握手超时：代理挂住 upgrade 时主动断开，切备用地址', async () => {
 const fallback='wss://backup.example/api/realtime?token=t.token.sig';
 const h=await makeClient({handshakeTimeoutMs:100,initialRetryDelaysMs:[1],wsFallbackUrl:fallback});
 try {
  h.client.start();await sleep(125);
  assert.equal(h.sockets[0].closed,true);
  assert.equal(h.sockets.length,2,'timeout must recover even when close never arrives');
  assert.equal(h.urls[1],fallback);
  h.sockets[1].open();await sleep(1);
  assert.equal(h.client.state,'open');
 }finally{h.client.dispose()}
});

test('上游 error 事件：response.cancel 噪音吞掉；不可恢复错误上抛 onError', async () => {
  const h = await makeClient();
  h.client.start();
  h.sockets[0].open();
  await sleep(5);
  h.sockets[0].emit({ type: 'error', error: { type: 'invalid_request_error', message: 'no ongoing response to cancel' } });
  h.sockets[0].emit({ type: 'error', error: { type: 'request_params_invalid', code: '400', message: 'voice not-a-real-voice-zzz is not valid' } });
  h.sockets[0].emit({ type: 'error', error: { type: 'permission_error', message: 'upstream permission failed' } });
  assert.deepEqual(h.events.log, ['error:request_params_invalid', 'error:permission_error']);
  h.client.dispose();
});

test('ear streams revised input text, tracks pending transcripts, and deduplicates final ids',async()=>{
 const h=await makeClient({channel:'ear'});
 h.client.start();h.sockets[0].open();
 const ws=h.sockets[0];
 ws.emit({type:'input_audio_buffer.speech_started',item_id:'u1'});
 ws.emit({type:'input_audio_buffer.speech_stopped',item_id:'u1'});
 ws.emit({type:'conversation.item.input_audio_transcription.delta',item_id:'u1',delta:'我建议'});
 ws.emit({type:'conversation.item.input_audio_transcription.delta',item_id:'u1',delta:'会员预约'});
 assert.ok(h.events.log.includes('transcript:我建议会员预约:false'));
 ws.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'我建议会员预约'});
 assert.match(h.events.log.at(-1)!,/transcript:我建议会员预约:true/);
 ws.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'我建议会员预约'});
 assert.equal(h.events.log.filter(x=>x==='transcript:我建议会员预约:true').length,1);
 h.client.dispose();
});

test('a short final hypothesis cannot replace a longer streamed transcript',async()=>{
 const h=await makeClient({channel:'ear'});
 h.client.start();h.sockets[0].open();const ws=h.sockets[0];
 ws.emit({type:'conversation.item.input_audio_transcription.delta',item_id:'long',delta:'我在第一段实习中负责用户访谈和实验设计'});
 ws.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'long',transcript:'嗯'});
 assert.ok(h.events.log.includes('transcript:我在第一段实习中负责用户访谈和实验设计:true'));
 h.client.dispose();
});


test('input readiness is reported after microphone setup, never at websocket upgrade',async()=>{
 let ready=0;
 const h=await makeClient({events:{onVadStart(){},onVadStop(){},onUserTranscript(){},onError(){},onClose(){},onReady(){ready++}}});
 h.client.start();h.sockets[0].open(false);
 assert.equal(ready,0);
 h.sockets[0].emit({type:'session.created'});
 await new Promise(r=>setTimeout(r,0));
 assert.equal(ready,0,'session configuration has not been acknowledged');
 h.sockets[0].emit({type:'session.updated'});
 await new Promise(r=>setTimeout(r,0));
 assert.equal(ready,1);
 h.client.dispose();
});

test('muting releases the capture device and unmuting reacquires exactly one input',async()=>{
 const h=await makeClient({channel:'ear'});
 h.client.start();h.sockets[0].open();await new Promise(r=>setTimeout(r,0));
 h.client.setMuted(true);
 assert.equal(h.frames.filter(v=>v==='__mic_stopped__').length,1);
 h.client.setMuted(false);await new Promise(r=>setTimeout(r,0));
 assert.equal(h.frames.filter(v=>v==='__mic_started__').length,2);
 h.client.dispose();
});

test('reconnect refreshes credentials for sessions longer than token lifetime',async()=>{
 let issued=0;
 const h=await makeClient({fetchFn:async()=>new Response(JSON.stringify({token:'token-'+(++issued),model:'step-audio-2-mini'})),reconnectDelaysMs:[1]});
 try{h.client.start();h.sockets[0].open();h.sockets[0].drop();await sleep(25);
 assert.equal(issued,2);assert.match(h.urls[1],/token=token-2/)}finally{h.client.dispose()}
});
test('dispose while refreshing a credential cannot resurrect the microphone',async()=>{
 let issued=0,resolve!: (r:Response)=>void;
 const h=await makeClient({fetchFn:async()=>++issued===1?new Response(JSON.stringify({token:'first',model:'step-audio-2-mini'})):new Promise<Response>(r=>{resolve=r}),reconnectDelaysMs:[1]});
 h.client.start();h.sockets[0].open();h.sockets[0].drop();await sleep(10);h.client.dispose();
 assert.equal(issued,2);resolve(new Response(JSON.stringify({token:'late',model:'step-audio-2-mini'})));await sleep(10);
 assert.equal(h.sockets.length,1);
});



test('unchanged silence settings do not reset an in-flight VAD every room tick',async()=>{
 const h=await makeClient({channel:'ear',silenceDurationMs:3000});
 try{
  h.client.start();h.sockets[0].open();
  const before=h.sockets[0].sentJson().filter(m=>m.type==='session.update').length;
  h.client.setSilenceDuration(3000);h.client.setSilenceDuration(3000);
  assert.equal(h.sockets[0].sentJson().filter(m=>m.type==='session.update').length,before);
  h.client.setSilenceDuration(8000);h.client.setSilenceDuration(8000);
  assert.equal(h.sockets[0].sentJson().filter(m=>m.type==='session.update').length,before+1);
 }finally{h.client.dispose()}
});



test('temporary provider server_error reconnects without failing the ear',async()=>{
 const h=await makeClient({channel:'ear',reconnectDelaysMs:[1]});
 try{
  h.client.start();h.sockets[0].open();
  h.sockets[0].emit({type:'error',error:{type:'server_error',message:'server error'}});
  assert.equal(h.sockets[0].closed,true);
  assert.ok(!h.events.log.includes('error:server_error'));
  h.sockets[0].drop();await sleep(20);assert.equal(h.sockets.length,2);
  h.sockets[1].open();h.sockets[1].emit({type:'conversation.item.input_audio_transcription.completed',item_id:'after-recovery',transcript:'恢复后的完整发言'});
  assert.ok(h.events.log.includes('transcript:恢复后的完整发言:true'));
 }finally{h.client.dispose()}
});
test('repeated provider server errors exhaust a bounded recovery budget',async()=>{
 const h=await makeClient({channel:'ear',reconnectDelaysMs:[1]});
 try{
  h.client.start();
  for(let i=0;i<3;i++){
   const ws=h.sockets.at(-1)!;ws.open();ws.emit({type:'error',error:{type:'server_error',message:'server error'}});
   if(i<2){assert.ok(!h.events.log.includes('error:server_error'));ws.drop();await sleep(20)}
  }
  assert.equal(h.sockets.length,3);assert.equal(h.events.log.filter(x=>x==='error:server_error').length,1);
 }finally{h.client.dispose()}
});



test('completed input mute/resume does not clear provider state',async()=>{
 const h=await makeClient({channel:'ear'});try{
  h.client.start();h.sockets[0].open();
  h.sockets[0].emit({type:'input_audio_buffer.speech_started'});
  h.sockets[0].emit({type:'conversation.item.input_audio_transcription.completed',item_id:'done',transcript:'完整发言'});
  h.client.setMuted(true);h.client.setMuted(false);
  assert.equal(h.sockets[0].closed,false);
  assert.equal(h.sockets[0].sentJson().filter(x=>x.type==='input_audio_buffer.clear').length,0);
 }finally{h.client.dispose()}
});
test('muting unfinished input replaces that session rather than carrying stale audio',async()=>{
 const h=await makeClient({channel:'ear'});try{
  h.client.start();h.sockets[0].open();h.sockets[0].emit({type:'input_audio_buffer.speech_started'});
  h.client.setMuted(true);assert.equal(h.sockets[0].closed,true);
 }finally{h.client.dispose()}
});



test('configured ECS authority on a public alias is ignored; use same-origin Vercel relay',async()=>{
 const h=await makeClient({initialRetryDelaysMs:[1],fetchFn:async()=>new Response(JSON.stringify({token:'safe-token',model:'step-audio-2-mini',ws_url:'wss://groupinterview.online:8443/api/realtime'}))});
 try{
  h.client.start();
  assert.equal(h.urls[0],'/api/realtime?token=safe-token');
  assert.equal(h.urls.length,1);
 }finally{h.client.dispose()}
});
test('invalid configured realtime authority keeps the same-origin path',async()=>{
 for(const ws_url of ['https://bad.example/api/realtime','wss://name:pass@bad.example/api/realtime','wss://bad.example/wrong']){
  const h=await makeClient({fetchFn:async()=>new Response(JSON.stringify({token:'safe',model:'step-audio-2-mini',ws_url}))});
  try{h.client.start();assert.equal(h.urls[0],'/api/realtime?token=safe')}finally{h.client.dispose()}
 }
});

test('a websocket upgrade without session configuration times out and leaves a usable fallback', async () => {
 const h=await makeClient({handshakeTimeoutMs:20,initialRetryDelaysMs:[]});
 try {
  h.client.start();h.sockets[0].open(false);h.sockets[0].emit({type:'session.created'});
  await sleep(45);
  assert.equal(h.client.state,'error');
  assert.ok(h.events.log.includes('close'));
  assert.equal(h.frames.length,0);
 } finally {h.client.dispose()}
});
test('muted reconnection becomes ready without reopening the microphone', async () => {
 let ready=0;
 const h=await makeClient({channel:'ear',reconnectDelaysMs:[1],events:{
  onVadStart(){},onVadStop(){},onUserTranscript(){},onError(){},onClose(){},onReady(){ready++}
 }});
 try {
  h.client.start();h.sockets[0].open();await sleep(1);h.client.setMuted(true);
  h.sockets[0].drop();await sleep(15);h.sockets[1].open();await sleep(1);
  assert.equal(ready,2,'configured muted input must release the reconnecting UI');
  assert.equal(h.frames.filter(x=>x==='__mic_started__').length,1);
 } finally {h.client.dispose()}
});
test('created-only reconnects cannot reset the recovery budget forever', async () => {
 const h=await makeClient({handshakeTimeoutMs:20,reconnectDelaysMs:[1]});
 try {
  h.client.start();h.sockets[0].open();h.sockets[0].drop();await sleep(15);
  h.sockets[1].open(false);h.sockets[1].emit({type:'session.created'});await sleep(45);
  assert.equal(h.sockets.length,2);assert.equal(h.client.state,'error');
  assert.ok(h.events.log.includes('close'));
 } finally {h.client.dispose()}
});
test('finishing server VAD input drains with silence and never sends an unsupported commit', async () => {
 const h=await makeClient({channel:'ear'});
 try {
  h.client.start();h.sockets[0].open();await sleep(1);
  h.sockets[0].emit({type:'input_audio_buffer.speech_started'});
  const finishing=h.client.finishInput();
  assert.ok(!h.sockets[0].sentJson().some(x=>x.type==='input_audio_buffer.commit'));
  const tail=h.sockets[0].sentJson().find(x=>x.type==='input_audio_buffer.append');
  assert.ok(tail,'server VAD must receive the silent tail after hardware capture stops');
  assert.equal(Buffer.from(String(tail.audio),'base64').byteLength,4800);
  h.sockets[0].emit({type:'input_audio_buffer.speech_stopped',item_id:'last'});
  h.sockets[0].emit({type:'conversation.item.input_audio_transcription.completed',item_id:'last',transcript:'最后一句不能丢失'});
  assert.equal(await finishing,true);
  assert.ok(h.events.log.includes('transcript:最后一句不能丢失:true'));
 } finally {h.client.dispose()}
});

test('an unresponsive microphone cannot leave the input permanently connecting',async()=>{
 const h=await makeClient({micTimeoutMs:20,micFactory:()=>new Promise(()=>{})});
 try {
  h.client.start();h.sockets[0].open();await sleep(45);
  assert.equal(h.client.state,'error');assert.ok(h.events.log.includes('error:REALTIME_MIC_TIMEOUT'));
  assert.ok(h.events.log.includes('close'));
 }finally{h.client.dispose()}
});
test('a pending microphone from the previous socket cannot block or feed the new connection',async()=>{
 let calls=0,finishOld!: (h:{stop():void})=>void,oldStopped=0;
 let oldFrame!:(b:string)=>void;
 const h=await makeClient({reconnectDelaysMs:[1],micFactory:(onFrame:(b:string)=>void)=>{
  calls++;if(calls===1){oldFrame=onFrame;return new Promise(r=>{finishOld=r})}
  return Promise.resolve({stop(){}});
 }});
 try {
  h.client.start();h.sockets[0].open();h.sockets[0].drop();await sleep(15);h.sockets[1].open();await sleep(1);
  assert.equal(calls,2);
  oldFrame('AAAA');assert.equal(h.sockets[1].sentJson().filter(x=>x.type==='input_audio_buffer.append').length,0);
  finishOld({stop(){oldStopped++}});await sleep(1);assert.equal(oldStopped,1);
 }finally{h.client.dispose()}
});

test('an old completed transcript cannot finish a newer in-flight audio segment',async()=>{
 const h=await makeClient({channel:'ear'});try{
  h.client.start();h.sockets[0].open();await sleep(1);const ws=h.sockets[0];
  ws.emit({type:'input_audio_buffer.speech_started',item_id:'a'});
  ws.emit({type:'input_audio_buffer.speech_stopped',item_id:'a'});
  ws.emit({type:'input_audio_buffer.speech_started',item_id:'b'});
  ws.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'a',transcript:'第一段'});
  let resolved=false;
  const finishing=h.client.finishInput().then(ok=>{resolved=true;return ok});
  await sleep(1);assert.equal(resolved,false);
  ws.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'b',transcript:'第二段也不能丢'});
  assert.equal(await finishing,true);
 }finally{h.client.dispose()}
});
test('an established route failure tries the alternate route with a refreshed token',async()=>{
 let issued=0;const backup='wss://backup.example/api/realtime?token=old';
 const h=await makeClient({channel:'ear',reconnectDelaysMs:[1,1],wsFallbackUrl:backup,
  fetchFn:async()=>new Response(JSON.stringify({token:'fresh-'+(++issued),model:'step-audio-2-mini'}))});
 try{
  h.client.start();h.sockets[0].open();h.sockets[0].drop();await sleep(15);
  h.sockets[1].drop();await sleep(15);
  assert.match(h.urls[2],/^wss:\/\/backup.example\/api\/realtime\?token=fresh-3$/);
 }finally{h.client.dispose()}
});
