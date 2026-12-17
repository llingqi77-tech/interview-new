package httpapi

import (
	"encoding/base64"
	"encoding/json"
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
	calls := 0
	http.DefaultClient = &http.Client{Transport: voiceTransport(func(r *http.Request) (*http.Response, error) {
		calls++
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
	for _, line := range []string{hostWelcome, hostInvite, hostWelcome, hostInvite, "欢迎参加面试"} {
		r := httptest.NewRequest("POST", "/api/tts", strings.NewReader(`{"text":"`+line+`"}`))
		s.handleTTS(httptest.NewRecorder(), r)
	}
	if calls != 4 {
		t.Fatalf("expected hits only for both public scripts, upstream calls=%d", calls)
	}
}

func TestManualRecording(t *testing.T) {
	t.Setenv("OPENAI_NEXT_API_KEY", "test")
	prev := http.DefaultClient
	defer func() { http.DefaultClient = prev }()
	http.DefaultClient = &http.Client{Transport: voiceTransport(func(r *http.Request) (*http.Response, error) {
		f, h, err := r.FormFile("file")
		if err != nil || h.Filename != "recording.webm" || r.FormValue("model") != "whisper-1" {
			t.Fatal("invalid recording request")
		}
		f.Close()
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"text":"大家好"}`))}, nil
	})}
	s := &Server{Config: config.NewStore(""), Limiter: hot.NewLimiter()}
	w := httptest.NewRecorder()
	audio := base64.StdEncoding.EncodeToString(append([]byte{0x1a, 0x45, 0xdf, 0xa3}, []byte("recording")...))
	s.handleASR(w, httptest.NewRequest("POST", "/api/asr", strings.NewReader(`{"audio":"`+audio+`"}`)))
	if !strings.Contains(w.Body.String(), "大家好") {
		t.Fatal(w.Body.String())
	}
}

func TestRoleVoicesReachGatewayAndCacheSeparately(t *testing.T) {
	t.Setenv("OPENAI_NEXT_API_KEY", "test")
	previous := http.DefaultClient
	defer func() { http.DefaultClient = previous }()
	voices := []string{}
	http.DefaultClient = &http.Client{Transport: voiceTransport(func(r *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(r.Body)
		var payload map[string]any
		json.Unmarshal(raw, &payload)
		voices = append(voices, payload["voice"].(string))
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"audio/mpeg"}}, Body: io.NopCloser(strings.NewReader("ID3audio"))}, nil
	})}
	s := &Server{Config: config.NewStore(""), Limiter: hot.NewLimiter()}
	for _, voice := range []string{"Serena", "Ethan", "Cherry", "Chelsie", "Serena"} {
		w := httptest.NewRecorder()
		s.handleTTS(w, httptest.NewRequest("POST", "/api/tts", strings.NewReader(`{"text":"`+hostWelcome+`","voice_id":"`+voice+`"}`)))
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	if strings.Join(voices, ",") != "Serena,Ethan,Cherry,Chelsie" {
		t.Fatalf("role voices or cache crossed: %v", voices)
	}
}
