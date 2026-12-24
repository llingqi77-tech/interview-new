import type { GameEvent, InterviewFormat, Message, PhaseId, RoleCard, SimulationState, VisualFeatureRow } from '../types.ts';
import { CANDIDATE_INTRODUCTIONS } from '../data/candidateIntroductions.ts';
import { USER_INFO } from '../data/userInfo.ts';
import {
  tickPhase,
  advancePhaseByKeyword,
  advanceOpening,
  INTRO_TURN_MS,
  skipAiIntro,
  skipReading as skipReadingPhase,
  currentPhase,
  currentOpeningSpeaker,
  phaseRemainingMs,
  phaseProgress,
  stageUrgency,
  type PhaseConfig,
  type PhaseState,
  getPhaseDefs,
} from '../engine/phaseEngine.ts';
import {
  createTurnState,
  selectNextSpeaker,
  evaluateInterrupt,
  evaluateUserCalledNoResponse,
  registerSpeak,
  registerInterrupt,
  registerUserDeclinedTurn,
  registerUserMissedTurn,
  INTERRUPT_RULES,
  type TurnTakingState,
} from '../engine/turnTaking.ts';
import { extractDiscussionQuestions, extractKeyPoints } from '../engine/keyPoints.ts';
import { KeyPointTracker } from '../engine/keyPointTracker.ts';
import { buildOpeningOrder } from '../engine/openingOrder.ts';
import { currentSubstage } from '../engine/discussionPlan.ts';
import { estimateSpeechMs, playbackFallbackMs } from '../engine/speechRate.ts';
import { generateAIReply, type ReplyParams, type ReplyResult } from '../services/geminiService.ts';
import { VoiceService } from '../services/voiceService.ts';
import { RealtimeClient, type RealtimeClientOptions } from '../services/realtimeClient.ts';
import type { VoiceLanePool, VoiceLanePoolOptions } from '../services/voiceLanes.ts';
import { RealtimeVoiceRouter } from '../services/realtimeVoiceRouter.ts';
import { HOST_CARD, isHostCard } from '../data/interviewerCards.ts';
import { saveMessage, saveEvents } from '../api.ts';
import { VisionClient } from '../vision/visionClient.ts';
import { createSessionStore, makeInitialSnapshot, type SessionStore } from './sessionStore.ts';
import { SaveQueue } from './saveQueue.ts';
import { collectVoiceSpeakers } from './voiceRoster.ts';
import { buildAiMessage, buildUserMessage, interruptEvent, speakGrantEvent, stageChangeEvent } from './transcript.ts';
import { buildReplyParams } from './replyRequest.ts';
import { scriptToMessage, shortConfirm } from '../engine/phaseScripts.ts';
import { transitionKey } from '../engine/phaseEngine.ts';
import { beepCuesFor } from '../engine/beep.ts';
import { playBeep } from '../services/beepPlayer.ts';
import { detectSummaryIntent, SUMMARY_BONUS } from '../engine/summaryIntent.ts';
import { fallbackLine } from '../engine/fallbackLines.ts';
import type { SpeakerKind } from './speakerKind.ts';
import {
  AI_PLAYING_RETRY_MS,
  BARGE_IN_HOLD_MS,
  BARGE_IN_RETRY_MS,
  HOST_NUDGE_COOLDOWN_MS,
  HOST_NUDGE_SILENCE_MS,
  PANEL_NO_RESPONSE_MS,
  PANEL_OPENING_ADVANCE_MS,
  PANEL_PHASE_DURATIONS_MS,
  READING_HOST_DELAY_MS,
  TICK_MS,
  TURN_DELAY_MIN_MS,
  TURN_DELAY_SPAN_MS,
  USER_REPLY_EXTRA_MIN_MS,
  USER_REPLY_EXTRA_SPAN_MS,
  USER_WAIT_LIMIT_MS,
} from './sessionTiming.ts';

export { TICK_MS, PANEL_PHASE_DURATIONS_MS, PANEL_OPENING_ADVANCE_MS } from './sessionTiming.ts';
export type { SpeakerKind } from './speakerKind.ts';

/**
 * SessionController —— 会话编排器。
 * 阶段、发言权、要点、落库、语音、视觉各自在独立模块；这里只负责把它们接成一场面试。
 * 公开动作与重构前一致（引擎测试 + ui-wiring 看守）。
 */

export interface SessionDeps {
  state: SimulationState;
  roles: RoleCard[];
  sessionId: number | null;
  consentSaveTranscript: boolean;
  cameraEnabled: boolean;
  facingMode: 'user' | 'environment';
  /** 群面阵型：lgd = 1 面试官 + 4 候选人（含我）；panel = 3 面试官 + 1 候选人。缺省 lgd */
  format?: InterviewFormat;
  onFinish: (history: Message[], events: GameEvent[], sessionStartAt: number, visualRows?: VisualFeatureRow[]) => void;
  /** 测试注入：替换 LLM 调用（默认 generateAIReply） */
  generateReply?: (params: ReplyParams, onChunk: (chunk: string) => void) => Promise<ReplyResult>;
  /** 测试注入：阶段时长覆盖 */
  phaseDurationsMs?: Partial<Record<PhaseId, number>>;
  /** 测试注入：panel 自我介绍结束后进入问答的等待窗 */
  panelOpeningAdvanceMs?: number;
  /** 测试注入：替换 Realtime 建链 */
  createRealtimeClient?: (opts: RealtimeClientOptions) => Promise<RealtimeClient>;
  /** 测试注入：替换提示音播放（默认 WebAudio） */
  playBeep?: (kind: import('../engine/beep.ts').BeepKind) => void;
  /** 题目要点（来自题库/生成结果；缺省时从题面抽取） */
  keyPoints?: string[];
  /**
   * 测试注入：替换嘴会话分路池。
   * 缺省时按本场音色各开一条 Realtime 嘴会话。耳会话仍走 createRealtimeClient。
   */
  createVoiceLanes?: (opts: VoiceLanePoolOptions) => Promise<VoiceLanePool>;
}

interface SpokenReply {
  result: ReplyResult;
  content: string;
  startedAt: number;
}

export class SessionController {
  readonly store: SessionStore;
  /** 阶段配置。openingOrder 构造时定一次，避免每帧重抽用户位置 */
  readonly phaseConfig: PhaseConfig;

