import { SpokenPrefix } from './spokenPrefix.ts';
/**
 * 语音服务（PRD 4.1.5 / 4.1.6 / 附录 G）
 * - 输入：StepFun ASR（SSE 主路径）→ Web Speech API（兜底）→ 纯文字（降级）
 * - 输出：服务端 StepFun 语音（HTTP PCM 流式）→ 浏览器 speechSynthesis → 纯文字
 * - barge-in v1：用户开始说话/输入即停止当前 AI 播报（TC-04：300ms 内停止）
 * - StepFun / Qwen 密钥只保存在服务端，前端不持 key（C9）
 *
 * 任何语音服务环节失败均自动降级，不阻断群面进行。
 */

export type InputMode = 'stepfun-asr' | 'minimax-asr' | 'webspeech' | 'text';
export type OutputMode = 'qwen-tts' | 'webspeech-tts' | 'text-only';
export interface VoiceCapabilities {
  inputMode: InputMode;
  outputMode: OutputMode;
  hasWebSpeech: boolean;
  hasSpeechSynthesis: boolean;
  hasMediaDevices: boolean;
  isIOS: boolean;
  asrProvider?: 'minimax' | 'stepfun' | 'whisper';
  realtimeAvailable?: boolean;
  note?: string;
}

export interface SpeakOptions {
  voiceId: string;
  onProgress?: (spoken: string) => void;
  rate?: number;
  emotion?: string;
  /** LLM 输出的语气指令（F.1 stepfun_tts_instruction） */
  instruction?: string | null;
}

import { LGD_SCRIPTS } from '../engine/phaseScripts.ts';
import { arrayBufferToBase64 } from './binary.ts';
import { readSseStream } from './sse.ts';



export function audioCacheKey(text: string, opts: SpeakOptions): string {
  return JSON.stringify([text, opts.voiceId, opts.rate ?? 1, opts.instruction ?? null]);
}

function requestAudio(text: string, opts: SpeakOptions, signal?: AbortSignal) {
  return fetch('/api/tts', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice_id: opts.voiceId, rate: opts.rate ?? 1,
      ...(opts.instruction ? { instruction: opts.instruction } : {}) }),
  });
}

// Only public scripts survive room changes. Candidate recordings stay in one session.
const openingAudio = new Map<string, Promise<ArrayBuffer | null>>();
export function preloadOpening() {
  for (const key of ['open->opening', 'opening->intro']) {
    const text = LGD_SCRIPTS[key];
    const opts = {voiceId: 'elegantgentle-female', rate: 1, instruction: '沉稳清晰，主持人语气'};
    const cacheKey = audioCacheKey(text, opts);
    if (openingAudio.has(cacheKey)) continue;
    const clip = requestAudio(text, opts, AbortSignal.timeout(30000))
      .then(r => r.ok ? r.arrayBuffer() : null).catch(() => null);
    openingAudio.set(cacheKey, clip);
    void clip.then(data => { if (!data) openingAudio.delete(cacheKey); });
  }
}

// Retry failed compressed recordings as mono PCM16 WAV. Keep clips in memory only.
export function monoWav(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((v, i) => view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, v * 32768)), true));
  return buffer;
}

/**
 * MiniMax rejects browser MediaRecorder WebM/Ogg files whose container has no
 * usable duration metadata (`duration is N/A`). Decode every recording in the
 * browser and normalize it to a complete 16 kHz mono PCM16 WAV before upload.
 */
