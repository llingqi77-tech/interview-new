import { VoiceService } from '../src/services/voiceService.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionController, type SessionDeps } from '../src/session/sessionController.ts';
import { createSessionStore, makeInitialSnapshot } from '../src/session/sessionStore.ts';
import { ROLE_CARDS } from '../src/data/roleCards.ts';
import type { SimulationState } from '../src/types.ts';
import type { ReplyResult } from '../src/services/geminiService.ts';

/**
 * M7 Phase 1：SessionStore / SessionController 动作 → 快照断言
 * - 双模式共用 store（两个订阅者同实例同通知）
 * - 用户发言（文字 / Realtime 转写）归属与调度
 * - barge-in 后 12 秒内优先等用户的既有规则（B.5/B.6 回归）
 */

const cards = [
  ROLE_CARDS.find((c) => c.id === 'ib_analyst')!,
  ROLE_CARDS.find((c) => c.id === 'strategy_consultant')!,
  ROLE_CARDS.find((c) => c.id === 'ops_director')!,
];

const simState: SimulationState = {
  topic: '是否应在全行业推行远程办公？请讨论效率、协作与成本三个要点。',
  jobTitle: '产品经理',
  company: '测试公司',
  status: 'DISCUSSING',
};

const fakeReply = async (_params: unknown, onChunk: (c: string) => void): Promise<ReplyResult> => {
  onChunk('好的');
  await new Promise((r) => setTimeout(r, 30));
  return { content: '好的，我补充一点。', emotion: 'neutral', target: null, stepfun_tts_instruction: null };
};

function makeDeps(overrides: Partial<SessionDeps> = {}): SessionDeps {
  return {
    state: simState,
    roles: cards,
    sessionId: null,
    consentSaveTranscript: false,
    cameraEnabled: false,
    facingMode: 'user',
    onFinish: () => undefined,
    generateReply: fakeReply as SessionDeps['generateReply'],
    ...overrides,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const FREE_DISCUSSION = { format: 'lgd' as const, phaseIndex: 3, phaseStartedAt: Date.now(), openingIndex: 4, openingStartedAt: Date.now(), warned: false, wrapped: false, finished: false };

test('真人介绍后普通调度不得越过固定介绍顺序派AI发言', async () => {
  let replies = 0;
  const c = new SessionController(makeDeps({ generateReply: async () => {
    replies++;
    return { content: '不应出现', emotion: 'neutral', target: null, stepfun_tts_instruction: null };
  } }));
  try {
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseIndex: 1, openingIndex: 0, phaseStartedAt: Date.now() });
    c.sendUserSpeech('我来自复旦大学，计算机专业，在互联网公司实习。');
    c.scheduleNextTurn(0);
    await sleep(50);
    assert.equal(replies, 0);
    assert.equal(c.store.getSnapshot().phase.openingIndex, 1);
  } finally { c.dispose(); }
});

test('真人在讨论中自荐后，总结环节首先交给真人', async () => {
  let replies = 0;
  const c = new SessionController(makeDeps({ generateReply: async () => {
    replies += 1;
    return { content: '我补充一点', emotion: 'neutral', target: null, stepfun_tts_instruction: null };
  } }));
  try {
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
    c.sendUserSpeech('我负责最后的汇报');
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseIndex: 4, phaseStartedAt: Date.now() });
    c.scheduleNextTurn(0);
    await sleep(40);
    assert.equal(c.store.getSnapshot().awaitingUser, true);
    assert.equal(replies, 0);
  } finally {
    c.dispose();
  }
});

