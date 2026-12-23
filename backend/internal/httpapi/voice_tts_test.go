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

func TestMiniMaxASRMultipartStreamsDeltaAndDone(t *testing.T) {
	t.Setenv("ASR_PROVIDER", "minimax")
	t.Setenv("MINIMAX_API_KEY", "test-minimax-secret")
	previous := http.DefaultClient
	defer func() { http.DefaultClient = previous }()
	var seenModel, seenStream, seenName, seenAuth string
	http.DefaultClient = &http.Client{Transport: voiceTransport(func(r *http.Request) (*http.Response, error) {
		seenAuth = r.Header.Get("Authorization")
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Fatal(err)
		}
		seenModel, seenStream, seenName = r.FormValue("model"), r.FormValue("stream"), r.MultipartForm.File["file"][0].Filename
		body := "data: {\"index\":0,\"delta\":\"你好，\",\"finish\":false}\n\ndata: {\"index\":1,\"delta\":\"世界。\",\"finish\":false}\n\ndata: {\"index\":2,\"delta\":\"\",\"finish\":true,\"duration\":1.2}\n\n"
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	s := &Server{Config: config.NewStore(""), Limiter: hot.NewLimiter()}
	// Minimal complete WebM container signature for route/multipart contract testing.
	audio := base64.StdEncoding.EncodeToString(append([]byte{0x1a, 0x45, 0xdf, 0xa3}, []byte("valid-webm-sample")...))
	w := httptest.NewRecorder()
	s.handleASR(w, httptest.NewRequest(http.MethodPost, "/api/asr", strings.NewReader(`{"audio":"`+audio+`","format":{"type":"webm"},"language":"zh"}`)))
	if w.Code != 200 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	for _, want := range []string{"event: delta", `"delta":"你好，"`, `"delta":"世界。"`, "event: done", `"text":"你好，世界。"`} {
		if !strings.Contains(w.Body.String(), want) {
			t.Errorf("response missing %q: %s", want, w.Body.String())
		}
	}
	if seenModel != "asr-1.0" || seenStream != "true" || seenName != "segment.webm" || seenAuth != "Bearer test-minimax-secret" {
		t.Fatalf("bad upstream request model=%s stream=%s name=%s auth=%s", seenModel, seenStream, seenName, seenAuth)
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
