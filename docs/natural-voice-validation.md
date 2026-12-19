# 自然语音交付与验收

## 当前架构

默认语音输入、输出均复用已配置的 StepFun step-audio-2-mini。用户已明确选择替换失效的 OpenAI Next / Qwen 输出通道。文本角色生成与报告仍走既有 LLM 路由，业务数据保存在原 Go / PostgreSQL 后端。

HTTP/SSE 通过 www 同源入口，由 Vercel Node 24 转到固定 ECS IPv4，并保留域名 SNI 与证书校验。输入 WebSocket 优先使用凭证端点下发的后端 ws_url（生产为 wss://groupinterview.online:8443/api/realtime），不再把静态站的 www 主机名套到 ECS 端口上。直连握手失败后使用 www 同源转发作为备用。所有模型密钥只由 Go 使用，浏览器持短时应用凭证；每次重连刷新凭证。300 秒函数期限只适用于备用链路。

麦克风仅在用户点击后采集。耳会话持续传 PCM 24 kHz / 16-bit，服务端 VAD 与最终转写驱动发言权。讨论停顿 3 秒、汇报停顿 8 秒；等待最终稿时最多保留 12 秒。静音释放采集设备，重连丢失未提交句子时提示重说。AI 打断只取消输出会话，不能把取消指令发送给输入会话；自动语音回复仅在 response.created 后取消。上游 server_error 在每轮成功转写前最多自动恢复两次，耗尽才降级。

每次播报由 Go 创建一条只输出的 StepFun 会话，关闭输入 VAD，把角色台词包在明确的逐字朗读指令中，再将 PCM 逐块转为 SSE。浏览器按音频时钟排队播放。HTTP 取消会关闭上游连接，不占用后续播报槽位。公开主持词可按模型、音色、语速、指令缓存；真人和候选人内容不进入服务端主持词缓存。

角色音色：主持 elegantgentle-female，三位候选人依次 wenrounansheng、livelybreezy-female、qingchunshaonv。这四个 ID 已用生产凭证接通模型并生成可播放音频，短句逐字转写检查通过。

打断立即清空播放队列并取消播报流，先将已播前缀写入历史，再写真人发言。前缀是播放时钟估算：流完成后使用真实总时长；流尚未完成时使用保守语速估算，不能当作逐字时间戳。被取消的流不能把未接收的全文标成已播完。

群面流程为开场、自我介绍、审题、自由讨论、总结、两轮面试官追问、报告。第一问根据实际汇报，第二问承接真人答案；问题播完后交还麦克风。连续开麦不阻塞 AI 调度与阶段计时。

## 发布

main CI 通过后构建并发布镜像。构建任务同时提取该镜像内的应用二进制。仅当线上运行镜像的完整 Dockerfile 与新版本一致时，传输较小的二进制，校验 SHA-256 后在既有运行时上生成新标签；运行时变化则传完整镜像。远端构建不访问网络，继续使用健康检查与失败回滚。

## 验收范围

前端单元测试覆盖连续识别、最终稿去重、静音与重连、音色隔离、打断前缀顺序、群面追问及报告规则。Go 测试覆盖四种播报音色、PCM SSE 转发以及取消时释放供应商连接。类型、构建、体积、密钥扫描、PRD 和 Go 测试纳入 CI。

scripts/probe-step-output.mjs 直接用生产短时凭证检查四种 StepFun 音色与逐字播报。scripts/probe-role-voices.mjs 验证正式 HTTP 播报接口并保存 WAV。scripts/live-natural-flow.mjs 使用真实 SessionController、ASR / LLM / 语音输出与持久化接口，模拟麦克风输入与按真实时长运行的声卡，覆盖八段真人语音（含分段长介绍）、插话、总结、两轮追问、报告保存和重新读取。

原始音频、转写与报告证据位于 artifacts/live-natural-voice，并由 Real voice acceptance 工作流上传。模拟声卡无法验证物理扬声器回采、真实设备 AEC 与手机兼容性。

完整流程结果以工作流与 result.json 为准；接口握手与单句播报成功不能代替整场验收。


## 网络证据与限制

同一段音频的两轮对照中，GitHub runner 直连 ECS 完成两次最终转写，IAD 转发第二轮因 upstream backlog 超过 2 MiB 断开。更换上游 WebSocket 库结果相同，已撤回。香港与新加坡区域出现握手超时，HTTP 路由已恢复 IAD。Windows 当前网络直连 8443 被重置，不能把远程 runner 成功表述为所有客户端网络都通过。完整验收必须记录实际 WSS 路径和重试次数。

## 请求路径与角色分工

```mermaid
flowchart LR
  B[浏览器：连续采集、播放队列、发言权] -->|短时凭证 WSS，首选| G[Go 后端]
  B -->|同源 HTTP / SSE| H[Vercel HTTP 代理]
  B -. WSS 备用 .-> W[Vercel WS 代理]
  H -->|固定 ECS 地址，校验证书| G
  W --> G
  G -->|输入会话，PCM 24 kHz| A[StepFun：ASR / VAD]
  G -->|角色与追问，SSE| L[既有文字 LLM]
  G -->|独立输出会话，角色音色| T[StepFun：逐字播报]
  T -->|PCM 音频增量| G
  G --> P[(PostgreSQL)]
```

