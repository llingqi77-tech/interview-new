import type { InterviewFormat, InterviewerCard, Message, RoleCard } from '../types.ts';
import {
  INTRO_TURN_MS,
  currentOpeningSpeaker,
  currentPhase,
  getPhaseDefs,
  phaseProgress,
  phaseRemainingMs,
  type PhaseConfig,
  type PhaseState,
} from './phaseEngine.ts';
import { buildTrajectory, type TrajectoryState } from './trajectory.ts';
import { speakingRightOf, type SpeakingRight } from './speakingRight.ts';
import type { InputMode } from './inputMode.ts';

/**
 * 房间视图派生（PRD 4.）
 * 会话快照 → InterviewRoom 的纯展示数据。UI 只读，不自己算阶段/轨迹/发言权。
 */

export interface RoomPhaseView {
  id: string;
  label: string;
  index: number;
  total: number;
  /** 阶段起点（墙钟毫秒）。倒计时组件用它 + now 自己算剩余时间，不依赖父级重渲。 */
  startedAt: number;
  /** 阶段总时长（毫秒） */
  durationMs: number;
  remainingMs: number;
  progress: number;
  description: string;
  /** 免倒计时阶段（如开场语）：UI 不显示倒计时/进度 */
  manualAdvance: boolean;
  /** 自我介绍阶段：按人推进的发言者信息（其它阶段为 null） */
  opening: RoomOpeningView | null;
}

/** 自我介绍阶段的「当前发言人」视图：真人单独 1 分钟倒计时 */
export interface RoomOpeningView {
  /** 当前发言者 id（'user' 或角色卡 id） */
  speakerId: string | null;
  /** 当前发言者姓名 */
  speakerName: string | null;
  /** 是否轮到真人 */
  isUser: boolean;
  /** 当前这 1 分钟的开始时间（墙钟毫秒），倒计时组件据此自算剩余 */
  turnStartedAt: number;
  /** 每人时长（毫秒） */
  turnDurationMs: number;
  /** 第几位（1 起） */
  turnIndex: number;
  /** 总共几个人 */
  turnTotal: number;
  /** 是否已全部讲完（讲完即自动进入下一阶段） */
  allDone: boolean;
}

export interface RoomViewInput {
  format: InterviewFormat;
  phaseState: PhaseState;
  phaseConfig?: PhaseConfig;
  now: number;
  topic: string;
  keyPoints: string[];
  messages: Message[];
  roles: RoleCard[];
  interviewers: InterviewerCard[];
  speakingCharId: string | null;
  thinking: boolean;
  streaming: boolean;
  inputMode: InputMode;
  degraded: string | null;
  muted: boolean;
  cameraOn: boolean;
  textInputOpen: boolean;
  canSkipAiIntro?: boolean;
}

export interface RoomView {
  format: InterviewFormat;
  phase: RoomPhaseView;
  topic: string;
  keyPoints: string[];
  messages: Message[];
  roles: RoleCard[];
  interviewers: InterviewerCard[];
  speakingRight: SpeakingRight;
  trajectory: TrajectoryState;
  inputMode: InputMode;
  thinking: boolean;
  streaming: boolean;
  muted: boolean;
  cameraOn: boolean;
  textInputOpen: boolean;
  degraded: string | null;
  speakingId: string | null;
  canSkipAiIntro: boolean;
}

export function buildRoomView(input: RoomViewInput): RoomView {
  const defs = getPhaseDefs(input.format, input.phaseConfig);
  const def = currentPhase(input.phaseState, input.format, input.phaseConfig);
  const speakingName = input.speakingCharId
    ? input.roles.find((r) => r.id === input.speakingCharId)?.name ??
      input.interviewers.find((i) => i.id === input.speakingCharId)?.name ??
      null
    : null;
  const opening = buildOpeningView(input, def.id);

  return {
    format: input.format,
    phase: {
      id: def.id,
      label: def.label,
      index: Math.min(input.phaseState.phaseIndex, defs.length - 1),
      total: defs.length,
      startedAt: input.phaseState.phaseStartedAt,
      durationMs: def.durationMs,
      remainingMs: phaseRemainingMs(input.phaseState, input.now, input.format, input.phaseConfig),
      progress: phaseProgress(input.phaseState, input.now, input.format, input.phaseConfig),
      description: def.description,
      manualAdvance: Boolean(def.manualAdvance),
      opening,
    },
    topic: input.topic,
    keyPoints: input.keyPoints,
    messages: input.messages,
    roles: input.roles,
    interviewers: input.interviewers,
    speakingRight: speakingRightOf({
      userHasFloor: !input.speakingCharId && !input.thinking && !input.streaming && input.phaseState.finished === false && input.messages.length > 0 && input.messages[input.messages.length - 1]?.senderId === 'user',
      speakingName: speakingName ?? undefined,
      thinking: input.thinking,
    }),
    trajectory: buildTrajectory(input.messages),
    inputMode: input.inputMode,
    thinking: input.thinking,
    streaming: input.streaming,
    muted: input.muted,
    cameraOn: input.cameraOn,
    textInputOpen: input.textInputOpen,
    degraded: input.degraded,
    speakingId: input.speakingCharId,
    canSkipAiIntro: Boolean(input.canSkipAiIntro),
  };
}

/**
 * 自我介绍阶段的按人推进视图。
 * 真人被点名后，环形倒计时重置为属于他自己的 1 分钟（而不是整段 4 分钟）。
 */
function buildOpeningView(input: RoomViewInput, phaseId: string): RoomOpeningView | null {
  if (phaseId !== 'INTRO') return null;
  const order = input.phaseConfig?.openingOrder ?? [];
  const state = input.phaseState;
  const speakerId = currentOpeningSpeaker(state, input.phaseConfig, input.format);
  const allDone = state.openingIndex >= order.length;
  const speakerName = speakerId
    ? speakerId === 'user'
      ? '我'
      : input.roles.find((r) => r.id === speakerId)?.name ?? speakerId
    : null;
  return {
    speakerId,
    speakerName,
    isUser: speakerId === 'user',
    turnStartedAt: state.openingStartedAt,
    turnDurationMs: INTRO_TURN_MS,
    turnIndex: Math.min(state.openingIndex + 1, Math.max(order.length, 1)),
    turnTotal: order.length,
    allDone,
  };
}
