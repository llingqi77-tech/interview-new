# 连续语音与角色音色验证

基线 main 3858822。核心改动已通过 PR #12 合并，部署及实音记录以本页后续结果为准。

## 架构与行为

沿用现有模型。StepFun Realtime 作为持续输入通道，Qwen3 TTS 负责角色播报，原有 LLM 路由负责生成内容。Whisper 按次录音作为降级路径。

www 由 Vercel 托管前端，业务仍由 ECS 上的 Go + PostgreSQL 处理。原先 www 没有 API 路由而返回 404；外部 HTTP rewrite 虽可用，却间歇出现 ROUTER_EXTERNAL_TARGET_CONNECTION_ERROR。现用香港区域 Node 转发 HTTP/SSE 和 WebSocket，后端目标固定，IPv4 连接，供应商密钥仅存 Go 服务端。连接时限为当前套餐 300 秒，客户端保留断线重连。

讨论的服务端 VAD 停顿为 3000 毫秒，汇报为 8000 毫秒，前置缓冲 500 毫秒。最终转写等待期间保留真人发言权，去重相同 item_id，过滤静音和失效会话的回调。持续开麦不冻结 AI 调度与阶段计时。

主持人 Serena，三个候选人按本场顺序 Ethan、Cherry、Chelsie。后端接收对应 Qwen 音色，缓存区分文本、音色、速度和指令。静音释放采集设备，恢复时重新采集。

被打断的完整草稿不会写入共享上下文。已播前缀根据音频播放时钟与总时长估算，在真人发言之前入库，并以省略号标记。它不是供应商逐字时间戳；若流还没提供完整时长，只保留此前已经播完的分句。

群面流程为开场、自我介绍、审题、自由讨论、总结、面试官两轮追问、报告。追问引用实际汇报和真人答案，第二题要求承接第一轮答案；问完再开麦接收答案，避免 AI 代答。

## 自动化验证

225 项单元测试、175 项产品流程检查、类型检查、生产构建、体积预算和密钥扫描通过。云端 Go vet、build、race 测试及 PostgreSQL 集成通过。区域 HTTP 转发另外增加两项回归。

模拟边界测试使用真实 SessionController、阶段和报告规则引擎，外部模型与声卡替身覆盖八次用户发言和四种音色。它们不能当作真实模型听感验收。

scripts/probe-live-voice.mjs 已在本机和云端通过：生产 www 的健康检查、短时凭证和 WebSocket session.created，配置模型 step-audio-2-mini。

scripts/live-natural-flow.mjs 使用生产 API、真实 ASR/LLM/TTS、真实 SessionController，合成语音模拟麦克风，按真实音频时长运行播放时钟，包含开场、七次真人语音、插话、总结、两轮追问、数据库保存和服务端报告。LIVE_ASR_ONLY=1 可先跑单句输入。FFmpeg 只负责解码音频。

原始输出和 JSON 验收证据存入 artifacts/live-natural-voice；GitHub 的 Real voice acceptance 工作流在 ECS 部署成功后运行，模型失败会使任务失败。

## 实音结果

完整流程仍在验证，不以握手成功代替 ASR、角色音色、打断和追问成功。

物理扬声器回采、房间噪声、浏览器实际 AEC，以及不同手机设备的听感，需要设备实测；合成麦克风与播放时钟无法证明这些指标。