输入与输出使用不同的连接和取消边界。用户插话先取消当前输出流、按播放进度提交已播前缀，再接收最终转写并提交真人发言。取消输出不能向输入会话发送 response.cancel。

## 嵌套 HTTP API

Vercel 原生 Node 函数的方括号动态文件在本部署只匹配一个路径段，原 /api/sessions/{id}/report 请求被平台返回纯文本 NOT_FOUND，尚未进入 Go。现在通过明确的重写进入 api/http-proxy.js；内部 __route 参数会被移除，重写路径只接受受限字符并固定转发到既有 ECS。/api/realtime 保留独立 WebSocket 入口。

已在线核验 /healthz、/api/sessions/0/report、/api/sessions/0 和 /api/avatars/presets。不存在的会话返回 Go 的 JSON 404，与平台路由缺失区分。测试会话 21 的真实报告、8 个维度、7 段真人发言和打断前缀均已保存并重新读取，状态为 FINISHED；该会话有一次文字 LLM 超时兜底，因此不能替代无兜底整场验收。

## 验收与页面保持一致

实音脚本使用 SetupForm 相同的 generateCandidates 与固定种子，包含候选人学校、专业、实习背景；完整传递文字 LLM 的流式回调，统计收到的增量。正常真人回合等待主持提示播完，单独的插话回合仍在候选人播放时注入语音。它检查转写覆盖率、前缀在真人发言之前、报告会话与分数一致，以及八段发言实际落库。

实音工作流串行共享生产语音额度，四音色依次检查，保留发布后的完整验收与手动完整验收。工作流与音频证据可在 [Real voice acceptance](https://github.com/llingqi77-tech/interview-new/actions/workflows/live-voice.yml) 查看；没有 result.json / LIVE-PASS 的失败运行不能算整场通过。

## Step 5 互动回合的推理投入

线上生效的文字模型是 Step 5，原配置没有指定推理档。ECS 内使用相同的候选人提示词做了一次对照：默认档首内容 10,635 ms、完整响应 11,354 ms；low 档首内容 1,469 ms、完整响应 2,807 ms，两次均返回完整回复 JSON。这是单样本诊断，不是延迟 SLA。记录：[Backend diagnostics](https://github.com/llingqi77-tech/interview-new/actions/runs/50273449403)。

客户端现在仅对官方 StepFun 端点的 step-5 / step-5-preview 互动 reply 默认发送 reasoning_effort=low。DEEPSEEK_REASONING_REPLY 等 action 配置优先，其次是显式 DEEPSEEK_REASONING。报告、出题和其他模型保留原策略；没有延长前端超时，也没有更换文字或语音模型。

策略回归同时检查互动低推理档、报告隔离、其他厂商隔离及显式配置的优先级。模型参数依据：[Step 5 官方文档](https://platform.stepfun.ai/docs/en/guides/models/step-5)。

## 长介绍与重连修复

用户截图暴露的两个问题通过故障注入复现：WebSocket 升级后配置未确认时没有超时，session.created 又会提前重置重试次数；静音阶段重连成功后因没有启动麦克风而不通知界面就绪。现在以 session.updated 为配置成功边界，升级与配置确认共用超时，有界恢复不再依赖半开连接最终发出 close。配置好的静音连接也通知就绪；麦克风获取另有 8 秒超时，旧连接的异步采集结果无法进入新连接。已建立路径连续失败后交替尝试备用入口，并刷新短时凭证。输入重连期间暂停 AI 接话；恢复失败仍提供按次录音与文字入口。

原先群面介绍在首个最终 ASR 分段到达时立即推进到 AI，随后阶段限制关闭了真人输入。这会把长介绍中间的一次停顿当作介绍结束。现在介绍的各段最终稿分别保留；停顿不会换人。用户点击“结束自我介绍”或个人时间到后先停止新增采集，必要时按真实时长补送静音帧，让服务端 VAD 完成输入，等所有在途分段识别完成，再交给 AI。等待最后一段时保持识别通道接收；失败会提示重试，不把部分文本冒充完整稿。

三段产品确认稿位于 src/data/candidateIntroductions.ts。准备页将三位候选人的姓名、学校和专业与稿件对应，保留岗位实习上下文与原有讨论性格。只有 INTRO 阶段读取固定稿；自由讨论、总结与追问继续走原模型。

回归测试先观察失败再实现修复。真实整场脚本增加不少于 20 秒的第二段介绍音频，第一段后检查介绍仍属于真人，点击结束时等待静音尾帧触发完整尾句；要求长段转录覆盖率至少 85%。随后在 AI 介绍时强制中断输入连接，检查静音重连可以恢复就绪，麦克风仍关闭，后续讨论可以重新收音。固定三段 AI 介绍须全文匹配并落入转录。模拟硬件与物理回声的验收边界不变。
\n真实服务验证发现当前模型在 server_vad 模式拒绝 input_audio_buffer.commit（返回 commit when server vad），虽然官方列出了该通用事件。因此结束录音使用 24 kHz 静音尾帧自然触发 VAD，不能发送 commit 或 clear，也不能仅停止硬件后永远等待服务端收尾。\n