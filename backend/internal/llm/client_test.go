package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 回归：SSRF 防护 —— 设置页允许用户填任意 Base URL，内网/回环/云元数据地址必须拦掉。
func TestIsBlockedHost(t *testing.T) {
	blocked := []string{
		"", "localhost", "api.localhost", "svc.internal",
		"127.0.0.1", "127.1.2.3", "0.0.0.0", "10.0.0.1", "10.255.255.255",
		"192.168.1.1", "172.16.0.1", "172.31.255.255",
		"169.254.169.254", // 云元数据
		"::1", "0:0:0:0:0:0:0:1", "fd00::1", "fe80::1",
	}
	for _, h := range blocked {
		if !isBlockedHost(h) {
			t.Fatalf("%q 应被拦截", h)
		}
	}
	allowed := []string{
		"api.deepseek.com", "api.moonshot.cn", "8.8.8.8", "1.1.1.1",
		"172.15.0.1", "172.32.0.1", "11.0.0.1", "192.169.1.1",
	}
	for _, h := range allowed {
		if isBlockedHost(h) {
			t.Fatalf("%q 不该被拦截", h)
		}
	}
}

// 回归：Base URL 必须是 https、不能带账号密码、不能指向内网。
func TestAssertPublicEndpoint(t *testing.T) {
	ok := []string{
		"https://api.deepseek.com/v1",
		"https://api.moonshot.cn/v1",
		"https://8.8.8.8/v1",
	}
	for _, raw := range ok {
		if _, err := assertPublicEndpoint(raw); err != nil {
			t.Fatalf("%q 应通过: %v", raw, err)
		}
	}

	bad := map[string]string{
		"http://api.deepseek.com/v1":      "明文 http",
		"https://user:pass@api.x.com/v1":  "带账号密码",
		"https://127.0.0.1/v1":            "回环",
		"https://169.254.169.254/latest":  "云元数据",
		"https://localhost:8080/v1":       "localhost",
		"not-a-url":                       "非法 URL",
		"":                                "空串",
	}
	for raw, why := range bad {
		if _, err := assertPublicEndpoint(raw); err == nil {
			t.Fatalf("%q 应被拒绝（%s）", raw, why)
		}
	}
}

// 回归：模型列表去重、去空、排序（前端下拉框按字典序展示）。
func TestNormalizeModelList(t *testing.T) {
	got := NormalizeModelList([]string{"b", "a", "b", "", "  ", "c", "a"})
	want := []string{"a", "b", "c"}
	if len(got) != len(want) {
		t.Fatalf("去重结果不符: %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("去重结果不符: %v want %v", got, want)
		}
	}
	if NormalizeModelList(nil) == nil {
		t.Fatal("nil 输入应回空切片而不是 nil（JSON 要 [] 不要 null）")
	}
}

// 回归：collectModelIDs 兼容 OpenAI 的 {data:[{id}]} 与其它厂商的嵌套形状。
func TestCollectModelIDs(t *testing.T) {
	var out []string
	collectModelIDs(map[string]any{
		"data": []any{
			map[string]any{"id": "m1"},
			map[string]any{"id": "m2"},
			map[string]any{"name": "m3"},
		},
	}, &out, 0)
	if len(out) != 3 {
		t.Fatalf("应收集 3 个模型，实际 %v", out)
	}

	out = nil
	collectModelIDs(map[string]any{"models": []any{"x", "y"}}, &out, 0)
	if len(out) != 2 || out[0] != "x" {
		t.Fatalf("字符串数组形状未处理: %v", out)
	}
}

