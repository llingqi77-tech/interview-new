<div align="center">

# LGD Simulator · AI 群面模拟器

**打开即练的 AI 面试房间：无领导小组讨论 × 结构化单面，全双工实时语音，摄像头本地分析，证据可溯源的评估报告。**

[![CI](https://github.com/llingqi77-tech/interview-new/actions/workflows/ci.yml/badge.svg)](https://github.com/llingqi77-tech/interview-new/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-24-339933?logo=node.js)](.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-10.28.0-F69220?logo=pnpm)](package.json)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![Go](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go)](backend/go.mod)

生产域名：**[groupinterview.online](https://groupinterview.online)** · 免注册登录 · 密钥 0 前端暴露

</div>

---

## 产品形态

四段式状态机（[src/App.tsx](src/App.tsx)），任一时刻处于且仅处于一个状态：

| 状态 | 环节 | 说明 |
|---|---|---|
| `IDLE` | 练习配置 | 公司 / 岗位 / 模式 / 题型；LGD 题目从精选题库抽取，Panel 题目由 AI 按岗位即时生成 |
| `PREPARING` | 设备检测 | 麦克风 / 摄像头 / 扬声器 / 网络四连检，数据同意开关 |
| `DISCUSSING` | 面试房间 | 倒计时驱动的分阶段模拟，语音或文字参与，随时抢话打断 |
| `FINISHED` | 面后报告 | 多维评估 + 证据定位原话，可再来一场或级联删除本次记录 |

两种模式（[src/engine/phaseEngine.ts](src/engine/phaseEngine.ts)）：

- **无领导小组讨论（LGD）**：1 位主持面试官 + 3 位 AI 候选人 + 你。主持人开场 → 自我介绍每人 1min（共 4min）→ 审题 2min（可手动关闭）→ 自由讨论 10min（最后 3min 收尾提示）→ 总结陈词 5min。
- **结构化单面（Panel）**：2 或 3 位面试官 + 你。自我介绍 1min → 面试官问答 8–10min → 反问 2min；题目在自我介绍后按目标岗位即时生成（STAR 结构化）。

<div align="center">

![产品首页](screenshots/homepage.jpg)

</div>

| 练习配置 | 设备检测 | 面试房间 |
|---|---|---|
| ![配置](screenshots/lg-1-setup.png) | ![设备检测](screenshots/lg-2-devicecheck.png) | ![房间](screenshots/lg-3-room.png) |

| 面后报告 | 移动端房间 |
|---|---|
| ![报告](screenshots/lg-4-report.png) | ![移动端](screenshots/lg-5-room-mobile.png) |

## 核心能力

- **全双工实时语音**：StepFun Realtime（server_vad 自动断句、barge-in 抢话）；角色播报使用 Qwen3-TTS-Flash PCM 流式合成；回声消除防止 AI 外放骗过 VAD（[src/services/echoSuppressor.ts](src/services/echoSuppressor.ts)）。未配置语音服务时自动降级 Web Speech → 文字。
- **发言权调度**：打分公式分配发言 + 打断规则 + 用户保护，事件全量落库（[src/engine/turnTaking.ts](src/engine/turnTaking.ts)）。
- **摄像头本地分析**：MediaPipe FaceLandmarker 在 Web Worker 内推理，每秒一条聚合特征，**原始视频 0 字节上传**（[src/vision/](src/vision/)）。
- **数据驱动角色**：12 张角色卡（音色 / 形象 / 策略 / 性格约束），13 个 3D 形象（GLB）+ 音色绑定（[src/data/roleCards.ts](src/data/roleCards.ts)）。
- **证据可溯源报告**：规则引擎实算维度分 + LLM 语义分析，每条评分可定位到原话与上下文（[src/engine/evidenceLocator.ts](src/engine/evidenceLocator.ts)）。
- **AI 按量付费（可选）**：支付宝 AI 付，RSA2 验签；未配置时 `/api/pay` 返回 503，不影响其它功能。

## 打分机制

百分制：维度 0–100 子分 × 权重求和（[src/engine/scoring.ts](src/engine/scoring.ts)）。≥90 优秀 / 80–89 良好 / 70–79 合格 / 60–69 待提升 / <60 重点改进。

| LGD 维度 | 权重 | | Panel 维度 | 权重 |
|---|---|---|---|---|
| 内容贡献 | 20% | | 岗位匹配度 | 25% |
| 团队协作 | 20% | | 综合分析能力 | 15% |
| 结构贡献 | 15% | | 行为与成果（STAR） | 15% |
| 领导与影响力 | 15% | | 沟通表达 | 10% |
| 抗压与冲突处理 | 10% | | 学习与成长潜力 | 10% |
| 沟通表达 | 10% | | 动机与价值观 | 10% |
| 语音表现 | 8% | | 抗压与应变 | 10% |
| 视觉表现 | 2% | | 反问质量 | 3% |
| | | | 语音与视觉表现 | 2% |

纯语音模式不评估视觉维度，权重按比例分摊至其余维度，总分仍为百分制。

## 架构

```
浏览器（React 19 SPA，Vite 构建）
  │  同源 /api/*（SSE + JSON）        /api/realtime（WebSocket）
  ▼                                  ▼
Go 后端（backend/，单二进制 + Caddy 反代）
  ├─ OpenAI 兼容 LLM（Moonshot / MiniMax / StepFun / DeepSeek / 自定义）
  ├─ StepFun ASR / TTS / Realtime
  ├─ PostgreSQL（DATABASE_URL）
  └─ 支付宝开放平台

浏览器本地（0 上传）：MediaPipe 视觉 Worker
```

前后端分离：前端只通过 `/api/*` 调用 Go 后端，仓库内不再保留 Node/TS 后端实现。
模块边界、数据流与安全约束的完整描述见 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。

> **后端**：原生 Go 单二进制（`backend/`，零外部中间件 / 零 ORM / ReadDB·WriteDB 双池 / 组提交落盘）。
> 数据层 PostgreSQL；前端契约不变。构建与部署见 [backend/README.md](backend/README.md)。

## 快速开始

前置：Node 24（[.nvmrc](.nvmrc)）+ pnpm 10.28.0；Go 1.26（后端）；PostgreSQL（Go 后端必需，可用 `docker compose --profile localdb up -d db`）。

```bash
pnpm install

# 终端 1：Go 后端（默认 :3000；环境变量见 backend/.env.example）
cd backend && DATABASE_URL=... go run ./cmd/server

# 终端 2：前端（默认 :5173，/api 代理到 http://127.0.0.1:3000）
pnpm dev
pnpm verify   # 密钥扫描 → 类型 → 单测 → 构建 → 体积预算
```

Vite 只跑前端；`/api/*`（含 WebSocket）由 `VITE_API_PROXY` 指定的 Go 后端处理，默认 `http://127.0.0.1:3000`。
`.env.local` 不会被 Go 进程自动加载：启动后端前 `set -a; . ./.env.local; set +a`，或写进 `backend/app.env`。

也可以不碰 env 文件：启动后点页面右上角「配置」，填写厂商 / Base URL / Key 并导入模型，
值写入 `.runtime-config.json`（gitignored，0600），保存即生效。优先级：运行时配置 > 进程环境变量 > 代码默认值。
用户配置页只显示 LLM 文本与语音；支付宝、数据库、设置页令牌在管理后台 `/admin` 维护（需 `SETTINGS_ADMIN_TOKEN`）。
静态托管不支持 SPA 路径时用 `/?admin=1` 打开同一管理页面。

后端构建（前端 dist + Go 静态二进制）：`bash backend/build.sh`。

### 环境变量（服务端密钥 + 前端公开构建变量）

带 `VITE_` 前缀的会进入前端 bundle，只能放公开配置；其余只由 Go 后端读取。

| 变量 | 用途 | 未配置时行为 |
|---|---|---|
| `LLM_PROVIDER` · `DEEPSEEK_API_KEY` · `DEEPSEEK_BASE_URL` · `DEEPSEEK_MODEL` | 文本 LLM（OpenAI 兼容端点，厂商注册表见 [src/data/llmProviders.ts](src/data/llmProviders.ts)） | 题目 / 发言 / 报告不可用，界面提示降级 |
| `STEPFUN_API_KEY` | ASR + Realtime 全双工 | Web Speech 输入 |
| `OPENAI_NEXT_API_KEY` | Qwen3 TTS 流式语音合成 | 浏览器 speechSynthesis / 文字播报 |
| `DATABASE_URL` | PostgreSQL 连接串（Go 后端启动必需；设置页只读展示） | 后端拒绝启动（`os.Exit(1)`） |
| `SETTINGS_ADMIN_TOKEN` | 设置页 / 管理后台 `/admin` 写保护 | 仅本机 / 内网可写 |
| `VITE_API_PROXY` | 前端 dev 代理目标（Go 后端） | `http://127.0.0.1:3000` |
| `ALIPAY_*` | 支付宝 AI 付 / 网页收款 | `/api/pay` 返回 503 |
| `VITE_BASE_PATH` | 子路径部署基路径 | `/` |

完整字段与厂商切换示例见 [.env.example](.env.example)。

### 数据库迁移

Go 后端启动时自动执行 `backend/internal/db/migrations`（`schema_migrations` 记账，幂等），
无需手工 `psql`；回滚脚本见 `backend/internal/db/migrations/0001_init.down.sql`。

## 项目结构

```
interview-new/
├── .github/workflows/          # CI 门禁与发布流水线
│   ├── ci.yml                  #   verify：密钥 / 类型 / 测试 / 构建 / 体积
│   └── deploy-ecs.yml          #   ECS：镜像构建 → SSH 部署 → 健康检查 → 回滚
├── backend/                    # Go 后端（单二进制）：cmd/ · internal/ · deploy/
├── docs/                       # 工程文档
│   ├── ARCHITECTURE.md         #   运行拓扑 / 模块边界 / 安全约束
│   └── deploy/                 #   ecs.md
├── public/                     # 静态资产：avatars/3d/*.glb · vision/（MediaPipe 模型 + wasm）
├── scripts/                    # 前端构建 / 检查 / 资产与部署脚本
│   └── ecs/                    #   机上部署与引导（deploy.sh · bootstrap.sh）
├── src/                        # 前端源码（仅浏览器代码，服务端能力全部经 /api/*）
│   ├── components/             #   页面组件：SetupForm / DeviceCheck / RoomStage / ReportView …
│   ├── data/                   #   题库 / 角色卡 / 面试官 / 厂商注册表 / 形象
│   ├── engine/                 #   纯逻辑：阶段 / 调度 / 打分 / 报告 / 隐私 / 设备检测
│   ├── services/               #   浏览器 IO：LLM 客户端 / Realtime / 语音降级 / 回声消除
│   ├── session/                #   会话编排：controller / store / 落库队列
│   ├── vision/                 #   摄像头本地分析（client + Worker）
│   ├── App.tsx                 #   四状态根组件
│   ├── main.tsx                #   应用入口
│   └── types.ts · index.css · api.ts · settings.ts
├── tests/                      # 前端 node:test 单元 / 集成 + prd/ 行为断言
├── index.html                  # Vite 入口
├── app.html                    # 旧链接兼容跳转页
├── docker-compose.yml          # ECS 编排：app + caddy + 可选 localdb
├── Caddyfile                   # 自动 HTTPS + 反代（SSE 关缓冲 / WSS 长超时）
└── vite.config.ts · tsconfig.json · postcss.config.js · package.json
```

## API 一览

全部接口由 Go 后端提供（[backend/internal/httpapi/router.go](backend/internal/httpapi/router.go)）；
前端统一经 `/api/*` 调用，细节见 [backend/README.md](backend/README.md)。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/llm` | LLM 代理：`topic` / `reply` / `feedback` / `analyze`，SSE 流式，服务端限流 |
| POST | `/api/asr` · `/api/tts` | StepFun ASR / TTS 代理（SSE 音频流） |
| POST | `/api/asr-token` · `/api/tts-token` | StepFun 短时凭证签发 |
| POST | `/api/realtime-token` | Realtime 全双工会话凭证 |
| WS | `/api/realtime` | StepFun Realtime 代理（服务端持 key，浏览器不直连） |
| GET/POST/PUT/DELETE | `/api/session` | 会话列表 / 创建 / 状态更新 / 删除 |
| GET/DELETE | `/api/sessions/:id` | 会话详情 / 级联删除（隐私） |
| POST/GET | `/api/sessions/:id/visual` | 视觉聚合特征批量入库 / 查询 |
| POST | `/api/sessions/:id/analyze` | 面后分析（规则引擎 + LLM） |
| GET | `/api/sessions/:id/report` | 报告 v1.5（维度分 + evidence） |
| POST/GET | `/api/message` | 转写落库 / 查询 |
| POST/GET | `/api/events` | 发言权调度事件入库 / 查询 |
| POST/GET | `/api/feedback` | 报告落库 / 查询 |
| GET/DELETE | `/api/avatars` · `/api/avatars/presets` | 预设形象 / 删除上传形象 |
| GET/POST | `/api/settings` | 运行时配置；`?scope=admin` 为管理后台范围，`action=list-models` / `test-llm` 探活 |
| GET/POST | `/api/pay` | `catalog` / `create` / `query` / `orders` / `balance` / `notify` / `return` / `refund` / `close` |
| POST | `/api/agent/interview` | AI 按量付费：402 预下单 → 凭证验证 → 运行 → 回放 |
| GET | `/healthz` · `/metrics` | 健康检查（真探数据库，掉线 503）· Prometheus 指标 |

设置写保护：`SETTINGS_ADMIN_TOKEN` 未设时只允许本机 / 内网写；用户范围只有 LLM 与语音，支付宝 / 数据库 / 安全令牌仅在管理范围。数据库连接目标只读展示，不接受页面填写。

## 质量门

```bash
pnpm verify        # check:secrets → typecheck → test → build → check:bundle（CI 同款）
pnpm test:prd      # PRD 一致性行为断言（导入真实模块 / 渲染真实组件）
pnpm test:e2e      # 真服务端到端（需 Go 后端在 :3000，默认 http://localhost:3000）
cd backend && go vet ./... && go test ./...   # Go 后端（需 PostgreSQL）
```

| 门禁 | 判据 | 实现 |
|---|---|---|
| 密钥 0 泄漏 | 源码无硬编码 key / 凭据 | [scripts/check-secrets.mjs](scripts/check-secrets.mjs) |
| 类型 0 错误 | `tsc --noEmit` | [tsconfig.json](tsconfig.json) |
| 单元 / 集成 | 前端引擎 / 语音 / 隐私 / 接线用例 | [tests/](tests/) |
| PRD 一致性 | 前端契约行为断言 | [tests/prd/](tests/prd/) |
| Go 后端 | `go vet` / `go build` / `go test` | [backend/](backend/) · [ci.yml](.github/workflows/ci.yml) go job |
| 构建 | 4096MB 堆保护 | [scripts/build.mjs](scripts/build.mjs) |
| 产物预算 | 总量 + 单 chunk 双闸，bundle 0 key | [scripts/check-bundle.mjs](scripts/check-bundle.mjs) |

## 部署

| 链路 | 定位 | 触发 | 文档 |
|---|---|---|---|
| **ECS Docker + Caddy** | 生产主链路（Go 单二进制 + 前端静态产物） | push `main` → 镜像 → SSH + 健康检查 + 自动回滚 | [docs/deploy/ecs.md](docs/deploy/ecs.md) |

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 运行拓扑 / 模块边界 / 数据流 / 安全约束 |
| [backend/README.md](backend/README.md) | Go 后端架构 / API 对照 / 构建与部署 |
| [docs/deploy/ecs.md](docs/deploy/ecs.md) | ECS 发布流水线 |
| [docs/alipay-aipay.md](docs/alipay-aipay.md) | 支付宝 AI 付接入 |
| [docs/realtime-duplex-design.md](docs/realtime-duplex-design.md) · [docs/voice-echo-cancellation.md](docs/voice-echo-cancellation.md) | 全双工语音设计与回声消除 |
| [docs/stepfun-realtime-notes.md](docs/stepfun-realtime-notes.md) · [docs/voice-realtime-diagnosis.md](docs/voice-realtime-diagnosis.md) · [docs/voice-uml.md](docs/voice-uml.md) | StepFun Realtime 实测 / 诊断 / 时序 |
| [docs/avatar-3d-assets.md](docs/avatar-3d-assets.md) | 3D 形象资产产线（Tripo → GLB） |
| [docs/live-verification.md](docs/live-verification.md) | 真 key 实测记录（离线可证 vs 必须真 key） |
| [docs/test-audit.md](docs/test-audit.md) | PRD 逐项测试审计 |

## 开发约定

- 前端 Node 24 + pnpm 10.28.0，后端 Go 1.26；提交前过 `pnpm verify`，Go 改动跑 `cd backend && go vet ./... && go test ./...`。
- 前后端边界：`src/` 只发 HTTP/WS，不引入数据库驱动或服务端实现；服务端能力只加在 `backend/`。
- Conventional Commits（`feat:` / `fix:` / `test:` / `docs:` …），发布永远钉 commit sha。
- 密钥只进服务端环境变量或 gitignored 运行时配置；任何 key 不进 git、不进 bundle。
- 原始音视频不上传、默认不保存；转写与聚合特征需用户明确同意（隐私回归见 [tests/privacy.test.ts](tests/privacy.test.ts)）。

## 许可证

[MIT](LICENSE) © 2026 llingqi77-tech
