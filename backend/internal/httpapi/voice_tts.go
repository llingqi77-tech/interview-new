package httpapi

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"interview/backend/internal/httpx"
	"interview/backend/internal/stepfun"
)

const openAINextSpeechEndpoint = "https://api.openai-next.com/v1/audio/speech"

// Only cache the two public scripts, never candidate or user content.
const hostWelcome = "大家好，我是本场的主持面试官，欢迎各位参加今天的无领导小组讨论。我先说明本场流程：自我介绍每人 1 分钟、共 4 分钟，随后 2 分钟审题，接着 10 分钟自由讨论，随后 5 分钟总结陈词，再由面试官追问两轮。"
const hostInvite = "下面进入自我介绍环节，每人 1 分钟，请先由你开始。"

type hostAudioCache struct {
	mu    sync.RWMutex
	clips map[string][]byte
}

func sendEncodedAudio(w http.ResponseWriter, audio []byte) {
	sse := httpx.NewSSEWriter(w)
	sse.Send("delta", map[string]any{"audio": base64.StdEncoding.EncodeToString(audio), "encoding": "encoded"})
	sse.Send("done", map[string]any{})
	sse.Close()
}

func (s *Server) handleTTSToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.useStepTTS() {
		_, model := stepfun.RealtimeTarget(s.getenv)
		httpx.JSON(w, 200, map[string]any{"provider": "stepfun", "model": model, "voice_id": "elegantgentle-female"})
		return
	}
	key := strings.TrimSpace(s.getenv("OPENAI_NEXT_API_KEY"))
	if key == "" {
		httpx.JSON(w, 503, map[string]any{
			"error":    "QWEN_TTS_NOT_CONFIGURED",
			"message":  "服务端未配置 OPENAI_NEXT_API_KEY，语音合成不可用，将降级为文字/浏览器语音",
			"fallback": "webspeech",
		})
		return
	}
	voice := strings.TrimSpace(s.getenv("QWEN_TTS_VOICE"))
	if voice == "" {
		voice = "Cherry"
	}
	model := strings.TrimSpace(s.getenv("QWEN_TTS_MODEL"))
	if model == "" {
		model = "qwen3-tts-flash"
	}
	httpx.JSON(w, 200, map[string]any{
		"endpoint": openAINextSpeechEndpoint, "model": model, "voice_id": voice,
	})
}

