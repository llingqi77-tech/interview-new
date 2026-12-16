/**
 * 输入方式降级链（PRD 4. 面试房间通用能力）
 * 实时全双工语音 → StepFun ASR 按键说话 → 浏览器语音兜底 → 纯文字输入
 */

export type InputMode = 'realtime' | 'asr' | 'webspeech' | 'text';

export const INPUT_MODE_CHAIN: InputMode[] = ['realtime', 'asr', 'webspeech', 'text'];

export const INPUT_MODE_LABELS: Record<InputMode, string> = {
  realtime: '实时全双工语音（免按键）',
  asr: '点击开始，再次点击结束并提交',
  webspeech: '浏览器语音识别',
  text: '文字输入',
};

export const INPUT_MODE_HINTS: Record<InputMode, string> = {
  realtime: '直接说话即可，无需按键',
  asr: '键盘输入，回车发送',
  webspeech: '使用浏览器内置语音识别',
  text: '键盘输入，回车发送',
};

export interface InputCapabilities {
  realtime: boolean;
  asr: boolean;
  webSpeech: boolean;
}

/** 按能力从高到低选第一个可用通道 */
export function resolveInputMode(caps: InputCapabilities): InputMode {
  if (caps.realtime) return 'realtime';
  if (caps.asr) return 'asr';
  if (caps.webSpeech) return 'webspeech';
  return 'text';
}

/** 降级一级（运行中某通道失败时调用） */
export function degradeInputMode(current: InputMode): InputMode {
  const i = INPUT_MODE_CHAIN.indexOf(current);
  return INPUT_MODE_CHAIN[Math.min(i + 1, INPUT_MODE_CHAIN.length - 1)];
}

export function isVoiceMode(mode: InputMode): boolean {
  return mode !== 'text';
}

/**
 * 实时链路运行期状态（与 sessionStore.realtimeStatus 同构；
 * engine 不 import store，避免引擎层依赖 UI 状态容器）
 */
export type RealtimeStatus = 'off' | 'connecting' | 'active' | 'fallback';

export interface InputModeCaps {
  /** 服务端签发过 ASR 凭证（按键说话可用） */
  asr: boolean;
  /** 浏览器自带语音识别可用 */
  webSpeech: boolean;
}

/**
 * 运行期实际可用的输入模式。
 *
 * 设备检测阶段只能判断「麦克风 / 网络好不好」，判断不了「服务端有没有 StepFun 语音 key、
 * 这次部署有没有 WS 代理」。所以进房后 realtime 可能建链失败：必须按 realtimeStatus
 * 把界面上的输入模式改掉，否则标题写着「实时全双工、免按键」，按下去什么都不会发生。
 *
 * - off / connecting / active：还没判死刑，保持原样（connecting 期间别闪降级）
 * - fallback：realtime 已确认不可用 → 按键说话 → 浏览器识别 → 文字
 */
export function effectiveInputMode(
  base: InputMode,
  status: RealtimeStatus | undefined,
  caps: InputModeCaps
): InputMode {
  if (base !== 'realtime') return base;
  if (status !== 'fallback') return base;
  if (caps.asr) return 'asr';
  if (caps.webSpeech) return 'webspeech';
  return 'text';
}
