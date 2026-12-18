package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"strings"
	"time"

	"interview/backend/internal/httpx"
)

func transcribeRecording(w http.ResponseWriter, r *http.Request, key, audio string) {
	data, err := base64.StdEncoding.DecodeString(audio)
	if err != nil || len(data) < 12 {
		httpx.Err(w, 400, "录音数据无效")
		return
	}
	var ext string
	switch {
	case bytes.HasPrefix(data, []byte{0x1a, 0x45, 0xdf, 0xa3}):
		ext = "webm"
	case string(data[:4]) == "OggS":
		ext = "ogg"
	case string(data[:4]) == "RIFF":
		ext = "wav"
	case string(data[4:8]) == "ftyp":
		ext = "mp4"
	default:
		httpx.Err(w, 400, "无法识别录音格式")
		return
	}
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	file, err := form.CreateFormFile("file", "recording."+ext)
	if err != nil {
		httpx.Err(w, 500, "无法创建转写请求")
		return
	}
	file.Write(data)
	form.WriteField("model", "whisper-1")
	form.WriteField("language", "zh")
	form.Close()
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	var result struct {
		Text  string `json:"text"`
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	for attempt := 0; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.openai-next.com/v1/audio/transcriptions", bytes.NewReader(buf.Bytes()))
		if err != nil {
			httpx.Err(w, 500, "无法创建转写请求")
			return
		}
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", form.FormDataContentType())
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			httpx.Err(w, 502, "转写服务连接失败")
			return
		}
		result.Text, result.Error.Code = "", ""
		decodeErr := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&result)
		res.Body.Close()
		if res.StatusCode == 200 && decodeErr == nil && result.Error.Code == "" {
			break
		}
		retryable := res.StatusCode == 429 || res.StatusCode >= 500 || result.Error.Code == "upstream_rate_limit"
		if !retryable || attempt >= 1 {
			slog.Warn("recording gateway rejected audio", "status", res.StatusCode, "code", result.Error.Code)
			httpx.Err(w, 502, "录音转写失败")
			return
		}
		select {
		case <-ctx.Done():
			httpx.Err(w, 504, "录音转写超时")
			return
		case <-time.After(700 * time.Millisecond):
		}
	}
	sse := httpx.NewSSEWriter(w)
	sse.Send("done", map[string]any{"text": strings.TrimSpace(result.Text)})
	sse.Close()
}
