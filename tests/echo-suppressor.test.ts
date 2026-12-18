import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EchoSuppressor, frameRms } from '../src/services/echoSuppressor.ts';
import { RealtimeClient, type WsLike } from '../src/services/realtimeClient.ts';
import { int16ArrayToBase64 } from '../src/services/binary.ts';

/**
 * 全双工回声消除
 *
 * 场景：AI 的声音从扬声器出来被麦克风收回去。残余回声一旦上行，StepFun 的 server_vad
 * 会判成"用户开口" → response.cancel → AI 打断自己。浏览器 AEC 在 iOS / 蓝牙 / 大音量
 * 下靠不住，所以应用层必须自己判一遍。
 *
 * 守四件事：
 *   1. 播放期的残余回声被吞掉（不上行 = 服务端看到静音 = VAD 不触发）
 *   2. 真人抢话（双讲）照样放行 —— 不能为了消回声把 barge-in 弄死
 *   3. 尾音窗：播放停了还要继续吞一小段（扬声器/蓝牙余音）
 *   4. 自适应：AEC 关闭（回声很大）和 AEC 开启（回声很小）用同一套阈值
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 交替 ±amp 的方波：RMS 恰好等于 amp，便于对门限做精确断言 */
function pcm(amp: number, length = 320): Int16Array {
  const out = new Int16Array(length);
  const v = Math.round(amp * 32767);
  for (let i = 0; i < length; i += 1) out[i] = i % 2 === 0 ? v : -v;
  return out;
}

function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, set: (v: number) => { t = v; }, advance: (d: number) => { t += d; } };
}

// ---------------- 纯判决 ----------------

test('frameRms：方波振幅即 RMS', () => {
  assert.ok(Math.abs(frameRms(pcm(0.5)) - 0.5) < 0.001);
  assert.equal(frameRms(new Int16Array(0)), 0);
});

test('没在播：任何帧都放行，底噪不学', () => {
  const sup = new EchoSuppressor();
  assert.equal(sup.process(pcm(0.02), false), 'pass');
  assert.equal(sup.process(pcm(0.9), false), 'pass');
  assert.equal(sup.echoFloor, 0, '非播放期不该学底噪');
});

test('播放期：bootstrap 帧只学不放，随后残余回声被吞', () => {
  const clock = fakeClock();
  const sup = new EchoSuppressor({ now: clock.now, bootstrapFrames: 3 });
  clock.set(1000);
  for (let i = 0; i < 3; i += 1) assert.equal(sup.process(pcm(0.02), true), 'echo', `bootstrap 第 ${i} 帧应吞掉`);
  assert.ok(sup.echoFloor > 0.01, '应学到回声底噪');
  for (let i = 0; i < 5; i += 1) assert.equal(sup.process(pcm(0.02), true), 'echo');
  assert.equal(sup.counters.suppressed, 8);
});

test('播放期：真人抢话（明显高于底噪）放行', () => {
  const clock = fakeClock();
  const sup = new EchoSuppressor({ now: clock.now, bootstrapFrames: 1 });
  clock.set(1000);
  sup.process(pcm(0.02), true); // 学底噪
  assert.equal(sup.process(pcm(0.3), true), 'double-talk', '近端大声应放行');
  assert.equal(sup.counters.doubleTalk, 1);
  assert.equal(sup.counters.passed, 1);
});

test('播放期：低于绝对门限的静音一律算回声', () => {
  const clock = fakeClock();
  const sup = new EchoSuppressor({ now: clock.now, bootstrapFrames: 1, absoluteFloor: 0.008 });
  clock.set(1000);
  sup.process(pcm(0.001), true);
  // 底噪学到极低，但 0.002 仍低于绝对门限 → 不许当抢话
  assert.equal(sup.process(pcm(0.002), true), 'echo');
});

test('尾音窗：播放停止后 250ms 内继续吞，之后放行', () => {
  const clock = fakeClock();
  const sup = new EchoSuppressor({ now: clock.now, tailMs: 250, bootstrapFrames: 1 });
  clock.set(1000);
  sup.process(pcm(0.02), true); // 播放中（playingUntil = 1250）
  clock.set(1100);
  sup.setPlaying(false); // playingUntil = min(1250, 1350) = 1250
  assert.equal(sup.process(pcm(0.02), false), 'echo', '尾音窗内应继续吞');
  clock.set(1300);
  assert.equal(sup.process(pcm(0.02), false), 'pass', '尾音窗过后应放行');
});

test('自适应：AEC 关闭（回声很大）时不会被误判成抢话', () => {
  const clock = fakeClock();
  const sup = new EchoSuppressor({ now: clock.now, bootstrapFrames: 2 });
  clock.set(1000);
  // 满幅回声：前两帧 bootstrap 学底噪
  sup.process(pcm(0.45), true);
  sup.process(pcm(0.45), true);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(sup.process(pcm(0.45), true), 'echo', `AEC 关闭时第 ${i} 帧回声不该被当成抢话`);
  }
  // 真人在这台设备上说话只会更大声
  assert.equal(sup.process(pcm(0.85), true), 'double-talk');
});

test('reset：清空底噪与计数', () => {
  const sup = new EchoSuppressor({ bootstrapFrames: 1 });
  sup.process(pcm(0.02), true);
  sup.process(pcm(0.5), true);
  assert.ok(sup.counters.passed > 0);
  sup.reset();
  assert.equal(sup.echoFloor, 0);
  assert.equal(sup.counters.passed, 0);
  assert.equal(sup.counters.suppressed, 0);
});

