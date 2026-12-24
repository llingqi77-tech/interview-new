/**
 * RealtimeClient —— StepFun Realtime 供应商适配层（M8：全面切换实时对话，唯一语音通道）
 *
 * 职责（全面切换后 = 双向全双工）：
 * - 用户侧：服务端 VAD（speech_started → 400ms 确认窗 → onVadStart ≤300ms 停 AI 播报）
 *   + 流式最终转写（conversation.item.input_audio_transcription.completed）
 * - AI 侧：导演台词注入（speak → conversation.item.create + response.create）
 *   → 模型语音回复 response.audio.delta（pcm16）→ RealtimePlayback 播放
 *   → response.audio_transcript.delta/done 字幕（可选消费）
 * - 模型自由发挥被抑制：speech_started 即 response.cancel（掐掉对用户语音的自动回复），
 *   台词播报通过 response.create 显式触发
 *
 * 硬约束：
 * - 所有 StepFun 专有事件名只允许出现在本文件（+ docs/stepfun-realtime-notes.md）
 * - 麦克风必须开 AEC/NS/AGC（否则 AI 语音回采导致 VAD 自我触发）
 * - 鉴权：浏览器不能设 WS 头 → 同源 /api/realtime 服务端代理（C9 前端 0 key）
 * - 官方协议：https://platform.stepfun.com/docs/zh/api-reference/realtime/chat
 */

import { base64ToInt16Array, int16ArrayToBase64 } from './binary.ts';
import { downsampleToPcm16 } from './audioPcm.ts';
import { EchoSuppressor, type EchoSuppressorOptions } from './echoSuppressor.ts';
import { RealtimePlayback } from './realtimePlayback.ts';

export interface RealtimeEvents {
  /** 用户开口（已过 400ms 确认窗 + 800ms 冷却）→ 触发打断 */
  onVadStart(): void;
  onVadStop(): void;
  onUserTranscript(p: { text: string; isFinal: boolean; utteranceId?: string; speechActive?: boolean }): void;
  onError(e: { code: string; message: string }): void;
  /** 连接终结且重连耗尽（或 start 失败）→ 上层降级 push-to-talk */
  onClose(): void;
  /** AI 语音字幕流（response.audio_transcript.delta，兼容 response.text.delta） */
  onAssistantTextDelta?(text: string): void;
  /** AI 语音字幕完结（response.audio_transcript.done，兼容 response.text.done / response.done.output） */
  onAssistantTextDone?(text: string): void;
  /** AI 播放态变化（开始/排空/被打断）——上层驱动 speakingCharId */
  onPlaybackChange?(speaking: boolean): void;
  /** 连接已 open 且 session.update 已发出（嘴会话用来冲刷排队台词） */
  onOpen?(): void;
  /** Session is configured; capture is ready whenever listening is enabled. */
  onReady?(): void;
  onReconnecting?(): void;
}
export type RealtimeState = 'idle' | 'connecting' | 'open' | 'closed' | 'error';
export type RealtimeProtocol = 'realtime' | 'asr-stream';

/**
 * duplex：单连接双向（历史默认，耳+嘴同一把声音）
 * ear：只听用户（麦克风 + VAD + 转写），丢弃模型音频
 * mouth：只播某一把音色，不采集麦克风，不开启 VAD
 */
export type RealtimeChannel = 'duplex' | 'ear' | 'mouth';