  private deps: SessionDeps;
  private phaseRef: PhaseState;
  private turn: TurnTakingState = createTurnState();
  private readonly keyPoints = new KeyPointTracker();
  private readonly saves = new SaveQueue();
  private generating = new Set<string>();
  private openingTriggered = new Set<number>();
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private speakEndsAt = 0;
  private bargedInAt = 0;
  private finished = false;
  private sessionStartAt = Date.now();
  private voice: VoiceService | null = null;
  private realtime: RealtimeClient | null = null;
  /** 耳会话 + 按音色去重的嘴会话。耳失败时为 null，整路降级 */
  private router: RealtimeVoiceRouter | null = null;
  private realtimeTried = false;
  /** dispose / 重新 init 时自增，在途握手据此丢弃过期连接 */
  private realtimeGeneration = 0;
  /** realtime AI 语音播放中的角色 */
  private realtimeSpeakingCharId: string | null = null;
  private userVadStartedAt = 0;
  private userTranscriptCompletedAt = 0;
  /** Realtime VAD may split one human turn at pauses; combine every finalized segment. */
  private realtimeSpeechParts: string[] = [];
  /** panel：用户在个人陈述阶段内的发言时间，用于说完后自动进问答 */
  private openingUserSpeechAt = 0;
  /** 当前发言权窗口归属。只有它结束时才允许清零 speakEndsAt */
  private speakWindowOwner: string | null = null;
  /** 用户打断后自增。在途 LLM 回合据此判定过期 */
  private turnEpoch = 0;
  private commitInterruptedPlayback: (() => void) | null = null;
  /** dispose 后置位，阻止在途回调把资源复活 */
  private disposed = false;
  /** 已做阶段开场白标记 */
  private stageEnterAnnounced = new Set<string>();
  /** 上一个已播报的阶段（用于取引导语 key） */
  private lastAnnouncedPhase: PhaseId | null = null;
  /** 真人是否主动争取了总结（报告加分） */
  private summaryByUser = false;
  private summarizerId: string | null = null;
  private discussionStartedAt = 0;
  private summaryTurnGranted = false;
  private inputLostOnReconnect = false;
  /** 优先使用 StepFun 专用 ASR Stream；运行中断线后只回退一次旧 Realtime。 */
  private preferStepFunAsrStream = true;
  private introDeadlineAttempted = false;
  private groupQaAnswers = 0;
  private groupQaQuestionReady = false;
  /** 开场白是否已播报 */
  private openingAnnounced = false;
  /** 单面：候选人自我介绍原文（用于 STAR 即时出题） */
  private selfIntroText = '';
  private lastHostNudgeAt = 0;
  private userStream: MediaStream | null = null;
  private visionClient: VisionClient | null = null;
  private visualRows: VisualFeatureRow[] = [];
  /** AI 台词播报兜底定时器。dispose 时统一清理 */
  private playbackTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.store = createSessionStore(makeInitialSnapshot(Date.now(), { cameraOn: deps.cameraEnabled }));
    this.phaseRef = this.store.getSnapshot().phase;
    const format = deps.format ?? 'lgd';
    const panelDurations = format === 'panel' ? PANEL_PHASE_DURATIONS_MS : undefined;
    this.phaseConfig = {
      openingOrder: buildOpeningOrder(deps.roles, format),
      durationsMs: { ...panelDurations, ...(deps.phaseDurationsMs ?? {}) },
    };
  }

  /** props 每渲染同步最新引用（onFinish / consent 等） */
  updateDeps(deps: SessionDeps): void {
    this.deps = deps;
  }

  get format(): InterviewFormat {
    return this.deps.format ?? 'lgd';
  }

  // ---------- 生命周期 ----------

  init(): void {
    this.disposed = false;
    this.finished = false;
    // 重新 init（如 StrictMode 二次挂载 / 复用实例）时重置播报状态，
    // 否则开场白只在第一次挂载播报，第二次直接因 openingAnnounced=true 被跳过。
    this.openingAnnounced = false;
    this.stageEnterAnnounced.clear();
    this.lastAnnouncedPhase = null;
    this.openingTriggered.clear();
    this.sessionStartAt = Date.now();
    this.loadKeyPoints();
    this.startVoice();
    this.startCamera();
    this.tickInterval = setInterval(() => this.tick(), TICK_MS);
    // Manual turns only. Never open an always-on microphone on room entry.
  }

  dispose(): void {
    this.disposed = true;
    this.clearRealtimeFinalTimer();
    this.realtimeSpeechParts = [];
    this.realtimeTried = false;
    this.realtimeGeneration += 1;
    this.turnEpoch += 1;
    this.stopClock();
    this.stopPlaybackTimers();
    this.releaseVoice();
    this.releaseRealtime();
    void this.stopVision();
    this.stopCamera();
  }

  // ---------- 事件 / 消息 ----------

  pushEvents(newEvents: GameEvent[]): void {
    if (newEvents.length === 0) return;
    this.store.set({ events: [...this.snap.events, ...newEvents] });
    this.persistEvents(newEvents);
  }

  addMessage(msg: Message): void {
    const messages = [...this.snap.messages, msg];
    this.store.set({ messages });
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (this.format === 'lgd' && phase.id === 'FREE_DISCUSSION' && msg.senderId !== HOST_CARD.id && msg.type !== 'system') {
      this.keyPoints.noteUtterance();
    }
    this.persistMessage(msg, messages.length);
  }

  async finishSession(): Promise<void> {
    if (this.finished || this.disposed) return;
    this.voice?.bargeIn();
    this.commitInterruptedPlayback?.();
    this.finished = true;
    this.clearRealtimeFinalTimer();
    // 让所有在途 LLM 回合失效：结束后不得再落台词/播报，也不得混进报告
    this.turnEpoch += 1;
    this.clearScheduledTurn();
    this.voice?.cancelAsr();
    this.voice?.bargeIn();
    const visualRows = await this.stopVision();
    await this.saves.flush();
    // await 期间用户可能已退出房间：已放弃的会话不得再把导航劫持回报告页
    if (this.disposed) return;
    this.deps.onFinish(this.snap.messages, this.snap.events, this.sessionStartAt, visualRows);
  }

  // ---------- AI 发言 ----------

  async triggerAITurn(card: RoleCard, opts?: { speakerKind?: SpeakerKind; force?: boolean }): Promise<void> {
    if (!this.canStartAiTurn(card, opts?.force)) return;
    const speakerKind = opts?.speakerKind ?? this.defaultSpeakerKind(card);
    const phaseAtStart = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    const epoch = this.beginAiTurn(card);
    let stale = false;
    let heard = "";
    let interruptedCommit: (() => void) | null = null;
    let playbackCommitted = false;
    try {
      const spoken = await this.requestReply(card, speakerKind);
      stale = epoch !== this.turnEpoch;
      if (stale || this.disposed || this.finished) {
        console.log('[session] AI 回合已过期（打断/换阶段/结束），丢弃本次台词');
        return;
      }
      interruptedCommit = () => {
        if (playbackCommitted) return;
        playbackCommitted = true;
        if (heard.trim() && !this.disposed && !this.finished)
          this.commitAiUtterance(card,speakerKind,phaseAtStart,{
            ...spoken,content:heard.trim() + '…',result:{...spoken.result,content:heard.trim() + '…'}
          });
      };
      this.commitInterruptedPlayback = interruptedCommit;
      await this.playAiLine(card, spoken, text => { heard = text; });
      stale = epoch !== this.turnEpoch;
      // Never feed an unplayed draft back into the shared discussion or report.
      if (!this.disposed && !this.finished && !playbackCommitted) {
        if (!stale) { playbackCommitted = true; this.commitAiUtterance(card,speakerKind,phaseAtStart,spoken); }
        else interruptedCommit();
      }
    } catch (err) {
      console.error('AI 发言失败，使用兜底台词继续:', err);
      // 降级保护：LLM 异常时用兜底台词把流程接下去，讨论不中断
      this.store.set({ degraded: true });
      if (!stale && !this.disposed && epoch === this.turnEpoch) {
        const now = Date.now();
        const line = fallbackLine(speakerKind === 'host' ? 'host' : speakerKind === 'interviewer' ? 'interviewer' : 'candidate', this.format, now);
        this.commitAiUtterance(card, speakerKind, phaseAtStart, {
          result: { content: line, emotion: 'neutral', target: null, stepfun_tts_instruction: null },
          content: line,
          startedAt: now,
        });
      }
    } finally {
      if (this.commitInterruptedPlayback === interruptedCommit) this.commitInterruptedPlayback = null;
      this.endAiTurn(card.id, speakerKind, stale || epoch !== this.turnEpoch);
    }
  }

  scheduleNextTurn(delayMs?: number): void {
    if (this.finished || this.disposed) return;
    this.clearScheduledTurn();
    const delay = delayMs ?? TURN_DELAY_MIN_MS + Math.random() * TURN_DELAY_SPAN_MS;
    this.scheduled = setTimeout(() => this.runScheduledTurn(), delay);
  }

  // ---------- 用户发言 / 打断 ----------

  /** 文字发送：先停 AI 播报，再落消息 */
  sendTextMessage(text: string): void {
    // barge-in v1：用户输入即停止 AI 播报（TC-04：300ms 内停止）
    this.bargeIn();
    this.submitUserMessage(text, 'text');
  }

  /** Realtime 最终转写。VAD 已经停过播，这里只落消息 */
  sendUserSpeech(text: string, confidence?: number): void {
    this.submitUserMessage(text, 'realtime', confidence);
  }

  /** dock 打断按钮 / 发送消息共用 */
  bargeIn(): void {
    this.voice?.bargeIn();
    this.commitInterruptedPlayback?.();
    this.stopRealtimeSpeech();
    this.store.set({ speakingCharId: null });
    this.closeSpeakWindow();
    this.turnEpoch += 1;
    this.bargedInAt = Date.now();
  }

  /**
   * Realtime VAD 用户开口。目标 ≤300ms 停声。
   * 400ms 确认窗与 800ms 冷却在 RealtimeClient 侧完成。
   */
  onUserVadStart(): void {
    this.clearRealtimeFinalTimer();
    this.userVadStartedAt = Date.now();
    const interruptedCharId = this.snap.speakingCharId ?? this.snap.activeCharId;
    const isBargeIn = Boolean(interruptedCharId) || this.snap.isGenerating;
    // 用户已开口 = 对「点名」作出回应：立刻取消未回应计时，否则 5s/15s 后
    // takeOverSilentUser 会在用户还在回答时派 AI 抢话。
    this.turn = { ...this.turn, userCalledAt: null, userMissedTurns: 0 };
    this.store.set({ awaitingUser: false });
    this.voice?.bargeIn();
    this.commitInterruptedPlayback?.();
    this.stopRealtimeSpeech();
    this.closeSpeakWindow();
    this.turnEpoch += 1;
    this.store.set({ speakingCharId: null, isGenerating: false, userSpeaking: true });
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = null;
    }
    this.bargedInAt = Date.now();
    if (!isBargeIn) return;
    this.recordUserBargeIn(interruptedCharId);
  }

  onUserVadStop(): void {
    // Keep the floor reserved until final ASR, otherwise the scheduler answers stale history.
    if (this.isRealtimeActive() && this.snap.userSpeaking) {
      this.clearRealtimeFinalTimer();
      this.realtimeFinalTimer = setTimeout(() => {
        this.realtimeFinalTimer = null;
        if (this.disposed || this.finished) return;
        this.store.set({userSpeaking:false,recordingHint:'识别超时，请重说或改用文字输入。'});
        this.scheduleNextTurn();
      }, 12000);
      return;
    }
    if (this.snap.userSpeaking) this.store.set({ userSpeaking: false });
  }

  setUserSpeaking(speaking: boolean): void {
    this.store.set({ userSpeaking: speaking });
  }

  /** 文字输入中的「用户仍在回应」信号：取消未回应计时，避免 AI 在打字时抢话 */
  noteUserActivity(): void {
    if (this.finished || this.disposed || this.turn.userCalledAt === null) return;
    this.turn = { ...this.turn, userCalledAt: null, userMissedTurns: 0 };
    this.store.set({ awaitingUser: true });
  }

  // ---------- Realtime ----------

  async initRealtime(forceRealtime = false): Promise<void> {
    if (this.router || this.realtime || (this.realtimeTried && !forceRealtime) || this.finished || this.disposed) return;
    if (this.snap.caps?.realtimeAvailable === false || this.snap.caps?.asrProvider === 'minimax') {
      this.realtimeTried = true;
      this.store.set({realtimeStatus:'fallback',recordingHint:'使用 MiniMax 分段流式语音识别'});
      return;
    }
    this.realtimeTried = true;
    const generation = this.realtimeGeneration;
    this.store.set({ realtimeStatus: 'connecting' });
    try {
      const router = await this.connectRouter(generation);
      this.attachRouter(router, generation);
    } catch (err) {
      this.failRealtime(generation, err);
    }
  }

  isRealtimeActive(): boolean {
    return this.realtime !== null;
  }

  isRealtimeVoiceActive(): boolean {
    return this.realtime !== null && this.realtime.state === 'open';
  }

  private isMiniMaxContinuous(): boolean {
    return this.snap.caps?.asrProvider === 'minimax' && !this.isRealtimeActive();
  }

  private miniMaxCanListen(): boolean {
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    return this.snap.micOn && !this.snap.speakingCharId && phase.allowSpeech &&
      (phase.id !== 'GROUP_QA' || this.groupQaQuestionReady) &&
      (phase.id !== 'INTRO' || currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) === 'user');
  }

  private syncMiniMaxInput(): void {
    if (!this.isMiniMaxContinuous() || !this.snap.micOn) return;
    const canListen = this.miniMaxCanListen();
    this.voice?.setAsrPaused(!canListen);
    if (!canListen && this.snap.userSpeaking) this.store.set({ userSpeaking: false });
  }

  async startUserAsr(
    onPartial: (text: string) => void,
    onFinal: (text: string) => void,
    onSegment?: (text: string) => void,
    onVadStart?: () => void,
    onVadStop?: () => void,
  ): Promise<void> {
    if (!this.voice || this.isRealtimeActive()) return;
    await this.voice.startAsr(onPartial, onFinal, onSegment, onVadStart, onVadStop);
    // getUserMedia 是异步的：期间耳会话可能已建好，必须立刻取消这条 ASR，
    // 否则 realtime 与按键 ASR 会同时转写、麦克风常亮。
    if (this.isRealtimeActive()) this.voice.cancelAsr();
  }

  async stopUserAsr(): Promise<string> {
    if (!this.voice || this.isRealtimeActive()) return '';
    return this.voice.stopAsr();
  }

  // ---------- 设备 ----------

  /**
   * 开场白（PRD 4.：进入房间后开场白：自我介绍、说明本场题目与阶段及总时长）
   * 由 UI 在挂载后调用一次，避免 init() 产生副作用影响测试。
   */
  announceOpening(): void {
    if (this.openingAnnounced) return;
    this.openingAnnounced = true;
    const first = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    this.stageEnterAnnounced.add(first.id);
    this.lastAnnouncedPhase = first.id;
    const openingVoice = this.voice;
    const openingEpoch = this.turnEpoch;
    const spoken = this.announceStage('OPEN', first.id);
    if (this.format === 'lgd') {
      for (const card of this.deps.roles) {
        const text = this.introduction(card);
        if (text) this.voice?.prepareIntro(text, { voiceId: this.ttsVoiceFor(card.id), rate: card.voice.rate });
      }
    }
    // 开场语阶段不设倒计时：主持人说完开场语即进入自我介绍
    if (this.format === 'lgd' && first.id === 'OPENING') {
      void Promise.resolve(spoken).then(() => {
        if (this.voice !== openingVoice || this.turnEpoch !== openingEpoch || this.disposed) return;
        this.advanceFromOpening();
      });
    }
  }

  /** 开场语播报结束：OPENING → INTRO */
  private advanceFromOpening(): void {
    if (this.format !== 'lgd' || this.finished || this.disposed) return;
    const res = advanceOpening(this.phaseRef, Date.now(), this.format, this.phaseConfig, this.sessionStartAt);
    if (!res.changed) return;
    this.phaseRef = res.state;
    this.store.set({ phase: res.state });
    this.pushEvents(res.events);
    this.onStageEnter(currentPhase(this.phaseRef, this.format, this.phaseConfig).id);
  }

  /** 手动关闭审题：立即进入自由讨论，不再等 2 分钟倒计时 */
  skipReading(): void {
    if (this.format !== 'lgd' || this.finished || this.disposed) return;
    const res = skipReadingPhase(this.phaseRef, Date.now(), this.format, this.phaseConfig, this.sessionStartAt);
    if (!res.changed) return;
    this.phaseRef = res.state;
    this.store.set({ phase: res.state });
    this.pushEvents(res.events);
    this.onStageEnter(currentPhase(this.phaseRef, this.format, this.phaseConfig).id);
  }

  /** 一键跳过所有 AI 候选人的自我介绍（PRD 5.） */
  skipAiIntro(): void {
    if (this.format !== 'lgd') return;
    const res = skipAiIntro(this.phaseRef, Date.now(), this.format, this.phaseConfig, this.sessionStartAt);
    if (!res.changed) return;
    this.phaseRef = res.state;
    this.store.set({ phase: res.state });
    this.pushEvents(res.events);
    const next = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    this.onStageEnter(next.id);
  }

  private ttsVoiceFor(roleId: string): string {
    const index = this.deps.roles.findIndex(role => role.id === roleId);
    return index < 0 ? 'elegantgentle-female' : ['wenrounansheng', 'livelybreezy-female', 'qingchunshaonv'][index % 3];
  }

  private realtimeFinalTimer: ReturnType<typeof setTimeout> | null = null;
  private clearRealtimeFinalTimer(): void {
    if (this.realtimeFinalTimer) clearTimeout(this.realtimeFinalTimer);
    this.realtimeFinalTimer = null;
  }
  private realtimeCanListen(): boolean {
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    return this.snap.micOn && phase.allowSpeech &&
      (phase.id !== 'GROUP_QA' || this.groupQaQuestionReady) &&
      (phase.id !== 'INTRO' || currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) === 'user');
  }
  private syncRealtimeInput(): void {
    const ear = this.realtime;
    if (!ear) return;
    ear.setMuted(!this.realtimeCanListen());
    if (typeof ear.setSilenceDuration === 'function') {
      const ms = currentPhase(this.phaseRef, this.format, this.phaseConfig).id === 'SUMMARY' ? 8000 : 3000;
      if (ms !== this.realtimeSilenceMs) { ear.setSilenceDuration(ms); this.realtimeSilenceMs = ms; }
    }
  }
  private realtimeSilenceMs = 0;
  private recognized = '';

  async toggleRecording(): Promise<void> {
    if (this.finished || this.disposed || this.snap.transcribing || this.snap.realtimeStatus === 'connecting') return;
    if (this.isMiniMaxContinuous()) {
      await this.toggleMiniMaxContinuous();
      return;
    }
    if (this.snap.micOn && this.realtime) {
      const intro = this.format === 'lgd' &&
        currentPhase(this.phaseRef,this.format,this.phaseConfig).id === 'INTRO' &&
        currentOpeningSpeaker(this.phaseRef,this.phaseConfig,this.format) === 'user';
      const ear = this.realtime;
      this.store.set({transcribing:true});
      const completed = typeof ear.finishInput === 'function' ? await ear.finishInput() : true;
      if (this.disposed || this.finished) return;
      this.store.set({transcribing:false});
      if (!completed) {
        if (intro) this.introDeadlineAttempted = true;
        this.store.set({userSpeaking:false,recordingHint:'最后一段尚未识别完成，请重试结束发言或补充文字。'});
        this.syncRealtimeInput();
        return;
      }
      this.store.set({micOn:intro, userSpeaking:false, recordingHint:''});
      this.clearRealtimeFinalTimer();
      if (intro) this.advancePhaseClock(Date.now(),true);
      this.syncRealtimeInput();
      this.scheduleNextTurn();
      return;
    }
    if (!this.snap.micOn && this.snap.realtimeStatus !== 'fallback') {
      const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
      if (!phase.allowSpeech || (phase.id === 'INTRO' && currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) !== 'user')) return;
      this.store.set({micOn:true, recordingHint:'正在连接实时语音…'});
      await this.initRealtime();
      if (this.realtime) { this.syncRealtimeInput(); return; }
      this.store.set({micOn:false,recordingHint:''});
    }
    const voice = this.voice;
    if (!voice) return;
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (!this.snap.micOn) {
      if (phase.id === 'OPENING' || phase.id === 'READING' ||
          (phase.id === 'INTRO' && currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) !== 'user')) return;
      this.onUserVadStart();
      this.recognized = '';
      this.store.set({ micOn: true, recordingHint: '' });
      try {
        await this.startUserAsr(
          text => this.store.set({ recordingHint: text }),
          text => { this.recognized += text; }
        );
        if (voice !== this.voice || !this.snap.micOn || voice.isListening()) return;
      } catch { /* show retry below */ }
      this.store.set({ micOn: false, userSpeaking: false, recordingHint: '无法启动麦克风，请检查权限或使用文字输入。' });
      this.scheduleNextTurn();
      return;
    }
    this.store.set({ micOn: false, transcribing: true, recordingHint: '' });
    let text = '';
    try {
      text = (await this.stopUserAsr()) || this.recognized;
    } catch { voice.cancelAsr(); }
    if (this.voice !== voice || this.finished || this.disposed) return;
    this.bargedInAt = 0;
    this.store.set({ transcribing: false, userSpeaking: false,
      recordingHint: text.trim() ? '' : '未识别到发言，请重试或使用文字输入。' });
    if (text.trim()) this.sendUserSpeech(text);
    else this.scheduleNextTurn();
  }

  private handleMiniMaxSegment(text: string): void {
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    const ownIntroduction = this.format === 'lgd' && phase.id === 'INTRO' &&
      currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) === 'user';
    if (!text) {
      this.store.set({ userSpeaking: false, recordingHint: '未识别到发言，请重试或使用文字输入。' });
      if (!ownIntroduction) this.scheduleNextTurn();
      return;
    }
    if (ownIntroduction) {
      this.recognized = [this.recognized, text].filter(Boolean).join(' ').trim();
      this.store.set({ recordingHint: this.recognized, userSpeaking: false });
      return;
    }
    this.store.set({ recordingHint: '', userSpeaking: false });
    this.sendUserSpeech(text);
  }

  private async toggleMiniMaxContinuous(): Promise<void> {
    const voice = this.voice;
    if (!voice) return;
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (!this.snap.micOn) {
      if (!phase.allowSpeech || phase.id === 'OPENING' || phase.id === 'READING' ||
          (phase.id === 'INTRO' && currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) !== 'user')) return;
      this.recognized = '';
      this.store.set({ micOn: true, recordingHint: '麦克风已开启，说完停顿后自动发送' });
      try {
        await this.startUserAsr(
          text => this.store.set({ recordingHint: text }),
          text => { this.recognized = [this.recognized, text].filter(Boolean).join(' ').trim(); },
          text => this.handleMiniMaxSegment(text),
          () => this.onUserVadStart(),
          // Keep the floor reserved until this segment's ASR result arrives.
          () => undefined,
        );
        if (voice !== this.voice || !this.snap.micOn || voice.isListening()) return;
      } catch {
        // 统一在下方显示重试提示
      }
      this.store.set({ micOn: false, userSpeaking: false, recordingHint: '无法启动麦克风，请检查权限或使用文字输入。' });
      return;
    }

    this.store.set({ micOn: false, transcribing: true, recordingHint: '' });
    let text = '';
    try {
      text = (await this.stopUserAsr()) || '';
    } catch {
      voice.cancelAsr();
    }
    if (voice !== this.voice || this.finished || this.disposed) return;
    this.bargedInAt = 0;
    const pending = [this.recognized, text].filter(Boolean).join(' ').trim();
    this.recognized = '';
    this.store.set({ transcribing: false, userSpeaking: false, recordingHint: pending ? '' : '麦克风已关闭' });
    if (pending) this.sendUserSpeech(pending);
  }

  toggleCamera(): void {
    const next = !this.snap.cameraOn;
    this.store.set({ cameraOn: next });
    const stream = this.userStream;
    if (!stream) return;
    stream.getVideoTracks().forEach((track) => {
      track.enabled = next;
    });
    if (next) this.startVision(stream);
    else void this.stopVision();
  }

  getUserStream(): MediaStream | null {
    return this.userStream;
  }

  isFinished(): boolean {
    return this.finished;
  }

  /** 测试专用：跳过真实倒计时，直接写入阶段态 */
  forcePhaseForTest(next: PhaseState): void {
    this.phaseRef = next;
    this.store.set({ phase: next });
  }

  // ---------- 内部：时钟 ----------

  private tick(): void {
    if (this.finished || this.disposed) return;
    const now = Date.now();
    const before = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (this.snap.transcribing) return;
    if (this.snap.realtimeStatus === 'connecting' && this.snap.micOn && this.realtime) return;
    this.syncRealtimeInput();
    this.syncMiniMaxInput();
    if (this.snap.micOn && !this.isRealtimeActive() && !this.isMiniMaxContinuous()) {
      const limit = before.id === 'INTRO'
        ? this.phaseRef.openingStartedAt + INTRO_TURN_MS
        : this.phaseRef.phaseStartedAt + before.durationMs;
      if (now >= limit) void this.toggleRecording();
      return;
    }
    if (this.isMiniMaxContinuous() && this.snap.micOn && before.id === 'INTRO' &&
        currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) === 'user' &&
        now >= this.phaseRef.openingStartedAt + INTRO_TURN_MS) {
      void this.toggleMiniMaxContinuous();
      return;
    }
    if (before.id === 'INTRO' && currentOpeningSpeaker(this.phaseRef,this.phaseConfig,this.format) === 'user' &&
        this.snap.micOn && this.realtime && now >= this.phaseRef.openingStartedAt + INTRO_TURN_MS) {
      if (!this.introDeadlineAttempted) {
        this.introDeadlineAttempted = true;
        void this.toggleRecording();
      }
      return;
    }
    // A deadline must not discard the user's last sentence while ASR is finalizing.
    // Bound the grace period so a broken upstream cannot freeze the session.
    const deadline = before.id === 'INTRO'
      ? this.phaseRef.openingStartedAt + INTRO_TURN_MS
      : this.phaseRef.phaseStartedAt + before.durationMs;
    if (this.isRealtimeActive() && this.snap.userSpeaking && now < deadline + 12000) return;
    if (this.advancePhaseClock(now)) return;
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (phase.id === 'OPENING') return;
    if (phase.id === 'INTRO' || phase.id === 'SELF_INTRO') {
      this.tickOpening(now);
      return;
    }
    if (phase.id === 'READING') {
      this.tickReading(now);
      return;
    }
    this.tickDiscussion(now, phase);
  }

  private advancePhaseClock(now: number, introCompleted = false): boolean {
    const res = tickPhase(this.phaseRef, now, this.format, this.phaseConfig, this.sessionStartAt, introCompleted);
    if (!res.changed) return false;
    const prevPhaseId = currentPhase(this.phaseRef, this.format, this.phaseConfig).id;
    this.phaseRef = res.state;
    this.store.set({ phase: res.state });
    this.pushEvents(res.events);
    // 自由讨论最后 3 分钟：主持面试官播报收尾引导语（PRD 5.）
    if (res.events.some((e) => e.event_type === 'wrap_up')) {
      this.announceStage('FREE_DISCUSSION', 'SUMMARY', false, 'free->wrap');
    }
    // 阶段结束前 1 分钟提醒已按产品决策移除（WARNING_MS = 0，引擎不再产生 time_warning）
    if (res.state.finished) {
      void this.finishSession();
      return true;
    }
    const nextPhaseId = currentPhase(this.phaseRef, this.format, this.phaseConfig).id;
    if (nextPhaseId !== prevPhaseId) this.onStageEnter(nextPhaseId);
    return false;
  }

  private tickOpening(now: number): void {
    if (this.panelIntroReady(now)) {
      this.advancePanelOpening(now);
      return;
    }
    this.triggerOpeningSpeaker(now);
  }

  private tickReading(now: number): void {
    if (this.format !== 'lgd' || this.stageEnterAnnounced.has('READING')) return;
    if (now <= this.sessionStartAt + READING_HOST_DELAY_MS) return;
    this.stageEnterAnnounced.add('READING');
    void this.triggerAITurn(HOST_CARD, { speakerKind: 'host', force: true });
  }

  private tickDiscussion(now: number, phase: { id: PhaseId }): void {
    if (this.snap.userSpeaking || this.takeOverSilentUser(now)) return;
    if (this.handleSpeakTimeout(now)) return;
    if (this.shouldNudgeHost(now, phase.id)) {
      this.lastHostNudgeAt = now;
      void this.triggerAITurn(HOST_CARD, { speakerKind: 'host', force: true });
      return;
    }
    if (this.userWaitingTooLong(now) && this.format === 'lgd' && !this.scheduled && this.generating.size === 0) {
      this.scheduleNextTurn(0);
    }
  }

  /**
   * 阶段切换播报（PRD 4.）：固定引导语 TTS + 字幕气泡 + 倒计时提示音。
   * 由主持面试官（群面）/ 主面试官（单面）说出，不重复长篇说明。
   */
  private announceStage(
    from: PhaseId | 'OPEN',
    to: PhaseId | 'FINISHED',
    short = false,
    explicitKey?: string
  ): Promise<void> | undefined {
    if (this.disposed) return undefined;
    const key = explicitKey ?? transitionKey(this.format, from, to);
    const speaker = this.format === 'panel' ? this.deps.roles[0] : HOST_CARD;
    const speakerName = speaker?.name ?? (this.format === 'panel' ? '主面试官' : '主持面试官');
    const atMs = this.elapsedAt(Date.now());
    const msg = scriptToMessage({
      format: this.format,
      transition: key,
      atMs,
      speakerName,
      speakerId: speaker?.id ?? 'host',
      short,
    });
    this.store.set({ messages: [...this.snap.messages, msg] });
    this.pushEvents([
      {
        event_type: 'stage_change',
        actor: 'system',
        target: String(to),
        timestamp_ms: atMs,
        metadata: { reason: 'announce', beep: true, phaseLabel: msg.content.slice(0, 12), script: key },
      },
    ]);
    // 提示音：阶段开始 + 结束前 1 分钟 + 到点（免倒计时阶段不播报提示音）
    const def = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (!def.manualAdvance) {
      const beep = this.deps.playBeep ?? playBeep;
      for (const cue of beepCuesFor({ durationMs: def.durationMs })) {
        if (cue.kind === 'start') beep('start');
      }
    }
    if (speaker) {
      return this.voice?.speak(msg.content, {
        voiceId: this.ttsVoiceFor(speaker.id),
        rate: key === 'open->opening' || key === 'opening->intro' ? 1 : speaker.voice.rate,
        emotion: 'neutral',
        instruction: '沉稳清晰，主持人语气',
      });
    }
    return undefined;
  }

  private onStageEnter(phaseId: PhaseId): void {
    if (this.finished || this.stageEnterAnnounced.has(phaseId)) return;
    this.stageEnterAnnounced.add(phaseId);
    // 换阶段 = 旧阶段的在途台词全部作废，避免跳过后旧回合又插进新阶段
    this.turnEpoch += 1;
    const prev = this.lastAnnouncedPhase;
    this.lastAnnouncedPhase = phaseId;
    const announcement = this.announceStage(prev ?? 'OPEN', phaseId);
    if (phaseId === 'INTRO') {
      const epoch = this.turnEpoch;
      void announcement?.then(() => {
        if (epoch !== this.turnEpoch || this.disposed || this.phaseRef.openingIndex !== 0) return;
        const now = Date.now();
        this.phaseRef = { ...this.phaseRef, phaseStartedAt: now, openingStartedAt: now };
        this.store.set({ phase: this.phaseRef });
      });
    }
    if (this.format === 'lgd') {
      if (phaseId === 'GROUP_QA') {
        this.groupQaAnswers = 0;
        this.groupQaQuestionReady = false;
        const epoch = this.turnEpoch;
        void Promise.resolve(announcement).then(() => {
          if (!this.disposed && !this.finished && epoch === this.turnEpoch)
            void this.triggerAITurn(HOST_CARD,{speakerKind:'host',force:true});
        });
        return;
      }
      if (phaseId === 'FREE_DISCUSSION') this.discussionStartedAt = Date.now();
      if (phaseId === 'FREE_DISCUSSION' || phaseId === 'SUMMARY') {
        // 阶段固定引导语与主持人的动态发言共用 TTS 播放器。
        // 等引导语完整播完再生成主持发言，避免新 TTS 请求取消当前引导语。
        const epoch = this.turnEpoch;
        void (announcement ?? Promise.resolve()).then(() => {
          if (epoch !== this.turnEpoch || this.disposed || this.finished) return;
          const current = currentPhase(this.phaseRef, this.format, this.phaseConfig);
          if (current.id !== phaseId) return;
          void this.triggerAITurn(HOST_CARD, { speakerKind: 'host', force: true });
        });
      }
      return;
    }
    if (phaseId === 'SELF_INTRO' || phaseId === 'QA' || phaseId === 'COUNTER_ASK') {
      const first = this.deps.roles[0];
      if (first) void this.triggerAITurn(first, { speakerKind: 'interviewer', force: true });
    }
  }

  // ---------- 内部：发言权 ----------

  private runScheduledTurn(): void {
    this.scheduled = null;
    if (this.finished || this.disposed) return;
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    if (this.snap.realtimeStatus === 'connecting' && this.snap.micOn) {
      this.scheduleNextTurn(AI_PLAYING_RETRY_MS);
      return;
    }
    if (this.format === 'lgd' && phase.id === 'GROUP_QA') {
      if (!this.groupQaQuestionReady && this.generating.size === 0 && !this.snap.userSpeaking)
        void this.triggerAITurn(HOST_CARD,{speakerKind:'host',force:true});
      return;
    }
    // 自我介绍由固定顺序和每人计时推进，禁止普通讨论调度抢占真人回合。
    if (this.format === 'lgd' && phase.id !== 'FREE_DISCUSSION' && phase.id !== 'SUMMARY') return;
    if (this.snap.userSpeaking || !phase.allowSpeech) return;
    if (this.generating.size > 0) {
      this.scheduleNextTurn(AI_PLAYING_RETRY_MS);
      return;
    }
    if (this.aiVoicePlaying()) {
      this.scheduled = setTimeout(() => this.runScheduledTurn(), AI_PLAYING_RETRY_MS);
      return;
    }
    const now = Date.now();
    if (this.format === 'lgd' && phase.id === 'SUMMARY' && !this.summaryTurnGranted) {
      if (!this.summarizerId) this.summarizerId = this.deps.roles[0]?.id ?? 'user';
      if (this.summarizerId !== 'user' && (this.snap.userSpeaking || this.withinBargeInHold(now))) {
        this.scheduled = setTimeout(() => this.runScheduledTurn(), BARGE_IN_RETRY_MS);
        return;
      }
      this.summaryTurnGranted = true;
      this.grantTurn(this.summarizerId, now);
      return;
    }
    const decision = selectNextSpeaker(this.deps.roles, this.turn, {
      now,
      stageUrgency: stageUrgency(this.phaseRef, now, this.format, this.phaseConfig),
      silenceMs: this.silenceMs(now),
      ...(this.format === 'lgd' && phase.id === 'FREE_DISCUSSION' ? { userTargetShare: 0.5 } : {}),
    });
    if (this.withinBargeInHold(now) && decision.speakerId !== 'user') {
      this.scheduled = setTimeout(() => this.runScheduledTurn(), BARGE_IN_RETRY_MS);
      return;
    }
    this.grantTurn(decision.speakerId, now);
  }

  private grantTurn(speakerId: string, now: number): void {
    if (speakerId === 'user') {
      this.handMicToUser(now);
      return;
    }
    const card = this.findRole(speakerId);
    if (!card) return;
    this.store.set({ awaitingUser: false });
    if (this.format !== 'panel') this.turn = registerUserMissedTurn(this.turn);
    void this.triggerAITurn(card);
  }

  private takeOverSilentUser(now: number): boolean {
    // 用户正在说话（VAD 已确认）时绝不能判“未回应”
    if (this.snap.userSpeaking || currentPhase(this.phaseRef,this.format,this.phaseConfig).id === 'GROUP_QA') return false;
    const noRespGraceMs = this.format === 'panel' ? PANEL_NO_RESPONSE_MS : INTERRUPT_RULES.userCalledMs;
    const noResp = evaluateUserCalledNoResponse(this.deps.roles, this.turn, now, noRespGraceMs);
    if (noResp.type !== 'interrupt') return false;
    this.turn = registerInterrupt(this.turn, noResp.targetId, noResp.interrupterId);
    this.turn = registerUserDeclinedTurn(this.turn, now);
    this.pushEvents([interruptEvent(noResp.interrupterId, noResp.targetId, this.elapsedAt(now), noResp.rule)]);
    this.turn = { ...this.turn, userCalledAt: null, userMissedTurns: 0 };
    this.store.set({ awaitingUser: false });
    // 真人自荐后未接总结话筒，明确把汇报身份转给接话的 AI。
    // 否则提示词仍会要求 AI 等待真人汇报，只做补充。
    if (this.format === 'lgd' && currentPhase(this.phaseRef, this.format, this.phaseConfig).id === 'SUMMARY' && this.summarizerId === 'user') {
      this.summarizerId = noResp.interrupterId;
    }
    this.startRoleTurn(noResp.interrupterId);
    return true;
  }

  private handleSpeakTimeout(now: number): boolean {
    if (now >= this.speakEndsAt || !this.turn.currentSpeaker) return false;
    const interrupt = evaluateInterrupt(this.deps.roles, this.turn, now);
    if (interrupt.type !== 'interrupt') return false;
    this.voice?.bargeIn();
    this.store.set({ speakingCharId: null });
    this.turn = registerInterrupt(this.turn, interrupt.targetId, interrupt.interrupterId);
    this.pushEvents([interruptEvent(interrupt.interrupterId, interrupt.targetId, this.elapsedAt(now), interrupt.rule)]);
    this.startRoleTurn(interrupt.interrupterId);
    return true;
  }

  private panelIntroReady(now: number): boolean {
    const waitMs = this.deps.panelOpeningAdvanceMs ?? PANEL_OPENING_ADVANCE_MS;
    return (
      this.format === 'panel' &&
      this.openingUserSpeechAt > 0 &&
      now - this.openingUserSpeechAt > waitMs &&
      now >= this.speakEndsAt
    );
  }

  private advancePanelOpening(now: number): void {
    const nextIndex = Math.min(this.phaseRef.phaseIndex + 1, this.phaseConfigLength());
    this.phaseRef = { ...this.phaseRef, phaseIndex: nextIndex, phaseStartedAt: now };
    this.store.set({ phase: this.phaseRef });
    this.pushEvents([stageChangeEvent('QA', this.elapsedAt(now), 'panel_intro_done')]);
    this.onStageEnter('QA');
  }

  private introduction(card: RoleCard): string | null {
    const preset = CANDIDATE_INTRODUCTIONS.find(p => p.name === card.name);
    if (preset) return preset.text;
    const bg = card.background;
    if (!bg) return null;
    return `大家好，我是${card.name}，来自${bg.school}${bg.major}专业。我的实习经历是${bg.internship}。`;
  }

  private triggerOpeningSpeaker(now: number): void {
    const index = this.phaseRef.openingIndex;
    const speaker = currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format);
    if (!speaker || this.openingTriggered.has(index)) return;
    this.openingTriggered.add(index);
    if (speaker === 'user') {
      this.handMicToUser(now);
      return;
    }
    const card = this.findRole(speaker);
    if (!card) return;
    void this.triggerAITurn(card, { speakerKind: this.format === 'panel' ? 'interviewer' : 'candidate' });
  }

  // ---------- 内部：AI 回合 ----------

  private canStartAiTurn(card: RoleCard, force?: boolean): boolean {
    if (this.finished || this.disposed || !card?.id) return false;
    if (this.snap.realtimeStatus === 'connecting' && this.snap.micOn) return false;
    if ((this.snap.micOn && !this.isRealtimeActive() && !this.isMiniMaxContinuous()) ||
        this.snap.userSpeaking || this.snap.transcribing || this.generating.has(card.id)) return false;
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    return phase.allowSpeech || Boolean(force);
  }

  private beginAiTurn(card: RoleCard): number {
    this.generating.add(card.id);
    this.store.set({ activeCharId: card.id, isGenerating: true, streamingText: '', awaitingUser: false });
    return this.turnEpoch;
  }

  /**
   * 群面自由讨论的开场子阶段用「开局框架」提示词：先定时间分配与讨论框架，
   * 再由后端 prompt 展开（避免开场直接从「深入讨论」切入，少了控场一步）。
   */
  private promptPhaseFor(
    phase: { id: PhaseId; promptPhase: string; durationMs: number },
    now: number,
    speakerKind: SpeakerKind,
  ): string {
    if (this.format === 'lgd' && phase.id === 'GROUP_QA')
      return this.groupQaAnswers === 0
        ? '群面追问：针对已完成的小组汇报向真人提出第一道个人问题'
        : '群面追问：针对真人刚才的回答追问一个尚未解释清楚的缺口';
    if (this.format !== 'lgd' || speakerKind !== 'candidate' || phase.id !== 'FREE_DISCUSSION') {
      return phase.promptPhase;
    }
    const substage = currentSubstage(now - this.phaseRef.phaseStartedAt, phase.durationMs);
    return substage.id === 'open' ? '开局框架阶段' : phase.promptPhase;
  }

  private async requestReply(card: RoleCard, speakerKind: SpeakerKind): Promise<SpokenReply> {
    if (this.format === 'lgd' && speakerKind === 'candidate' &&
        currentPhase(this.phaseRef, this.format, this.phaseConfig).id === 'INTRO') {
      const content = this.introduction(card);
      if (content) return { content, startedAt: Date.now(),
        result: { content, emotion: 'neutral', target: null, stepfun_tts_instruction: null } };
    }
    const reply = this.deps.generateReply ?? generateAIReply;
    const startedAt = Date.now();
    if (this.userTranscriptCompletedAt > 0) {
      console.info('[voice-metrics] user_final_to_llm_start_ms', { ms: startedAt - this.userTranscriptCompletedAt });
      this.userTranscriptCompletedAt = 0;
    }
    let firstTokenAt: number | null = null;
    let streamed = '';
    let seenFirstChunk = false;
    let lastStreamSetAt = 0;
    const phase = currentPhase(this.phaseRef, this.format, this.phaseConfig);
    const result = await reply(
      buildReplyParams({
        card,
        topic: this.deps.state.topic,
        jobTitle: this.deps.state.jobTitle,
        history: this.format === 'lgd' && this.discussionStartedAt > 0
          ? this.snap.messages.filter((message) => message.timestamp >= this.discussionStartedAt)
          : this.snap.messages,
        summarySpeakerId: this.summarizerId ?? undefined,
        summarySpeakerName: this.summarizerId === 'user' ? USER_INFO.name : this.findRole(this.summarizerId ?? '')?.name,
        phase: this.promptPhaseFor(phase, startedAt, speakerKind),
        currentKeyPoint: this.keyPoints.current,
        keyPointDiscussionCount: this.keyPoints.discussionCount,
        allKeyPointsDiscussed: this.keyPoints.allDiscussed,
        allKeyPoints: this.keyPoints.points,
        currentKeyPointIndex: this.keyPoints.index,
        // 议程推进者 = 本场 roles 列表首位候选人，与固定自我介绍顺序一致；不含主持人。
        keyPointGuide: speakerKind === 'candidate' && card.id === this.phaseConfig.openingOrder[1],
        voiceMode: this.isRealtimeVoiceActive() || this.snap.caps?.outputMode === 'qwen-tts',
        speakerKind,
        phaseRemainingMs: phaseRemainingMs(this.phaseRef, startedAt, this.format, this.phaseConfig),
        sessionId: this.deps.sessionId,
        company: this.deps.state.company,
        selfIntro: this.selfIntroText,
        panelDuty: this.panelDutyOf(card.id),
      }),
      // 性能：streamingText 内容无 UI 消费（RoomStage 只取 Boolean），每个 SSE chunk
      // 一次 store.set 会让整个房间树重渲一次。改为首 chunk 立刻翻转 streaming 态、
      // 之后 120ms 合流一次；台词全文仍由 commitAiUtterance 落消息，不受影响。
      (chunk) => {
        streamed += chunk;
        const now = Date.now();
        if (firstTokenAt === null) {
          firstTokenAt = now;
          console.info('[voice-metrics] llm_first_token_ms', { ms: now - startedAt, speakerKind });
        }
        if (!seenFirstChunk || now - lastStreamSetAt >= 120) {
          seenFirstChunk = true;
          lastStreamSetAt = now;
          this.store.set({ streamingText: streamed });
        }
      },
    );
    const content = result.content?.trim();
    if (!content) throw new Error('空回复');
    console.info('[voice-metrics] llm_reply_complete_ms', {
      ms: Date.now() - startedAt,
      first_token_ms: firstTokenAt === null ? null : firstTokenAt - startedAt,
      speakerKind,
      chars: content.length,
    });
    return { result, content, startedAt };
  }

  private commitAiUtterance(card: RoleCard, speakerKind: SpeakerKind, phase: { id: PhaseId }, spoken: SpokenReply): void {
    const endedAt = Date.now();
    this.addMessage(
      buildAiMessage({
        cardId: card.id,
        cardName: card.name,
        content: spoken.content,
        startedAt: spoken.startedAt,
        endedAt,
        sessionStartAt: this.sessionStartAt,
        emotion: spoken.result.emotion,
      }),
    );
    this.turn = registerSpeak(this.turn, card.id, endedAt);
    this.grantSpeakWindow(card.id, endedAt);
    this.pushEvents([speakGrantEvent(card.id, this.elapsedAt(endedAt))]);
    if (speakerKind === 'candidate' && phase.id === 'FREE_DISCUSSION' && !this.summarizerId && detectSummaryIntent(spoken.content)) {
      this.summarizerId = card.id;
    }
    if (speakerKind === 'candidate') this.maybeAdvanceKeyPoint(spoken.content);
    this.maybeAdvancePhaseByKeyword(phase, speakerKind, spoken.content);
  }

  private maybeAdvancePhaseByKeyword(phase: { id: PhaseId }, speakerKind: SpeakerKind, content: string): void {
    if (this.format === 'lgd' && speakerKind === 'candidate' && phase.id === 'FREE_DISCUSSION' && this.shouldAdvanceByKeyword(content)) {
      const res = advancePhaseByKeyword(this.phaseRef, Date.now(), this.format, this.phaseConfig, this.sessionStartAt);
      if (!res.changed) return;
      this.turnEpoch += 1;
      this.phaseRef = res.state;
      this.store.set({ phase: res.state });
      this.pushEvents(res.events);
    }
  }

  private async playAiLine(card: RoleCard, spoken: SpokenReply, onProgress?: (text: string) => void): Promise<void> {
    await this.playWithFallbackTts(card, spoken, onProgress);
  }

  private async playWithFallbackTts(card: RoleCard, spoken: SpokenReply, onProgress?: (text: string) => void): Promise<void> {
    this.store.set({ speakingCharId: card.id });
    this.syncMiniMaxInput();
    try {
      await this.voice?.speak(spoken.content, {
        voiceId: this.ttsVoiceFor(card.id),
        rate: card.voice.rate,
        emotion: spoken.result.emotion,
        instruction: spoken.result.stepfun_tts_instruction,
        onProgress,
      });
    } finally {
      if (this.snap.speakingCharId === card.id) this.store.set({ speakingCharId: null });
      this.syncMiniMaxInput();
    }
  }

  private endAiTurn(cardId: string, speakerKind: SpeakerKind, stale: boolean): void {
    this.generating.delete(cardId);
    // 只有最后一个在途回合结束时才能清“生成中”；否则旧回合会抹掉新回合的状态
    if (this.generating.size === 0) {
      this.store.set({ activeCharId: null, isGenerating: false, streamingText: '' });
    }
    if (this.disposed || this.finished) return;
    if (this.format === 'lgd' && currentPhase(this.phaseRef,this.format,this.phaseConfig).id === 'GROUP_QA') {
      if (!stale && speakerKind === 'host') {this.groupQaQuestionReady = true; this.handMicToUser(); this.syncRealtimeInput();}
      return;
    }
    if (!stale && this.format === 'panel' && speakerKind === 'interviewer') {
      this.handMicToUser();
      return;
    }
    if (this.format === 'lgd' && currentPhase(this.phaseRef, this.format, this.phaseConfig).id === 'INTRO') {
      if (!stale && currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) === cardId) {
        this.advancePhaseClock(Date.now(), true);
      }
      return;
    }
    this.scheduleNextTurn();
  }

  // ---------- 内部：用户发言 ----------

  private submitUserMessage(text: string, source: 'text' | 'realtime', confidence?: number): void {
    const trimmed = text.trim();
    if (!trimmed || this.finished || this.disposed) return;
    const phaseId = currentPhase(this.phaseRef,this.format,this.phaseConfig).id;
    if (phaseId === 'GROUP_QA' && !this.groupQaQuestionReady) return;
    const sentAt = Date.now();
    if (source === 'realtime') this.userTranscriptCompletedAt = sentAt;
    this.addMessage(
      buildUserMessage({
        text: trimmed,
        sentAt,
        sessionStartAt: this.sessionStartAt,
        source,
        senderName: USER_INFO.name,
        confidence,
      }),
    );
    this.noteUserSpoke(trimmed, sentAt, source);
    this.bargedInAt = 0;
    if (this.format === 'lgd' && phaseId === 'GROUP_QA') {
      this.groupQaAnswers += 1;
      this.groupQaQuestionReady = false;
      this.syncRealtimeInput();
      if (this.groupQaAnswers >= 2) void this.finishSession();
      else this.scheduleNextTurn(400);
      return;
    }
    if (this.format === 'lgd' && currentPhase(this.phaseRef, this.format, this.phaseConfig).id === 'INTRO') {
      if ((source === 'text' || !this.isRealtimeActive()) && currentOpeningSpeaker(this.phaseRef, this.phaseConfig, this.format) === 'user') {
        this.advancePhaseClock(sentAt, true);
      }
      return;
    }
    this.maybeAdvanceKeyPoint(trimmed);
    // Realtime final transcript arrives after the user has finished; don't wait a second time for transcript length.
    this.scheduleNextTurn(USER_REPLY_EXTRA_MIN_MS + Math.random() * USER_REPLY_EXTRA_SPAN_MS);
  }

  private noteUserSpoke(text: string, sentAt: number, source: 'text' | 'realtime'): void {
    this.store.set(source === 'realtime' ? { awaitingUser: false, userSpeaking: false } : { awaitingUser: false });
    this.turn = { ...registerSpeak(this.turn, 'user', sentAt), userCalledAt: null };
    this.grantSpeakWindow('user', sentAt + estimateSpeechMs(text));
    if (this.format === 'panel' && currentPhase(this.phaseRef, this.format, this.phaseConfig).id === 'SELF_INTRO') {
      this.openingUserSpeechAt = sentAt;
      this.selfIntroText = `${this.selfIntroText}${text}`.slice(0, 1200);
    }
    // 真人主动争取总结（PRD 5.）：改由真人总结并加分
    const phaseId = currentPhase(this.phaseRef, this.format, this.phaseConfig).id;
    if (this.format === 'lgd' && (phaseId === 'FREE_DISCUSSION' || phaseId === 'SUMMARY') && detectSummaryIntent(text)) {
      this.summaryByUser = true;
      this.summarizerId = 'user';
      if (phaseId === 'SUMMARY') this.summaryTurnGranted = true;
      this.pushEvents([
        {
          event_type: 'speak_grant',
          actor: 'user',
          target: 'all',
          timestamp_ms: this.elapsedAt(sentAt),
          metadata: { reason: 'user_claims_summary', bonus: SUMMARY_BONUS },
        },
      ]);
    }
  }

  /** 单面：按面试官在 roles 里的位置判定主/副分工 */
  private panelDutyOf(cardId: string): 'lead' | 'support' | null {
    if (this.format !== 'panel') return null;
    const idx = this.deps.roles.findIndex((r) => r.id === cardId);
    if (idx < 0) return null;
    return idx === 0 ? 'lead' : 'support';
  }

  private recordUserBargeIn(interruptedCharId: string | null): void {
    const now = Date.now();
    this.turn = registerSpeak(this.turn, 'user', now);
    this.pushEvents([interruptEvent('user', interruptedCharId ?? 'all', this.elapsedAt(now), 'user_barge_in_realtime')]);
  }

  // ---------- 内部：Realtime ----------

  private async connectRouter(generation: number): Promise<RealtimeVoiceRouter> {
    const create = this.deps.createRealtimeClient ?? (async (opts: RealtimeClientOptions) => {
      if (this.preferStepFunAsrStream && this.snap.caps?.asrProvider === 'stepfun') {
        try {
          return await RealtimeClient.create({ ...opts, protocol: 'asr-stream' });
        } catch (error) {
          console.warn('StepFun ASR Stream 不可用，回退 Realtime:', error instanceof Error ? error.message : error);
        }
      }
      return RealtimeClient.create(opts);
    });
    return RealtimeVoiceRouter.connect({
      speakers: collectVoiceSpeakers(this.format, this.deps.roles),
      // AI 角色播报走 StepFun HTTP PCM 流；保留一条 Realtime 耳会话处理 VAD 与转写。
      enableMouths: false,
      createClient: opts => create({...opts, silenceDurationMs:1000, confirmWindowMs:160, cooldownMs:250}),
      createLanes: this.deps.createVoiceLanes,
      onMouthPlayback: (roleId, speaking) => this.onMouthPlayback(roleId, speaking),
      earEvents: {
        onReady: () => {
          if (this.disposed || generation !== this.realtimeGeneration) return;
          const recovered = this.snap.realtimeStatus === 'connecting';
          this.store.set({realtimeStatus:'active',recordingHint:this.inputLostOnReconnect ? '语音已恢复，请重说刚才未提交的句子。' : ''});
          this.inputLostOnReconnect = false;
          this.syncRealtimeInput();
          if (recovered) this.scheduleNextTurn();

        },
        onReconnecting: () => {
          if (this.disposed || this.finished || generation !== this.realtimeGeneration) return;
          this.inputLostOnReconnect = this.inputLostOnReconnect || this.snap.userSpeaking;
          if (this.realtimeCanListen()) {
            this.voice?.bargeIn();
            this.commitInterruptedPlayback?.();
            this.stopRealtimeSpeech();
            this.closeSpeakWindow();
            this.turnEpoch += 1;
            this.store.set({speakingCharId:null,isGenerating:false});
          }
          this.clearRealtimeFinalTimer();
          this.store.set({realtimeStatus:'connecting',userSpeaking:false,recordingHint:'语音连接中断，正在重新连接。'});
        },
        onVadStart: () => {
          if (!this.realtimeCanListen()) return;
          this.onUserVadStart();
        },
        onVadStop: () => {
          if (!this.realtimeCanListen()) return;
          this.onUserVadStop();
        },
        onUserTranscript: ({ text, isFinal, speechActive, utteranceId }) => {
          if (this.disposed || this.finished || generation !== this.realtimeGeneration || !this.realtimeCanListen()) return;
          if (!isFinal) { this.store.set({recordingHint:text,userSpeaking:true}); return; }
          if (!text.trim()) {
            if (!speechActive && this.realtimeSpeechParts.length) this.flushRealtimeSpeech(generation);
            return;
          }
          this.realtimeSpeechParts.push(text.trim());
          if (speechActive || this.router?.ear.isInputInFlight?.()) {
            // Keep the live subtitle visible while another provider transcription
            // item is still pending; clearing it here made realtime ASR look silent.
            this.store.set({recordingHint:this.realtimeSpeechParts.join(' '),userSpeaking:true});
            return;
          }
          this.flushRealtimeSpeech(generation);
        },
        onError: (error) => {
          console.error('Realtime 错误:', error.code, error.message);
          this.handleEarClosed(generation);
        },
        onClose: () => this.handleEarClosed(generation),
      },
    });
  }

  private flushRealtimeSpeech(generation: number): void {
    if (this.disposed || this.finished || generation !== this.realtimeGeneration) return;
    const text = this.realtimeSpeechParts.splice(0).join(' ').trim();
    this.clearRealtimeFinalTimer();
    this.store.set({recordingHint:'',userSpeaking:false});
    if (!text) { this.scheduleNextTurn(); return; }
    console.info('[voice-metrics] asr_final', {
      path: this.realtime?.protocol === 'asr-stream' ? 'stepfun_asr_stream' : 'stepfun_realtime',
      chars: text.length,
      vad_to_final_ms: this.userVadStartedAt ? Date.now() - this.userVadStartedAt : null,
    });
    this.sendUserSpeech(text);
  }

  private attachRouter(router: RealtimeVoiceRouter, generation: number): void {
    if (this.disposed || generation !== this.realtimeGeneration) {
      router.dispose();
      if (this.disposed && !this.router) this.store.set({ realtimeStatus: 'fallback' });
      return;
    }
    this.router = router;
    this.realtime = router.ear;
    this.realtimeSilenceMs = 0;
    // 耳会话接管麦克风：作废在途按键 ASR，避免双份转写/录音常亮
    this.voice?.cancelAsr();
    this.store.set({ userSpeaking: false });
    this.syncRealtimeInput();
    router.start();
    this.store.set({ realtimeStatus: router.ear.state === 'open' ? 'active' : 'connecting' });
    console.info('[voice-metrics] realtime_path_active', {
      input: router.ear.protocol === 'asr-stream' ? 'stepfun_asr_stream' : 'stepfun_realtime',
      output: 'stepfun_tts_http_sse',
    });
  }

  private failRealtime(generation: number, err: unknown): void {
    if (generation !== this.realtimeGeneration) return;
    console.warn('Realtime 不可用，退回按键说话:', err instanceof Error ? err.message : err);
    this.router = null;
    this.realtime = null;
    this.store.set({ realtimeStatus: 'fallback', micOn:false, userSpeaking:false });
    console.info('[voice-metrics] realtime_path_fallback', { reason: err instanceof Error ? err.message : String(err) });
  }

  private handleEarClosed(generation: number): void {
    if (generation !== this.realtimeGeneration) return;
    const dying = this.router;
    const wasAsrStream = dying?.ear.protocol === 'asr-stream';
    this.router = null;
    this.realtime = null;
    this.realtimeSpeakingCharId = null;
    this.clearRealtimeFinalTimer();
    this.store.set({ realtimeStatus: 'fallback', micOn:false, userSpeaking: false, speakingCharId: null,recordingHint:'实时语音已断开，请重新点击使用按次录音。' });
    dying?.dispose();
    if (wasAsrStream && this.preferStepFunAsrStream && !this.finished && !this.disposed) {
      this.preferStepFunAsrStream = false;
      this.store.set({ realtimeStatus: 'connecting', recordingHint: '流式识别不可用，正在回退 StepFun Realtime…' });
      void this.initRealtime(true);
    }
  }

  private onMouthPlayback(roleId: string | null, speaking: boolean): void {
    if (speaking && roleId) {
      this.markRealtimeSpeaking(roleId);
      return;
    }
    if (speaking || (roleId && this.realtimeSpeakingCharId !== roleId)) return;
    this.realtimeSpeakingCharId = null;
    this.store.set({ speakingCharId: null });
    this.closeSpeakWindowIfOwner(roleId);
  }

  // ---------- 内部：设备 / 落库 ----------

  private loadKeyPoints(): void {
    // 优先用题库/生成结果给出的要点；没有时退回从题面正则抽取
    const provided = this.deps.keyPoints ?? [];
    const questions = extractDiscussionQuestions(this.deps.state.topic);
    const points =
      this.format === 'panel' ? [] : questions.length > 0 ? questions : provided.length > 0 ? provided : extractKeyPoints(this.deps.state.topic);
    this.keyPoints.reset(points);
    this.store.set({ currentKeyPoint: this.keyPoints.current });
  }

  private startVoice(): void {
    const voice = new VoiceService();
    this.voice = voice;
    voice
      .init()
      .then((caps) => {
        this.store.set({ caps });
        if (caps.realtimeAvailable === false || caps.asrProvider === 'minimax') {
          this.realtimeTried = true;
          this.store.set({realtimeStatus:'fallback',recordingHint:'使用 MiniMax 分段流式语音识别'});
        } else if (!this.realtimeTried && !this.finished && !this.disposed) {
          void this.initRealtime();
        }
      })
      .catch(() => this.store.set({ caps: voice.getCapabilities() }));
    voice.onSpeakingChange((speaking) => this.onFallbackTtsChange(speaking));
  }

  private onFallbackTtsChange(speaking: boolean): void {
    this.router?.setExternalPlayback(speaking);
    if (speaking) {
      if (this.snap.activeCharId) this.store.set({ speakingCharId: this.snap.activeCharId });
      return;
    }
    if (this.snap.speakingCharId) this.store.set({ speakingCharId: null });
    this.closeSpeakWindow();
  }

  private startCamera(): void {
    if (!this.deps.cameraEnabled || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: this.deps.facingMode }, audio: false })
      .then((stream) => this.adoptCameraStream(stream))
      .catch(() => this.store.set({ cameraOn: false }));
  }

  private adoptCameraStream(stream: MediaStream): void {
    if (this.disposed) {
      this.stopStream(stream);
      return;
    }
    this.stopCamera();
    this.userStream = stream;
    this.startVision(stream);
  }

  private startVision(stream: MediaStream): void {
    if (this.visionClient) return;
    if (!this.deps.consentSaveTranscript) return;
    const client = new VisionClient({ stream, sessionId: this.deps.sessionId, persist: true });
    this.visionClient = client;
    client.start().catch(() => undefined);
  }

  private async stopVision(): Promise<VisualFeatureRow[]> {
    const client = this.visionClient;
    this.visionClient = null;
    if (!client) return this.visualRows;
    const rows = await client.stop().catch(() => [] as VisualFeatureRow[]);
    this.visualRows = rows;
    return rows;
  }

  private persistEvents(events: GameEvent[]): void {
    if (this.deps.consentSaveTranscript && this.deps.sessionId) {
      this.saves.track(saveEvents(this.deps.sessionId, events));
    }
  }

  private persistMessage(msg: Message, round: number): void {
    if (this.deps.consentSaveTranscript && this.deps.sessionId) {
      this.saves.track(
        saveMessage({
          sessionId: this.deps.sessionId,
          speaker: msg.senderId === 'user' ? 'user' : msg.senderId,
          speakerType: msg.senderId === 'user' ? 'user' : 'ai',
          speakerId: msg.senderId,
          speakerName: msg.senderName,
          message: msg.content,
          round,
          startMs: msg.startMs,
          endMs: msg.endMs,
          confidence: msg.confidence,
          stepfunSegmentId: msg.stepfunSegmentId ?? null,
        }),
      );
    }
  }

  private maybeAdvanceKeyPoint(content: string): void {
    if (this.format !== 'lgd' || currentPhase(this.phaseRef, this.format, this.phaseConfig).id !== 'FREE_DISCUSSION') return;
    const progress = phaseProgress(this.phaseRef, Date.now(), this.format, this.phaseConfig);
    if (!this.keyPoints.advanceOnAgendaSignal(content, progress) && !this.keyPoints.advanceIfReady(content)) return;
    this.store.set({ currentKeyPoint: this.keyPoints.current });
  }

  private shouldAdvanceByKeyword(content: string): boolean {
    const progress = phaseProgress(this.phaseRef, Date.now(), this.format, this.phaseConfig);
    return this.keyPoints.shouldAdvancePhase(content, progress);
  }

  // ---------- 内部：小工具 ----------

  private get snap() {
    return this.store.getSnapshot();
  }

  private defaultSpeakerKind(card: RoleCard): SpeakerKind {
    if (this.format === 'panel') return 'interviewer';
    return isHostCard(card) ? 'host' : 'candidate';
  }

  private findRole(roleId: string): RoleCard | undefined {
    return this.deps.roles.find((card) => card.id === roleId);
  }

  private startRoleTurn(roleId: string): void {
    const card = this.findRole(roleId);
    if (card) void this.triggerAITurn(card);
  }

  private handMicToUser(now = Date.now()): void {
    this.store.set({ awaitingUser: true });
    this.turn = { ...this.turn, userCalledAt: now };
  }

  private grantSpeakWindow(owner: string, endsAt: number): void {
    this.speakEndsAt = endsAt;
    this.speakWindowOwner = owner;
  }

  private closeSpeakWindow(): void {
    this.speakEndsAt = 0;
    this.speakWindowOwner = null;
  }

  private closeSpeakWindowIfOwner(roleId: string | null): void {
    if (!roleId || this.speakWindowOwner === roleId) this.closeSpeakWindow();
  }

  private elapsedAt(now: number): number {
    return now - this.sessionStartAt;
  }

  private silenceMs(now: number): number {
    // 沉默下限与 shouldNudgeHost 的 quietFor 同口径：刚发生 barge-in 但
    // speakEndsAt 已被清零时，沉默不能从会话起点起算（那会让 w3 项永远顶格）
    return Math.max(0, now - Math.max(this.speakEndsAt, this.bargedInAt, this.sessionStartAt));
  }

  private withinBargeInHold(now: number): boolean {
    const sinceBarge = now - this.bargedInAt;
    return sinceBarge >= 0 && sinceBarge < BARGE_IN_HOLD_MS;
  }

  private shouldNudgeHost(now: number, phaseId: PhaseId): boolean {
    const quietFor = now - Math.max(this.speakEndsAt, this.bargedInAt, this.sessionStartAt);
    return (
      this.format === 'lgd' &&
      phaseId === 'FREE_DISCUSSION' &&
      this.generating.size === 0 &&
      !this.snap.activeCharId &&
      !this.scheduled &&
      !this.aiVoicePlaying() &&
      quietFor > HOST_NUDGE_SILENCE_MS &&
      now - this.lastHostNudgeAt > HOST_NUDGE_COOLDOWN_MS
    );
  }

  private userWaitingTooLong(now: number): boolean {
    return this.snap.awaitingUser && this.turn.userCalledAt !== null && now - this.turn.userCalledAt > USER_WAIT_LIMIT_MS;
  }

  private aiVoicePlaying(): boolean {
    if (this.voice?.isSpeaking()) return true;
    if (this.router) return this.router.isAIPlaying();
    return Boolean(this.realtime?.isAIPlaying());
  }

  private markRealtimeSpeaking(charId: string): void {
    this.realtimeSpeakingCharId = charId;
    this.store.set({ speakingCharId: charId });
  }

  private stopRealtimeSpeech(): void {
    if (this.router) this.router.stopAll();
    else this.realtime?.stopAISpeech();
    this.realtimeSpeakingCharId = null;
  }

  private armPlaybackFallback(charId: string, text: string): void {
    const timer = setTimeout(() => {
      this.playbackTimers.delete(timer);
      if (this.realtimeSpeakingCharId === charId) {
        this.realtimeSpeakingCharId = null;
        this.store.set({ speakingCharId: null });
      }
      this.router?.disarm(charId);
    }, playbackFallbackMs(text));
    this.playbackTimers.add(timer);
  }

  private clearScheduledTurn(): void {
    if (!this.scheduled) return;
    clearTimeout(this.scheduled);
    this.scheduled = null;
  }

  private stopClock(): void {
    if (this.tickInterval) clearInterval(this.tickInterval);
    this.tickInterval = null;
    this.clearScheduledTurn();
  }

  private stopPlaybackTimers(): void {
    for (const timer of this.playbackTimers) clearTimeout(timer);
    this.playbackTimers.clear();
  }

  private releaseVoice(): void {
    this.voice?.dispose();
    this.voice = null;
  }

  private releaseRealtime(): void {
    const router = this.router;
    const realtime = this.realtime;
    this.router = null;
    this.realtime = null;
    if (router) router.dispose();
    else realtime?.dispose();
  }

  private stopCamera(): void {
    this.stopStream(this.userStream);
    this.userStream = null;
  }

  private stopStream(stream: MediaStream | null): void {
    stream?.getTracks().forEach((track) => track.stop());
  }

  private phaseConfigLength(): number {
    return getPhaseDefs(this.format, this.phaseConfig).length;
  }
}
