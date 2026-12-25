package httpapi

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"interview/backend/internal/httpx"
	"interview/backend/internal/stepfun"
)

// handleASRStreamToken POST /api/asr-stream-token：探测专用流式 ASR 并签发短时凭证。
// 探测真实上游握手，避免账号没有 stepaudio-2.5-asr-stream 额度时前端才发现不可用。
func (s *Server) handleASRStreamToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	key := s.realtimeKey()
	if key == "" {
		httpx.JSON(w, 503, map[string]any{
			"error": "STEPFUN_NOT_CONFIGURED", "message": "服务端未配置 STEPFUN_REALTIME_API_KEY 或 STEPFUN_API_KEY",
			"fallback": "realtime",
		})
		return
	}
	endpoint, model := stepfun.ASRStreamTarget(s.getenv)
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	header := http.Header{}
	header.Set("Authorization", "Bearer "+key)
	conn, resp, err := (&websocket.Dialer{HandshakeTimeout: 8 * time.Second}).DialContext(ctx, endpoint, header)
	if err != nil {
		status := http.StatusBadGateway
		message := "StepFun ASR Stream 上游不可达"
		if resp != nil {
			status = resp.StatusCode
			message = "StepFun ASR Stream 上游握手失败: " + resp.Status
		}
		httpx.JSON(w, status, map[string]any{
			"error": "STEPFUN_ASR_STREAM_UNAVAILABLE", "message": message,
			"model": model, "fallback": "realtime",
		})
		return
	}
	_ = conn.Close()

	issued, err := stepfun.IssueToken(key, "asr-stream", nil)
	if err != nil {
		httpx.Err(w, 500, err.Error())
		return
	}
	httpx.JSON(w, 200, map[string]any{
		"token": issued.Token, "expires_in": issued.ExpiresIn, "expires_at": issued.ExpiresAt,
		"endpoint": endpoint, "model": strings.TrimSpace(model),
	})
}
