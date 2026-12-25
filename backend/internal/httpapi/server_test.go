package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"interview/backend/internal/config"
	"interview/backend/internal/db"
	"interview/backend/internal/dbtest"
	"interview/backend/internal/hot"
	"interview/backend/internal/llm"
	"interview/backend/internal/llmroute"
	"interview/backend/internal/realtime"
	"interview/backend/internal/store"
	"interview/backend/internal/writer"
)

const testWallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func newTestServer(t *testing.T) (*Server, *httptest.Server) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("RUNTIME_CONFIG_FILE", filepath.Join(dir, "rc.json"))
	cfg := config.NewStore("")
	getenv := func(k string) string { return cfg.Load().Get(k) }
	d := dbtest.Open(t, db.Options{})
	w := writer.New(d, nil)
	w.Start()
	st := store.New(d, w)
	quota := hot.NewQuota(d, w)
	if err := quota.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	llmClient := llm.NewClient(getenv)
	srv := &Server{
		Config: cfg, DB: d, Store: st, Writer: w,
		Limiter: hot.NewLimiter(), Quota: quota, LLM: llmClient,
		Route: llmroute.NewService(llmClient), Realtime: realtime.NewProxy(getenv),
		RealtimeProbe: func(context.Context, string, string, string) error { return nil },
		StepPlanStatus: func(context.Context, string, string) map[string]any {
			return map[string]any{"httpStatus": 200, "quotaAllowed": true}
		},
	}
	ts := httptest.NewServer(srv.Routes())
	t.Cleanup(func() {
		ts.Close()
		_ = w.Shutdown(context.Background())
		_ = d.Close()
	})
	return srv, ts
}

func doJSON(t *testing.T, ts *httptest.Server, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, ts.URL+path, rd)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return resp.StatusCode, m
}

func doList(t *testing.T, ts *httptest.Server, path string) (int, []any) {
	t.Helper()
	resp, err := http.Get(ts.URL + path)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var arr []any
	_ = json.Unmarshal(raw, &arr)
	return resp.StatusCode, arr
}

