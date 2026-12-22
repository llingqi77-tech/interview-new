import React, { useEffect, useMemo, useState } from 'react';
import type { GameEvent, InterviewFormat, InterviewerCard, Message, RoleCard, SimulationState, VisualFeatureRow } from '../types';
import { useSession } from '../session/useSession';
import { buildRoomView } from '../engine/roomView';
import { RoomClockProvider } from './roomClock';
import { type InputMode } from '../engine/inputMode';
import InterviewRoom from './InterviewRoom';

/**
 * 房间容器：把 SessionController 的快照派生成 InterviewRoom 的展示数据。
 * 组件本身不持有会话状态，只派发动作。
 */

export interface RoomStageProps {
  state: SimulationState;
  roles: RoleCard[];
  interviewers: InterviewerCard[];
  format: InterviewFormat;
  sessionId: number | null;
  consentSaveTranscript: boolean;
  cameraEnabled: boolean;
  facingMode: 'user' | 'environment';
  inputMode: InputMode;
  degradedReason?: string;
  /** 题目要点（群面来自题库/生成结果） */
  keyPoints?: string[];
  onFinish: (history: Message[], events: GameEvent[], sessionStartAt: number, visualRows?: VisualFeatureRow[]) => void;
  onExit: () => void;
}

const RoomStage: React.FC<RoomStageProps> = ({
  state,
  roles,
  interviewers,
  format,
  sessionId,
  consentSaveTranscript,
  cameraEnabled,
  facingMode,
  inputMode,
  degradedReason,
  keyPoints = [],
  onFinish,
  onExit,
}) => {
  const [textInputOpen, setTextInputOpen] = useState(inputMode === 'text');
  // 修复：倒计时是墙钟派生值，但没有驱动重渲的时钟 → 审题 30 秒内 store 不更新
  // （tick 只在阶段切换/事件时 store.set），进度环与剩余时间冻结在最后一帧渲染值。
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [topicOpen, setTopicOpen] = useState(false);
  const deps = useMemo(
    () => ({
      state,
      roles,
      sessionId,
      consentSaveTranscript,
      cameraEnabled,
      facingMode,
      format,
      keyPoints,
      onFinish,
    }),
    [state, roles, sessionId, consentSaveTranscript, cameraEnabled, facingMode, format, keyPoints, onFinish]
  );

  const { controller, snapshot } = useSession(deps);

  // 开场白：进入房间后由主持/主面试官播报一次（PRD 4.）
  useEffect(() => {
    controller.announceOpening();
  }, [controller]);

  const mode: InputMode = inputMode === 'text' || snapshot.caps?.inputMode === 'text'
    ? 'text' : snapshot.caps?.inputMode === 'webspeech' ? 'webspeech' : 'asr';

  const actions = useMemo(
    () => ({
      onSend: (text: string) => controller.sendTextMessage(text),
       onVoiceInput: () => {
         if (snapshot.realtimeStatus === 'active' && snapshot.micOn) controller.stopContinuousVoice();
         else void controller.toggleRecording();
       },
      onTyping: () => controller.noteUserActivity(),
      onToggleCamera: () => controller.toggleCamera(),
      onToggleTextInput: () => setTextInputOpen((v) => !v),
      onEnd: () => void controller.finishSession(),
      onViewTopic: () => setTopicOpen(true),
      onSkipReading: () => controller.skipReading(),
    }),
    [controller]
  );

  /**
   * 视图派生只在「内容真的变了」时重算。
   *
   * now 不参与依赖：倒计时由 CountdownRing / PhaseProgressBar 自己读时钟。
   * 这里传 phaseStartedAt 只是为了让 buildRoomView 的 remainingMs/progress
   * 字段有个确定值（等于满时长 / 0），UI 不消费它们。
   */
  const view = useMemo(
    () =>
      buildRoomView({
        format,
        phaseState: snapshot.phase,
        phaseConfig: controller.phaseConfig,
        now: snapshot.phase.phaseStartedAt,
        topic: state.topic,
        keyPoints,
        messages: snapshot.messages,
        roles,
        interviewers,
        speakingCharId: snapshot.speakingCharId,
        thinking: snapshot.isGenerating && !snapshot.streamingText && !snapshot.speakingCharId,
        streaming: Boolean(snapshot.streamingText),
        inputMode: mode,
        degraded: snapshot.degraded ? degradedReason ?? '语音服务异常，已切换为文字输入' : degradedReason ?? null,
        muted: !snapshot.micOn,
        cameraOn: snapshot.cameraOn,
        textInputOpen,
      }),
    [
      format,
      snapshot.phase,
      state.topic,
      keyPoints,
      snapshot.messages,
      roles,
      interviewers,
      snapshot.speakingCharId,
      snapshot.isGenerating,
      snapshot.streamingText,
      mode,
      snapshot.degraded,
      degradedReason,
      snapshot.micOn,
      snapshot.cameraOn,
      textInputOpen,
    ]
  );

  return (
    <>
      <RoomClockProvider value={now}>
        <InterviewRoom
          {...view}
          {...actions}
          continuousVoice={snapshot.realtimeStatus === 'active'}
          voiceConnecting={snapshot.realtimeStatus === 'connecting'}
          listening={snapshot.micOn}
          transcribing={snapshot.transcribing}
          partialText={snapshot.recordingHint}
        />
      </RoomClockProvider>
      {topicOpen && (
        <div className="glass-modal-backdrop" onClick={() => setTopicOpen(false)} role="presentation">
          <div className="glass-modal max-w-lg w-full p-6" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <h3 className="font-bold text-ink mb-2">本场题目</h3>
            <p className="text-sm text-ink leading-relaxed whitespace-pre-wrap">{state.topic}</p>
            <button type="button" onClick={() => setTopicOpen(false)} className="glass-btn mt-4 px-4 py-2 text-sm">
              关闭
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export default RoomStage;
