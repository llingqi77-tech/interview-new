/**
 * 设备检测与降级决策（PRD 3. 设备检测与准备）
 *
 * 麦克风 / 摄像头 / 扬声器 / 网络四连检，任一失败按降级策略处理：
 * - 麦克风失败 → 纯文字
 * - 跳过摄像头 → 纯语音（视觉维度不评分）
 * - 弱网 → 降级为纯语音/纯文字
 */

import type { InputMode } from './inputMode.ts';

type CheckStatus = 'idle' | 'checking' | 'ok' | 'failed' | 'skipped';

export interface DeviceState {
  mic: CheckStatus;
  camera: CheckStatus;
  speaker: CheckStatus;
  network: CheckStatus;
  /** 实时音量 0-1 */
  micLevel: number;
  /** API 探测延迟（ms），null 表示未测 */
  networkLatencyMs: number | null;
  /**
   * 实时语音链路可用性（POST /api/realtime-token 探测）。
   * 缺省/未探测 = 未知，按可用处理；failed 才降级。
   */
  realtime?: CheckStatus;
}

/** 弱网阈值：API 探测延迟超过该值即降级 */
export const WEAK_NETWORK_MS = 800;

/** 扬声器测试音文案（TTS 播报，确认能听到 AI 发言） */
export const SPEAKER_TEST_TEXT = '你好，我是本场的面试官，如果你能听到这句话，说明扬声器工作正常。';

/** 移动端提示（PRD 3.） */
export const MOBILE_HINTS = [
  '建议竖屏使用，横屏会压缩字幕区',
  'iOS Safari 切到后台会暂停音频，请保持页面在前台',
  '省电模式可能降低帧率，影响摄像头分析',
];

export type FacingMode = 'user' | 'environment';

export function nextFacingMode(current: FacingMode): FacingMode {
  return current === 'user' ? 'environment' : 'user';
}

export interface Degradation {
  voiceEnabled: boolean;
  cameraEnabled: boolean;
  /** 视觉维度是否参与评分 */
  visualScored: boolean;
  inputMode: InputMode;
  /** 是否发生降级 */
  degraded: boolean;
  reason: string;
}

export function resolveDegradation(state: DeviceState): Degradation {
  const micOk = state.mic === 'ok';
  const cameraOk = state.camera === 'ok';
  const weak = state.networkLatencyMs !== null && state.networkLatencyMs > WEAK_NETWORK_MS;
  const networkDown = state.network === 'failed';

  if (!micOk) {
    return {
      voiceEnabled: false,
      cameraEnabled: cameraOk,
      visualScored: cameraOk,
      inputMode: 'text',
      degraded: true,
      reason: '麦克风不可用，已切换为纯文字模式',
    };
  }
  if (networkDown) {
    return {
      voiceEnabled: true,
      cameraEnabled: cameraOk,
      visualScored: cameraOk,
      inputMode: 'webspeech',
      degraded: true,
      reason: '网络不可用，已降级为浏览器语音/文字',
    };
  }
  if (weak) {
    return {
      voiceEnabled: true,
      cameraEnabled: cameraOk,
      visualScored: cameraOk,
      inputMode: 'asr',
      degraded: true,
      reason: '网络较弱，已降级为按键说话',
    };
  }
  // 麦克风/网络都好，但实时语音这条链路本身不可用：
  // 服务端没配 StepFun 语音 key（token 端点 503）。
  // 这时不能选 realtime —— 选它等于进房后必然失败一次再降级。
  if (state.realtime === 'failed') {
    return {
      voiceEnabled: true,
      cameraEnabled: cameraOk,
      visualScored: cameraOk,
      inputMode: 'asr',
      degraded: true,
      reason: '实时语音不可用（服务端未配置 StepFun 语音 key，或当前部署没有 WebSocket 代理），已降级为按键说话',
    };
  }
  return {
    voiceEnabled: true,
    cameraEnabled: cameraOk,
    visualScored: cameraOk,
    inputMode: 'asr',
    degraded: !cameraOk,
    reason: cameraOk ? '' : '未开启摄像头，本场为纯语音模式',
  };
}

/**
 * 网络探测：连通性 + API 延迟。
 *
 * 目标必须是**真实存在的路由**。这里曾经打 `/api/health`，但全仓没有任何地方挂过这个
 * 路径（生产健康检查是 `/healthz`，且不在 /api 路由表里）——于是每次探测都 404，
 * 每个用户都被判成「网络不可用」→ inputMode 直接落到 webspeech，实时语音永远进不去。
 * 现在打 `/api/avatars/presets`：GET、无鉴权、无外部依赖，是路由表里最轻的一个。
 */
export const NETWORK_PROBE_PATH = '/api/avatars/presets';

export async function probeNetwork(
  fetcher: (url: string) => Promise<Response> = (url) => fetch(url, { method: 'GET' })
): Promise<{ ok: boolean; latencyMs: number | null }> {
  const started = Date.now();
  try {
    const res = await fetcher(NETWORK_PROBE_PATH);
    const latencyMs = Date.now() - started;
    return { ok: res.ok, latencyMs };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

export interface RealtimeProbe {
  available: boolean;
  latencyMs: number | null;
  reason?: string;
}

/**
 * 实时语音能力探测：POST /api/realtime-token。
 *
 * 这是唯一能在进房前判断「这条链路到底能不能用」的办法：
 * - 503 = 服务端没有 StepFun 语音 key（前端拿到 fallback: 'push-to-talk'）
 * - 网络错误 = 当作不可用（进房后再试一次没有意义）
 */
export async function probeRealtime(
  fetcher: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init)
): Promise<RealtimeProbe> {
  const started = Date.now();
  try {
    const res = await fetcher('/api/realtime-token', { method: 'POST' });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return {
        available: false,
        latencyMs,
        reason: res.status === 503 ? '服务端未配置 StepFun 语音 key' : `realtime-token HTTP ${res.status}`,
      };
    }
    return { available: true, latencyMs };
  } catch (error) {
    return {
      available: false,
      latencyMs: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 权限请求超时包装（替代组件内裸 Promise.race）。
 *
 * 修复点：超时 reject 之后，getUserMedia 的 promise 仍可能迟到 resolve 出一个
 * 完整 MediaStream —— 无人持有引用、无人 stop，麦克风/摄像头指示灯会一直亮到关页。
 * 这里在超时已发生时显式回收迟到的轨道；正常路径（未超时）语义与 race 完全一致。
 */
export function withPermissionTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timedOut = false;
  // 迟到结果回收：只在超时已判定后才执行（正常 resolve 时由外层消费）
  void p
    .then((value) => {
      if (!timedOut) return;
      const tracks = (value as { getTracks?: () => Array<{ stop(): void }> } | null | undefined)?.getTracks?.();
      tracks?.forEach((t) => t.stop());
    })
    .catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('timeout'));
    }, ms);
    void p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
