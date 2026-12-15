import React, { useEffect, useRef, useState } from 'react';
import SetupForm, { type SetupParams } from './components/SetupForm';
import DeviceCheck, { type DeviceCheckResult } from './components/DeviceCheck';
import RoomStage from './components/RoomStage';
import ReportView from './components/ReportView';
import PrivacyPolicy from './components/PrivacyPolicy';
import SettingsModal from './components/SettingsModal';
import type { GameEvent, InterviewFormat, InterviewerCard, Message, RoleCard, SimulationState, VisualFeatureRow } from './types';
import { interviewerToRoleCard } from './engine/roster';
import type { InterviewReport } from './engine/reportEngine';
import { REPORT_LOADING_HINT, REPORT_LOADING_TEXT } from './engine/reportCopy';
import type { InputMode } from './engine/inputMode';
import { generateInterviewReport } from './services/geminiService';
import { createSession, updateSessionStatus, deleteSession, saveReport } from './api';

/**
 * 应用主流程（PRD 1. 整体流程总览）
 * IDLE 练习配置 → PREPARING 设备检测 → DISCUSSING 面试房间 → FINISHED 面后报告
 * 降级路径：无麦克风 → 纯文字；无摄像头 → 纯语音；弱网 → 纯语音/纯文字。
 */

