# 架构说明

> 本文描述运行拓扑与模块边界。目录职责见 [README](../README.md) 的「项目结构」；
> 部署落地见 [deploy/ecs.md](deploy/ecs.md)。

## 1. 运行拓扑

```
浏览器（React 19 SPA，Vite 构建）
  │  同源 /api/*（SSE 流式 + JSON）          /api/realtime（WebSocket upgrade）
  ▼                                          ▼
Go 后端（backend/，单二进制；Caddy 反代 + TLS）
  │
  ├─ OpenAI 兼容 LLM 端点（Moonshot / MiniMax / StepFun / DeepSeek / 自定义，internal/llmroute 路由）
  ├─ StepFun（ASR；Realtime 全双工 WSS 代理）
  ├─ OpenAI Next（Qwen3 TTS 流式 PCM 代理）
  ├─ PostgreSQL（DATABASE_URL，pgx 连接池）
  └─ 支付宝开放平台（AI 付 / 网页收款，internal/pay 签名）

浏览器本地（0 字节上传）
  └─ MediaPipe FaceLandmarker（Web Worker，public/vision/ 模型与 wasm 同源分发）
```

本地开发：Go 后端默认监听 `:3000`；`pnpm dev` 起 Vite（`:5173`），把 `/api/*`（含 WebSocket）
反向代理到 `VITE_API_PROXY`（默认 `http://127.0.0.1:3000`）。前端仓库内没有服务端实现。

## 2. 模块边界

| 目录 | 职责 | 关键模块 |
|---|---|---|
| `src/components/` | 页面组件（四状态：配置/设备检测/房间/报告） | SetupForm · DeviceCheck · RoomStage · InterviewRoom · ReportView · SettingsModal |
| `src/engine/` | 前端纯逻辑，无 IO | phaseEngine（四阶段倒计时）· turnTaking（发言权调度）· scoring / reportEngine（打分）· roster / roleSelector（角色）· privacy · deviceCheck · trajectory；scheduler / discussionPlan / panelTurn 为 PRD 参考实现，由 tests/prd 行为断言守护 |
| `src/services/` | 浏览器 IO 与语音链路 | geminiService（/api/llm 客户端）· realtimeClient（StepFun Realtime）· voiceService / voiceLanes（realtime→Web Speech→文字降级）· echoSuppressor（全双工回声消除）· realtimeVoiceRouter |
| `src/session/` | 会话编排 | sessionController（状态机）· sessionStore · saveQueue（落库队列）· useSession · transcript |
| `src/data/` | 数据驱动内容 | topicBank（LGD 精选题库）· roleCards（12 张角色卡）· interviewerCards · llmProviders · avatars / avatarModels |
| `src/vision/` | 摄像头本地分析 | visionClient（采样调度）· visionWorker（MediaPipe 推理，聚合特征 1Hz） |
| `backend/` | Go 服务端（唯一后端实现） | `internal/httpapi` 路由 · `internal/llm` / `llmroute` / `prompts` · `internal/pay` · `internal/db` + migrations · `internal/config` 运行时配置 |
| `public/` | 静态资产 | avatars/3d/*.glb（13 个角色模型）· vision/（MediaPipe 模型 + wasm） |

## 3. 关键数据流

### 3.1 一场练习

1. **配置**（IDLE）：SetupForm 收集公司/岗位/模式；LGD 题目由 `pickTopic()` 从精选题库抽取，
   Panel 题目在自我介绍后由 LLM 按岗位即时生成（STAR 结构化）。
2. **设备检测**（PREPARING）：麦克风/摄像头/扬声器/网络四连检 + 数据同意开关（engine/deviceCheck · privacy）。
3. **房间**（DISCUSSING）：phaseEngine 倒计时驱动四阶段；turnTaking 按打分公式分配发言权，
   支持抢话（barge-in）与用户保护；语音三通道降级（Realtime 全双工 → Web Speech → 文字）。
4. **报告**（FINISHED）：规则引擎实算维度分 + LLM 语义分析（/api/sessions/:id/analyze），
   evidence 引用可定位到原话（engine/evidenceLocator）。

### 3.2 语音链路

- 输入：StepFun ASR（短时凭证由 /api/asr 签发）；Realtime 模式下 server_vad 自动断句。
- 输出：Qwen3 TTS（/api/tts PCM 流式代理）；echoSuppressor 抑制 AI 外放
  被自己的 VAD 误判为用户开口（见 [voice-echo-cancellation.md](voice-echo-cancellation.md)）。
- 降级：未配置 STEPFUN_API_KEY 时输入切 Web Speech；未配置 OPENAI_NEXT_API_KEY 时播报切浏览器 speechSynthesis。

### 3.3 视觉链路（隐私边界）

摄像头帧只在浏览器 Web Worker 内推理；每秒一条聚合特征（眼神接触/情绪/头姿/参与度）
经 /api/sessions/:id/visual 落库；**原始音视频 0 字节上传、默认不保存**（PRD C3/C4，
tests/privacy.test.ts 静态回归）。

## 4. 安全边界

| 约束 | 实现 | 回归 |
|---|---|---|
| C9/D1：密钥仅存服务端 | backend/internal/config（设置页 > 环境变量 > 默认值）；前端 bundle 0 key | scripts/check-secrets.mjs · scripts/check-bundle.mjs |
| D2：数据库凭据不入库 | DATABASE_URL 环境变量 / 运行时配置只读展示 | check-secrets |
| C3/C4：原始音视频不上传 | 视觉仅聚合特征；转写需明确同意 | tests/privacy.test.ts |
| 配置可见性 | 用户配置页只有 LLM 文本 / 语音；支付宝、数据库、安全令牌仅在管理后台 `/admin`（API `?scope=admin`） | backend/internal/httpapi/settings.go · src/components/AdminPage.tsx |
| 设置页写保护 | SETTINGS_ADMIN_TOKEN；未设时仅本机/内网可写；admin 范围未授权 403 | backend/internal/httpapi/settings.go |
| 支付回调验签 | 支付宝 RSA2 验签 + seller 校验；退款/关单需 ALIPAY_ADMIN_TOKEN | backend/internal/pay |

## 5. 质量门

`pnpm verify` = check:secrets → typecheck → test → build（4096MB 堆保护）→ check:bundle（体积预算 + 产物 0 密钥）。
另有 `pnpm test:prd`（PRD 一致性行为断言）与 `pnpm test:e2e`（需 Go 后端在 `:3000`）。
CI（.github/workflows/ci.yml）逐项执行同一组前端门禁；Go 后端另有独立 job。
