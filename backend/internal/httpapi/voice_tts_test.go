package httpapi

import (
	"interview/backend/internal/config"
	"interview/backend/internal/hot"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type voiceTransport func(*http.Request) (*http.Response, error)

func (f voiceTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestSpeechGatewayReturnsMP3DespitePCMRequest(t *testing.T) {
	t.Setenv("OPENAI_NEXT_API_KEY", "test-voice-key")
	previous := http.DefaultClient
	defer func() { http.DefaultClient = previous }()
	http.DefaultClient = &http.Client{Transport: voiceTransport(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Accept") != "" {
			t.Error("gateway rejects restrictive Accept")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"audio/mpeg"}}, Body: io.NopCloser(strings.NewReader("ID3audio"))}, nil
	})}
	s := &Server{Config: config.NewStore(""), Limiter: hot.NewLimiter()}
	w := httptest.NewRecorder()
	s.handleTTS(w, httptest.NewRequest("POST", "/api/tts", strings.NewReader(`{"text":"欢迎参加面试"}`)))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"encoding":"encoded"`) || !strings.Contains(w.Body.String(), `SUQzYXVkaW8=`) {
		t.Fatalf("MP3 must reach browser with correct encoding: status=%d body=%s", w.Code, w.Body.String())
	}
}