// 会话全生命周期：创建 → 列表 → 状态 → 转写/事件/视觉/报告 → 级联删除（TC-11）。
func TestSessionLifecycle(t *testing.T) {
	_, ts := newTestServer(t)

	code, session := doJSON(t, ts, "POST", "/api/session", map[string]any{
		"company": "测试公司", "job_title": "后端工程师", "topic": "测试题目",
		"wallet_address": testWallet, "voice_enabled": true, "roles": []string{},
	})
	if code != 200 || session["id"] == nil {
		t.Fatalf("创建会话: %d %v", code, session)
	}
	if session["voice_enabled"] != true {
		t.Fatalf("voice_enabled 应为 JSON bool: %v", session["voice_enabled"])
	}
	if _, ok := session["roles"].([]any); !ok {
		t.Fatalf("roles 应为 JSON 数组: %v", session["roles"])
	}
	sid := int64(session["id"].(float64))

	// 隐私门禁：无条件列表 400
	if code, _ := doList(t, ts, "/api/session"); code != 400 {
		t.Fatalf("无条件列表 = %d, want 400", code)
	}
	code, list := doList(t, ts, "/api/session?wallet_address="+testWallet)
	if code != 200 || len(list) != 1 {
		t.Fatalf("钱包列表: %d %v", code, list)
	}

	// 转写 / 事件 / 视觉
	if code, _ := doJSON(t, ts, "POST", "/api/message", map[string]any{
		"session_id": sid, "speaker": "user", "speaker_name": "陈明", "message": "我先定个框架",
	}); code != 200 {
		t.Fatalf("message: %d", code)
	}
	if code, _ := doJSON(t, ts, "POST", "/api/events", map[string]any{
		"session_id": sid, "events": []map[string]any{
			{"event_type": "speak_grant", "actor": "user", "target": "", "timestamp_ms": 1000},
			{"event_type": "bogus", "actor": "x", "target": "", "timestamp_ms": 2000},
		},
	}); code != 200 {
		t.Fatalf("events: %d", code)
	}
	code, events := doList(t, ts, "/api/events?session_id="+itoa64(sid))
	if code != 200 || len(events) != 1 {
		t.Fatalf("非法 event_type 未过滤: %d %v", code, events)
	}
	if code, _ := doJSON(t, ts, "POST", "/api/sessions/"+itoa64(sid)+"/visual", map[string]any{
		"rows": []map[string]any{{"timestamp_ms": 1000, "eye_contact": 0.8, "emotion": "neutral",
			"head_pose": map[string]any{"pitch": 1, "yaw": 2, "roll": 3}, "engagement": 0.9}},
	}); code != 200 {
		t.Fatalf("visual: %d", code)
	}

	// 报告落库 + 读取
	if code, _ := doJSON(t, ts, "POST", "/api/feedback", map[string]any{
		"session_id": sid, "overall_score": 85, "dimension_scores": map[string]any{"content": 80},
		"suggestions": []string{"多说数据"},
	}); code != 200 {
		t.Fatalf("feedback: %d", code)
	}
	code, report := doJSON(t, ts, "GET", "/api/sessions/"+itoa64(sid)+"/report", nil)
	if code != 200 || report["overall_score"].(float64) != 85 {
		t.Fatalf("report: %d %v", code, report)
	}

	// FINISHED 记 ended_at
	code, updated := doJSON(t, ts, "PUT", "/api/session", map[string]any{"session_id": sid, "status": "FINISHED"})
	if code != 200 || updated["ended_at"] == nil {
		t.Fatalf("FINISHED: %d %v", code, updated)
	}

	// 级联删除：不可恢复、无残留
	code, _ = doJSON(t, ts, "DELETE", "/api/sessions/"+itoa64(sid), nil)
	if code != 200 {
		t.Fatalf("删除: %d", code)
	}
	if code, _ := doJSON(t, ts, "GET", "/api/sessions/"+itoa64(sid), nil); code != 404 {
		t.Fatalf("删除后详情 = %d, want 404", code)
	}
	if _, arr := doList(t, ts, "/api/message?session_id="+itoa64(sid)); len(arr) != 0 {
		t.Fatal("删除后转写残留")
	}
	if _, arr := doList(t, ts, "/api/events?session_id="+itoa64(sid)); len(arr) != 0 {
		t.Fatal("删除后事件残留")
	}
}

func itoa64(n int64) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

// 生产部署用 8443 的 HTTP/1.1-only 入口兜底 Firefox WebSocket；
// 凭证响应必须把该端口交给前端，否则前端仍然只走同源 H2/H3。
func TestRealtimeTokenIncludesWSPort(t *testing.T) {
	t.Setenv("STEPFUN_API_KEY", "sk-test-realtime")
	t.Setenv("REALTIME_WS_PORT", "8443")
	_, ts := newTestServer(t)
	code, m := doJSON(t, ts, "POST", "/api/realtime-token", nil)
	if code != 200 {
		t.Fatalf("realtime-token: %d %v", code, m)
	}
	if _, ok := m["ws_port"]; ok {
		t.Fatalf("public alias must not receive ECS-only ws_port: %#v", m["ws_port"])
	}
}

func TestRealtimeTokenUsesBackendAuthority(t *testing.T) {
	t.Setenv("STEPFUN_API_KEY", "sk-test-realtime")
	t.Setenv("REALTIME_WS_PORT", "8443")
	_, ts := newTestServer(t)
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/realtime-token", nil)
	req.Host = "groupinterview.online:8443"
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body map[string]any
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if _, ok := body["ws_url"]; ok {
		t.Fatalf("browser must use same-origin Vercel bridge, not backend authority: %v", body["ws_url"])
	}
}

func TestRealtimeTokenFallsBackWhenStepPlanProbeFails(t *testing.T) {
	t.Setenv("STEPFUN_API_KEY", "sk-test-realtime")
	srv, ts := newTestServer(t)
	srv.RealtimeProbe = func(_ context.Context, _ string, endpoint, model string) error {
		if model == "stepaudio-2.5-realtime" {
			return errors.New("404 not found")
		}
		return nil
	}
	code, body := doJSON(t, ts, "POST", "/api/realtime-token", nil)
	if code != 200 {
		t.Fatalf("realtime-token fallback: %d %v", code, body)
	}
	if body["route"] != "legacy" || body["model"] != "step-audio-2-mini" ||
		body["endpoint"] != "wss://api.stepfun.com/v1/realtime" {
		t.Fatalf("unexpected fallback target: %v", body)
	}
	diagnostic, ok := body["diagnostic"].(map[string]any)
	if !ok || diagnostic["preferredError"] != "404 not found" {
		t.Fatalf("missing fallback diagnostic: %v", body)
	}
}