const App: React.FC = () => {
  const [state, setState] = useState<SimulationState>({
    topic: '',
    jobTitle: '',
    company: '',
    status: 'IDLE',
  });
  const [setup, setSetup] = useState<SetupParams | null>(null);
  const [roles, setRoles] = useState<RoleCard[]>([]);
  const [interviewers, setInterviewers] = useState<InterviewerCard[]>([]);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [consent, setConsent] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [inputMode, setInputMode] = useState<InputMode>('realtime');
  const [degradedReason, setDegradedReason] = useState<string | undefined>(undefined);
  const [dbAvailable, setDbAvailable] = useState(true);

  const [report, setReport] = useState<InterviewReport | null>(null);
  const [finishedMessages, setFinishedMessages] = useState<Message[]>([]);
  const [finishedEvents, setFinishedEvents] = useState<GameEvent[]>([]);
  // 修复：报告重试路径需要把首场拿到的视觉行一并传回（否则视觉维度静默 not_enabled）
  const [finishedVisualRows, setFinishedVisualRows] = useState<VisualFeatureRow[]>([]);
  const [sessionStartAt, setSessionStartAt] = useState(0);
  const [isLoadingFeedback, setIsLoadingFeedback] = useState(false);
  const [feedbackError, setFeedbackError] = useState(false);
  const [showPrivacy, setShowPrivacy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // 切换环节时回到顶部：否则上一页的滚动位置会让新页面标题钻到吸顶导航下面
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [state.status]);

  // ---- 练习配置 → 设备检测 ----
  const startPreparation = (params: SetupParams) => {
    setSetup(params);
    setRoles(params.format === 'lgd' ? params.roles : params.interviewers.map(interviewerToRoleCard));
    setInterviewers(params.format === 'panel' ? params.interviewers : []);
    setState((prev) => ({
      ...prev,
      topic: params.topic,
      jobTitle: params.jobTitle,
      company: params.company,
      format: params.format,
      status: 'PREPARING',
    }));
  };

  // ---- 设备检测完成 → 创建会话 → 进入房间 ----
  // 修复：createSession 最长 8s，期间按钮未禁用 —— 双击会重复建会话并互相覆盖
  const enteringRoomRef = useRef(false);
  // 用户点「上一步/新建练习」后，迟到的 createSession 不得再把 App 拉进房间
  const enterRunRef = useRef(0);
  const enterRoom = async (result: DeviceCheckResult) => {
    if (enteringRoomRef.current) return;
    enteringRoomRef.current = true;
    const run = enterRunRef.current;
    try {
    setConsent(result.consentSaveTranscript);
    setCameraEnabled(result.cameraEnabled);
    setFacingMode(result.facingMode);
    setInputMode(result.inputMode ?? 'realtime');
    setDegradedReason(result.degradedReason);

    const session = await createSession({
      company: state.company,
      jobTitle: state.jobTitle,
      topic: state.topic,
      topicType: setup?.topicType ?? 'business_case',
      format: state.format,
      roles: roles.map((r) => r.id),
      voiceEnabled: result.voiceEnabled,
      cameraEnabled: result.cameraEnabled,
    });
    if (enterRunRef.current !== run) {
      // 等待期间用户已退回 IDLE：清掉刚创建的孤儿会话，不再改导航
      if (session) void deleteSession(session.id);
      return;
    }
    if (session) {
      setSessionId(session.id);
      setDbAvailable(true);
    } else {
      setSessionId(null);
      setDbAvailable(false);
    }
    setState((prev) => ({ ...prev, status: 'DISCUSSING' }));
    } finally {
      // 旧请求的 finally 不得清掉新请求的防重入标记
      if (enterRunRef.current === run) enteringRoomRef.current = false;
    }
  };

  // ---- 面试结束 → 面后分析 → 报告 ----
  const finishSimulation = async (
    history: Message[],
    events: GameEvent[],
    startedAt: number,
    visualRows: VisualFeatureRow[] = []
  ) => {
    // 竞态守卫：重试/重启后旧请求晚归不得覆盖新报告（旧 setReport 会落在新会话的 FINISHED 屏）
    const runId = (finishRunRef.current += 1);
    setState((prev) => ({ ...prev, status: 'FINISHED' }));
    setFinishedMessages(history);
    setFinishedEvents(events);
    setFinishedVisualRows(visualRows);
    setSessionStartAt(startedAt);
    setIsLoadingFeedback(true);
    setFeedbackError(false);

    const durationMs = Date.now() - startedAt;

    // 报告只走一条路：/api/llm analyze（服务端 analyze 失败时它自己会退回规则引擎）。
    // 之前先试 /api/sessions/{id}/analyze、失败再把整段转写重发一遍，等于同一份
    // 转写被 LLM 分析两次，是「报告很慢」的主要来源之一。
    try {
      const generated = await generateInterviewReport({
        format: state.format,
        topic: state.topic,
        jobTitle: state.jobTitle,
        company: state.company,
        messages: history,
        events,
        sessionStartAt: startedAt,
        durationMs,
        visualRows,
        sessionId,
      });
      if (finishRunRef.current === runId) setReport(generated);
      if (sessionId && consent) void saveReport({ sessionId, report: generated });
    } catch (e) {
      console.error('面后报告生成失败:', e);
      if (finishRunRef.current === runId) setFeedbackError(true);
    }

    if (sessionId) void updateSessionStatus(sessionId, 'FINISHED');
    if (finishRunRef.current === runId) setIsLoadingFeedback(false);
  };

  const handleDeleteRecords = async (id: number): Promise<boolean> => deleteSession(id);

  // 报告生成竞态守卫：每次 finishSimulation 自增，晚归的旧请求不得覆盖新结果
  const finishRunRef = useRef(0);
  const restart = () => {
    finishRunRef.current += 1; // 使在途的旧报告请求失效
    enterRunRef.current += 1; // 使在途的 createSession 失效
    enteringRoomRef.current = false;
    if (sessionId && state.status === 'DISCUSSING') {
      void updateSessionStatus(sessionId, 'FINISHED');
    }
    setState({ topic: '', jobTitle: '', company: '', status: 'IDLE' });
    setSetup(null);
    setRoles([]);
    setInterviewers([]);
    setSessionId(null);
    setReport(null);
    setFinishedMessages([]);
    setFinishedEvents([]);
    setFinishedVisualRows([]);
    setFeedbackError(false);
    setIsLoadingFeedback(false);
    setConsent(false);
  };

  const statusLabel =
    state.status === 'IDLE'
      ? '未开始'
      : state.status === 'PREPARING'
        ? '设备检测'
        : state.status === 'DISCUSSING'
          ? '面试进行中'
          : '报告已归档';

  return (
    <div className="product-app min-h-screen" data-page={state.status}>
      {state.status !== 'DISCUSSING' ? (
      <div className="glass-nav px-4 md:px-6 py-2.5">
        <div className="max-w-6xl mx-auto flex flex-wrap justify-between items-center gap-2">
          <div className="app-brand">
            <span className="brand-mark" aria-hidden="true">L</span>
            <span className="app-brand-text">
              <span className="app-brand-name">LGD Simulator</span>
              <span className="app-brand-sub">AI interview studio</span>
            </span>
          </div>
          <div className="app-status" aria-live="polite">
            <span>档案状态</span>
            <b>{statusLabel}</b>
            {state.company ? <span className="hidden md:inline">· {state.company}</span> : null}
          </div>
          <div className="app-nav-actions">
            {!dbAvailable && state.status !== 'IDLE' && (
              <span className="glass-chip badge-warning text-xs px-2 py-0.5 whitespace-nowrap hidden sm:inline">
                本地模式（服务端不可用）
              </span>
            )}
            <button
              onClick={() => setShowSettings(true)}
              className="glass-btn-ghost text-xs md:text-sm px-2 md:px-3 py-1.5 whitespace-nowrap"
            >
              配置
            </button>
            <button
              onClick={() => setShowPrivacy(true)}
              className="glass-btn-ghost text-xs md:text-sm px-2 md:px-3 py-1.5 whitespace-nowrap"
            >
              隐私政策
            </button>
            <button
              onClick={restart}
              className="glass-btn-ghost text-xs md:text-sm px-2 md:px-3 py-1.5 whitespace-nowrap"
            >
              新建练习
            </button>
          </div>
        </div>
      </div>

      ) : (
        <div className="home-control"><button type="button" onClick={restart} className="glass-btn-ghost">← 退回首页</button></div>
      )}

      <div
        className={state.status === 'DISCUSSING' ? 'product-content room-content' : 'product-content p-4 md:p-6'}
      >
        {state.status === 'IDLE' && (
          <div className="max-w-[1180px] mx-auto">
            <section className="home-hero">
              <h1>从一句话，<span>练到一场好面试。</span></h1>
              <p>AI 主持与候选人、全双工实时语音、可回溯的评估报告。无需账号，打开就能练。</p>
              <div className="hero-meta" aria-label="产品能力">
                <span>实时语音</span>
                <span>3 位 AI 候选人</span>
                <span>证据可回溯</span>
              </div>
            </section>
            <SetupForm onStart={startPreparation} />
          </div>
        )}

        {state.status === 'PREPARING' && (
          <div className="max-w-4xl mx-auto">
            <DeviceCheck onReady={enterRoom} onBack={restart} format={state.format} />
          </div>
        )}

        {state.status === 'DISCUSSING' && (
          <div className="max-w-7xl mx-auto h-full">
            <RoomStage
              state={state}
              roles={roles}
              interviewers={interviewers}
              format={state.format ?? 'lgd'}
              sessionId={sessionId}
              consentSaveTranscript={consent}
              cameraEnabled={cameraEnabled}
              facingMode={facingMode}
              inputMode={inputMode}
              degradedReason={dbAvailable ? degradedReason : [degradedReason, '本地模式（服务端不可用）'].filter(Boolean).join('；')}
              keyPoints={setup?.keyPoints ?? []}
              onFinish={finishSimulation}
              onExit={restart}
            />
          </div>
        )}

        {state.status === 'FINISHED' && (
          <div className="max-w-[1080px] mx-auto">
            {isLoadingFeedback ? (
              <div className="flex flex-col items-center justify-center py-20">
                <div className="relative">
                  <div className="w-20 h-20 border-4 border-line border-t-brand rounded-full animate-spin" />
                  <div className="absolute inset-0 flex items-center justify-center text-gradient-brand font-bold">AI</div>
                </div>
                <div className="mt-6 text-center">
                  <h3 className="text-xl font-bold text-ink">{REPORT_LOADING_TEXT}</h3>
                  <p className="text-muted mt-2">{REPORT_LOADING_HINT}（目标 ≤20 秒）</p>
                </div>
              </div>
            ) : (
              <ReportView
                report={report}
                error={feedbackError ? '报告生成失败，请重试' : null}
                onRetry={() => void finishSimulation(finishedMessages, finishedEvents, sessionStartAt, finishedVisualRows)}
                messages={finishedMessages}
                onRestart={restart}
                onDelete={() => {
                  if (sessionId) void handleDeleteRecords(sessionId);
                  restart();
                }}
              />
            )}
          </div>
        )}
      </div>

      {showPrivacy && <PrivacyPolicy onClose={() => setShowPrivacy(false)} />}
      {showSettings && <SettingsModal open={showSettings} onClose={() => setShowSettings(false)} />}
    </div>
  );
};

export default App;
