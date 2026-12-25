package httpapi

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"interview/backend/internal/httpx"
	"interview/backend/internal/stepfun"
)

const (
	maxAudioBase64Chars = 14_000_000
)

func (s *Server) stepfunKey() string { return strings.TrimSpace(s.getenv("STEPFUN_API_KEY")) }

// realtimeKey 独立于播报 Key：可单独替换支持 Step Plan 2.5 的新 Key，
// 不影响仍使用 step-audio-2-mini 的 AI 播报链路。
func (s *Server) realtimeKey() string {
	if key := strings.TrimSpace(s.getenv("STEPFUN_REALTIME_API_KEY")); key != "" {
		return key
	}
	return s.stepfunKey()
}

// pipeUpstreamSSE 逐 data 行回调（[DONE] 与注释行跳过）。
func pipeUpstreamSSE(body io.Reader, onData func(string)) error {
	reader := bufio.NewReaderSize(body, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		if strings.HasPrefix(line, "data: ") {
			payload := strings.TrimSpace(line[6:])
			if payload != "" && payload != "[DONE]" {
				onData(payload)
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func (s *Server) handleASRToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	provider := strings.ToLower(strings.TrimSpace(s.getenv("ASR_PROVIDER")))
	if provider == "minimax" || (provider == "" && strings.TrimSpace(s.getenv("MINIMAX_API_KEY")) != "") {
		if strings.TrimSpace(s.getenv("MINIMAX_API_KEY")) == "" {
			httpx.JSON(w, 503, map[string]any{"error": "MINIMAX_ASR_NOT_CONFIGURED", "message": "服务端未配置 MINIMAX_API_KEY", "fallback": "webspeech"})
			return
		}
		model := strings.TrimSpace(s.getenv("MINIMAX_ASR_MODEL"))
		if model == "" {
			model = "asr-1.0"
		}
		httpx.JSON(w, 200, map[string]any{"provider": "minimax", "model": model, "segmented": true, "realtime": false})
		return
	}
	if strings.TrimSpace(s.getenv("OPENAI_NEXT_API_KEY")) != "" {
		httpx.JSON(w, 200, map[string]any{"provider": "whisper", "model": "whisper-1"})
		return
	}
	key := s.stepfunKey()
	if key == "" {
		httpx.JSON(w, 503, map[string]any{
			"error":    "STEPFUN_NOT_CONFIGURED",
			"message":  "服务端未配置 STEPFUN_API_KEY，语音识别不可用，将降级为浏览器语音/手动输入",
			"fallback": "webspeech",
		})
		return
	}
	issued, err := stepfun.IssueToken(key, "asr", nil)
	if err != nil {
		httpx.Err(w, 500, err.Error())
		return
	}
	asrEndpoint, asrModel := stepfun.ASRTarget(s.getenv)
	httpx.JSON(w, 200, map[string]any{
		"token": issued.Token, "expires_in": issued.ExpiresIn, "expires_at": issued.ExpiresAt,
		"endpoint": asrEndpoint, "model": asrModel,
	})
}

// Manual recordings use the configured voice gateway, or StepFun on legacy installations.
func (s *Server) handleASR(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	gatewayKey := strings.TrimSpace(s.getenv("OPENAI_NEXT_API_KEY"))
	miniMaxKey := strings.TrimSpace(s.getenv("MINIMAX_API_KEY"))
	provider := strings.ToLower(strings.TrimSpace(s.getenv("ASR_PROVIDER")))
	key := s.stepfunKey()
	miniMaxSelected := provider == "minimax" || (provider == "" && miniMaxKey != "")
	if miniMaxSelected {
		if miniMaxKey == "" {
			httpx.JSON(w, 503, map[string]any{"error": "MINIMAX_ASR_NOT_CONFIGURED", "message": "语音识别不可用", "fallback": "webspeech"})
			return
		}
	} else if key == "" && gatewayKey == "" {
		httpx.JSON(w, 503, map[string]any{
			"error":    "STEPFUN_NOT_CONFIGURED",
			"message":  "语音识别不可用，将降级为浏览器语音/文字",
			"fallback": "webspeech",
		})
		return
	}
	asrEndpoint, asrModel := stepfun.ASRTarget(s.getenv)
	body := httpx.ReadBodyJSON(r)
	audio, _ := body["audio"].(string)
	if audio == "" {
		httpx.Err(w, 400, "audio（base64）必填")
		return
	}
	if len(audio) > maxAudioBase64Chars {
		httpx.Err(w, 413, "音频过大（上限约 10MB）")
		return
	}
	sessionKey := ""
	if f, ok := bodyFloat(body, "session_id"); ok && f != 0 {
		sessionKey = jsonIntString(int64(f))
	}
	if limit := s.Limiter.Check(httpx.ClientIP(r), sessionKey, 0); !limit.Allowed {
		httpx.JSON(w, 429, map[string]any{"error": "rate_limited", "reason": limit.Reason, "retry_after_ms": limit.RetryAfterMs})
		return
	}
	if miniMaxSelected {
		s.transcribeMiniMax(w, r, miniMaxKey, audio, body)
		return
	}
	if gatewayKey != "" {
		transcribeRecording(w, r, gatewayKey, audio)
		return
	}
	language, _ := body["language"].(string)
	if language == "" {
		language = "zh"
	}
	transcription := map[string]any{
		"language": language, "model": asrModel, "enable_itn": true,
	}
	if arr, ok := body["hotwords"].([]any); ok && len(arr) > 0 {
		var hotwords []string
		for i, v := range arr {
			if i >= 20 {
				break
			}
			hotwords = append(hotwords, toString(v))
		}
		transcription["hotwords"] = hotwords
	}
	fmtMap := map[string]any{}
	if fm, ok := body["format"].(map[string]any); ok {
		for _, k := range []string{"type", "codec", "rate", "bits", "channel"} {
			if v, ok := fm[k]; ok && v != nil {
				fmtMap[k] = v
			}
		}
	}
	upstreamBody, _ := json.Marshal(map[string]any{
		"audio": map[string]any{
			"data":  audio,
			"input": map[string]any{"transcription": transcription, "format": fmtMap},
		},
	})
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, asrEndpoint, bytes.NewReader(upstreamBody))
	if err != nil {
		httpx.JSON(w, 502, map[string]any{"error": "ASR_UPSTREAM_UNREACHABLE", "message": err.Error()})
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		httpx.JSON(w, 502, map[string]any{"error": "ASR_UPSTREAM_UNREACHABLE", "message": err.Error()})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text, _ := io.ReadAll(io.LimitReader(resp.Body, 4000))
		msg := strings.TrimSpace(string(text))
		if msg == "" {
			msg = "HTTP " + resp.Status
		}
		httpx.JSON(w, 502, map[string]any{"error": "ASR_UPSTREAM_FAILED", "message": msg})
		return
	}
	sse := httpx.NewSSEWriter(w)
	err = pipeUpstreamSSE(resp.Body, func(payload string) {
		var data struct {
			Type      string   `json:"type"`
			Delta     string   `json:"delta"`
			Text      string   `json:"text"`
			StartTime *float64 `json:"start_time"`
			EndTime   *float64 `json:"end_time"`
			Message   string   `json:"message"`
		}
		if json.Unmarshal([]byte(payload), &data) != nil {
			return
		}
		switch {
		case data.Type == "transcript.text.delta":
			sse.Send("delta", map[string]any{"delta": data.Delta, "start_time": data.StartTime, "end_time": data.EndTime})
		case data.Type == "transcript.text.done":
			sse.Send("done", map[string]any{"text": data.Text})
		case strings.Contains(data.Type, "error"):
			msg := data.Message
			if msg == "" {
				msg = "ASR 上游错误"
			}
			sse.Send("error", map[string]any{"message": msg})
		}
	})
	if err != nil {
		sse.Send("error", map[string]any{"message": err.Error()})
	}
	sse.Close()
}

func toString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	b, _ := json.Marshal(v)
	return string(b)
}

func jsonIntString(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
