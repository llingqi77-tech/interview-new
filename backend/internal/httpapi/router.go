// Package httpapi 是全部后端 API 的路由与 handler。
// 路由契约（路径、方法、状态码、JSON 形状）与前端 API 客户端对齐。
package httpapi

import (
	"context"
	"net/http"
	"regexp"
	"sync"
	"time"

	"interview/backend/internal/config"
	"interview/backend/internal/db"
	"interview/backend/internal/hot"
	"interview/backend/internal/httpx"
	"interview/backend/internal/llm"
	"interview/backend/internal/llmroute"
	"interview/backend/internal/realtime"
	"interview/backend/internal/store"
	"interview/backend/internal/writer"
)

// Server 聚合全部依赖。
type Server struct {
	hostAudio hostAudioCache
	Config    *config.Store
	DB        *db.DB
	Store     *store.Store
	Writer    *writer.Writer
	Limiter   *hot.Limiter
	Quota     *hot.Quota
	LLM       *llm.Client
	Route     *llmroute.Service
	Realtime  *realtime.Proxy
	// RealtimeProbe 仅供测试注入；生产为空时真实探测 StepFun 上游握手。
	RealtimeProbe func(context.Context, string, string, string) error
	// StepPlanStatus 仅供测试注入；生产为空时查询不含余额明细的套餐状态。
	StepPlanStatus func(context.Context, string, string) map[string]any
	WebUI     http.Handler // embed 的静态资源 + SPA 兜底
	// Metrics 是进程内计数器（/metrics）。为 nil 时 Routes 自动补一个，
	// 这样测试里直接构造 Server 也不会 nil panic。
	Metrics *metrics
	// agentInflight 让同一订单的并发交付单飞（单二进制进程内权威）。
	agentInflight sync.Map
}

var walletRe = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)

// Routes 构建路由表。
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()

	if s.Metrics == nil {
		s.Metrics = newMetrics()
	}

	mux.HandleFunc("/healthz", s.handleHealthz)
	mux.HandleFunc("/metrics", s.handleMetrics)

	mux.HandleFunc("/api/llm", s.handleLLM)
	mux.HandleFunc("/api/asr", s.handleASR)
	mux.HandleFunc("/api/asr-token", s.handleASRToken)
	mux.HandleFunc("/api/tts", s.handleTTS)
	mux.HandleFunc("/api/tts-token", s.handleTTSToken)
	mux.HandleFunc("/api/realtime-token", s.handleRealtimeToken)
	mux.HandleFunc("/api/realtime", s.Realtime.Handle)
	mux.HandleFunc("/api/asr-stream-token", s.handleASRStreamToken)
	mux.HandleFunc("/api/asr-stream", s.Realtime.HandleASRStream)

	mux.HandleFunc("/api/session", s.handleSession)
	mux.HandleFunc("/api/sessions/", s.handleSessions)
	mux.HandleFunc("/api/message", s.handleMessage)
	mux.HandleFunc("/api/events", s.handleEvents)
	mux.HandleFunc("/api/feedback", s.handleFeedback)
	mux.HandleFunc("/api/avatars", s.handleAvatars)
	mux.HandleFunc("/api/avatars/presets", s.handleAvatars)
	mux.HandleFunc("/api/settings", s.handleSettings)
	mux.HandleFunc("/api/pay", s.handlePay)
	mux.HandleFunc("/api/agent/interview", s.handlePay)

	// 静态资源 + SPA 兜底（embed.FS）。
	if s.WebUI != nil {
		mux.Handle("/", s.WebUI)
	} else {
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			httpx.Err(w, 404, "Not found")
		})
	}
	// 中间件：requestID → panic 恢复 → 访问日志（含 SSE/WS 接口透传）。
	return s.withMiddleware(mux)
}

// healthzTimeout 是探活查询的上限：healthz 必须比任何依赖都快失败，
// 否则部署门禁会跟着数据库一起挂住。
const healthzTimeout = 2 * time.Second

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	committed, batches, dropped := s.Writer.Stats()

	ctx, cancel := context.WithTimeout(r.Context(), healthzTimeout)
	defer cancel()
	start := time.Now()
	dbErr := s.DB.Ping(ctx)
	dbLatency := time.Since(start).Milliseconds()

	payload := map[string]any{
		"ok":               dbErr == nil,
		"db":               s.DB.Host(),
		"db_ok":            dbErr == nil,
		"db_latency_ms":    dbLatency,
		"realtime_active":  s.Realtime.Active(),
		"writer_committed": committed,
		"writer_batches":   batches,
		"writer_dropped":   dropped,
		"writer_pending":   s.Writer.Pending(),
	}
	if dbErr != nil {
		// 数据库不可用即整体不可用：部署门禁与容器 healthcheck 都靠这个状态码。
		payload["db_error"] = dbErr.Error()
		httpx.JSON(w, http.StatusServiceUnavailable, payload)
		return
	}
	httpx.JSON(w, http.StatusOK, payload)
}

// getenv 读当前配置快照。
func (s *Server) getenv(key string) string { return s.Config.Load().Get(key) }

func methodNotAllowed(w http.ResponseWriter) {
	httpx.Err(w, 405, "Method not allowed")
}
