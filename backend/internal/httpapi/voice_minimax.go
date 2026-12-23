package httpapi

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strings"
	"time"

	"interview/backend/internal/httpx"
)

const miniMaxASREndpoint = "https://api.minimax.io/v1/speech_to_text"

func (s *Server) transcribeMiniMax(w http.ResponseWriter, r *http.Request, key, encoded string, body map[string]any) {
	audio, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(audio) < 12 {
		httpx.Err(w, 400, "录音数据无效")
		return
	}
	if len(audio) > 50*1024*1024 {
		httpx.Err(w, 413, "MiniMax ASR 单段音频不能超过 50 MB")
		return
	}
	format, _ := body["format"].(map[string]any)
	ext, contentType := miniMaxAudioType(audio, format)
	var upstream bytes.Buffer
	form := multipart.NewWriter(&upstream)
	model := strings.TrimSpace(s.getenv("MINIMAX_ASR_MODEL"))
	if model == "" {
		model = "asr-1.0"
	}
	_ = form.WriteField("model", model)
	_ = form.WriteField("stream", "true")
	_ = form.WriteField("response_format", "json")
	partHeader := make(textproto.MIMEHeader)
	partHeader.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="segment.%s"`, ext))
	partHeader.Set("Content-Type", contentType)
	part, err := form.CreatePart(partHeader)
	if err != nil {
		httpx.Err(w, 500, "无法创建 MiniMax ASR 请求")
		return
	}
	if _, err = part.Write(audio); err != nil {
		httpx.Err(w, 500, "无法写入 MiniMax ASR 音频")
		return
	}
	if err = form.Close(); err != nil {
		httpx.Err(w, 500, "无法完成 MiniMax ASR 请求")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	baseURL := strings.TrimRight(strings.TrimSpace(s.getenv("MINIMAX_BASE_URL")), "/")
	if baseURL == "" {
		baseURL = "https://api.minimax.io"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/speech_to_text", &upstream)
	if err != nil {
		httpx.Err(w, 500, "无法创建 MiniMax ASR 请求")
		return
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", form.FormDataContentType())
	if language := strings.TrimSpace(bodyString(body, "language")); language != "" {
		req.Header.Set("language", language)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		httpx.JSON(w, 502, map[string]any{"error": "MINIMAX_ASR_UNREACHABLE", "message": "MiniMax ASR 连接失败"})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 1200))
		httpx.JSON(w, 502, map[string]any{"error": "MINIMAX_ASR_FAILED", "status": resp.StatusCode, "message": strings.TrimSpace(string(detail))})
		return
	}
	sse := httpx.NewSSEWriter(w)
	reader := bufio.NewReaderSize(resp.Body, 64*1024)
	fullText := strings.Builder{}
	finished := false
	for !finished {
		line, readErr := reader.ReadString('\n')
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "data:") {
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if payload != "" && payload != "[DONE]" {
				var event struct {
					Delta    string  `json:"delta"`
					Finish   bool    `json:"finish"`
					Duration float64 `json:"duration"`
					Error    *struct {
						Message string `json:"message"`
					} `json:"error"`
				}
				if json.Unmarshal([]byte(payload), &event) == nil {
					if event.Error != nil {
						sse.Send("error", map[string]any{"message": event.Error.Message})
						finished = true
					} else {
						if event.Delta != "" {
							fullText.WriteString(event.Delta)
							sse.Send("delta", map[string]any{"delta": event.Delta})
						}
						if event.Finish {
							sse.Send("done", map[string]any{"text": fullText.String(), "duration": event.Duration})
							finished = true
						}
					}
				}
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				sse.Send("error", map[string]any{"message": "MiniMax ASR SSE 读取失败"})
			} else if !finished {
				sse.Send("done", map[string]any{"text": fullText.String()})
			}
			break
		}
	}
	sse.Close()
}

func miniMaxAudioType(audio []byte, format map[string]any) (ext, contentType string) {
	if len(audio) >= 12 && bytes.HasPrefix(audio, []byte{0x1a, 0x45, 0xdf, 0xa3}) {
		return "webm", "audio/webm"
	}
	if len(audio) >= 4 && string(audio[:4]) == "OggS" {
		return "ogg", "audio/ogg"
	}
	if len(audio) >= 12 && string(audio[:4]) == "RIFF" && string(audio[8:12]) == "WAVE" {
		return "wav", "audio/wav"
	}
	if len(audio) >= 8 && string(audio[4:8]) == "ftyp" {
		return "m4a", "audio/mp4"
	}
	if kind, ok := format["type"].(string); ok {
		switch strings.ToLower(kind) {
		case "mp3":
			return "mp3", "audio/mpeg"
		case "wav":
			return "wav", "audio/wav"
		case "ogg", "opus":
			return "ogg", "audio/ogg"
		}
	}
	return "webm", "audio/webm"
}
