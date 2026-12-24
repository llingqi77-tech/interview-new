package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/gorilla/websocket"

	"interview/backend/internal/stepfun"
)

func probeStepFunRealtime(ctx context.Context, key, endpoint, model string) error {
	target := endpoint + "?model=" + url.QueryEscape(model)
	header := http.Header{}
	header.Set("Authorization", "Bearer "+key)
	conn, resp, err := (&websocket.Dialer{HandshakeTimeout: 8 * time.Second}).DialContext(ctx, target, header)
	if err != nil {
		if resp != nil {
			return fmt.Errorf("%s 握手失败: %s", model, resp.Status)
		}
		return fmt.Errorf("%s 不可达: %w", model, err)
	}
	_ = conn.Close()
	return nil
}

// resolveRealtimeTarget 真实探测首选 Step Plan 2.5，失败时回退到已验证的普通 Realtime。
func (s *Server) resolveRealtimeTarget(r *http.Request, key string) (endpoint, model, route string, err error) {
	primaryEndpoint, primaryModel := stepfun.RealtimeTarget(s.getenv)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	probe := s.RealtimeProbe
	if probe == nil {
		probe = probeStepFunRealtime
	}
	if probeErr := probe(ctx, key, primaryEndpoint, primaryModel); probeErr == nil {
		return primaryEndpoint, primaryModel, "step_plan", nil
	} else {
		err = probeErr
	}

	fallbackEndpoint, fallbackModel := stepfun.LegacyRealtimeTarget(s.getenv)
	if fallbackEndpoint == primaryEndpoint && fallbackModel == primaryModel {
		return "", "", "", err
	}
	if fallbackErr := probe(ctx, key, fallbackEndpoint, fallbackModel); fallbackErr != nil {
		return "", "", "", fmt.Errorf("Step Plan 与回退 Realtime 均不可用: %v; %w", err, fallbackErr)
	}
	return fallbackEndpoint, fallbackModel, "legacy", nil
}