/** WS 最小接口（浏览器 WebSocket / 测试 mock 共形） */
export interface WsLike {
  readyState: number;
  /** 浏览器发送缓冲；过高时暂停音频上行，避免中转层 backlog 断线。 */
  bufferedAmount?: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

export interface MicHandle {
  stop(): void;
  /** 浏览器 AEC 是否真的生效（getSettings().echoCancellation；iOS 上常为 false） */
  echoCancellation?: boolean;
}

export interface RealtimeClientOptions {
  events: RealtimeEvents;
  /** realtime = 双向语音；asr-stream = StepFun 专用流式语音识别。 */
  protocol?: RealtimeProtocol;
  voice?: string;
  /** 覆盖 WS 地址（默认同源 /api/realtime?token=...） */
  wsUrl?: string;
  /** 主地址握手失败后的备用 WS 地址（默认取凭证里的 ws_port，见 create） */
  wsFallbackUrl?: string;
  /** 覆盖凭证端点（默认 /api/realtime-token） */
  tokenUrl?: string;
  fetchFn?: typeof fetch;
  wsFactory?: (url: string) => WsLike;
  /**
   * 麦克风管线工厂。onFrame 的第二个参数是同一帧的 Int16 采样：
   * 默认管线本来就有它，传下来可以省掉回声抑制里的一次 base64 解码。
   * 测试注入的工厂可以只传 base64，解码会按需回退。
   */
  micFactory?: (onFrame: (pcm16Base64: string, pcm16?: Int16Array) => void) => Promise<MicHandle>;
  /** AI 台词播报指令（session.update instructions；缺省为逐字播报指令） */
  instructions?: string;
  /** 连接角色。缺省 duplex，保持单连接行为。 */
  channel?: RealtimeChannel;
  /** 播放器工厂（测试注入；默认 RealtimePlayback） */
  playbackFactory?: () => RealtimePlayback;
  /** VAD 起点后的确认窗（咳嗽/键盘过滤），默认 400ms */
  confirmWindowMs?: number;
  /** 打断后的冷却窗（防 AI 尾音回采连锁触发），默认 800ms */
  cooldownMs?: number;
  /** 重连退避序列，默认 [500,1000,2000]（0.5s→1s→2s，最多 3 次，上限对齐 4s 语义） */
  reconnectDelaysMs?: number[];
  /** Proactively recycle serverless WS before the hosting function hard limit; 0 disables. */
  maxSessionAgeMs?: number;
  /**
   * 初始建连（还没收到上游 session.created）失败后的重试间隔。
   * 首次失败即切到备用地址，之后主/备交替；耗尽才降级，避免服务重启/网络抖动把整场语音打掉。
   * 默认 [400,1000,2000]（最多 4 次握手，约 3.4s）。
   */
  initialRetryDelaysMs?: number[];
  /** 握手超时（默认 8000ms）；代理挂住 upgrade 时靠它触发备用地址与降级 */
  handshakeTimeoutMs?: number;
  /** Maximum wait for getUserMedia / AudioContext readiness. */
  micTimeoutMs?: number;
  now?: () => number;
  /**
   * 全双工回声抑制（应用层 AEC 兜底）。缺省按默认阈值新建一个；
   * 测试可注入带假时钟的实例。
   */
  echoSuppressor?: EchoSuppressor;
  /** 同上，按阈值配置构造（不传实例时生效） */
  echoOptions?: EchoSuppressorOptions;
  /**
   * 回声参考：此刻"房间里是否有 AI 在出声"。
   * 缺省用本连接的播放器（duplex 单连接场景）；
   * 多音色路由必须传 `() => router.isAIPlaying()` —— 耳会话自己不放音，
   * 只用本连接播放器判断的话，回声抑制永远不会生效。
   */
  echoReference?: () => boolean;
  /** VAD 能量唤醒阈值（默认 1200；上游默认 2500 会吞掉开口前 2.5s，见 DEFAULT_VAD_THRESHOLD） */
  vadThreshold?: number;
  silenceDurationMs?: number;
}

/** 凭证不可用（503 / 网络失败）：上层据此退回按键说话 */
export class RealtimeUnavailableError extends Error {
  readonly fallback: 'push-to-talk';
  constructor(message: string) {
    super(message);
    this.name = 'RealtimeUnavailableError';
    this.fallback = 'push-to-talk';
  }
}

/**
 * 上行音频采样率：StepFun 官方 Realtime cookbook 要求输入/输出都用 24kHz 单声道 PCM16。
 * 2026-12 实测：同一段 TTS 音频按 16kHz 送入只收到 transcription.delta 后超时；
 * 按 24kHz 送入得到完整转写。不要按“实时 ASR 惯例 16k”改回去。
 */
export const REALTIME_INPUT_SAMPLE_RATE = 24000;

/**
 * 台词播报默认指令（session.update instructions）：
 * 告知模型自身是「面试室语音通道」，日常用户语音输入不回话（response.cancel 兜底），
 * 仅在收到【台词播报】指令时逐字读出台词。
 */
export const DEFAULT_BROADCAST_INSTRUCTIONS =
  '你是面试室的语音播报通道。用户说话时你不要自行回答或展开（系统会取消你的回复）。' +
  '只有当收到以【台词播报】开头的用户消息时，把其中的台词用自然、清晰的口语逐字读出，保持原语言与原语气，一字不差。';

/** 耳会话人设：只做听写，不生成可播放的回答 */
export const DEFAULT_EAR_INSTRUCTIONS =
  '你是面试室的听写通道，只负责感知用户是否在说话。不要回答，不要播报，不要展开任何内容。';

/**
 * VAD 能量唤醒阈值。
 *
 * 上游默认 2500，实测（2026-11，真 key，step-audio-2-mini）**会吃掉用户开口的前 2.5 秒**：
 * 同一段 4.6s 语音，2500 只转出后半句「我们今天讨论一下产品增长。」，
 * 1200 能拿到整句「你好，我是本场面试官。我们今天讨论一下产品增长。」。
 * 面试场景第一句话就是观点，不能吞。噪声环境误触发可在调用侧传 `vadThreshold` 调高，
 * 客户端还有 400ms 确认窗 + 800ms 冷却兜底。
 */
export const DEFAULT_VAD_THRESHOLD = 1200;

/**
 * 握手超时：超过这个时间还没 open 就主动断开。
 * 代理 / 中间盒可能接受 TCP 却永远不完成 upgrade，浏览器不会自己超时——
 * 不设这个上限，会话会卡在 connecting，备用地址和降级链路都轮不到。
 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8000;

/** 音频上行缓冲上限；超过后丢弃新帧而不是继续把中转层撑爆。 */
export const MAX_AUDIO_BACKLOG_BYTES = 512 * 1024;

interface ResolvedOptions extends RealtimeClientOptions {
  events: RealtimeEvents;
  confirmWindowMs: number;
  cooldownMs: number;
  reconnectDelaysMs: number[];
  now: () => number;
  url: string;
  /** 主地址握手失败后试用的备用地址（例如 8443 的 HTTP/1.1-only 入口） */
  fallbackUrl: string | null;
  /** 初始建连失败的重试间隔；耗尽即降级 */
  initialRetryDelaysMs: number[];
  /** 握手超时；到点主动 close，交给重试 / 备用地址 / 降级 */
  handshakeTimeoutMs: number;
  model: string;
  protocol: RealtimeProtocol;
  inputSampleRate: number;
  refreshUrl?: (url: string) => Promise<string>;
}

export class RealtimeClient {
  /**
   * 建凭证 + 实例化。STEPFUN 未配置 / 端点异常时抛 RealtimeUnavailableError（fallback: 'push-to-talk'）。
   */
  static async create(opts: RealtimeClientOptions): Promise<RealtimeClient> {
    const fetchFn = opts.fetchFn ?? fetch;
    const protocol = opts.protocol ?? 'realtime';
    const tokenUrl = opts.tokenUrl ?? (protocol === 'asr-stream' ? '/api/asr-stream-token' : '/api/realtime-token');
    let res: Response;
    try {
      res = await fetchFn(tokenUrl, { method: 'POST' });
    } catch (err) {
      throw new RealtimeUnavailableError(`realtime-token 请求失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) throw new RealtimeUnavailableError(`realtime-token HTTP ${res.status}`);
    const cfg = (await res.json()) as {
      token: string;
      model: string;
      /** Legacy optional alternate route; only use when explicitly returned by a verified deployment. */
      ws_port?: number | string;
      ws_url?: string;
    };
    const sameOrigin = opts.wsUrl ?? defaultWsUrl(cfg.token, undefined, protocol);
    // Public DNS names are Vercel aliases, so never infer an ECS-only port from the
    // browser hostname. Only use an explicitly configured/verified WS URL as backup.
    const primary = opts.wsUrl ?? sameOrigin;
    const fallbackUrl = opts.wsFallbackUrl ?? (!opts.wsUrl ? configuredWsUrl(cfg.ws_url, cfg.token, protocol) : null);
    const refreshUrl = async (current: string) => {
      const next = await fetchFn(tokenUrl, {method:'POST',signal:AbortSignal.timeout(8000)});
      if (!next.ok) throw new RealtimeUnavailableError('realtime credential refresh failed');
      const fresh = await next.json() as {token:string};
      if (!fresh.token) throw new RealtimeUnavailableError('realtime credential missing');
      const url = new URL(current, 'https://realtime.invalid');
      url.searchParams.set('token',fresh.token);
      return current.startsWith('/') ? url.pathname + url.search : url.href;
    };
    return new RealtimeClient({ ...opts, protocol, url: primary, fallbackUrl, model: cfg.model, refreshUrl });
  }

  private readonly opts: ResolvedOptions;
  private readonly events: RealtimeEvents;
  private ws: WsLike | null = null;
  /** 当前实际使用的 WS 地址；备用地址成功后，后续重连沿用该地址。 */
  private currentUrl: string;
  private mic: MicHandle | null = null;
  /** 全双工回声抑制：AI 出声期间把残余回声挡在上行之外 */
  private readonly echo: EchoSuppressor;
  /** 浏览器 AEC 实际是否生效（null = 还没采过音） */
  private micEchoCancellation: boolean | null = null;
  private readonly playback: RealtimePlayback;
  private muted = false;
  private inputInFlight = false;
  private inputSpeechActive = false;
  private inputFinishing = false;
  private finishResolve: ((ok: boolean) => void) | null = null;
  private configurationTimer: ReturnType<typeof setTimeout> | null = null;
  private micGeneration = 0;
  private micReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingInputs = new Set<string>();
  private currentSpeechId: string | null = null;
  private upstreamConfigured = false;
  private inputText = new Map<string, string>();
  private completedInputs = new Set<string>();
  private disposed = false;
  private intentionalClose = false;
  /** 麦克风管线正在建立：open 与 session.created/updated 可能连续触发，避免重复 getUserMedia */
  private micStarting = false;
  private reconnectAttempt = 0;
  private transientErrorRetries = 0;
  private connectStartedAt = 0;
  /** 初始建连阶段已用掉的重试次数（收到上游 session.created 后清零） */
  private initialAttempt = 0;
  /** 至少成功建连一次（收到上游 session.created/updated 才算；代理先 101 后 429 不算） */
  private everOpened = false;
  /** 已请求取消当前 AI 回复：response.created 补发 cancel，迟到的 audio.delta 丢弃 */
  private cancelPending = false;
  /** 当前 response 的 AI 字幕是否已经完结（避免 transcript.done + text.done + response.done 三连重复） */
  private assistantDone = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionAgeTimer: ReturnType<typeof setTimeout> | null = null;
  private rotationRequested = false;
  private vadConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBargeAt = -Infinity;
  private _state: RealtimeState = 'idle';
  private readonly channel: RealtimeChannel;
  /** 晚绑定：多音色路由在耳会话建好后挂上，用于开口瞬间停掉其他嘴 */
  private localBargeHandler: (() => void) | null = null;

  private constructor(
    opts: RealtimeClientOptions & { url: string; fallbackUrl?: string | null; model: string; refreshUrl?: (url: string) => Promise<string> }
  ) {
    this.events = opts.events;
    this.channel = opts.channel ?? 'duplex';
    this.currentUrl = opts.url;
    this.playback = (opts.playbackFactory ?? (() => new RealtimePlayback()))();
    this.echo = opts.echoSuppressor ?? new EchoSuppressor(opts.echoOptions);
    // 播放队列排空 = 播报自然结束 → onPlaybackChange(false)（否则高亮/打断窗口永远不收敛）
    this.playback.setOnDrain?.(() => this.events.onPlaybackChange?.(false));
    this.opts = {
      ...opts,
      confirmWindowMs: opts.confirmWindowMs ?? 400,
      cooldownMs: opts.cooldownMs ?? 800,
      reconnectDelaysMs: opts.reconnectDelaysMs ?? [500, 1000, 2000],
      maxSessionAgeMs: opts.maxSessionAgeMs ?? 240_000,
      initialRetryDelaysMs: opts.initialRetryDelaysMs ?? [400, 1000, 2000],
      handshakeTimeoutMs: opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      fallbackUrl: opts.fallbackUrl ?? null,
      now: opts.now ?? Date.now,
      protocol: opts.protocol ?? 'realtime',
      inputSampleRate: opts.protocol === 'asr-stream' ? 16000 : REALTIME_INPUT_SAMPLE_RATE,
    };
  }

  get state(): RealtimeState {
    return this._state;
  }

  get protocol(): RealtimeProtocol {
    return this.opts.protocol;
  }

  isInputInFlight(): boolean { return this.inputInFlight; }

  /** 建连 + 推麦克风流；失败自动重连（指数退避，耗尽后 onClose → 降级） */
  start(): void {
    if (this.disposed || this._state === 'connecting' || this._state === 'open') return;
    this.intentionalClose = false;
    // 手动 start 视为新连接：不能沿用上一条连接的“已建连”状态，
    // 否则首次握手失败会误走常规退避而不是快速降级。
    this.everOpened = false;
    this.transientErrorRetries = 0;
    this.reconnectAttempt = 0;
    this.initialAttempt = 0;
    this.connect();
  }

  /** 停麦克风 + 断连（可再 start） */
  stop(): void {
    this.intentionalClose = true;
    if (this.configurationTimer) clearTimeout(this.configurationTimer);
    this.configurationTimer = null;
    this.finishResolve?.(false);
    this.cancelPending = false;
    this.clearVadConfirm();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sessionAgeTimer) { clearTimeout(this.sessionAgeTimer); this.sessionAgeTimer = null; }
    this.rotationRequested = false;
    this.stopMic();
    this.playback.stop();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // 忽略
      }
      this.ws = null;
    }
    if (this._state !== 'error') this._state = 'closed';
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.echo.reset();
    this._state = 'closed';
    this.playback.dispose();
  }
  /** Mute releases capture. Only unfinished input needs a fresh provider session. */
  setMuted(muted: boolean): void {
    const discard = muted && !this.muted && this.inputInFlight;
    if (muted && !this.muted) {
      this.inputText.clear();
      this.clearVadConfirm();
      this.stopMic();
    }
    this.muted = muted;
    if (discard && this.ws?.readyState === 1) {
      this._state = 'connecting';
      this.closeForRecovery('unfinished input muted');
    }
    if (!muted && this.everOpened) void this.startMic();
  }

  /** Stop capture, drain server VAD with silence and await the final transcript before muting. */
  async finishInput(): Promise<boolean> {
    if (this.inputFinishing) return false;
    this.inputFinishing = true;
    this.stopMic();
    try {
      if (!this.inputInFlight) return true;
      if (!this.upstreamConfigured || this._state !== 'open') return false;
      return await new Promise<boolean>(resolve => {
        const socket = this.ws;
        const silenceMs = this.opts.silenceDurationMs ?? 100;
        let tailTimer: ReturnType<typeof setInterval> | null = null;
        let settled = false;
        const timer = setTimeout(() => finish(false), silenceMs + 12000);
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (tailTimer) clearInterval(tailTimer);
          this.finishResolve = null;
          resolve(ok);
        };
        this.finishResolve = finish;
        if (this.inputSpeechActive) {
          // The live provider rejects input_audio_buffer.commit in server_vad mode.
          // Continue the PCM timeline with real-time silence after stopping hardware,
          // so VAD closes the utterance naturally without dropping its last words.
          const silence = int16ArrayToBase64(new Int16Array(this.opts.inputSampleRate / 10));
          let sentMs = 0;
          const tail = () => {
            if (settled) return;
            if (this.ws !== socket || this._state !== 'open') { finish(false); return; }
            if (!this.inputSpeechActive || sentMs >= silenceMs + 500) {
              if (tailTimer) clearInterval(tailTimer);
              return;
            }
            this.sendJson({type:'input_audio_buffer.append',audio:silence});
            sentMs += 100;
          };
          tailTimer = setInterval(tail,100);
          tail();
        }
      });
    } finally { this.inputFinishing = false; }
  }

  private closeForRecovery(reason: string): void {
    const socket = this.ws;
    try { socket?.close(); } catch { /* local timeout must still settle */ }
    // close can remain pending on a half-open network. Settle this attempt locally;
    // a later browser close is ignored by the per-socket guard.
    socket?.onclose?.({code:1006, reason});
  }

  setSilenceDuration(ms: number): void {
    if (this.opts.silenceDurationMs === ms) return;
    this.opts.silenceDurationMs = ms;
    if (this._state === 'open') this.sendJson(this.sessionUpdate(ms));
  }

  private sessionUpdate(silenceDurationMs = this.opts.silenceDurationMs ?? 100): Record<string, unknown> {
    if (this.opts.protocol === 'asr-stream') {
      return {
        event_id: this.nextEventId(),
        type: 'session.update',
        session: {
          audio: {
            input: {
              format: { type: 'pcm', codec: 'pcm_s16le', rate: this.opts.inputSampleRate, bits: 16, channel: 1 },
              transcription: {
                model: this.opts.model,
                language: 'zh',
                prompt: '请准确记录面试讨论中的语音内容，保留人名、岗位、公司和数字。',
                full_rerun_on_commit: false,
                enable_itn: true,
              },
              turn_detection: {
                type: 'server_vad',
                silence_duration_ms: silenceDurationMs,
                threshold: 0.5,
              },
            },
          },
        },
      };
    }
    return {
      type: 'session.update',
      session: {
        turn_detection: {
          type: 'server_vad',
          prefix_padding_ms: 500,
          silence_duration_ms: silenceDurationMs,
          energy_awakeness_threshold: this.opts.vadThreshold ?? DEFAULT_VAD_THRESHOLD,
        },
      },
    };
  }

  private nextEventId(): string {
    return `event_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }

  /**
   * 用户开口瞬间的额外回调（确认窗之前）。
   * 多音色路由用它同步停掉其他 voice 会话，不把 StepFun 事件名泄漏到路由层。
   */
  setLocalBargeHandler(handler: (() => void) | null): void {
    this.localBargeHandler = handler;
  }

  // ==================== AI 台词播报（全面切换实时对话 M8） ====================

  /**
   * 导演台词注入：conversation.item.create（user 文本，含逐字播报指令）→ response.create。
   * 模型以语音回复（response.audio.delta），本类直接入队播放；字幕经 onAssistantTextDelta/Done 上抛。
   * 非连接态静默丢弃（上层经 state 判断，降级链路接管）。
   */
  speak(text: string, delivery: 'wrap' | 'verbatim' = 'wrap'): void {
    const line = text.trim();
    if (!line) return;
    // 新台词 = 新回复：清除上一轮的取消标记与字幕完结标记
    this.cancelPending = false;
    this.assistantDone = false;
    const payload =
      delivery === 'verbatim'
        ? line
        : `【台词播报】请用自然口语逐字读出下面这段台词，一字不差，不要添加、解释或改写任何内容：\n${line}`;
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: payload }],
      },
    });
    this.sendJson({ type: 'response.create' });
  }

  /** AI 是否正在播报（播放队列未排空） */
  isAIPlaying(): boolean {
    return this.playback.playing;
  }

  /** 手动停止 AI 播报（dock 打断按钮 / 文字消息 barge-in 复用） */
  stopAISpeech(): void {
    // 标记取消：response.created 可能还没到，光发 cancel 会被上游当“没在回复”忽略；
    // 迟到的 audio.delta 也必须在 cancelPending 期间丢弃。
    this.cancelPending = true;
    this.sendJson({ type: 'response.cancel' });
    if (this.playback.playing) {
      this.playback.stop();
      this.events.onPlaybackChange?.(false);
    }
  }

  /**
   * 浏览器 AEC 实际是否生效。
   * false / null（还没采过音）= 只有应用层回声抑制在兜底，外放音量要收敛。
   */
  get echoCancellationActive(): boolean | null {
    return this.micEchoCancellation;
  }

  /** 回声抑制计数（suppressed / doubleTalk / passed），诊断用 */
  get echoStats(): Readonly<{ suppressed: number; doubleTalk: number; passed: number }> {
    return this.echo.counters;
  }

  // ==================== 内部 ====================

  private connect(url: string = this.currentUrl): void {
    this.upstreamConfigured = false;
    this.inputInFlight = false;
    this.inputSpeechActive = false;
    this.currentSpeechId = null;
    this.pendingInputs.clear();
    this.currentUrl = url;
    this.connectStartedAt = Date.now();
    this._state = 'connecting';
    const ws = (this.opts.wsFactory ?? ((target: string) => new WebSocket(target) as unknown as WsLike))(url);
    this.ws = ws;
    let closed = false;

    // 握手超时：代理 / 中间盒可能接受 TCP 却永远不完成 upgrade，浏览器不会自己超时。
    // 到点主动 close，走正常的 onclose → 备用地址 → 降级链路。
    const handshakeTimer = setTimeout(() => {
      if (this.ws === ws && !this.upstreamConfigured && !closed) {
        this.closeForRecovery('session configuration timeout');
      }
    }, this.opts.handshakeTimeoutMs);
    this.configurationTimer = handshakeTimer;

    ws.onopen = () => {
      // 旧连接迟到的 open 不得接管当前会话（stop→start 后两个 socket 会短暂并存）
      if (this.ws !== ws || closed || this.disposed || this.intentionalClose) {
        try {
          ws.close();
        } catch {
          // 忽略
        }
        return;
      }
      // 会话配置：开启服务端 VAD + 台词播报指令（AI 语音走 response.audio，模型自由发挥被 response.cancel 抑制）
      if (this.opts.protocol === 'asr-stream') {
        this.sendJson(this.sessionUpdate());
      } else {
        const session: Record<string, unknown> = {
          modalities: ['text', 'audio'],
          instructions:
            this.opts.instructions ??
            (this.channel === 'ear' ? DEFAULT_EAR_INSTRUCTIONS : DEFAULT_BROADCAST_INSTRUCTIONS),
          ...(this.opts.voice ? { voice: this.opts.voice } : {}),
          input_audio_format: 'pcm16',
          output_audio_format: 'pcm16',
        };
        // 嘴会话关闭 VAD：不接收麦克风，避免空转推理；文档默认即关闭。
        if (this.channel !== 'mouth') {
          session.turn_detection = {
            type: 'server_vad',
            prefix_padding_ms: 500,
            silence_duration_ms: this.opts.silenceDurationMs ?? 100,
            energy_awakeness_threshold: this.opts.vadThreshold ?? DEFAULT_VAD_THRESHOLD,
          };
        }
        this.sendJson({ type: 'session.update', session });
      }
      this._state = 'open';
      this.events.onOpen?.();
      // 麦克风必须等上游 session.created/updated 之后再开：
      // 早于 session 配置的 append 帧会被上游忽略，VAD 可能永远不触发。
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || closed || this._state !== 'open') return;
      this.handleMessage(ev.data);
    };

    ws.onclose = (ev) => {
      clearTimeout(handshakeTimer);
      // 旧连接迟到的 close 不得停掉新连接的麦克风，也不得再触发一次重连
      if (this.ws !== ws || closed) return;
      closed = true;
      this.upstreamConfigured = false;
      this.finishResolve?.(false);
      console.warn('[voice-metrics] realtime_connection_closed', {
        code: ev?.code ?? null, reason: ev?.reason?.slice(0, 100) ?? '',
        configured: this.everOpened, retry: this.reconnectAttempt,
      });
      this.stopMic();
      this.clearVadConfirm();
      if (this.intentionalClose || this.disposed) {
        this._state = 'closed';
        return;
      }
      // 断线后进入退避窗口：状态必须立刻改成 connecting。
      // 留在 'open' 会让上层以为还能说话 → speak() 直接发帧到死连接 → 这一句台词一个字都不响。
      this._state = 'connecting';
      // 从未成功建连（服务重启/网络抖动/端点不可用）：有界重试，首次失败即换备用地址，
      // 之后在主/备之间交替——被墙的那个端口不该吃掉全部重试；耗尽后才降级。
      if (!this.everOpened) {
        const delays = this.opts.initialRetryDelaysMs;
        if (this.initialAttempt < delays.length) {
          const delay = delays[this.initialAttempt++];
          const nextUrl =
            this.opts.fallbackUrl && this.opts.fallbackUrl !== this.opts.url
              ? this.currentUrl === this.opts.fallbackUrl
                ? this.opts.url
                : this.opts.fallbackUrl
              : this.currentUrl;
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.ws === ws && !this.disposed && !this.intentionalClose) this.connect(nextUrl);
          }, delay);
          return;
        }
        this._state = 'error';
        // 把代理/上游的关闭原因带出来：402 = 额度、401 = 凭证、404 = 端点不存在。
        // 只留 code 的话，线上只能看到"不可达"，排查要重新跑一遍握手。
        const reason = [ev?.code ? `code=${ev.code}` : '', ev?.reason ? `reason=${ev.reason}` : '']
          .filter(Boolean)
          .join(' ');
        this.events.onError({
          code: 'REALTIME_RECONNECT_FAILED',
          message: reason ? `Realtime 初始建连不可达（${reason}）` : 'Realtime 初始建连不可达',
        });
        this.events.onClose();
        return;
      }
      this.inputText.clear();
      this.events.onReconnecting?.();
      if (this.sessionAgeTimer) { clearTimeout(this.sessionAgeTimer); this.sessionAgeTimer = null; }
      if (this.rotationRequested) {
        this.rotationRequested = false;
        this.reconnectAttempt = 0;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.ws === ws && !this.disposed && !this.intentionalClose) void this.reconnectWithCredential(ws);
        }, 100);
        return;
      }
      // 非主动断线：指数退避重连，耗尽即降级
      const delays = this.opts.reconnectDelaysMs;
      if (this.reconnectAttempt < delays.length) {
        const delay = delays[this.reconnectAttempt++];
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.ws === ws && !this.disposed && !this.intentionalClose) void this.reconnectWithCredential(ws);
        }, delay);
      } else {
        this._state = 'error';
        this.events.onError({ code: 'REALTIME_RECONNECT_FAILED', message: 'Realtime 连接断开且重连耗尽' });
        this.events.onClose();
      }
    };

    ws.onerror = () => {
      // 具体失败由 onclose 统一处理（浏览器 WS 不给原因）
    };
  }

  private handleMessage(data: unknown): void {
    let msg: {
      type?: string;
      item_id?: string;
      transcript?: string;
      text?: string;
      delta?: string;
      error?: { type?: string; message?: string };
    };
    try {
      msg = JSON.parse(String(data));
    } catch {
      return; // 单条解析失败忽略
    }
    switch (msg.type) {
      case 'input_audio_buffer.speech_started':
        // 嘴会话不听麦克风，误触发的 VAD 不能取消正在播的台词
        if (this.channel !== 'mouth' && !this.muted) {
          this.inputInFlight = true;
          this.inputSpeechActive = true;
          this.currentSpeechId = String(msg.item_id ?? 'current');
          this.pendingInputs.add(this.currentSpeechId);
          this.handleVadStart();
        }
        break;
      case 'input_audio_buffer.speech_stopped':
        // Input must finish before cancelling the separately created automatic response.
        this.inputSpeechActive = false;
        this.currentSpeechId = null;
        if (!this.muted) this.handleVadStop();
        break;
      case 'response.created':
        // 新 response 意味着上一轮字幕已归档；允许这一轮重新发 done。
        this.assistantDone = false;
        // speech_stopped 当下响应往往还没创建，cancel 会变成 "no ongoing response to cancel"。
        // 耳会话等响应真正出现再取消；嘴会话在 barge-in 早于 response.created 时也要补发。
        if (this.channel === 'ear' || this.cancelPending) this.sendJson({ type: 'response.cancel' });
        break;
      case 'conversation.item.input_audio_transcription.delta': {
        if (this.muted) break;
        this.inputInFlight = true;
        const id = String(msg.item_id ?? 'current');
        if (this.completedInputs.has(id)) break;
        if (id !== 'current') {
          this.pendingInputs.delete('current');
          if (this.currentSpeechId === 'current') this.currentSpeechId = id;
        }
        this.pendingInputs.add(id);
        const text = typeof msg.text === 'string' ? msg.text
          : typeof msg.transcript === 'string' ? msg.transcript
          : (this.inputText.get(id) ?? '') + (msg.delta ?? '');
        this.inputText.set(id, text);
        if (text.trim()) this.events.onUserTranscript({text, isFinal:false, utteranceId:id});
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        if (this.muted) break;
        const id = typeof msg.item_id === 'string' ? msg.item_id : undefined;
        if (id && this.completedInputs.has(id)) break;
        if (id) {
          this.completedInputs.add(id);
          if (this.completedInputs.size > 256) this.completedInputs.delete(this.completedInputs.values().next().value!);
        }
        const streamedText = this.inputText.get(id ?? 'current') ?? this.inputText.get('current') ?? '';
        const completedText = typeof msg.transcript === 'string' ? msg.transcript : '';
        // Some realtime finals are spuriously much shorter than the streamed deltas
        // for long speech (e.g. final="嗯" after a full introduction). Preserve the
        // richer hypothesis instead of replacing recognized content with a tail word.
        const text = streamedText.trim().length > completedText.trim().length
          ? streamedText : completedText;
        this.pendingInputs.delete(id ?? 'current');
        this.pendingInputs.delete('current');
        if (this.currentSpeechId === (id ?? 'current') || this.currentSpeechId === 'current') {
          this.inputSpeechActive = false;
          this.currentSpeechId = null;
        }
        this.inputInFlight = this.inputSpeechActive || this.pendingInputs.size > 0;
        this.inputText.delete(id ?? 'current');
        if (id) this.inputText.delete('current');
        if (text.trim()) this.transientErrorRetries = 0;
        this.events.onUserTranscript({ text, isFinal:true, utteranceId:id, speechActive:this.inputSpeechActive });
        if (!this.inputInFlight) this.finishResolve?.(Boolean(text.trim()));
        break;
      }
      case 'response.audio.delta':
        // 耳会话的模型音频一律丢弃；已取消的回复迟到音频也不得入队（否则 barge-in 后 AI 继续说话）
        if (this.channel === 'ear' || this.cancelPending) break;
        if (msg.delta) {
          this.playback.enqueue(msg.delta);
          this.events.onPlaybackChange?.(true);
        }
        break;
      case 'response.audio_transcript.delta':
      case 'response.text.delta':
        if (this.cancelPending || this.channel === 'ear') break;
        if (msg.delta) this.events.onAssistantTextDelta?.(msg.delta);
        break;
      case 'response.audio_transcript.done':
        if (this.cancelPending || this.channel === 'ear') break;
        // 官方字段是 transcript；兼容旧实现/个别模型的 text 字段。
        if (typeof (msg.transcript ?? msg.text) === 'string') this.emitAssistantDone(msg.transcript ?? msg.text ?? '');
        break;
      case 'response.text.done':
        if (this.cancelPending || this.channel === 'ear') break;
        if (typeof (msg.text ?? msg.transcript) === 'string') this.emitAssistantDone(msg.text ?? msg.transcript ?? '');
        break;
      case 'response.done':
        // 一次台词播报结束（音频排空由 playback.onended 兜底，这里同步收敛播放态）
        this.cancelPending = false;
        if (!this.playback.playing) this.events.onPlaybackChange?.(false);
        break;
      case 'session.created':
        console.info('[voice-metrics] realtime_session_created_ms', {ms:Date.now()-this.connectStartedAt,channel:this.channel});
        break;
      case 'session.updated':
        if (this.configurationTimer) clearTimeout(this.configurationTimer);
        this.configurationTimer = null;
        this.everOpened = true;
        this.reconnectAttempt = 0;
        this.initialAttempt = 0;
        this.upstreamConfigured = true;
        if (this.sessionAgeTimer) clearTimeout(this.sessionAgeTimer);
        if (this.opts.maxSessionAgeMs > 0) {
          this.sessionAgeTimer = setTimeout(() => this.rotateServerlessSession(), this.opts.maxSessionAgeMs);
        }
        // A configured connection is usable even during reading/AI introduction.
        // Waiting for a muted microphone to start would leave the UI reconnecting forever.
        if (this.channel !== 'mouth') {
          if (this.muted) this.events.onReady?.();
          else void this.startMic();
        }
        break;
      case 'error': {
        const code = msg.error?.type ?? 'REALTIME_ERROR';
        // 空闲时 response.cancel 的真实文案是 "no ongoing response to cancel"，吞掉。
        // 音色被拒是 request_params_invalid / code 400，必须上抛，嘴会话才能降级。
        if (code === 'invalid_request_error' && /cancel/i.test(msg.error?.message ?? '')) return;
        if (code === 'server_error' && this.transientErrorRetries < 2) {
          this.transientErrorRetries += 1;
          console.warn('[voice-metrics] realtime_transient_reconnect', {attempt:this.transientErrorRetries});
          this._state = 'connecting';
          this.stopMic();
          this.clearVadConfirm();
          this.closeForRecovery('provider server_error');
          return;
        }
        this.events.onError({ code, message: msg.error?.message ?? '上游错误' });
        break;
      }
      default:
        // response.* / session.* / conversation.item.* / input_audio_buffer.committed|cleared 全部忽略
        break;
    }
  }

  private async reconnectWithCredential(previous: WsLike): Promise<void> {
    let url = this.currentUrl;
    if (this.reconnectAttempt > 1 && this.opts.fallbackUrl) {
      const endpoint = (raw: string) => {
        const parsed = new URL(raw,'https://realtime.invalid');
        return parsed.origin + parsed.pathname;
      };
      url = endpoint(url) === endpoint(this.opts.fallbackUrl) ? this.opts.url : this.opts.fallbackUrl;
    }
    try { url = await this.opts.refreshUrl?.(url) ?? url; }
    catch { /* Bounded reconnect still handles a temporarily unavailable token endpoint. */ }
    if (this.ws === previous && !this.disposed && !this.intentionalClose) this.connect(url);
  }

  private rotateServerlessSession(): void {
    if (this.disposed || this.intentionalClose || !this.ws || !this.upstreamConfigured) return;
    // Preserve a pending utterance until its final transcript arrives. If the
    // function is near its hard cap, the caller's normal reconnect recovery will
    // still re-establish capture after the finalization window.
    if (this.inputInFlight || this.inputSpeechActive || this.pendingInputs.size > 0) {
      this.sessionAgeTimer = setTimeout(() => this.rotateServerlessSession(), 3000);
      return;
    }
    const previous = this.ws;
    this.rotationRequested = true;
    this.stopMic();
    this.upstreamConfigured = false;
    this._state = 'connecting';
    this.events.onReconnecting?.();
    try { previous.close(); } catch { /* onclose starts a credential refresh */ }
    // Some WS implementations can delay close callbacks; keep a bounded fallback.
    this.reconnectTimer = setTimeout(() => {
      if (this.rotationRequested && this.ws === previous && !this.disposed) {
        this.rotationRequested = false;
        void this.reconnectWithCredential(previous);
      }
    }, 500);
  }

  /** 字幕完结只上报一次：StepFun 可能同时发 transcript.done 与 text.done。 */
  private emitAssistantDone(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.assistantDone || this.cancelPending) return;
    this.assistantDone = true;
    this.events.onAssistantTextDone?.(trimmed);
  }

  /** VAD 起点：冷却过滤 → 400ms 确认窗（窗内 speech_stopped 则视为咳嗽/键盘误触，不上报） */
  private handleVadStart(): void {
    const now = this.opts.now();
    if (now - this.lastBargeAt < this.opts.cooldownMs) return;
    if (this.vadConfirmTimer) return; // 已在确认窗内
    // 掐掉模型对用户语音的自动回复（AI 台词经显式 response.create 触发）。
    // 耳会话不能在 speech_started 立刻 cancel：实测（2026-12）会把整个输入轮
    // 停在 transcription.delta，speech_stopped/committed/completed 都不再到达。
    // 耳会话的回复由 response.created 时补发 cancel 处理。
    if (this.channel !== 'ear') this.sendJson({ type: 'response.cancel' });
    this.localBargeHandler?.();
    if (this.playback.playing) {
      this.playback.stop();
      this.events.onPlaybackChange?.(false);
    }
    this.vadConfirmTimer = setTimeout(() => {
      this.vadConfirmTimer = null;
      this.lastBargeAt = this.opts.now();
      this.events.onVadStart();
    }, this.opts.confirmWindowMs);
  }

  private handleVadStop(): void {
    if (this.vadConfirmTimer) {
      // 确认窗内停止 = 假开口，丢弃（不上报 onVadStart/onVadStop）
      this.clearVadConfirm();
      return;
    }
    this.events.onVadStop();
  }

  private clearVadConfirm(): void {
    if (this.vadConfirmTimer) {
      clearTimeout(this.vadConfirmTimer);
      this.vadConfirmTimer = null;
    }
  }

  private async startMic(): Promise<void> {
    if (!this.upstreamConfigured || this.muted || this.mic || this.inputFinishing || this.disposed || this.micStarting || this._state !== 'open') return;
    this.micStarting = true;
    const generation = this.micGeneration;
    this.micReadyTimer = setTimeout(() => {
      if (generation !== this.micGeneration || !this.micStarting) return;
      this.stopMic();
      this._state = 'error';
      this.events.onError({code:'REALTIME_MIC_TIMEOUT',message:'麦克风启动超时，请重新点击发言并检查权限。'});
      this.events.onClose();
    }, this.opts.micTimeoutMs ?? 8000);
    try {
      const micFactory = this.opts.micFactory ?? ((onFrame) => defaultMicFactory(onFrame, this.opts.inputSampleRate));
      const handle = await micFactory((pcm16Base64, pcm16) => {
        if (generation !== this.micGeneration || this.muted || this.inputFinishing || !this.upstreamConfigured || this._state !== 'open') return;
        // 全双工回声抑制：AI 正在出声时，麦克风收到的基本是自己的声音。
        // 残余回声一旦上行，server_vad 会判成用户开口 → response.cancel → AI 打断自己。
        // 判决为回声就整帧丢弃（服务端看到的是静音），真抢话（双讲）照旧放行。
        const playing = this.opts.echoReference ? this.opts.echoReference() : this.playback.playing;
        const verdict = this.echo.process(pcm16 ?? base64ToInt16Array(pcm16Base64), playing);
        if (verdict === 'echo') return;
        if ((this.ws?.bufferedAmount ?? 0) > MAX_AUDIO_BACKLOG_BYTES) return;
        this.sendJson({ type: 'input_audio_buffer.append', audio: pcm16Base64 });
      });
      this.micEchoCancellation = handle.echoCancellation ?? null;
      // await 期间可能已 dispose()/stop()/重连出第二条管线：
      // 先完成者保留；后来者必须停掉，否则两条 onFrame 同时上行、旧 handle 泄漏。
      if (generation !== this.micGeneration || this.muted || this.mic || this.disposed || this.intentionalClose || this._state !== 'open') {
        try {
          handle.stop();
        } catch {
          // 忽略
        }
        return;
      }
      this.mic = handle;
      this.events.onReady?.();
    } catch (err) {
      if (generation !== this.micGeneration || this.disposed || this.intentionalClose) return;
      this._state = 'error';
      this.events.onError({
        code: 'REALTIME_MIC_FAILED',
        message: `麦克风不可用: ${err instanceof Error ? err.message : String(err)}`,
      });
      this.events.onClose();
    } finally {
      if (generation === this.micGeneration) {
        if (this.micReadyTimer) clearTimeout(this.micReadyTimer);
        this.micReadyTimer = null;
        this.micStarting = false;
      }
    }
  }

  private stopMic(): void {
    if (this.micReadyTimer) clearTimeout(this.micReadyTimer);
    this.micReadyTimer = null;
    this.micGeneration += 1;
    this.micStarting = false;
    if (this.mic) {
      try {
        this.mic.stop();
      } catch {
        // 忽略
      }
      this.mic = null;
    }
  }

  private sendJson(obj: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === 1) {
      try {
        const payload = this.opts.protocol === 'asr-stream' && !obj.event_id
          ? { event_id: this.nextEventId(), ...obj }
          : obj;
        this.ws.send(JSON.stringify(payload));
      } catch {
        // 发送失败由 onclose 兜底
      }
    }
  }
}