// ---------------- 客户端接线 ----------------

class MockWs implements WsLike {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: { code?: number }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
    // 真实上游的第一条事件一定是 session.created；客户端要等它确认后才开麦。
    this.onmessage?.({ data: JSON.stringify({ type: 'session.created', session: {} }) });
    this.onmessage?.({ data: JSON.stringify({ type: 'session.updated', session: {} }) });
  }
  sentJson(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
  appends(): Record<string, unknown>[] {
    return this.sentJson().filter((m) => m.type === 'input_audio_buffer.append');
  }
}

async function makeClient(overrides: Record<string, unknown> = {}) {
  const sockets: MockWs[] = [];
  const frames: ((b64: string) => void)[] = [];
  const playback = {
    playing: false,
    enqueue() {},
    stop() {},
    setOnDrain() {},
    getPlaybackAnalyser() {
      return null;
    },
    dispose() {},
  };
  const client = await RealtimeClient.create({
    events: {
      onVadStart() {},
      onVadStop() {},
      onUserTranscript() {},
      onError() {},
      onClose() {},
    },
    fetchFn: (async () =>
      new Response(JSON.stringify({ token: 't.token.sig', model: 'stepaudio-3-realtime-preview' }), { status: 200 })) as typeof fetch,
    wsFactory: () => {
      const ws = new MockWs();
      sockets.push(ws);
      return ws;
    },
    micFactory: async (onFrame: (b64: string) => void) => {
      frames.push(onFrame);
      return { stop() {}, echoCancellation: false };
    },
    playbackFactory: () => playback as never,
    echoOptions: { bootstrapFrames: 1 },
    ...overrides,
  });
  client.start();
  sockets[0].open();
  await sleep(5);
  return { client, sockets, frames, playback };
}

test('接线：AI 出声期间回声帧不上行，抢话帧上行', async () => {
  const h = await makeClient();
  assert.equal(h.client.echoCancellationActive, false, '应读回浏览器 AEC 未生效');

  h.playback.playing = true;
  h.frames[0](int16ArrayToBase64(pcm(0.2))); // bootstrap：学底噪
  h.frames[0](int16ArrayToBase64(pcm(0.2))); // 回声：丢
  h.frames[0](int16ArrayToBase64(pcm(0.2))); // 回声：丢
  assert.equal(h.sockets[0].appends().length, 0, '回声帧不该上行');

  h.frames[0](int16ArrayToBase64(pcm(0.9))); // 抢话：放行
  assert.equal(h.sockets[0].appends().length, 1, '抢话帧必须上行');

  const stats = h.client.echoStats;
  assert.ok(stats.suppressed >= 2, `应记录被吞帧数，实际 ${stats.suppressed}`);
  assert.equal(stats.doubleTalk, 1);
  h.client.dispose();
});

test('接线：没在播时正常上行（不误伤普通说话）', async () => {
  const h = await makeClient();
  h.playback.playing = false;
  for (let i = 0; i < 3; i += 1) h.frames[0](int16ArrayToBase64(pcm(0.05)));
  assert.equal(h.sockets[0].appends().length, 3);
  h.client.dispose();
});

test('接线：静音麦克风不发帧', async () => {
  const h = await makeClient();
  h.client.setMuted(true);
  h.frames[0](int16ArrayToBase64(pcm(0.5)));
  assert.equal(h.sockets[0].appends().length, 0, '静音时不得上行');
  h.client.dispose();
});
test('接线：多音色路由用「任一分嘴在播」作回声参考（耳会话自己不放音）', async () => {
  let speakingElsewhere = false;
  const h = await makeClient({ echoReference: () => speakingElsewhere });

  // 耳会话的播放器始终 idle —— 如果只看本连接，回声会全部漏上去
  assert.equal(h.playback.playing, false);
  speakingElsewhere = true;
  h.frames[0](int16ArrayToBase64(pcm(0.2))); // bootstrap
  h.frames[0](int16ArrayToBase64(pcm(0.2))); // 回声
  assert.equal(h.sockets[0].appends().length, 0, '嘴在播时耳会话必须抑制回声');

  speakingElsewhere = false;
  await sleep(300); // 越过 250ms 尾音窗
  h.frames[0](int16ArrayToBase64(pcm(0.2)));
  assert.equal(h.sockets[0].appends().length, 1, '没人在播时应恢复上行');
  h.client.dispose();
});

test('接线：RealtimeVoiceRouter 把「任一分嘴真实出声」传给耳会话', () => {
  const router = readFileSync(new URL('../src/services/realtimeVoiceRouter.ts', import.meta.url), 'utf8');
  assert.ok(
    /echoReference:\s*\(\)\s*=>\s*routerRef\?\.isMouthAudible\(\)/.test(router),
    '路由未把任一分路的真实播放态作为回声参考（armed/pending 会把底噪学成回声）'
  );
});


test('接线：采集约束请求 AEC/NS/AGC 并读回真实生效值', () => {
  const src = readFileSync(new URL('../src/services/realtimeClient.ts', import.meta.url), 'utf8');
  assert.ok(/echoCancellation:\s*true/.test(src), '未请求 echoCancellation');
  assert.ok(/noiseSuppression:\s*true/.test(src), '未请求 noiseSuppression');
  assert.ok(/autoGainControl:\s*true/.test(src), '未请求 autoGainControl');
  assert.ok(/getSettings\?\.\(\)\.echoCancellation/.test(src), '未读回 AEC 真实生效值');
});