test('真人自荐汇报后未接话，AI接替并获得汇报身份', async () => {
  const requests: Array<{ id: string; reporter?: string }> = [];
  const c = new SessionController(makeDeps({ generateReply: async (params) => {
    requests.push({ id: params.card.id, reporter: params.summarySpeakerId });
    return { content: '我来汇报小组结论', emotion: 'neutral', target: null, stepfun_tts_instruction: null };
  } }));
  try {
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
    c.sendUserSpeech('我负责最后的汇报');
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseIndex: 4, phaseStartedAt: Date.now() });
    c.scheduleNextTurn(0);
    await sleep(40);
    assert.equal(c.store.getSnapshot().awaitingUser, true);

    const internal = c as unknown as {
      turn: { userCalledAt: number | null };
      takeOverSilentUser: (now: number) => boolean;
    };
    internal.turn.userCalledAt = Date.now() - 5_100;
    assert.equal(internal.takeOverSilentUser(Date.now()), true);
    await sleep(40);
    assert.deepEqual(requests[0], { id: cards[0].id, reporter: cards[0].id });
  } finally {
    c.dispose();
  }
});

test('AI自荐的汇报人获得总结首回合，真人发言期间等待', async () => {
  const requests: Array<{ id: string; reporter?: string }> = [];
  const c = new SessionController(makeDeps({ generateReply: async (params) => {
    requests.push({ id: params.card.id, reporter: params.summarySpeakerId });
    return { content: requests.length === 1 ? '我来汇报' : '下面汇报小组结论', emotion: 'neutral', target: null, stepfun_tts_instruction: null };
  } }));
  try {
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
    await c.triggerAITurn(cards[1], { force: true });
    assert.equal(c.store.getSnapshot().phase.phaseIndex, 3, '自荐不提前结束自由讨论');
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseIndex: 4, phaseStartedAt: Date.now() });
    c.setUserSpeaking(true);
    c.scheduleNextTurn(0);
    await sleep(40);
    assert.equal(requests.length, 1, '真人开口时AI等待');
    c.setUserSpeaking(false);
    c.scheduleNextTurn(0);
    await sleep(40);
    assert.deepEqual(requests[1], { id: cards[1].id, reporter: cards[1].id });
  } finally {
    c.dispose();
  }
});

test('store：set 合并补丁并通知订阅者（双订阅 = 双模式共用同一实例）', () => {
  const store = createSessionStore(makeInitialSnapshot(1000));
  let aHits = 0;
  let bHits = 0;
  const offA = store.subscribe(() => aHits++);
  const offB = store.subscribe(() => bHits++);
  store.set({ awaitingUser: true });
  assert.equal(store.getSnapshot().awaitingUser, true);
  assert.equal(aHits, 1);
  assert.equal(bHits, 1);
  // 两个订阅者读到的是同一份快照引用（共用事实源）
  offA();
  store.set({ awaitingUser: false });
  assert.equal(aHits, 1);
  assert.equal(bHits, 2);
  offB();
});

test('动作 → 快照：sendTextMessage 落消息、归属 user/text、清 awaitingUser', () => {
  const c = new SessionController(makeDeps());
  c.store.set({ awaitingUser: true });
  c.sendTextMessage('  我的观点是分层推进。  ');
  const snap = c.store.getSnapshot();
  assert.equal(snap.messages.length, 1);
  assert.equal(snap.messages[0].content, '我的观点是分层推进。');
  assert.equal(snap.messages[0].speaker, 'user');
  assert.equal(snap.messages[0].source, 'text');
  assert.equal(snap.awaitingUser, false);
  c.dispose();
});

test('动作 → 快照：pushEvents 聚合、setUserSpeaking 写入', () => {
  const c = new SessionController(makeDeps());
  c.pushEvents([{ event_type: 'speak_grant', actor: 'ib_analyst', target: 'all', timestamp_ms: 10 }]);
  c.pushEvents([{ event_type: 'interrupt', actor: 'user', target: 'ib_analyst', timestamp_ms: 20, metadata: { rule: 'user_barge_in_realtime' } }]);
  c.setUserSpeaking(true);
  const snap = c.store.getSnapshot();
  assert.equal(snap.events.length, 2);
  assert.equal(snap.events[1].metadata?.rule, 'user_barge_in_realtime');
  assert.equal(snap.userSpeaking, true);
  c.dispose();
});