// 回归：未配置 key 时 Call 必须报错且错误信息含 DEEPSEEK_API_KEY
// （handler 靠这个子串决定回 500 而不是 502）。
func TestCallRequiresAPIKey(t *testing.T) {
	c := NewClient(func(string) string { return "" })
	if c.IsConfigured() {
		t.Fatal("无 key 时 IsConfigured 应为 false")
	}
	_, err := c.Call(context.Background(), "hi", 0.7, "topic")
	if err == nil {
		t.Fatal("无 key 时 Call 应报错")
	}
	if !strings.Contains(err.Error(), "DEEPSEEK_API_KEY") {
		t.Fatalf("错误信息应含 DEEPSEEK_API_KEY，实际 %q", err.Error())
	}
}

// 回归：Call 的请求体形状（OpenAI 兼容）与响应解析。
func TestCallRequestAndResponse(t *testing.T) {
	var gotBody map[string]any
	var gotAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"  你好  "}}]}`))
	}))
	defer upstream.Close()

	c := NewClient(func(k string) string {
		switch k {
		case "DEEPSEEK_API_KEY":
			return "sk-test"
		case "DEEPSEEK_BASE_URL":
			return upstream.URL
		case "DEEPSEEK_MODEL":
			return "test-model"
		}
		return ""
	})
	// httptest 是 http://，绕过 https 校验只在本测试里改 HTTP client 的 base。
	c.HTTP = upstream.Client()

	out, err := c.Call(context.Background(), "prompt-text", 0.7, "topic")
	if err != nil {
		t.Fatalf("Call 失败: %v", err)
	}
	if out != "你好" {
		t.Fatalf("响应应去空白，实际 %q", out)
	}
	if gotAuth != "Bearer sk-test" {
		t.Fatalf("Authorization 头不符: %q", gotAuth)
	}
	if gotBody["model"] != "test-model" {
		t.Fatalf("model 不符: %v", gotBody["model"])
	}
	// 非流式请求不写 stream 字段（OpenAI 默认 false，显式写 false 反而会被某些端点拒）。
	if _, present := gotBody["stream"]; present {
		t.Fatalf("非流式请求不该带 stream 字段，实际 %v", gotBody["stream"])
	}
	msgs, ok := gotBody["messages"].([]any)
	if !ok || len(msgs) != 1 {
		t.Fatalf("messages 形状不符: %v", gotBody["messages"])
	}
	first := msgs[0].(map[string]any)
	if first["role"] != "user" || first["content"] != "prompt-text" {
		t.Fatalf("messages[0] 不符: %v", first)
	}
}

// 回归：上游 4xx/5xx 必须变成错误，不能把错误体当正文返回。
func TestCallUpstreamError(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
	}))
	defer upstream.Close()

	c := NewClient(func(k string) string {
		switch k {
		case "DEEPSEEK_API_KEY":
			return "sk-bad"
		case "DEEPSEEK_BASE_URL":
			return upstream.URL
		}
		return ""
	})
	c.HTTP = upstream.Client()

	if _, err := c.Call(context.Background(), "hi", 0.7, "topic"); err == nil {
		t.Fatal("上游 401 应报错")
	}
}

// 回归：CallStream 必须逐块回调、过滤  thinking 块、返回完整正文。
func TestCallStreamFiltersThink(t *testing.T) {
	chunks := []string{
		`{"choices":[{"delta":{"content":"<thi"}}]}`,
		`{"choices":[{"delta":{"content":"nk>内部推理"}}]}`,
		`{"choices":[{"delta":{"content":"</think>可见回答"}}]}`,
		`{"choices":[{"delta":{"content":"，第二句"}}]}`,
		`[DONE]`,
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		for _, ch := range chunks {
			fmt.Fprintf(w, "data: %s\n\n", ch)
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstream.Close()

	c := NewClient(func(k string) string {
		switch k {
		case "DEEPSEEK_API_KEY":
			return "sk-test"
		case "DEEPSEEK_BASE_URL":
			return upstream.URL
		}
		return ""
	})
	c.HTTP = upstream.Client()

	var deltas []string
	full, err := c.CallStream(context.Background(), "hi", 0.8, func(d string) {
		deltas = append(deltas, d)
	}, "reply")
	if err != nil {
		t.Fatalf("CallStream 失败: %v", err)
	}

	joined := strings.Join(deltas, "")
	if strings.Contains(joined, "内部推理") {
		t.Fatalf("流式回调泄露了 think 内容: %q", joined)
	}
	if !strings.Contains(joined, "可见回答") {
		t.Fatalf("流式回调丢了正文: %q", joined)
	}
	if strings.Contains(full, "内部推理") {
		t.Fatalf("完整正文泄露了 think 内容: %q", full)
	}
	if !strings.Contains(full, "可见回答") || !strings.Contains(full, "第二句") {
		t.Fatalf("完整正文不完整: %q", full)
	}
}

// 回归：ModelFor 的 action 覆盖优先级（DEEPSEEK_MODEL_<ACTION> > DEEPSEEK_MODEL > 默认）。
func TestModelFor(t *testing.T) {
	env := map[string]string{
		"DEEPSEEK_MODEL":       "base-model",
		"DEEPSEEK_MODEL_REPLY": "reply-model",
	}
	c := NewClient(func(k string) string { return env[k] })

	if got := c.ModelFor("reply"); got != "reply-model" {
		t.Fatalf("reply 应走覆盖，实际 %q", got)
	}
	if got := c.ModelFor("topic"); got != "base-model" {
		t.Fatalf("topic 应走基础模型，实际 %q", got)
	}

	c = NewClient(func(string) string { return "" })
	if got := c.ModelFor("topic"); got != DefaultModel {
		t.Fatalf("无配置应回默认模型，实际 %q", got)
	}
}

// 回归：DEEPSEEK_TEMPERATURE 是全局覆盖（Kimi k2/k3 只接受 1，靠它统一压平），
// 未设置时保留调用方请求值。与 TS 的 getTemperature 行为一致。
func TestTemperatureOverride(t *testing.T) {
	c := NewClient(func(k string) string {
		if k == "DEEPSEEK_TEMPERATURE" {
			return "1"
		}
		return ""
	})
	if got := c.temperature(0.3); got != 1 {
		t.Fatalf("环境变量覆盖应生效，实际 %v", got)
	}

	// 非法值回落请求值。
	c = NewClient(func(k string) string {
		if k == "DEEPSEEK_TEMPERATURE" {
			return "not-a-number"
		}
		return ""
	})
	if got := c.temperature(0.3); got != 0.3 {
		t.Fatalf("非法覆盖值应回落请求值，实际 %v", got)
	}

	c = NewClient(func(string) string { return "" })
	if got := c.temperature(0.3); got != 0.3 {
		t.Fatalf("无覆盖时应保留请求值，实际 %v", got)
	}
}

// 回归：DEEPSEEK_MAX_TOKENS 非法值必须回落默认 8192（不能把 0 发给上游）。
func TestMaxTokensFallback(t *testing.T) {
	for _, bad := range []string{"", "0", "-1", "abc"} {
		c := NewClient(func(k string) string {
			if k == "DEEPSEEK_MAX_TOKENS" {
				return bad
			}
			return ""
		})
		if got := c.maxTokens(); got != 8192 {
			t.Fatalf("MAX_TOKENS=%q 应回落 8192，实际 %d", bad, got)
		}
	}
	c := NewClient(func(k string) string {
		if k == "DEEPSEEK_MAX_TOKENS" {
			return "32768"
		}
		return ""
	})
	if got := c.maxTokens(); got != 32768 {
		t.Fatalf("合法覆盖应生效，实际 %d", got)
	}
}

// 回归：analyze 只输出一段 JSON，max_tokens 与超时都应能按 action 单独调，
// 否则报告要么被推理链吃满预算、要么被 180s 的通用超时拖住。
func TestActionScopedMaxTokensAndTimeout(t *testing.T) {
	env := map[string]string{
		"DEEPSEEK_MAX_TOKENS":         "8192",
		"DEEPSEEK_MAX_TOKENS_ANALYZE": "1024",
		"DEEPSEEK_TIMEOUT_MS":         "180000",
		"DEEPSEEK_TIMEOUT_MS_ANALYZE": "45000",
	}
	c := NewClient(func(k string) string { return env[k] })
	if got := c.MaxTokensFor("analyze"); got != 1024 {
		t.Fatalf("analyze 应走覆盖值，实际 %d", got)
	}
	if got := c.MaxTokensFor("reply"); got != 8192 {
		t.Fatalf("reply 应走基础值，实际 %d", got)
	}
	if got := c.TimeoutFor("analyze"); got.Milliseconds() != 45000 {
		t.Fatalf("analyze 超时应走覆盖值，实际 %v", got)
	}
	if got := c.TimeoutFor("reply"); got.Milliseconds() != 180000 {
		t.Fatalf("reply 超时应走基础值，实际 %v", got)
	}

	// 无配置时回落到内置默认值。
	c = NewClient(func(string) string { return "" })
	if got := c.MaxTokensFor("analyze"); got != 8192 {
		t.Fatalf("无配置应回默认 8192，实际 %d", got)
	}
	if got := c.TimeoutFor("analyze"); got != defaultCallTimeout {
		t.Fatalf("无配置应回默认超时，实际 %v", got)
	}
}

// 回归：DEEPSEEK_REASONING 只认 low/medium/high，其它值必须忽略
// （写错一个字母不该把 reasoning_effort 发给不支持它的端点）。
func TestReasoningWhitelist(t *testing.T) {
	for _, bad := range []string{"", "LOW", "max", "true", "1"} {
		c := NewClient(func(k string) string {
			if k == "DEEPSEEK_REASONING" {
				return bad
			}
			return ""
		})
		if got := c.reasoning(); got != "" {
			t.Fatalf("REASONING=%q 应被忽略，实际 %q", bad, got)
		}
	}
	for _, good := range []string{"low", "medium", "high"} {
		c := NewClient(func(k string) string {
			if k == "DEEPSEEK_REASONING" {
				return good
			}
			return ""
		})
		if got := c.reasoning(); got != good {
			t.Fatalf("REASONING=%q 应生效，实际 %q", good, got)
		}
	}
}

func TestInteractiveReasoningPolicy(t *testing.T) {
 cases := []struct{name,base,model,global,reply,action,want string}{
  {"step5 reply","https://api.stepfun.com/v1","step-5","","","reply","low"},
  {"step5 preview reply","https://api.stepfun.com/step_plan/v1","step-5-preview","","","reply","low"},
  {"overseas reply","https://api.stepfun.ai/v1","step-5","","","reply","low"},
  {"analysis unchanged","https://api.stepfun.com/v1","step-5","","","analyze",""},
  {"other model unchanged","https://api.deepseek.com/v1","deepseek-chat","","","reply",""},
  {"other provider unchanged","https://proxy.example/v1","step-5","","","reply",""},
  {"explicit global wins","https://api.stepfun.com/v1","step-5","high","","reply","high"},
  {"action override wins","https://api.stepfun.com/v1","step-5","high","low","reply","low"},
  {"action does not leak to report","https://api.stepfun.com/v1","step-5","high","low","analyze","high"},
 }
 for _,tc:=range cases {t.Run(tc.name,func(t *testing.T){
  values:=map[string]string{"DEEPSEEK_BASE_URL":tc.base,"DEEPSEEK_MODEL":tc.model,"DEEPSEEK_REASONING":tc.global,"DEEPSEEK_REASONING_REPLY":tc.reply}
  client:=NewClient(func(k string)string{return values[k]})
  body:=client.requestBody("short reply",0.8,tc.action,true)
  value,_:=body["reasoning_effort"].(string)
  if value!=tc.want {t.Fatalf("reasoning_effort = %q; want %q",value,tc.want)}
 })}
}
