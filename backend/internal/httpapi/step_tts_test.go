package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"github.com/gorilla/websocket"
	"interview/backend/internal/config"
	"interview/backend/internal/hot"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestStepRealtimeSpeechStreamsFourRoleVoices(t *testing.T) {
	voices := make(chan string, 4)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-step" {
			t.Error("missing upstream auth")
		}
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		ws.WriteJSON(map[string]any{"type": "session.created"})
		var msg map[string]any
		ws.ReadJSON(&msg)
		session := msg["session"].(map[string]any)
		voices <- session["voice"].(string)
		if session["turn_detection"] != nil {
			t.Error("output must not enable microphone VAD")
		}
		ws.WriteJSON(map[string]any{"type": "session.updated"})
		ws.ReadJSON(&msg)
		raw, _ := json.Marshal(msg)
		if !strings.Contains(string(raw), "验证方案") {
			t.Error("lost requested line")
		}
		ws.ReadJSON(&msg)
		if msg["type"] != "response.create" {
			t.Error("missing speech request")
		}
		ws.WriteJSON(map[string]any{"type": "response.audio.delta", "delta": base64.StdEncoding.EncodeToString([]byte{1, 0, 2, 0})})
		ws.WriteJSON(map[string]any{"type": "response.audio_transcript.delta", "delta": "验证方案"})
		ws.WriteJSON(map[string]any{"type": "response.done", "response": map[string]any{"status": "completed"}})
	}))
	defer upstream.Close()
	t.Setenv("STEPFUN_API_KEY", "test-step")
	t.Setenv("STEPFUN_TTS_REALTIME_ENDPOINT", "ws"+strings.TrimPrefix(upstream.URL, "http"))
	server := &Server{Config: config.NewStore(""), Limiter: hot.NewLimiter()}
	for _, voice := range []string{"elegantgentle-female", "wenrounansheng", "livelybreezy-female", "qingchunshaonv"} {
		w := httptest.NewRecorder()
		server.handleTTS(w, httptest.NewRequest("POST", "/api/tts", strings.NewReader("{\"text\":\"验证方案\",\"voice_id\":\""+voice+"\"}")))
		if w.Code != 200 || !strings.Contains(w.Body.String(), "AQACAA==") || !strings.Contains(w.Body.String(), "event: done") {
			t.Fatalf("no real PCM: %d %s", w.Code, w.Body.String())
		}
	}
	got := []string{<-voices, <-voices, <-voices, <-voices}
	if strings.Join(got, ",") != "elegantgentle-female,wenrounansheng,livelybreezy-female,qingchunshaonv" {
		t.Fatal(got)
	}
}
func TestStepSpeechCancellationClosesProviderConnection(t *testing.T) {
	closed := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, e := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if e != nil {
			return
		}
		defer ws.Close()
		ws.WriteJSON(map[string]any{"type": "session.created"})
		for {
			if _, _, e = ws.ReadMessage(); e != nil {
				close(closed)
				return
			}
		}
	}))
	defer upstream.Close()
	t.Setenv("STEPFUN_API_KEY", "test")
	t.Setenv("STEPFUN_TTS_REALTIME_ENDPOINT", "ws"+strings.TrimPrefix(upstream.URL, "http"))
	s := &Server{Config: config.NewStore(""), Limiter: hot.NewLimiter()}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	s.handleTTS(httptest.NewRecorder(), httptest.NewRequest("POST", "/api/tts", strings.NewReader("{\"text\":\"验证方案\"}")).WithContext(ctx))
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("cancelled speech leaked a connection")
	}
}