test('AI 发言（注入 LLM）：落消息归属 ai:<cardId>/llm，speak_grant 事件登记', async () => {
  const c = new SessionController(makeDeps());
  c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
  await c.triggerAITurn(cards[0]);
  const snap = c.store.getSnapshot();
  const ai = snap.messages.find((m) => m.senderId !== 'user');
  assert.ok(ai, '调度器未安排 AI 发言');
  assert.equal(ai.senderId, cards.some((k) => k.id === ai.senderId) ? ai.senderId : 'unexpected');
  assert.match(ai.speaker ?? '', /^ai:/);
  assert.equal(ai.source, 'llm');
  assert.ok(snap.events.some((e) => e.event_type === 'speak_grant'));
  c.dispose();
});

test('onUserVadStart：AI 活动中同步停生成态 + 推 interrupt(user_barge_in_realtime) + 12 秒内不触发 AI', async () => {
  const c = new SessionController(makeDeps());
  c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
  // 仅排队等待的回合不算打断，需有实际说话的 AI
  c.store.set({speakingCharId: cards[0].id});
  c.scheduleNextTurn(5000);
  c.onUserVadStart();
  // 同步断言（同一调用栈）：userSpeaking 置位、interrupt 事件落库、挂起调度被取消
  let snap = c.store.getSnapshot();
  assert.equal(snap.userSpeaking, true);
  assert.ok(snap.events.some((e) => e.event_type === 'interrupt' && e.actor === 'user' && e.metadata?.rule === 'user_barge_in_realtime'));
  // barge-in 后 12 秒窗口内调度只重排，不触发 AI、不点名他人
  c.scheduleNextTurn(10);
  await sleep(250);
  snap = c.store.getSnapshot();
  assert.equal(snap.isGenerating, false);
  assert.equal(snap.activeCharId, null);
  assert.equal(snap.messages.length, 0);
  c.dispose();
});

test('onUserVadStart：无 AI 活动时只是正常开口（不污染 interrupt 事件流）', () => {
  const c = new SessionController(makeDeps());
  c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
  c.onUserVadStart();
  const snap = c.store.getSnapshot();
  assert.equal(snap.userSpeaking, true);
  assert.equal(snap.events.filter((e) => e.event_type === 'interrupt').length, 0);
  c.dispose();
});

test('Realtime 接线：建链成功 → active；最终转写落 user/realtime 消息；凭证失败 → fallback', async () => {
  // 成功路径：注入假 client，捕获事件回调
  let captured: { onUserTranscript?: (p: { text: string; isFinal: boolean }) => void } = {};
  const fakeClient = { start: () => undefined, stop: () => undefined, dispose: () => undefined, setMuted: () => undefined, state: 'open' };
  const c = new SessionController(
    makeDeps({
      createRealtimeClient: (async (opts: { channel?: string; events: typeof captured }) => {
        // 耳会话才承载用户转写；嘴会话是按音色分开的播报通道
        if (!opts.channel || opts.channel === 'ear') captured = opts.events;
        return fakeClient;
      }) as unknown as SessionDeps['createRealtimeClient'],
    })
  );
  await c.initRealtime();
  assert.equal(c.store.getSnapshot().realtimeStatus, 'active');
  c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
  c.store.set({micOn:true});
  captured.onUserTranscript?.({ text: '我认为要控制成本', isFinal: true });
  const msgs = c.store.getSnapshot().messages;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].speaker, 'user');
  assert.equal(msgs[0].source, 'realtime');
  c.dispose();

  // 失败路径：凭证 503 → fallback（不抛出、不白屏）
  const c2 = new SessionController(
    makeDeps({
      createRealtimeClient: (async () => {
        throw new Error('realtime-token HTTP 503');
      }) as unknown as SessionDeps['createRealtimeClient'],
    })
  );
  await c2.initRealtime();
  assert.equal(c2.store.getSnapshot().realtimeStatus, 'fallback');
  c2.dispose();
});
test('倒计时驱动：审题结束后进入自由讨论', async () => {
  const c = new SessionController(makeDeps({ phaseDurationsMs: { READING: 300 } }));
  c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseIndex: 2, phaseStartedAt: Date.now() });
  c.init();
  await sleep(1200);
  const snap = c.store.getSnapshot();
  assert.equal(snap.phase.phaseIndex, 3, '应进入自由讨论');
  assert.ok(snap.events.some((e) => e.event_type === 'stage_change' && e.target === 'FREE_DISCUSSION'));
  // OPENING 第一位陈述者已被触发（AI 开始生成或用户被点名）
  assert.ok(snap.isGenerating || snap.awaitingUser || snap.messages.length > 0);
  c.dispose();
});