function configuredWsUrl(raw: string | undefined, token: string, protocol: RealtimeProtocol): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== (protocol === 'asr-stream' ? '/api/asr-stream' : '/api/realtime') ||
      (typeof window !== 'undefined' && window.location.protocol === 'https:' && url.protocol !== 'wss:')) return null;
    url.hash = '';
    url.search = '';
    url.searchParams.set('token', token);
    return url.href;
  } catch { return null; }
}

function defaultWsUrl(token: string, port: number | undefined, protocol: RealtimeProtocol): string {
  const path = protocol === 'asr-stream' ? '/api/asr-stream' : '/api/realtime';
  if (typeof window === 'undefined') return `${path}?token=${encodeURIComponent(token)}`; // 测试/SSR（wsFactory 会覆盖）
  const url = new URL(path, window.location.href);
  url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (port) url.port = String(port);
  url.searchParams.set('token', token);
  return url.toString();
}

/**
 * 默认麦克风管线：getUserMedia(AEC/NS/AGC 必须开) → AudioContext → 降采样 24kHz Int16 → base64
 * AudioWorklet 优先、ScriptProcessor 兜底（iOS Safari 兼容）
 */
async function defaultMicFactory(
  onFrame: (pcm16Base64: string, pcm16?: Int16Array) => void,
  sampleRate = REALTIME_INPUT_SAMPLE_RATE,
): Promise<MicHandle> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      // 全双工的前提：AEC 必须开。noiseSuppression / autoGainControl 一起开，
      // 否则 AI 外放声音会被麦克风收回去，把 server_vad 骗成"用户开口"。
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });
  // 约束只是"请求"：iOS Safari / 部分 WebView 会忽略 echoCancellation。
  // 读回真实生效值，交给上层决定是否收紧应用层回声抑制。
  const appliedAec = stream.getAudioTracks()[0]?.getSettings?.().echoCancellation;
  if (appliedAec !== true) {
    console.warn('[realtime] 浏览器未启用 echoCancellation，改用应用层回声抑制兜底');
  }
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const emit = (input: Float32Array) => {
    const pcm16 = downsampleToPcm16(input, ctx.sampleRate, sampleRate);
    onFrame(int16ArrayToBase64(pcm16), pcm16);
  };

  // AudioWorklet 优先（采集/聚合在音频线程，不与 250ms tick + 视觉帧泵抢主线程）；
  // iOS Safari / 旧环境回退 ScriptProcessor
  let worklet: AudioWorkletNode | null = null;
  try {
    const blob = new Blob([MIC_WORKLET_SOURCE], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    worklet = new AudioWorkletNode(ctx, 'mic-tap');
    worklet.port.onmessage = (e: MessageEvent<Float32Array>) => emit(e.data);
    source.connect(worklet);
    // Keep the worklet in a rendered graph. Its output is silence, not the microphone.
    const silent = ctx.createGain();
    silent.gain.value = 0;
    worklet.connect(silent);
    silent.connect(ctx.destination);
  } catch {
    worklet = null;
  }

  let processor: ScriptProcessorNode | null = null;
  if (!worklet) {
    processor = ctx.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (e) => emit(e.inputBuffer.getChannelData(0));
    source.connect(processor);
    processor.connect(ctx.destination); // ScriptProcessor 必须入图才回调（AEC 抑制回采）
  }

  return {
    echoCancellation: appliedAec === true,
    stop() {
      try {
        if (worklet) {
          worklet.port.onmessage = null;
          worklet.disconnect();
        }
        if (processor) {
          processor.onaudioprocess = null;
          processor.disconnect();
        }
        source.disconnect();
      } catch {
        // 忽略
      }
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => undefined);
    },
  };
}

/** AudioWorklet 源码（Blob 注入；2048 样本聚合一帧再 postMessage，降消息频率） */
const MIC_WORKLET_SOURCE = `
class MicTapProcessor extends AudioWorkletProcessor {
  constructor() { super(); this._buf = new Float32Array(2048); this._n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let i = 0;
    while (i < ch.length) {
      const take = Math.min(ch.length - i, this._buf.length - this._n);
      this._buf.set(ch.subarray(i, i + take), this._n);
      this._n += take; i += take;
      if (this._n === this._buf.length) { this.port.postMessage(this._buf.slice(0)); this._n = 0; }
    }
    return true;
  }
}
registerProcessor('mic-tap', MicTapProcessor);
`;
