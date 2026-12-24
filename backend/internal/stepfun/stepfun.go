// Package stepfun 签发/校验 StepFun 短时连接凭证（HMAC-SHA256 + base64url）。
// 前端永不持 key（C9）；凭证 15 分钟短效。
package stepfun

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const TokenTTLSeconds = 15 * 60

// Config 是 StepFun 接入规格（附录 G）。
// Step Plan 账号通过 /step_plan/v1/realtime 使用 stepaudio-2.5-realtime。
// 按量账号仍可用 STEPFUN_REALTIME_ENDPOINT / STEPFUN_REALTIME_MODEL 覆盖。
// 模型名与端点都能用环境变量覆盖：STEPFUN_ASR_MODEL / STEPFUN_TTS_MODEL /
// STEPFUN_REALTIME_MODEL 及对应的 _ENDPOINT。
var Config = struct {
	TTS struct {
		Endpoint string
		Model    string
	}
	ASR struct {
		Endpoint string
		Model    string
	}
	Realtime struct {
		Endpoint string
		Model    string
	}
	ASRStream struct {
		Endpoint string
		Model    string
	}
	LegacyRealtime struct {
		Endpoint string
		Model    string
	}
	TTSRealtime struct {
		Endpoint string
		Model    string
	}
}{
	TTS: struct {
		Endpoint string
		Model    string
	}{
		Endpoint: "https://api.stepfun.com/v1/audio/speech",
		Model:    "stepaudio-2.5-tts",
	},
	ASR: struct {
		Endpoint string
		Model    string
	}{
		Endpoint: "https://api.stepfun.com/v1/audio/asr/sse",
		Model:    "stepaudio-2.5-asr",
	},
	Realtime: struct {
		Endpoint string
		Model    string
	}{
		Endpoint: "wss://api.stepfun.com/step_plan/v1/realtime",
		Model:    "stepaudio-2.5-realtime",
	},
	ASRStream: struct {
		Endpoint string
		Model    string
	}{
		Endpoint: "wss://api.stepfun.com/v1/realtime/asr/stream",
		Model:    "stepaudio-2.5-asr-stream",
	},
	LegacyRealtime: struct {
		Endpoint string
		Model    string
	}{
		Endpoint: "wss://api.stepfun.com/v1/realtime",
		Model:    "step-audio-2-mini",
	},
	TTSRealtime: struct {
		Endpoint string
		Model    string
	}{
		Endpoint: "wss://api.stepfun.com/v1/realtime",
		Model:    "step-audio-2-mini",
	},
}

// IssuedToken 与 TS IssuedToken JSON 对齐。
type IssuedToken struct {
	Token     string `json:"token"`
	ExpiresIn int64  `json:"expires_in"`
	ExpiresAt int64  `json:"expires_at"`
}

func sign(payload, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// IssueToken 签发短时凭证。secret 为 STEPFUN_API_KEY（trim 后）。
func IssueToken(secret, scope string, extra map[string]string) (IssuedToken, error) {
	secret = strings.TrimSpace(secret)
	if secret == "" {
		return IssuedToken{}, fmt.Errorf("STEPFUN_API_KEY 未配置（服务端环境变量）")
	}
	now := time.Now().Unix()
	body := map[string]any{"scope": scope, "iat": now, "exp": now + TokenTTLSeconds}
	for k, v := range extra {
		body[k] = v
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return IssuedToken{}, err
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	return IssuedToken{
		Token:     encoded + "." + sign(encoded, secret),
		ExpiresIn: TokenTTLSeconds,
		ExpiresAt: now + TokenTTLSeconds,
	}, nil
}

// VerifyToken 校验凭证（常数时间比较 + 过期检查）。
func VerifyToken(secret, token string) (bool, map[string]any) {
	secret = strings.TrimSpace(secret)
	if secret == "" || token == "" {
		return false, nil
	}
	parts := strings.SplitN(token, ".", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return false, nil
	}
	expected := sign(parts[0], secret)
	if subtle.ConstantTimeCompare([]byte(expected), []byte(parts[1])) != 1 {
		return false, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return false, nil
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return false, nil
	}
	if exp, ok := payload["exp"].(float64); ok && int64(exp) < time.Now().Unix() {
		return false, nil
	}
	return true, payload
}

// RealtimeTarget 运行时解析实时模型/端点（env 覆盖优先）。
func RealtimeTarget(getenv func(string) string) (endpoint, model string) {
	endpoint = strings.TrimSpace(getenv("STEPFUN_REALTIME_ENDPOINT"))
	if endpoint == "" {
		endpoint = Config.Realtime.Endpoint
	}
	model = strings.TrimSpace(getenv("STEPFUN_REALTIME_MODEL"))
	if model == "" {
		model = Config.Realtime.Model
	}
	return endpoint, model
}

// LegacyRealtimeTarget 是已验证可用的普通按量 Realtime 回退路径。
func LegacyRealtimeTarget(getenv func(string) string) (endpoint, model string) {
	endpoint = strings.TrimSpace(getenv("STEPFUN_LEGACY_REALTIME_ENDPOINT"))
	if endpoint == "" {
		endpoint = Config.LegacyRealtime.Endpoint
	}
	model = strings.TrimSpace(getenv("STEPFUN_LEGACY_REALTIME_MODEL"))
	if model == "" {
		model = Config.LegacyRealtime.Model
	}
	return endpoint, model
}

// TTSRealtimeTarget 独立于输入 Realtime：输出型播报不能复用 Step Plan 2.5 Realtime target。
func TTSRealtimeTarget(getenv func(string) string) (endpoint, model string) {
	endpoint = strings.TrimSpace(getenv("STEPFUN_TTS_REALTIME_ENDPOINT"))
	if endpoint == "" {
		endpoint = Config.TTSRealtime.Endpoint
	}
	model = strings.TrimSpace(getenv("STEPFUN_TTS_REALTIME_MODEL"))
	if model == "" {
		model = Config.TTSRealtime.Model
	}
	return endpoint, model
}

// ASRTarget 运行时解析识别模型/端点（env 覆盖优先）。
func ASRTarget(getenv func(string) string) (endpoint, model string) {
	endpoint = strings.TrimSpace(getenv("STEPFUN_ASR_ENDPOINT"))
	if endpoint == "" {
		endpoint = Config.ASR.Endpoint
	}
	model = strings.TrimSpace(getenv("STEPFUN_ASR_MODEL"))
	if model == "" {
		model = Config.ASR.Model
	}
	return endpoint, model
}

// ASRStreamTarget 运行时解析专用双向流式识别模型/端点（env 覆盖优先）。
func ASRStreamTarget(getenv func(string) string) (endpoint, model string) {
	endpoint = strings.TrimSpace(getenv("STEPFUN_ASR_STREAM_ENDPOINT"))
	if endpoint == "" {
		endpoint = Config.ASRStream.Endpoint
	}
	model = strings.TrimSpace(getenv("STEPFUN_ASR_STREAM_MODEL"))
	if model == "" {
		model = Config.ASRStream.Model
	}
	return endpoint, model
}

// TTSTarget 运行时解析合成模型/端点（env 覆盖优先）。
func TTSTarget(getenv func(string) string) (endpoint, model string) {
	endpoint = strings.TrimSpace(getenv("STEPFUN_TTS_ENDPOINT"))
	if endpoint == "" {
		endpoint = Config.TTS.Endpoint
	}
	model = strings.TrimSpace(getenv("STEPFUN_TTS_MODEL"))
	if model == "" {
		model = Config.TTS.Model
	}
	return endpoint, model
}