test('finishSession：幂等且回吐 messages/events/sessionStartAt', async () => {
  let finished: { m: number; e: number } | null = null;
  const c = new SessionController(makeDeps({ onFinish: (m, e) => (finished = { m: m.length, e: e.length }) }));
  c.sendTextMessage('总结观点。');
  await c.finishSession();
  await c.finishSession(); // 第二次不得重复触发
  assert.ok(finished);
  assert.equal(finished!.m, 1);
  c.dispose();
});


test('自由讨论开局优先邀请真人，不强制 AI 抢首轮', async () => {
  const c = new SessionController(makeDeps());
  try {
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
    c.scheduleNextTurn(0);
    await sleep(80);
    assert.equal(c.store.getSnapshot().awaitingUser, true);
    assert.equal(c.store.getSnapshot().messages.length, 0);
  } finally { c.dispose(); }
});


test('主持开场结束后才启动真人自我介绍计时，开场调用幂等', async () => {
  const c = new SessionController(makeDeps());
  try {
    c.announceOpening();
    assert.equal(c.store.getSnapshot().phase.phaseIndex, 0);
    c.announceOpening();
    assert.equal(c.store.getSnapshot().messages.length, 1);
    await sleep(10);
    const snap = c.store.getSnapshot();

    assert.equal(snap.phase.phaseIndex, 1);
    assert.equal(snap.phase.phaseStartedAt, snap.phase.openingStartedAt);
    assert.ok(snap.phase.phaseStartedAt >= snap.messages[0].timestamp);
    assert.match(snap.messages[1].content, /先由你开始/);
  } finally { c.dispose(); }
});


test('重新挂载后旧开场取消完成不得跳过或打断新开场', async (t) => {
  const finishes: Array<() => void> = [];
  t.mock.method(VoiceService.prototype, 'speak', () => new Promise<void>((resolve) => finishes.push(resolve)));
  const c = new SessionController(makeDeps({ createRealtimeClient: async () => { throw new Error('offline test'); } }));
  try {
    c.init();
    c.announceOpening();
    c.dispose();
    c.init();
    c.announceOpening();
    assert.equal(finishes.length, 2);
    finishes[0]();
    await sleep(10);
    assert.equal(c.store.getSnapshot().phase.phaseIndex, 0, '旧开场结束回调不得推进新会话');
    assert.equal(finishes.length, 2, '不得用介绍邀请覆盖仍在播报的新开场');
    finishes[1]();
    await sleep(10);
    assert.equal(c.store.getSnapshot().phase.phaseIndex, 1);
  } finally { c.dispose(); }
});

test('主持 TTS 未结束时停留开场，结束后才给真人完整60秒', async (t) => {
  let finishSpeech!: () => void;
  let calls = 0;
  t.mock.method(VoiceService.prototype, 'speak', () => {
    if (++calls === 1) return new Promise<void>((resolve) => { finishSpeech = resolve; });
    return Promise.resolve();
  });
  const c = new SessionController(makeDeps({
    createRealtimeClient: async () => { throw new Error('offline test'); },
  }));
  try {
    c.init();
    c.announceOpening();
    await sleep(300);
    assert.equal(c.store.getSnapshot().phase.phaseIndex, 0);
    assert.equal(c.store.getSnapshot().messages.length, 1);
    const endedAt = Date.now();
    finishSpeech();
    await sleep(10);
    const state = c.store.getSnapshot().phase;
    assert.equal(state.phaseIndex, 1);
    assert.equal(state.openingIndex, 0);
    assert.ok(state.openingStartedAt >= endedAt);
  } finally { c.dispose(); }
});