// handleTTS /api/tts：文本 → OpenAI-compatible Qwen TTS（PCM SSE）代理。
func (s *Server) handleTTS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	if s.useStepTTS() {
		s.handleStepTTS(w, r)
		return
	}
	key := strings.TrimSpace(s.getenv("OPENAI_NEXT_API_KEY"))
	if key == "" {
		httpx.JSON(w, 503, map[string]any{
			"error":    "QWEN_TTS_NOT_CONFIGURED",
			"message":  "服务端未配置 OPENAI_NEXT_API_KEY，语音合成不可用，将降级为浏览器语音/文字",
			"fallback": "webspeech-tts",
		})
		return
	}
	ttsEndpoint := openAINextSpeechEndpoint
	ttsModel := strings.TrimSpace(s.getenv("QWEN_TTS_MODEL"))
	if ttsModel == "" {
		ttsModel = "qwen3-tts-flash"
	}
	body := httpx.ReadBodyJSON(r)
	text := strings.TrimSpace(bodyString(body, "text"))
	voiceID := strings.TrimSpace(bodyString(body, "voice_id"))
	if !validQwenVoice(voiceID) {
		voiceID = strings.TrimSpace(s.getenv("QWEN_TTS_VOICE"))
	}
	if voiceID == "" {
		voiceID = "Cherry"
	}
	if text == "" {
		httpx.Err(w, 400, "text 必填")
		return
	}
	if len([]rune(text)) > 600 {
		httpx.Err(w, 400, "text 超过 Qwen3-TTS-Flash 的 600 字上限")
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
	rate := 1.0
	if f, ok := bodyFloat(body, "rate"); ok && !math.IsNaN(f) {
		rate = math.Min(2, math.Max(0.5, f))
	}
	upstream := map[string]any{
		"model": ttsModel, "input": text, "voice": voiceID,
		"response_format": "pcm", "speed": rate, "stream_format": "sse",
	}
	raw, _ := json.Marshal(upstream)
	cacheable := rate == 1 && (text == hostWelcome || text == hostInvite)
	if cacheable {
		s.hostAudio.mu.RLock()
		clip := s.hostAudio.clips[string(raw)]
		s.hostAudio.mu.RUnlock()
		if len(clip) > 0 {
			w.Header().Set("X-Host-Audio", "hit")
			sendEncodedAudio(w, clip)
			return
		}
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, ttsEndpoint, bytes.NewReader(raw))
	if err != nil {
		httpx.JSON(w, 502, map[string]any{"error": "TTS_UPSTREAM_UNREACHABLE", "message": err.Error()})
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	// 不限制 Accept：该网关对 PCM/SSE Accept 会误走 JSON 解析分支并返回 500。
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		httpx.JSON(w, 502, map[string]any{"error": "TTS_UPSTREAM_UNREACHABLE", "message": err.Error()})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text, _ := io.ReadAll(io.LimitReader(resp.Body, 4000))
		msg := strings.TrimSpace(string(text))
		if msg == "" {
			msg = "HTTP " + resp.Status
		}
		httpx.JSON(w, 502, map[string]any{"error": "TTS_UPSTREAM_FAILED", "message": msg})
		return
	}
	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	// 网关可能忽略 response_format=pcm，返回完整 MP3。保留真实编码，交给浏览器解码。
	if strings.Contains(contentType, "audio/mpeg") || strings.Contains(contentType, "audio/mp3") || strings.Contains(contentType, "audio/wav") {
		audio, readErr := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024+1))
		if readErr != nil || len(audio) == 0 || len(audio) > 16*1024*1024 {
			httpx.Err(w, 502, "语音上游未返回有效音频或超过大小限制")
			return
		}
		if cacheable {
			s.hostAudio.mu.Lock()
			if s.hostAudio.clips == nil || len(s.hostAudio.clips) >= 8 {
				s.hostAudio.clips = make(map[string][]byte)
			}
			s.hostAudio.clips[string(raw)] = audio
			s.hostAudio.mu.Unlock()
		}
		sendEncodedAudio(w, audio)
		return
	}
	if !strings.Contains(contentType, "text/event-stream") &&
		!strings.Contains(contentType, "audio/pcm") &&
		!strings.Contains(contentType, "application/octet-stream") {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		httpx.JSON(w, 502, map[string]any{"error": "TTS_UNSUPPORTED_STREAM_FORMAT", "message": "上游没有返回 PCM 音频流（Content-Type: " + contentType + ")"})
		return
	}
	sse := httpx.NewSSEWriter(w)
	if !strings.Contains(contentType, "text/event-stream") {
		// OpenAI-compatible stream_format=audio 返回原始分块音频；
		// 统一封装为本地 SSE delta，前端始终按 PCM16 分片播放。
		chunk := make([]byte, 32*1024)
		carry := []byte(nil)
		for {
			n, readErr := resp.Body.Read(chunk)
			if n > 0 {
				data := append(carry, chunk[:n]...)
				usable := len(data) &^ 1 // PCM16 每样本两字节，保留跨网络块的半个采样
				if usable > 0 {
					sse.Send("delta", map[string]any{"audio": base64.StdEncoding.EncodeToString(data[:usable])})
				}
				carry = append(carry[:0], data[usable:]...)
			}
			if readErr == io.EOF {
				break
			}
			if readErr != nil {
				sse.Send("error", map[string]any{"message": readErr.Error()})
				break
			}
		}
		if len(carry) > 0 {
			sse.Send("error", map[string]any{"message": "上游 PCM 流结束在不完整采样"})
		}
		sse.Send("done", map[string]any{})
		sse.Close()
		return
	}
	err = pipeUpstreamSSE(resp.Body, func(payload string) {
		var data struct {
			Type   string `json:"type"`
			Audio  string `json:"audio"`
			Delta  string `json:"delta"`
			Output struct {
				Audio struct {
					Data string `json:"data"`
				} `json:"audio"`
			} `json:"output"`
			Message string `json:"message"`
			Error   struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(payload), &data) != nil {
			return
		}
		audio := data.Audio
		if audio == "" {
			audio = data.Delta
		}
		if audio == "" {
			audio = data.Output.Audio.Data
		}
		switch {
		case audio != "":
			sse.Send("delta", map[string]any{"audio": audio})
		case data.Type == "speech.audio.done" || data.Type == "done" || data.Type == "audio.done":
			sse.Send("done", map[string]any{})
		case data.Type == "speech.audio.error" || data.Type == "error":
			msg := data.Message
			if msg == "" {
				msg = data.Error.Message
			}
			if msg == "" {
				msg = "TTS 上游错误"
			}
			sse.Send("error", map[string]any{"message": msg})
		}
	})
	if err != nil {
		sse.Send("error", map[string]any{"message": err.Error()})
	}
	sse.Close()
}

// handleRealtimeToken POST /api/realtime-token：签发 Realtime 短时凭证。
func (s *Server) handleRealtimeToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w)
		return
	}
	key := s.stepfunKey()
	if key == "" {
		httpx.JSON(w, 503, map[string]any{
			"error":    "STEPFUN_NOT_CONFIGURED",
			"message":  "服务端未配置 STEPFUN_API_KEY，实时语音不可用，将降级为按键说话/手动输入",
			"fallback": "push-to-talk",
		})
		return
	}
	issued, err := stepfun.IssueToken(key, "realtime", nil)
	if err != nil {
		httpx.Err(w, 500, err.Error())
		return
	}
	endpoint, model := stepfun.RealtimeTarget(s.getenv)
	payload := map[string]any{
		"token": issued.Token, "expires_in": issued.ExpiresIn, "expires_at": issued.ExpiresAt,
		"endpoint": endpoint, "model": model,
	}
	// Send the backend authority, not the static frontend hostname. Caddy and the
	// fixed HTTP proxy preserve this Host; www:8443 belongs to Vercel, not ECS.
	if raw := strings.TrimSpace(s.getenv("REALTIME_WS_PORT")); raw != "" {
		if port, err := strconv.Atoi(raw); err == nil && port > 0 && port <= 65535 {
			payload["ws_port"] = port
			host := r.Host
			if h, _, err := net.SplitHostPort(host); err == nil {
				host = h
			}
			host = strings.Trim(host, "[]")
			if host != "" {
				payload["ws_url"] = (&url.URL{Scheme: "wss", Host: net.JoinHostPort(host, strconv.Itoa(port)), Path: "/api/realtime"}).String()
			}
		}
	}
	httpx.JSON(w, 200, payload)
}

// Accept only verified Qwen voice identifiers, never legacy provider names.
func validQwenVoice(v string) bool {
	switch v {
	case "Cherry", "Serena", "Ethan", "Chelsie":
		return true
	}
	return false
}