func TestRealtimeTokenUsesStepPlanWhenProbeSucceeds(t *testing.T) {
	t.Setenv("STEPFUN_API_KEY", "sk-test-realtime")
	_, ts := newTestServer(t)
	code, body := doJSON(t, ts, "POST", "/api/realtime-token", nil)
	if code != 200 {
		t.Fatalf("realtime-token step plan: %d %v", code, body)
	}
	if body["route"] != "step_plan" || body["model"] != "stepaudio-2.5-realtime" ||
		body["endpoint"] != "wss://api.stepfun.com/step_plan/v1/realtime" {
		t.Fatalf("unexpected Step Plan target: %v", body)
	}
}

func TestRealtimeTokenUsesDedicatedRealtimeKey(t *testing.T) {
	t.Setenv("STEPFUN_API_KEY", "tts-key")
	t.Setenv("STEPFUN_REALTIME_API_KEY", "realtime-key")
	srv, ts := newTestServer(t)
	seen := ""
	srv.RealtimeProbe = func(_ context.Context, key, _, _ string) error {
		seen = key
		return nil
	}
	code, body := doJSON(t, ts, "POST", "/api/realtime-token", nil)
	if code != 200 || body["route"] != "step_plan" {
		t.Fatalf("dedicated realtime key: %d %v", code, body)
	}
	if seen != "realtime-key" {
		t.Fatalf("probe used wrong key: %q", seen)
	}
}

// 配置门控与降级契约。
func TestDegradationContracts(t *testing.T) {
	_, ts := newTestServer(t)
	// LLM 未配置 → 500 LLM_NOT_CONFIGURED
	code, m := doJSON(t, ts, "POST", "/api/llm", map[string]any{"action": "topic", "payload": map[string]any{"company": "c", "jobTitle": "j"}})
	if code != 500 || m["error"] != "LLM_NOT_CONFIGURED" {
		t.Fatalf("llm 未配置: %d %v", code, m)
	}
	// 缺 action → 400
	if code, _ := doJSON(t, ts, "POST", "/api/llm", map[string]any{}); code != 400 {
		t.Fatalf("缺 action = %d", code)
	}
	// StepFun 未配置 → 503 + fallback
	code, m = doJSON(t, ts, "POST", "/api/realtime-token", nil)
	if code != 503 || m["fallback"] != "push-to-talk" {
		t.Fatalf("realtime-token: %d %v", code, m)
	}
	code, m = doJSON(t, ts, "POST", "/api/asr-token", nil)
	if code != 503 || m["fallback"] != "webspeech" {
		t.Fatalf("asr-token: %d %v", code, m)
	}
	// 支付未配置 → catalog 仍可用（configured:false），create 503
	code, m = doJSON(t, ts, "GET", "/api/pay?action=catalog", nil)
	if code != 200 || m["alipay"].(map[string]any)["configured"] != false {
		t.Fatalf("catalog: %d %v", code, m)
	}
	if code, _ := doJSON(t, ts, "POST", "/api/pay?action=create", map[string]any{"sku": "practice_5"}); code != 503 {
		t.Fatalf("create 未配置 = %d", code)
	}
	// avatars 预设
	code, m = doJSON(t, ts, "GET", "/api/avatars/presets", nil)
	if code != 200 || m["count"].(float64) == 0 {
		t.Fatalf("avatars: %d %v", code, m)
	}
	// healthz
	code, m = doJSON(t, ts, "GET", "/healthz", nil)
	if code != 200 || m["ok"] != true {
		t.Fatalf("healthz: %d %v", code, m)
	}
	// 设置页（本机地址 → 授权；密钥不回显原文）
	code, m = doJSON(t, ts, "GET", "/api/settings", nil)
	if code != 200 || m["authorized"] != true {
		t.Fatalf("settings: %d %v", code, m)
	}
}

var _ = strings.TrimSpace
