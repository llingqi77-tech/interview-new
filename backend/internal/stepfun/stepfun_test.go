package stepfun

import (
	"strings"
	"testing"
)

func TestIssueVerifyRoundtrip(t *testing.T) {
	issued, err := IssueToken("secret-key", "realtime", nil)
	if err != nil {
		t.Fatal(err)
	}
	if issued.ExpiresIn != 900 || issued.ExpiresAt <= issued.ExpiresIn {
		t.Fatalf("TTL 字段异常: %+v", issued)
	}
	ok, payload := VerifyToken("secret-key", issued.Token)
	if !ok || payload["scope"] != "realtime" {
		t.Fatalf("校验失败: ok=%v payload=%v", ok, payload)
	}
}

func TestVerifyRejects(t *testing.T) {
	issued, _ := IssueToken("secret-key", "asr", map[string]string{"voice_id": "v1"})
	if ok, _ := VerifyToken("wrong-key", issued.Token); ok {
		t.Fatal("错误密钥竟然通过")
	}
	if ok, _ := VerifyToken("secret-key", ""); ok {
		t.Fatal("空 token 竟然通过")
	}
	parts := strings.SplitN(issued.Token, ".", 2)
	tampered := parts[0] + ".AAAA" + parts[1][4:]
	if ok, _ := VerifyToken("secret-key", tampered); ok {
		t.Fatal("篡改签名竟然通过")
	}
	if ok, _ := VerifyToken("", issued.Token); ok {
		t.Fatal("未配置密钥竟然通过")
	}
}

func TestIssueRequiresKey(t *testing.T) {
	if _, err := IssueToken("  ", "asr", nil); err == nil {
		t.Fatal("空密钥竟然签发成功")
	}
}

func TestRealtimeTargetOverride(t *testing.T) {
	env := map[string]string{
		"STEPFUN_REALTIME_ENDPOINT": "wss://custom.example/v1/realtime",
		"STEPFUN_REALTIME_MODEL":    "step-audio-2-mini",
	}
	get := func(k string) string { return env[k] }
	ep, model := RealtimeTarget(get)
	if ep != "wss://custom.example/v1/realtime" || model != "step-audio-2-mini" {
		t.Fatalf("覆盖失效: %s %s", ep, model)
	}
	ep, model = RealtimeTarget(func(string) string { return "" })
	if ep != "wss://api.stepfun.com/step_plan/v1/realtime" || model != "stepaudio-2.5-realtime" {
		t.Fatalf("Step Plan 默认值失效: %s %s", ep, model)
	}
}

func TestASRStreamTargetOverride(t *testing.T) {
	get := func(key string) string {
		switch key {
		case "STEPFUN_ASR_STREAM_ENDPOINT":
			return "wss://custom.example/v1/realtime/asr/stream"
		case "STEPFUN_ASR_STREAM_MODEL":
			return "stepaudio-2.5-asr-stream"
		default:
			return ""
		}
	}
	ep, model := ASRStreamTarget(get)
	if ep != "wss://custom.example/v1/realtime/asr/stream" || model != "stepaudio-2.5-asr-stream" {
		t.Fatalf("unexpected ASR stream target: %s %s", ep, model)
	}
	ep, model = ASRStreamTarget(func(string) string { return "" })
	if ep != Config.ASRStream.Endpoint || model != Config.ASRStream.Model {
		t.Fatalf("unexpected ASR stream defaults: %s %s", ep, model)
	}
}

func TestLegacyAndTTSTargets(t *testing.T) {
	legacyEndpoint, legacyModel := LegacyRealtimeTarget(func(string) string { return "" })
	if legacyEndpoint != "wss://api.stepfun.com/v1/realtime" || legacyModel != "step-audio-2-mini" {
		t.Fatalf("unexpected legacy target: %s %s", legacyEndpoint, legacyModel)
	}
	ttsEndpoint, ttsModel := TTSRealtimeTarget(func(string) string { return "" })
	if ttsEndpoint != "wss://api.stepfun.com/v1/realtime" || ttsModel != "step-audio-2-mini" {
		t.Fatalf("unexpected TTS target: %s %s", ttsEndpoint, ttsModel)
	}
}

func TestASRTargetOverride(t *testing.T) {
	env := map[string]string{
		"STEPFUN_ASR_ENDPOINT": "https://custom.example/v1/audio/asr/sse",
		"STEPFUN_ASR_MODEL":    "stepaudio-2.5-asr",
	}
	get := func(k string) string { return env[k] }
	ep, model := ASRTarget(get)
	if ep != "https://custom.example/v1/audio/asr/sse" || model != "stepaudio-2.5-asr" {
		t.Fatalf("覆盖失效: %s %s", ep, model)
	}
	ep, model = ASRTarget(func(string) string { return "" })
	if ep != Config.ASR.Endpoint || model != Config.ASR.Model {
		t.Fatal("默认值失效")
	}
}

func TestTTSTargetOverride(t *testing.T) {
	env := map[string]string{
		"STEPFUN_TTS_ENDPOINT": "https://custom.example/v1/audio/speech",
		"STEPFUN_TTS_MODEL":    "stepaudio-2.5-tts",
	}
	get := func(k string) string { return env[k] }
	ep, model := TTSTarget(get)
	if ep != "https://custom.example/v1/audio/speech" || model != "stepaudio-2.5-tts" {
		t.Fatalf("覆盖失效: %s %s", ep, model)
	}
	ep, model = TTSTarget(func(string) string { return "" })
	if ep != Config.TTS.Endpoint || model != Config.TTS.Model {
		t.Fatal("默认值失效")
	}
}
