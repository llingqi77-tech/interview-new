package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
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

// fetchStepPlanStatus 只返回套餐/额度状态，不返回账号 ID、余额或任何密钥。
func fetchStepPlanStatus(ctx context.Context, key, endpoint string) map[string]any {
	target, err := url.Parse(endpoint)
	if err != nil {
		return map[string]any{"error": "invalid realtime endpoint"}
	}
	target.Scheme = "https"
	target.Path = "/step_plan/v1/usage"
	target.RawQuery = ""
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := (&http.Client{Timeout: 8 * time.Second}).Do(req)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	defer resp.Body.Close()
	result := map[string]any{"httpStatus": resp.StatusCode}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		result["error"] = strings.TrimSpace(string(body))
		return result
	}
	var payload struct {
		Plan struct {
			State  string `json:"state"`
			Family string `json:"family"`
			Name   string `json:"name"`
		} `json:"plan"`
		Quota struct {
			State   string  `json:"state"`
			Allowed bool    `json:"allowed"`
			Reason  *string `json:"reason"`
		} `json:"quota"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		result["error"] = "invalid usage response"
		return result
	}
	result["planState"] = payload.Plan.State
	result["planFamily"] = payload.Plan.Family
	result["planName"] = payload.Plan.Name
	result["quotaState"] = payload.Quota.State
	result["quotaAllowed"] = payload.Quota.Allowed
	if payload.Quota.Reason != nil {
		result["quotaReason"] = *payload.Quota.Reason
	}
	return result
}

// resolveRealtimeTarget 真实探测首选 Step Plan 2.5，失败时回退到已验证的普通 Realtime。
func (s *Server) resolveRealtimeTarget(r *http.Request, key string) (endpoint, model, route string, diagnostic map[string]any, err error) {
	primaryEndpoint, primaryModel := stepfun.RealtimeTarget(s.getenv)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	probe := s.RealtimeProbe
	if probe == nil {
		probe = probeStepFunRealtime
	}
	if probeErr := probe(ctx, key, primaryEndpoint, primaryModel); probeErr == nil {
		return primaryEndpoint, primaryModel, "step_plan", nil, nil
	} else {
		err = probeErr
	}
	diagnostic = map[string]any{"preferredError": err.Error()}
	status := s.StepPlanStatus
	if status == nil {
		status = fetchStepPlanStatus
	}
	diagnostic["stepPlan"] = status(ctx, key, primaryEndpoint)

	fallbackEndpoint, fallbackModel := stepfun.LegacyRealtimeTarget(s.getenv)
	if fallbackEndpoint == primaryEndpoint && fallbackModel == primaryModel {
		return "", "", "", diagnostic, err
	}
	if fallbackErr := probe(ctx, key, fallbackEndpoint, fallbackModel); fallbackErr != nil {
		return "", "", "", diagnostic, fmt.Errorf("Step Plan 与回退 Realtime 均不可用: %v; %w", err, fallbackErr)
	}
	return fallbackEndpoint, fallbackModel, "legacy", diagnostic, nil
}
