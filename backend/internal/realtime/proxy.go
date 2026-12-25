// Package realtime 是 StepFun Realtime 的 WSS 透传代理。
// 浏览器 WS 无法带 Authorization 头 → 服务端持 key 建连并双向透传帧。
// 纯传输层：不解析、不修改任何事件；保留文本/二进制帧类型。
package realtime

import (
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"interview/backend/internal/stepfun"
)

// Proxy 持有配置读取函数与路由状态（活跃连接数，内存 atomic）。
type Proxy struct {
	Getenv func(string) string
	active atomic.Int64
	up     websocket.Upgrader
}

func NewProxy(getenv func(string) string) *Proxy {
	return &Proxy{
		Getenv: getenv,
		up: websocket.Upgrader{
			CheckOrigin:     func(*http.Request) bool { return true },
			ReadBufferSize:  64 * 1024,
			WriteBufferSize: 64 * 1024,
		},
	}
}

// Active 返回当前活跃代理连接数（热路径路由状态）。
func (p *Proxy) Active() int64 { return p.active.Load() }

// IsValidCloseCode ws 合法可发送的关闭码（1005/1006 是协议保留值）。
func IsValidCloseCode(code int) bool {
	return (code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006) ||
		(code >= 3000 && code <= 4999)
}

// SanitizeCloseFrame 消毒上游 close 帧：非法 code 映射 1011；reason 超 123 字节丢弃。
func SanitizeCloseFrame(code int, reason string) (int, string) {
	safe := code
	if !IsValidCloseCode(code) {
		safe = websocket.CloseInternalServerErr
	}
	if len(reason) > 123 {
		reason = ""
	}
	return safe, reason
}

func closeWith(c *websocket.Conn, code int, reason string) {
	_ = c.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(code, reason), time.Now().Add(2*time.Second))
}

const (
	proxyPingInterval = 30 * time.Second
	proxyReadTimeout  = 90 * time.Second
)

func configureKeepalive(c *websocket.Conn) {
	_ = c.SetReadDeadline(time.Now().Add(proxyReadTimeout))
	c.SetPongHandler(func(string) error {
		return c.SetReadDeadline(time.Now().Add(proxyReadTimeout))
	})
}

func pingUntil(c *websocket.Conn, stop <-chan struct{}) {
	ticker := time.NewTicker(proxyPingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if err := c.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
				return
			}
		case <-stop:
			return
		}
	}
}

// Handle 处理 /api/realtime?token=<短时凭证> 的 upgrade 请求。
func (p *Proxy) Handle(w http.ResponseWriter, r *http.Request) {
	p.handle(w, r, func(getenv func(string) string, payload map[string]any) string {
		endpoint, model := stepfun.RealtimeTarget(getenv)
		if value, ok := payload["endpoint"].(string); ok && strings.TrimSpace(value) != "" {
			endpoint = strings.TrimSpace(value)
		}
		if value, ok := payload["model"].(string); ok && strings.TrimSpace(value) != "" {
			model = strings.TrimSpace(value)
		}
		return endpoint + "?model=" + url.QueryEscape(model)
	})
}

// HandleASRStream 处理 /api/asr-stream?token=<短时凭证> 的 upgrade 请求。
// StepFun 专用流式 ASR 的模型在 session.update 中指定，不走 Realtime 的 query model。
func (p *Proxy) HandleASRStream(w http.ResponseWriter, r *http.Request) {
	p.handle(w, r, func(getenv func(string) string, _ map[string]any) string {
		endpoint, _ := stepfun.ASRStreamTarget(getenv)
		return endpoint
	})
}

func (p *Proxy) handle(w http.ResponseWriter, r *http.Request, target func(func(string) string, map[string]any) string) {
	key := strings.TrimSpace(p.Getenv("STEPFUN_REALTIME_API_KEY"))
	if key == "" {
		key = strings.TrimSpace(p.Getenv("STEPFUN_API_KEY"))
	}
	if key == "" {
		http.Error(w, "STEPFUN_NOT_CONFIGURED", http.StatusServiceUnavailable)
		return
	}
	token := r.URL.Query().Get("token")
	ok, payload := stepfun.VerifyToken(key, token)
	if !ok {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	client, err := p.up.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade 已写错误响应
	}
	p.active.Add(1)
	defer p.active.Add(-1)
	defer client.Close()

	dialer := websocket.Dialer{HandshakeTimeout: 15 * time.Second, ReadBufferSize: 64 * 1024, WriteBufferSize: 64 * 1024}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+key)
	upstream, resp, err := dialer.DialContext(r.Context(), target(p.Getenv, payload), header)
	if err != nil {
		// 上游并发槽满时直接回 HTTP 429：必须关掉浏览器侧，否则连接挂住。
		reason := "upstream error"
		if resp != nil {
			reason = "upstream http " + resp.Status
			slog.Warn("realtime-proxy upstream handshake", "status", resp.StatusCode)
		}
		closeWith(client, websocket.CloseInternalServerErr, reason)
		return
	}
	defer upstream.Close()
	configureKeepalive(client)
	configureKeepalive(upstream)
	stopKeepalive := make(chan struct{})
	defer close(stopKeepalive)
	go pingUntil(client, stopKeepalive)
	go pingUntil(upstream, stopKeepalive)

	done := make(chan struct{}, 2)

	// 上游 → 客户端（保留帧类型；close 帧消毒后转发）
	go func() {
		defer func() { done <- struct{}{} }()
		for {
			mt, data, err := upstream.ReadMessage()
			if err != nil {
				code, reason := websocket.CloseInternalServerErr, ""
				if ce, ok := err.(*websocket.CloseError); ok {
					code, reason = SanitizeCloseFrame(ce.Code, ce.Text)
				}
				closeWith(client, code, reason)
				return
			}
			if err := client.WriteMessage(mt, data); err != nil {
				return
			}
		}
	}()

	// 客户端 → 上游（文本帧不能改成二进制，否则上游丢 JSON 事件）
	go func() {
		defer func() { done <- struct{}{} }()
		for {
			mt, data, err := client.ReadMessage()
			if err != nil {
				code, reason := websocket.CloseNormalClosure, ""
				if ce, ok := err.(*websocket.CloseError); ok {
					code, reason = SanitizeCloseFrame(ce.Code, ce.Text)
				}
				closeWith(upstream, code, reason)
				return
			}
			if err := upstream.WriteMessage(mt, data); err != nil {
				return
			}
		}
	}()

	<-done // 任一方向结束即拆链路（defer 关闭两侧）
}
