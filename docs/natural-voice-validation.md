# 连续语音与角色音色交付记录

基线为 main 3858822，工作分支 codex/natural-voice。

## 已实现

用户首次点击麦克风后连接一条 StepFun Realtime 输入，持续转写，Qwen 仍负责角色播报。Whisper 按次录音保留为降级路径，LLM 路由未更换。

讨论停顿配置为 3000 毫秒，汇报为 8000 毫秒，前置缓冲为 500 毫秒。语音接口不接受配置时会退回手动录音，需要按实际供应商验证。

主持人用 Serena，三个候选人按本场位置用 Ethan、Cherry、Chelsie。后端接收这四个 Qwen 音色，缓存同时区分文本、音色、速度和指令。音色来自 Qwen 官方列表，尚未在当前网关实音核验全部四种。

等最终识别结果时保留用户发言权，防止 AI 按旧文字抢答。相同 item_id 的最终稿去重，静音、结束和失效会话的回调被过滤。

连续开麦不阻塞 AI 回合或阶段计时。用户起音确认窗为 160 毫秒，冷却 250 毫秒。实际停声延迟尚未测量。

上游与采集设备就绪之后再提示可说话。静音释放采集设备，上游错误降级为按次录音。

被打断的生成草稿不会作为完整 AI 发言写进共享上下文。当前版本会省略该条被打断的发言，尚未逐字保留已播放前缀。这是这批实现的已知限制。

当前 LGD 沿用项目已有流程，未在本批增加独立的汇报后群面追问阶段。

## 验证范围

自动化覆盖一次开麦后六次发言，开场、自我介绍、审题、自由讨论、自荐、总结、完成和规则报告生成。生产类为真实 SessionController、阶段引擎和报告引擎，外部模型及声卡边界用替身，不能当成真实模型听感验收。

新增协议测试覆盖中间稿累积、最终稿去重、采集就绪、设备释放与重开。后端 HTTP 测试验证请求中的四个音色与缓存隔离。既有全量前端测试、Go 测试、PRD 契约、类型检查、构建、bundle 检查和密钥扫描已通过交付检查。最终前端测试 218/218、产品契约 175/175、全部 Go 包测试、类型检查、构建和密钥扫描通过。最终结果见工作树中的 final-tests.log、final-prd.log、final-build.log、backend/backend-final.log。

## 实音验收阻塞

使用用户确认的 https://www.groupinterview.online/ 可以得到首页 200，但 POST /api/realtime-token 返回 Vercel 404 NOT_FOUND。公开前端包实际使用同域 /api/realtime-token、/api/realtime 和 /api/tts，未看到另一个语音服务地址。部署日志确认后端使用不带 www 的 8443。该健康检查在强制 HTTP/1.1 与 TLS 1.2 后仍被远端重置，本机无法继续实音验收。

需要为 www 接通实际 Go 后端及 WebSocket 路由，或者提供一个可正常访问的测试后端。若 www 由 Vercel 托管静态前端，需独立的支持长连接的语音后端及其明确地址，不能假定添加路径即可在静态站运行 Go 服务。

本次没有向 main 合并、推送或部署。对角色声音、中文转写准确率、回声下插话、真实首音延迟和连续长句的最终结论，留待后端可用后实测。

## 复核命令

使用项目指定的 Node 24、pnpm 10.28 和 Go 1.26。

1. pnpm typecheck

2. pnpm test

3. pnpm test:prd

4. pnpm build，随后 pnpm check:bundle 与 pnpm check:secrets

5. backend 目录执行 go test ./...

优先实音场景为四人读同一句、安静起讲、AI 讲话中插话、汇报中停顿、开麦关闭恢复、断网重连。保存原始输入与最终文字，区分 ASR 错字和实际说错。

音色参考 https://www.alibabacloud.com/help/zh/model-studio/qwen-tts-voice-list