test('群面真人提交后依次播放三段资料介绍，播完即进入审题', async t => {
  const { generateCandidates } = await import('../src/data/roleCards.ts');
  const { withCandidateIntroductionPresets, CANDIDATE_INTRODUCTIONS } = await import('../src/data/candidateIntroductions.ts');
  const roles = withCandidateIntroductionPresets(generateCandidates({company:'公司', jobTitle:'产品经理', seed:42}));
  const played: string[] = [];
  const prepared: string[] = [];
  t.mock.method(VoiceService.prototype, 'prepareIntro', (text: string) => { prepared.push(text); });
  t.mock.method(VoiceService.prototype, 'speak', async (text: string) => { played.push(text); });
  const c = new SessionController(makeDeps({ roles }));
  try {
    c.init();
    c.announceOpening();
    await sleep(20);
    assert.equal(played.length,2);
    assert.equal(prepared.length,3);
    c.sendTextMessage('我的自我介绍');
    await sleep(1200);
    assert.deepEqual(played.slice(2,5),prepared);
    assert.deepEqual(prepared,CANDIDATE_INTRODUCTIONS.map(p=>p.text));
    assert.equal(c.store.getSnapshot().phase.phaseIndex,2);
  } finally { c.dispose(); }
});

test('阶段引导语播完前不启动主持人的下一条发言', async t => {
  let finishAnnouncement!: () => void;
  let replies = 0;
  t.mock.method(VoiceService.prototype, 'speak', () => new Promise<void>(resolve => { finishAnnouncement = resolve; }));
  const c = new SessionController(makeDeps({ generateReply: async () => {
    replies++;
    return { content: '主持人补充说明。', emotion: 'neutral', target: null, stepfun_tts_instruction: null };
  } }));
  try {
    c.forcePhaseForTest({ ...FREE_DISCUSSION, phaseStartedAt: Date.now() });
    c.init();
    (c as unknown as { lastAnnouncedPhase: string }).lastAnnouncedPhase = 'READING';
    (c as unknown as { onStageEnter: (phaseId: string) => void }).onStageEnter('FREE_DISCUSSION');
    await sleep(20);
    assert.equal(replies, 0, '主持人动态发言不应抢占尚未播完的阶段引导语');
    finishAnnouncement();
    await sleep(20);
    assert.equal(replies, 1, '阶段引导语结束后应启动主持人发言');
  } finally { c.dispose(); }
});

test('进房不开麦，点按打断 AI 后停顿不提交，结束只发一次', async t => {
  let starts=0, stopped=0, interrupted=0;
  t.mock.method(VoiceService.prototype,'startAsr', async (_partial: unknown, final: (s:string)=>void) => {
    starts++;
    final('前半句');
  });
  t.mock.method(VoiceService.prototype,'isListening',()=>true);
  t.mock.method(VoiceService.prototype,'stopAsr',async ()=>{ stopped++; return '前半句后半句'; });
  t.mock.method(VoiceService.prototype,'bargeIn',()=>{interrupted++;});
  const c=new SessionController(makeDeps());
  try {
    c.init();
    c.forcePhaseForTest({...FREE_DISCUSSION,phaseStartedAt:Date.now()});
    assert.equal(c.store.getSnapshot().realtimeStatus,'off');
    assert.equal(starts,0);
    c.store.set({speakingCharId:cards[0].id});
    await c.toggleRecording();
    assert.equal(interrupted,1);
    assert.equal(starts,1);
    c.scheduleNextTurn(0);
    await sleep(100);
    assert.equal(c.store.getSnapshot().micOn,true);
    assert.equal(c.store.getSnapshot().messages.length,0);
    await Promise.all([c.toggleRecording(),c.toggleRecording()]);
    assert.equal(stopped,1);
    assert.equal(c.store.getSnapshot().micOn,false);
    assert.deepEqual(c.store.getSnapshot().messages.map(m=>m.content),['前半句后半句']);
  } finally {c.dispose();}
});
