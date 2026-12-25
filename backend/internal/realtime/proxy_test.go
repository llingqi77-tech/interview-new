package realtime

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"

	"interview/backend/internal/stepfun"
)

// 回归：1004/1005/1006 是协议保留值，不能作为可发送的关闭码；
// 1000-1014 与 3000-4999 才是合法区间。
func TestIsValidCloseCode(t *testing.T) {
	valid := []int{1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 4000, 4999}
	for _, c := range valid {
		if !IsValidCloseCode(c) {
			t.Fatalf("%d 应合法", c)
		}
	}
	invalid := []int{0, 999, 1004, 1005, 1006, 1015, 1016, 2999, 5000, -1}
	for _, c := range invalid {
		if IsValidCloseCode(c) {
			t.Fatalf("%d 应非法", c)
		}
	}
}

// 回归：上游发来的非法 close 帧必须映射成 1011，否则 gorilla 写帧会报错、
// 浏览器侧连接挂住不关。
func TestSanitizeCloseFrame(t *testing.T) {
	if code, reason := SanitizeCloseFrame(1000, "bye"); code != 1000 || reason != "bye" {
		t.Fatalf("合法帧不该被改动: %d %q", code, reason)
	}
	if code, _ := SanitizeCloseFrame(1005, "reserved"); code != websocket.CloseInternalServerErr {
		t.Fatalf("1005 应映射 1011，实际 %d", code)
	}
	if code, _ := SanitizeCloseFrame(1006, "abnormal"); code != websocket.CloseInternalServerErr {
		t.Fatalf("1006 应映射 1011，实际 %d", code)
	}
	if code, _ := SanitizeCloseFrame(999, "bad"); code != websocket.CloseInternalServerErr {
		t.Fatalf("999 应映射 1011，实际 %d", code)
	}

	// reason 上限 123 字节（控制帧载荷 125 字节 - 2 字节 code）。
	long := strings.Repeat("a", 124)
	if _, reason := SanitizeCloseFrame(1000, long); reason != "" {
		t.Fatalf("超长 reason 应丢弃，实际长度 %d", len(reason))
	}
	exact := strings.Repeat("a", 123)
	if _, reason := SanitizeCloseFrame(1000, exact); reason != exact {
		t.Fatalf("123 字节 reason 应保留，实际长度 %d", len(reason))
	}
}

// 回归：未配置 STEPFUN_API_KEY 时必须 503，不能把请求升级成 WS 再挂住。
func TestHandleRequiresStepfunKey(t *testing.T) {
	p := NewProxy(func(string) string { return "" })
	ts := httptest.NewServer(http.HandlerFunc(p.Handle))
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/realtime?token=x")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("未配置 key 应 503，实际 %d", resp.StatusCode)
	}
	if p.Active() != 0 {
		t.Fatalf("失败路径不该增加活跃计数，实际 %d", p.Active())
	}
}

// 回归：token 校验失败必须 401（短时凭证是唯一的准入闸门）。
func TestHandleRejectsBadToken(t *testing.T) {
	p := NewProxy(func(k string) string {
		if k == "STEPFUN_API_KEY" {
			return "sk-test-key"
		}
		return ""
	})
	ts := httptest.NewServer(http.HandlerFunc(p.Handle))
	defer ts.Close()

	for _, token := range []string{"", "bogus", "sk-test-key.deadbeef"} {
		resp, err := http.Get(ts.URL + "/api/realtime?token=" + token)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("token=%q 应 401，实际 %d", token, resp.StatusCode)
		}
	}
	if p.Active() != 0 {
		t.Fatalf("鉴权失败不该增加活跃计数，实际 %d", p.Active())
	}
}

func TestHandleRejectsTokenSignedWithSharedTTSKey(t *testing.T) {
	p := NewProxy(func(k string) string {
		switch k {
		case "STEPFUN_API_KEY":
			return "tts-key"
		case "STEPFUN_REALTIME_API_KEY":
			return "realtime-key"
		default:
			return ""
		}
	})
	ts := httptest.NewServer(http.HandlerFunc(p.Handle))
	defer ts.Close()
	issued, err := stepfun.IssueToken("tts-key", "realtime", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Get(ts.URL + "/api/realtime?token=" + issued.Token)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("shared TTS key must not authenticate realtime proxy: %d", resp.StatusCode)
	}
}

// 回归：活跃连接计数是热路径路由状态，必须从 0 起且并发安全。
func TestActiveCounter(t *testing.T) {
	p := NewProxy(func(string) string { return "" })
	if p.Active() != 0 {
		t.Fatalf("初始活跃数应为 0，实际 %d", p.Active())
	}
	p.active.Add(1)
	p.active.Add(1)
	if p.Active() != 2 {
		t.Fatalf("应为 2，实际 %d", p.Active())
	}
	p.active.Add(-2)
	if p.Active() != 0 {
		t.Fatalf("应回到 0，实际 %d", p.Active())
	}
}