export async function normalizeMiniMaxAudio(
  blob: Blob,
  fallbackFormat: Record<string, unknown>,
): Promise<{ bytes: ArrayBuffer; format: Record<string, unknown> }> {
  const source = await blob.arrayBuffer();
  if (typeof OfflineAudioContext === 'undefined') {
    return { bytes: source, format: fallbackFormat };
  }
  try {
    const decoder = new OfflineAudioContext(1, 1, 16000);
    const decoded = await decoder.decodeAudioData(source.slice(0));
    if (!(decoded.duration > 0) || decoded.duration > 500) {
      throw new Error(`录音时长无效: ${decoded.duration}`);
    }
    const frames = Math.max(1, Math.ceil(decoded.duration * 16000));
    const renderer = new OfflineAudioContext(1, frames, 16000);
    const input = renderer.createBufferSource();
    input.buffer = decoded;
    input.connect(renderer.destination);
    input.start();
    const rendered = await renderer.startRendering();
    return { bytes: monoWav(rendered.getChannelData(0)), format: { type: 'wav' } };
  } catch (error) {
    const type = String(fallbackFormat.type ?? '').toLowerCase();
    if (type === 'webm' || type === 'ogg') {
      throw new Error(`浏览器无法将 ${type} 录音转换为 WAV: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { bytes: source, format: fallbackFormat };
  }
}

function detectWebSpeech(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

function detectMediaDevices(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
}

function detectIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (ua.includes('Macintosh') && 'ontouchend' in document);
}

function detectSpeechSynthesis(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof window.speechSynthesis !== 'undefined';
}

function isSecureContextForMedia(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.isSecureContext) return true;
  const host = window.location?.hostname ?? '';
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function detectCapabilities(): VoiceCapabilities {
  const hasWebSpeech = detectWebSpeech();
  const hasSpeechSynthesis = detectSpeechSynthesis();
  const hasMediaDevices = detectMediaDevices();
  const isIOS = detectIOS();
  const secure = isSecureContextForMedia();
  let note: string | undefined;
  if (isIOS) {
    note = 'iOS Safari 对 Web Speech API 支持受限，已按降级策略处理';
  } else if (!hasMediaDevices && !hasWebSpeech) {
    note = secure
      ? '当前浏览器不支持语音识别（Web Speech API），语音输入不可用；可换 Chrome/Edge'
      : '当前页面为非安全上下文（非 localhost/HTTPS），麦克风与语音识别被浏览器禁用；请改用 localhost 或 HTTPS 访问';
  }
  return {
    // iOS Safari 不支持 Web Speech → 纯文字（PRD 2.3：语音输入降级提示）
    inputMode: hasMediaDevices ? 'stepfun-asr' : hasWebSpeech ? 'webspeech' : 'text',
    // 输出三级：StepFun TTS → 浏览器 speechSynthesis（无 key 兜底）→ 纯文字
    outputMode: hasMediaDevices ? 'qwen-tts' : hasSpeechSynthesis ? 'webspeech-tts' : 'text-only',
    hasWebSpeech,
    hasSpeechSynthesis,
    hasMediaDevices,
    isIOS,
    note,
  };
}
export class VoiceService {
  private caps: VoiceCapabilities;
  private inputMode: InputMode;
  private outputMode: OutputMode;
  /** init 探测的幂等句柄：speak 在探测进行中时先等它结束，避免用未验证的默认输出模式 */
  private initPromise: Promise<VoiceCapabilities> | null = null;

  // Web Speech 兜底
  private recognition: any = null;
  private listening = false;
  /** ASR 代数：cancelAsr / realtime 接管后，在途 getUserMedia 不得再启动录音 */
  private asrGeneration = 0;

  // StepFun / MiniMax ASR 录音
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: Blob[] = [];
  private asrFormat: Record<string, unknown> = {};
  private mediaStream: MediaStream | null = null;
  private asrAudioContext: AudioContext | null = null;
  private asrAnalyser: AnalyserNode | null = null;
  private asrVadTimer: ReturnType<typeof setInterval> | null = null;
  private asrSegmentQueue: Blob[] = [];
  private asrSegmentBusy = false;
  private asrSegmentFinals: string[] = [];
  private asrPartialText = '';
  private asrSilenceMs = 0;
  private asrVoiceMs = 0;
  private asrMimeType = 'audio/webm';
  private asrSegmentStopping = false;
  private asrSegmentStopPromise: Promise<void> | null = null;
  private asrStopping = false;

  // Qwen TTS 播放（/api/tts 代理 PCM SSE 流）
  private ttsReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private audioCtx: AudioContext | null = null;
  private audioQueue: AudioBufferSourceNode[] = [];
  private nextStartTime = 0;
  // Web Speech TTS 兜底
  private utterance: SpeechSynthesisUtterance | null = null;
  private speaking = false;
  private playbackRequestId = 0;
  /** WebSpeech 兜底链代数：stopPlayback/cancel 后旧链的 onend 不得再续播下一句 */
  private speechChain = 0;
  private speakingListeners = new Set<(speaking: boolean) => void>();

  // 当前 ASR 回调
  private asrOnPartial: ((text: string) => void) | null = null;
  private asrOnFinal: ((text: string) => void) | null = null;
  private asrOnSegment: ((text: string) => void) | null = null;
  private asrOnVadStart: (() => void) | null = null;
  private asrOnVadStop: (() => void) | null = null;
  private asrVadActive = false;
  private asrPaused = false;

  constructor(overrides?: Partial<Pick<VoiceCapabilities, 'inputMode' | 'outputMode'>>) {
    this.caps = detectCapabilities();
    // 测试/特殊场景可强制指定模式（如无浏览器环境下验证 TTS 协议）
    if (overrides?.inputMode) this.caps.inputMode = overrides.inputMode;
    if (overrides?.outputMode) this.caps.outputMode = overrides.outputMode;
    this.inputMode = this.caps.inputMode;
    this.outputMode = this.caps.outputMode;
  }

  getCapabilities(): VoiceCapabilities {
    return this.caps;
  }

  /** 初始化（幂等）：探测 ASR / 语音输出服务端配置，不可用则降级 */
  init(): Promise<VoiceCapabilities> {
    if (!this.initPromise) this.initPromise = this.probeCapabilities();
    return this.initPromise;
  }

  private async probeCapabilities(): Promise<VoiceCapabilities> {
    await Promise.all([this.probeInput(), this.probeOutput()]);
    return this.caps;
  }

  private async probeInput() {
    if (this.inputMode === 'stepfun-asr') {
      try {
        const res = await fetch('/api/asr-token', { method: 'POST', signal: AbortSignal.timeout(8000) });
        if (!res.ok) {
          this.setInputMode(this.caps.hasWebSpeech ? 'webspeech' : 'text');
        } else {
          const config = await res.json() as {provider?:'minimax'|'stepfun'|'whisper';realtime?:boolean;segmented?:boolean};
          this.caps = {...this.caps,asrProvider:config.provider??'stepfun',realtimeAvailable:config.realtime!==false};
          if (config.provider === 'minimax') this.setInputMode('minimax-asr');
        }
      } catch {
        this.setInputMode(this.caps.hasWebSpeech ? 'webspeech' : 'text');
      }
    }
  }

  private async probeOutput() {
    if (this.outputMode === 'qwen-tts') {
      try {
        const res = await fetch('/api/tts-token', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!res.ok) {
          this.setOutputMode(this.caps.hasSpeechSynthesis ? 'webspeech-tts' : 'text-only');
        }
      } catch {
        this.setOutputMode(this.caps.hasSpeechSynthesis ? 'webspeech-tts' : 'text-only');
      }
    }
    this.caps = { ...this.caps, inputMode: this.inputMode, outputMode: this.outputMode };
    this.caps = {...this.caps,inputMode:this.inputMode,outputMode:this.outputMode};
    return this.caps;
  }

  private setInputMode(mode: InputMode) {
    if (this.inputMode !== mode) console.info('[voice-metrics] asr_path_fallback', { from: this.inputMode, to: mode });
    this.inputMode = mode;
    this.caps = { ...this.caps, inputMode: mode };
  }

  private setOutputMode(mode: OutputMode) {
    if (this.outputMode !== mode) console.info('[voice-metrics] tts_path_fallback', { from: this.outputMode, to: mode });
    this.outputMode = mode;
    this.caps = { ...this.caps, outputMode: mode };
  }

  onSpeakingChange(cb: (speaking: boolean) => void): () => void {
    this.speakingListeners.add(cb);
    return () => this.speakingListeners.delete(cb);
  }

  private setSpeaking(v: boolean) {
    if (this.speaking === v) return;
    this.speaking = v;
    this.speakingListeners.forEach((cb) => cb(v));
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  // ==================== 语音输入 ====================

  /** 开始 ASR；MiniMax 使用 VAD 短段 + SSE delta，StepFun 兼容旧路径。 */
  async startAsr(
    onPartial: (text: string) => void,
    onFinal: (text: string) => void,
    onSegment?: (text: string) => void,
    onVadStart?: () => void,
    onVadStop?: () => void,
  ): Promise<void> {
    // 同一时刻只允许一条录音/识别链；realtime 接管时由 cancelAsr 作废
    this.cancelAsr();
    const generation = this.asrGeneration;
    this.asrOnPartial = onPartial;
    this.asrOnFinal = onFinal;
    this.asrOnSegment = onSegment ?? null;
    this.asrOnVadStart = onVadStart ?? null;
    this.asrOnVadStop = onVadStop ?? null;

    if (this.inputMode === 'webspeech') {
      this.startWebSpeech(onPartial, onFinal);
      return;
    }
    if (this.inputMode === 'text') {
      return; // 纯文字模式：无 ASR
    }
    if (this.inputMode === 'minimax-asr') {
      await this.startMiniMaxRecording(generation, onPartial, onFinal);
      return;
    }
    // StepFun ASR：先录音，停止时一次性提交
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== this.asrGeneration) {
        // await 期间 realtime 已接管/用户取消：迟到流必须立刻回收
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.mediaStream = stream;
      this.audioChunks = [];
      // 优先使用浏览器原生 WebM/Opus，Safari 可用 MP4。
      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
      let mime = '';
      if (typeof MediaRecorder.isTypeSupported === 'function') {
        mime = candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
      }
      this.mediaRecorder = mime ? new MediaRecorder(this.mediaStream, { mimeType: mime }) : new MediaRecorder(this.mediaStream);
      const chosen = this.mediaRecorder.mimeType || mime;
      this.asrFormat = chosen.includes('ogg') ? { type: 'ogg' } : {};
      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) this.audioChunks.push(e.data);
      };
      this.mediaRecorder.start(250);
      this.listening = true;
    } catch {
      if (generation !== this.asrGeneration) return;
      this.mediaStream?.getTracks().forEach(t => t.stop());
      this.mediaStream = null;
      // 无麦克风权限 → 降级
      const degradedMode: InputMode = this.caps.hasWebSpeech ? 'webspeech' : 'text';
      this.setInputMode(degradedMode);
      if (degradedMode === 'webspeech') this.startWebSpeech(onPartial, onFinal);
    }
  }

  private async startMiniMaxRecording(
    generation: number,
    onPartial: (text: string) => void,
    onFinal: (text: string) => void,
  ): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== this.asrGeneration) { stream.getTracks().forEach(track => track.stop()); return; }
      this.mediaStream = stream;
      this.audioChunks = [];
      this.asrSegmentQueue = [];
      this.asrSegmentFinals = [];
      this.asrPartialText = '';
      this.asrSilenceMs = 0;
      this.asrVoiceMs = 0;
      this.asrVadActive = false;
      this.asrPaused = false;
      const candidates = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'];
      const mime = typeof MediaRecorder.isTypeSupported === 'function'
        ? candidates.find(type => MediaRecorder.isTypeSupported(type)) ?? '' : '';
      this.asrMimeType = mime || 'audio/webm';
      const chosen = mime;
      this.asrFormat = chosen.includes('mp4') ? { type: 'm4a' } : chosen.includes('ogg') ? { type: 'ogg' } : { type: 'webm' };
      this.asrStopping = false;
      this.audioChunks = [];
      this.listening = true;
      this.startMiniMaxRecorder(stream, generation);
      this.asrAudioContext = new AudioContext();
      if (this.asrAudioContext.state === 'suspended') await this.asrAudioContext.resume();
      const source = this.asrAudioContext.createMediaStreamSource(stream);
      this.asrAnalyser = this.asrAudioContext.createAnalyser();
      this.asrAnalyser.fftSize = 512;
      source.connect(this.asrAnalyser);
      const samples = new Uint8Array(this.asrAnalyser.fftSize);
      this.asrVadTimer = setInterval(() => {
        if (generation !== this.asrGeneration || this.asrStopping || !this.listening || !this.asrAnalyser || this.asrPaused) return;
        this.asrAnalyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) { const value = (samples[i] - 128) / 128; sum += value * value; }
        const rms = Math.sqrt(sum / samples.length);
        if (rms > 0.018) {
          if (!this.asrVadActive) { this.asrVadActive = true; this.asrOnVadStart?.(); }
          this.asrVoiceMs += 200; this.asrSilenceMs = 0;
        }
        else if (this.asrVoiceMs > 0) this.asrSilenceMs += 200;
        const segmentMs = this.asrVoiceMs + this.asrSilenceMs;
        if (this.asrSilenceMs >= 800 && segmentMs >= 500) {
          if (this.asrVoiceMs >= 300) this.asrOnVadStop?.();
          this.asrVadActive = false;
          if (this.mediaRecorder?.state === 'recording') this.cutMiniMaxSegment();
        } else if (segmentMs >= 12_000) {
          if (this.mediaRecorder?.state === 'recording') this.cutMiniMaxSegment();
        }
      }, 200);
    } catch {
      if (generation !== this.asrGeneration) return;
      this.mediaStream?.getTracks().forEach(track => track.stop());
      this.mediaStream = null;
      const fallback: InputMode = this.caps.hasWebSpeech ? 'webspeech' : 'text';
      this.setInputMode(fallback);
      if (fallback === 'webspeech') this.startWebSpeech(onPartial, onFinal);
    }
  }

  private cutMiniMaxSegment(): void {
    if (!this.mediaRecorder || this.mediaRecorder.state !== 'recording' || this.asrVoiceMs < 300 || this.asrSegmentStopping) {
      this.asrVoiceMs = 0; this.asrSilenceMs = 0; return;
    }
    this.asrVoiceMs = 0;
    this.asrSilenceMs = 0;
    this.stopMiniMaxSegmentAndContinue();
  }

  private startMiniMaxRecorder(stream: MediaStream, generation: number): void {
    if (generation !== this.asrGeneration || this.asrStopping || !this.listening) return;
    const recorder = this.asrMimeType ? new MediaRecorder(stream, { mimeType: this.asrMimeType }) : new MediaRecorder(stream);
    this.mediaRecorder = recorder;
    this.audioChunks = [];
    recorder.ondataavailable = event => { if (event.data.size > 0) this.audioChunks.push(event.data); };
    recorder.start(200);
  }

  private stopMiniMaxSegmentAndContinue(): void {
    const recorder = this.mediaRecorder;
    if (!recorder || recorder.state !== 'recording' || this.asrSegmentStopping) return;
    this.asrSegmentStopping = true;
    const stopped = new Promise<void>(resolve => {
      recorder.onstop = () => {
        this.mediaRecorder = null;
        const chunks = this.audioChunks.splice(0, this.audioChunks.length);
        const blob = new Blob(chunks, { type: recorder.mimeType || this.asrMimeType });
        if (blob.size > 500) this.enqueueMiniMaxSegment(blob);
        this.asrSegmentStopping = false;
        if (!this.asrStopping && this.listening && this.mediaStream) {
          this.startMiniMaxRecorder(this.mediaStream, this.asrGeneration);
        }
        resolve();
      };
      try { recorder.stop(); } catch { this.asrSegmentStopping = false; this.mediaRecorder = null; resolve(); }
    });
    this.asrSegmentStopPromise = stopped;
    void stopped.finally(() => { if (this.asrSegmentStopPromise === stopped) this.asrSegmentStopPromise = null; });
  }

  private enqueueMiniMaxSegment(blob: Blob): void {
    if (blob.size < 500) return;
    this.asrSegmentQueue.push(blob);
    if (!this.asrSegmentBusy) void this.drainMiniMaxSegments();
  }

  private async drainMiniMaxSegments(): Promise<void> {
    this.asrSegmentBusy = true;
    try {
      while (this.asrSegmentQueue.length) {
        const segment = this.asrSegmentQueue.shift()!;
        let text = '';
        try {
          text = await this.submitMiniMaxSegment(segment);
        } catch (error) { console.error('MiniMax ASR segment failed:', error); }
        const trimmed = text.trim();
        if (this.asrOnSegment) {
          // Always release the controller's floor, including empty/failed segments.
          this.asrOnSegment(trimmed);
          this.asrSegmentFinals = [];
          this.asrPartialText = '';
        } else if (trimmed) {
          this.asrSegmentFinals.push(trimmed);
          this.asrPartialText = this.asrSegmentFinals.join(' ');
          this.asrOnPartial?.(this.asrPartialText);
        }
      }
    } finally { this.asrSegmentBusy = false; }
  }

  private async submitMiniMaxSegment(blob: Blob): Promise<string> {
    const normalized = await normalizeMiniMaxAudio(blob, this.asrFormat);
    const body = JSON.stringify({ audio: arrayBufferToBase64(normalized.bytes), format: normalized.format, language: 'zh' });
    const response = await fetch('/api/asr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(45_000) });
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      throw new Error(`MiniMax ASR HTTP ${response.status}${detail ? ` ${detail.slice(0, 300)}` : ''}`);
    }
    let delta = '';
    await readSseStream(response.body, (event, data) => {
      if (event === 'delta' && typeof data.delta === 'string') {
        delta += data.delta;
        const current = [...this.asrSegmentFinals, delta].filter(Boolean).join(' ');
        this.asrOnPartial?.(current);
      } else if (event === 'error') throw new Error(String(data.message ?? 'MiniMax ASR error'));
    });
    return delta;
  }

  private async stopMiniMaxRecording(onFinal: (text: string) => void): Promise<string> {
    this.asrStopping = true;
    if (this.asrVadTimer) clearInterval(this.asrVadTimer);
    this.asrVadTimer = null;
    this.asrAnalyser = null;
    if (this.asrVadActive) this.asrOnVadStop?.();
    this.asrVadActive = false;
    if (this.asrSegmentStopPromise) await this.asrSegmentStopPromise;
    const recorder = this.mediaRecorder;
    if (recorder) await new Promise<void>(resolve => { recorder.onstop = () => resolve(); if (recorder.state !== 'inactive') recorder.stop(); else resolve(); });
    const tail = new Blob(this.audioChunks, { type: recorder?.mimeType || this.asrMimeType });
    this.audioChunks = [];
    if (tail.size > 500 && this.asrVoiceMs >= 300) this.asrSegmentQueue.push(tail);
    this.mediaRecorder = null;
    this.mediaStream?.getTracks().forEach(track => track.stop());
    this.mediaStream = null;
    if (!this.asrSegmentBusy) void this.drainMiniMaxSegments();
    while (this.asrSegmentBusy || this.asrSegmentQueue.length) await new Promise(resolve => setTimeout(resolve, 50));
    this.listening = false;
    const finalText = this.asrSegmentFinals.join(' ').trim();
    onFinal(finalText);
    this.asrSegmentStopPromise = null;
    this.asrSegmentStopping = false;
    this.asrStopping = false;
    return finalText;
  }

  /**
   * 取消在途 ASR：停止录音/识别、回收 MediaStream，不提交音频。
   * realtime 耳会话建好后必须调用，否则两路同时转写、麦克风常亮。
   */
  cancelAsr(): void {
    this.asrGeneration += 1;
    if (this.asrVadTimer) clearInterval(this.asrVadTimer);
    this.asrVadTimer = null;
    this.asrStopping = true;
    this.asrSegmentQueue = [];
    this.asrOnPartial = null;
    this.asrOnFinal = null;
    this.asrOnSegment = null;
    this.asrOnVadStart = null;
    this.asrOnVadStop = null;
    this.asrVadActive = false;
    this.asrPaused = false;
    this.listening = false;
    const recognition = this.recognition;
    this.recognition = null;
    if (recognition) {
      try {
        recognition.onresult = null;
        recognition.onend = null;
        recognition.abort?.();
        recognition.stop?.();
      } catch {
        // 忽略
      }
    }
    const recorder = this.mediaRecorder;
    this.mediaRecorder = null;
    this.audioChunks = [];
    if (recorder) {
      try {
        recorder.ondataavailable = null;
        // 保留 onstop：stopAsr 可能在 await onstop，取消时必须让它 resolve，
        // 再由 stopAsr 内的代际检查丢弃这份音频。
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // 忽略
      }
    }
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
  }

  /** 停止语音识别；StepFun 路径在此提交音频并返回最终转写 */
  async stopAsr(): Promise<string> {
    const generation = this.asrGeneration;
    this.listening = false;
    if (this.inputMode === 'webspeech' && this.recognition) {
      const rec = this.recognition;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1500);
        rec.onend = () => { clearTimeout(timer); resolve(); };
        rec.stop();
      });
      this.cancelAsr();
      return '';
    }
    if (this.inputMode === 'minimax-asr') {
      this.asrStopping = true;
      if (this.asrVoiceMs >= 300) this.stopMiniMaxSegmentAndContinue();
      return this.stopMiniMaxRecording(this.asrOnFinal ?? (() => undefined));
    }
    if (this.inputMode !== 'stepfun-asr' || !this.mediaRecorder) {
      // 没有可提交录音也必须让在途 getUserMedia 失效：否则用户点“停止”后
      // 权限弹窗才允许，迟到流仍会启动一条 UI 已不认识的录音。
      this.cancelAsr();
      return '';
    }

    const blob = await new Promise<Blob>((resolve) => {
      const recorder = this.mediaRecorder!;
      recorder.onstop = () => resolve(new Blob(this.audioChunks, { type: recorder.mimeType || 'audio/webm' }));
      if (recorder.state !== 'inactive') recorder.stop();
      else resolve(new Blob(this.audioChunks));
    });
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
    this.mediaRecorder = null;
    // stop 等待 onstop 期间被 realtime 接管/取消：不得再把半段音频提交上去
    if (generation !== this.asrGeneration) return '';

    try {
      return await this.submitAsr(blob);
    } catch (err) {
      console.error('录音转写失败:', err);
      return '';
    }
  }

  private async submitAsr(blob: Blob): Promise<string> {
    // /api/asr 服务端代理（C9：前端不持 key）：base64 音频 → SSE 增量/最终转写
    const generation = this.asrGeneration;
    const upload = (bytes: ArrayBuffer, format: Record<string, unknown>) => fetch('/api/asr', {
      signal: AbortSignal.timeout(30000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: arrayBufferToBase64(bytes), format }),
    });
    const bytes = await blob.arrayBuffer();
    if (generation !== this.asrGeneration) return '';
    let res = await upload(bytes, this.asrFormat);
    if (res.status === 502 && generation === this.asrGeneration && typeof OfflineAudioContext !== 'undefined') {
      const offline = new OfflineAudioContext(1, 1, 16000);
      const decoded = await offline.decodeAudioData(bytes);
      if (generation !== this.asrGeneration) return '';
      if (decoded.duration <= 300) res = await upload(monoWav(decoded.getChannelData(0)), { type: 'wav' });
    }
    if (!res.ok || !res.body) throw new Error(`ASR 代理失败: ${res.status}`);

    let finalText = '';
    let acc = '';
    await readSseStream(res.body, (event, data) => {
      if (event === 'delta' && typeof data.delta === 'string') {
        acc += data.delta;
        this.asrOnPartial?.(acc);
      } else if (event === 'done' && typeof data.text === 'string') {
        finalText = data.text;
      } else if (event === 'error') {
        throw new Error(String(data.message ?? 'ASR 上游错误'));
      }
    });
    this.asrOnFinal?.(finalText);
    return finalText;
  }

  private startWebSpeech(onPartial: (text: string) => void, onFinal: (text: string) => void): void {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) return;
    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'zh-CN';
    recognition.onresult = (event: any) => {
      let finalText = '';
      for (let i = event.resultIndex; i < event.results.length; ++i) {
        if (event.results[i].isFinal) finalText += event.results[i][0].transcript;
      }
      if (finalText) onFinal(finalText);
      else {
        const interim = event.results[event.results.length - 1]?.[0]?.transcript;
        if (interim) onPartial(interim);
      }
    };
    recognition.onerror = () => {
      this.listening = false;
    };
    recognition.onend = () => {
      this.listening = false;
    };
    try {
      recognition.start();
      this.listening = true;
      this.recognition = recognition;
    } catch {
      this.listening = false;
    }
  }

  isListening(): boolean {
    return this.listening;
  }

  /** MiniMax 连续监听：AI 播报/禁言阶段暂停收音，恢复后继续使用同一麦克风流。 */
  setAsrPaused(paused: boolean): void {
    if (this.inputMode !== 'minimax-asr') return;
    this.asrPaused = paused;
    if (paused) {
      this.asrVadActive = false;
      this.asrVoiceMs = 0;
      this.asrSilenceMs = 0;
      const recorder = this.mediaRecorder;
      if (recorder && recorder.state === 'recording' && !this.asrSegmentStopping) {
        this.mediaRecorder = null;
        this.audioChunks = [];
        try {
          recorder.ondataavailable = null;
          recorder.onstop = null;
          recorder.stop();
        } catch {
          // 已停止或浏览器拒绝重复 stop：忽略
        }
      }
      return;
    }
    if (this.listening && !this.asrStopping && this.mediaStream && !this.mediaRecorder) {
      this.startMiniMaxRecorder(this.mediaStream, this.asrGeneration);
    }
  }

  // ==================== 语音输出（TTS） ====================

  /** 播放 AI 发言（流式 TTS）；text-only 模式为 no-op（界面已展示文字） */
  async speak(text: string, opts: SpeakOptions): Promise<void> {
    if (!text) return;
    // 若 init 已在探测中，先等它完成再播报：否则首次播报会用未验证的默认输出模式，
    // TTS 探活失败时第一段音频被静默丢弃，表现为「开场语没声、直接跳过」。
    const requestId = ++this.playbackRequestId;
    if (this.initPromise && !openingAudio.has(audioCacheKey(text, opts))) await this.initPromise;
    if (requestId !== this.playbackRequestId) return;
    const chunks = splitForQwenTts(text, 520);
    let completed = "";
    for (const chunk of chunks) {
      if (requestId !== this.playbackRequestId) return;
      if (!chunk.trim()) continue;
      await this.speakChunk(chunk, {...opts, onProgress: prefix => opts.onProgress?.(completed + prefix)});
      if (requestId === this.playbackRequestId) { completed += chunk; opts.onProgress?.(completed); }
      if (requestId !== this.playbackRequestId) return;
      if (this.outputMode === 'text-only') return;
    }
  }

  private reportPlaybackProgress: (() => void) | null = null;
  private progressInterval: ReturnType<typeof setInterval> | null = null;
  private prepared = new Map<string, Promise<Response | null>>();
  private preloadAbort = new AbortController();

  prepareIntro(text: string, opts: SpeakOptions) {
    if (this.outputMode !== 'qwen-tts' || this.prepared.has(audioCacheKey(text, opts))) return;
    const signal = AbortSignal.any([this.preloadAbort.signal, AbortSignal.timeout(35000)]);
    this.prepared.set(audioCacheKey(text, opts), requestAudio(text, opts, signal)
      .then(async r => r.ok ? new Response(await r.arrayBuffer()) : null).catch(() => null));
  }

  private async speakChunk(text: string, opts: SpeakOptions): Promise<void> {
    if (this.outputMode === 'webspeech-tts') {
      return this.speakWebSpeechTts(text, opts);
    }
    if (this.outputMode !== 'qwen-tts') return;

    // barge-in：停止上一段。代数快照必须在 stopPlayback 之后拍：
    // fetch 建流期间用户抢话会再次自增代数，迟到的音频不得再入队播放。
    this.stopPlayback();
    const generation = this.speechChain;
    const requestStartedAt = performance.now();
    let stale = false;
    let firstAudioAt: number | null = null;
    let completeAudio = false;
    const prefix = new SpokenPrefix(text);
    const reportProgress = () => {
      if (firstAudioAt !== null && this.audioCtx) {
        opts.onProgress?.(prefix.sample(this.audioCtx.currentTime, firstAudioAt, completeAudio ? this.nextStartTime : Math.max(this.nextStartTime,firstAudioAt + Array.from(text).length * 0.3)));
      }
    };
    this.reportPlaybackProgress = reportProgress;
    this.progressInterval = setInterval(reportProgress, 50);
    try {
      this.audioCtx = this.audioCtx ?? new AudioContext();
      if (this.audioCtx.state === 'suspended') await this.audioCtx.resume();
      this.nextStartTime = this.audioCtx.currentTime;

      // /api/tts 服务端代理（C9：前端不持 key）：PCM 24kHz s16le base64 SSE 流
      const ready = this.prepared.get(audioCacheKey(text, opts));
      this.prepared.delete(audioCacheKey(text, opts));
      const host = openingAudio.get(audioCacheKey(text, opts));
      const data = host ? await host : null;
      const cached = data ? new Response(data) : ready ? await ready : null;
      if (this.speechChain !== generation) { stale = true; return; }
      const res = cached ?? await requestAudio(text, opts, AbortSignal.timeout(ready ? 10000 : 45000));
      if (!res.ok || !res.body) {
        const details = await res.text().catch(() => '');
        throw new Error(`语音代理失败: ${res.status}${details ? ` ${details.slice(0, 240)}` : ''}`);
      }

      // 抢话/新播报已经顶替本条：丢弃整条流，不点亮说话态、不入队任何音频
      if (this.speechChain !== generation) {
        stale = true;
        try {
          await res.body.cancel();
        } catch {
          // 忽略
        }
        return;
      }

      const reader = res.body.getReader();
      this.ttsReader = reader;
      this.setSpeaking(true);
      let receivedFirstAudio = false;
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {if (this.speechChain !== generation) stale = true;break;}
          if (this.speechChain !== generation) {
            stale = true;
            try {
              await reader.cancel();
            } catch {
              // 忽略
            }
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const event = block.match(/^event: (.+)$/m)?.[1] ?? 'message';
            const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            let data: { audio?: string; message?: string; encoding?: string };
            try {
              data = JSON.parse(dataLine.slice(6));
            } catch {
              continue; // 忽略单条解析失败
            }
            if (event === 'delta' && typeof data.audio === 'string' && data.audio) {
              if (!receivedFirstAudio) {
                receivedFirstAudio = true;
                console.info('[voice-metrics] tts_first_audio_ms', { ms: Math.round(performance.now() - requestStartedAt) });
              }
              if (data.encoding === 'encoded') {
                const bytes = Uint8Array.from(atob(data.audio), (c) => c.charCodeAt(0));
                const audio = await this.audioCtx!.decodeAudioData(bytes.buffer);
                if (this.speechChain !== generation) { stale = true; break; }
                const at = this.enqueueAudioBuffer(audio);
                if (firstAudioAt === null && at !== undefined) firstAudioAt = at;
              } else {
                const at = this.enqueuePcm16(data.audio);
                if (firstAudioAt === null && at !== undefined) firstAudioAt = at;
              }
            } else if (event === 'error') {
              throw new Error(String(data.message ?? 'TTS 上游错误'));
            }
          }
        }
      } finally {
        if (this.ttsReader === reader) this.ttsReader = null;
        reader.releaseLock();
      }
      if (stale) return;
      completeAudio = true;
      reportProgress();
      console.info('[voice-metrics] tts_stream_complete_ms', {
        ms: Math.round(performance.now() - requestStartedAt),
        receivedAudio: receivedFirstAudio,
      });
    } catch (err) {
      if (!stale) {
        console.error('语音输出失败，降级浏览器语音/文字播报:', err);
        this.setOutputMode(this.caps.hasSpeechSynthesis ? 'webspeech-tts' : 'text-only');
        // 首段失败也立即用浏览器播出，不能只让后续台词享受降级。
        if (this.caps.hasSpeechSynthesis && this.speechChain === generation) {
          await this.speakWebSpeechTts(text, opts);
        }
      }
    } finally {
      // 等音频队列播完再置闲（barge-in 会立即清空队列 → 立即返回）；
      // speak() 因此在「播完」而非「流读完」时 resolve，调度器据此串行化发言。
      // 已被顶替的旧链不得等待/改动新链的播放态。
      if (!stale) {
        await this.waitForQueueDrain(generation);
        reportProgress();
        if (this.reportPlaybackProgress === reportProgress) {
          this.reportPlaybackProgress = null;
          if (this.progressInterval) clearInterval(this.progressInterval);
          this.progressInterval = null;
        }
        if (this.speechChain === generation) this.setSpeaking(false);
      }
    }
  }


  /** 等待播放队列排空（100ms 轮询；barge-in / 新播报顶替后立即返回） */
  private waitForQueueDrain(generation: number): Promise<void> {
    return new Promise((resolve) => {
      const poll = () => {
        if (this.speechChain !== generation || this.audioQueue.length === 0) return resolve();
        setTimeout(poll, 100);
      };
      poll();
    });
  }
  /** PCM16 base64 入队播放（假设 24kHz 单声道，附录 G 流式音频） */
  private enqueuePcm16(base64: string): number | undefined {
    if (!this.audioCtx) return;
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const samples = new Int16Array(bytes.buffer);
      const buffer = this.audioCtx.createBuffer(1, samples.length, 24000);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
      return this.enqueueAudioBuffer(buffer);
    } catch (err) {
      console.error('PCM 解码失败:', err);
    }
  }

  private enqueueAudioBuffer(buffer: AudioBuffer): number | undefined {
      if (!this.audioCtx) return;
      const source = this.audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.audioCtx.destination);
      const startAt = Math.max(this.audioCtx.currentTime, this.nextStartTime);
      source.start(startAt);
      this.nextStartTime = startAt + buffer.duration;
      source.onended = () => {
        this.audioQueue = this.audioQueue.filter((s) => s !== source);
      };
      this.audioQueue.push(source);
      return startAt;
  }

  /** Web Speech TTS 兜底播报（无 key 可用；barge-in 经 speechSynthesis.cancel 即时生效） */
  private speakWebSpeechTts(text: string, opts: SpeakOptions): Promise<void> {
    return new Promise((resolve) => {
      const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
      if (!synth) return resolve();
      this.stopPlayback();
      // 真实浏览器在 speechSynthesis.cancel() 时会对当前 utterance 触发 onend；
      // 旧链若不识别「已被打断」，会在 onend 里继续 synth.speak 下一句 —— barge-in 失效。
      // 用代数守卫：链启动时快照，续播前比对；不等（被新链顶替/被打断）则就地收束。
      const chain = this.speechChain;

      // Chrome 单句过长会被静默截断：按句切分逐段排队
      const chunks = text.match(/[^。！？；\n]+[。！？；\n]?/g)?.filter((c) => c.trim()) ?? [text];
      const rate = Math.min(2, Math.max(0.5, opts.rate ?? 1));
      // 角色音色差异化：浏览器不保证多音色，用 voiceId 哈希映射音高（同卡恒定）
      let hash = 0;
      for (let i = 0; i < opts.voiceId.length; i++) hash = (hash * 31 + opts.voiceId.charCodeAt(i)) >>> 0;
      const pitch = 0.6 + (hash % 80) / 100; // 0.6 - 1.4

      let index = 0;
      const speakNext = () => {
        if (this.speechChain !== chain) {
          // 已被 barge-in / 新播报顶替：不再排队下一句，立即收束
          this.utterance = null;
          this.setSpeaking(false);
          resolve();
          return;
        }
        if (index >= chunks.length) {
          this.utterance = null;
          this.setSpeaking(false);
          resolve();
          return;
        }
        const utter = new SpeechSynthesisUtterance(chunks[index++]);
        const before = chunks.slice(0, index - 1).join('');
        utter.onboundary = event => opts.onProgress?.(before + chunks[index - 1].slice(0, event.charIndex));
        utter.lang = 'zh-CN';
        utter.rate = rate;
        utter.pitch = pitch;
        this.utterance = utter;
        if (index === 1) utter.onstart = () => this.setSpeaking(true);
        utter.onend = () => speakNext();
        utter.onerror = () => speakNext(); // 单句失败不阻塞后续
        synth.speak(utter);
      };
      speakNext();
    });
  }

  /** barge-in v1：立即停止播报（TC-04：300ms 内停止） */
  bargeIn(): void {
    this.playbackRequestId += 1;
    this.stopPlayback();
  }

  private stopPlayback(): void {
    this.reportPlaybackProgress?.();
    this.reportPlaybackProgress = null;
    if (this.progressInterval) clearInterval(this.progressInterval);
    this.progressInterval = null;
    // 使旧 WebSpeech 兜底链失效：cancel() 会触发当前 utterance 的 onend，
    // 旧链若继续 speakNext 会把被打断的台词接着读下去（见 speechChain 守卫）
    this.speechChain += 1;
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // 忽略
      }
    }
    this.utterance = null;
    this.audioQueue.forEach((s) => {
      try {
        s.stop();
      } catch {
        // 忽略
      }
    });
    this.audioQueue = [];
    if (this.ttsReader) {
      try {
        this.ttsReader.cancel().catch(() => undefined);
      } catch {
        // 忽略
      }
      this.ttsReader = null;
    }
    this.setSpeaking(false);
  }

  /** 释放资源 */
  dispose(): void {
    this.preloadAbort.abort();
    this.prepared.clear();
    this.playbackRequestId++;
    this.cancelAsr();
    this.stopPlayback();
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // 忽略
      }
    }
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.audioCtx?.close().catch(() => undefined);
  }
}

/** Qwen3-TTS-Flash 单次上限 600 字；按句末/逗号切段，留出长度余量。 */
function splitForQwenTts(text: string, maxChars: number): string[] {
  const runes = Array.from(text.trim());
  if (runes.length <= maxChars) return [text.trim()];
  const chunks: string[] = [];
  let start = 0;
  while (start < runes.length) {
    let end = Math.min(start + maxChars, runes.length);
    if (end < runes.length) {
      const minEnd = start + Math.floor(maxChars * 0.6);
      for (let i = end; i >= minEnd; i -= 1) {
        if (/[。！？!?；;，,、\n]/.test(runes[i - 1])) {
          end = i;
          break;
        }
      }
    }
    chunks.push(runes.slice(start, end).join(''));
    start = end;
  }
  return chunks;
}
