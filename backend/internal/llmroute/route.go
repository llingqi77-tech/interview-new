// Package llmroute 实现 /api/llm 的 action 分发：topic | reply | feedback | analyze。
package llmroute

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync"

	"interview/backend/internal/data"
	"interview/backend/internal/engine"
	"interview/backend/internal/httpx"
	"interview/backend/internal/llm"
	"interview/backend/internal/prompts"
	"interview/backend/internal/types"
)

const (
	TopicTemperature     = 0.7
	ReplyTemperature     = 0.8
	FeedbackTemperature  = 0.3
	analyzeTemperature   = 0.3
	EmptyReplyFallback   = "时间紧迫，我们必须尽快达成共识。"
	TopicFailureFallback = "题目生成失败，请手动输入。"
)

// Service 持有 LLM 客户端（配置快照热读）。
type Service struct {
	LLM *llm.Client

	// semanticCache 缓存面后语义分：key = 完整 prompt，value = *engine.SemanticScores。
	// 同一场面试重试 / 回放时不再重复调用 LLM。
	semanticMu    sync.Mutex
	semanticCache map[string]*engine.SemanticScores
}

func NewService(c *llm.Client) *Service {
	return &Service{LLM: c, semanticCache: make(map[string]*engine.SemanticScores)}
}

// semanticCacheLimit 是语义分缓存上限（超过后整体清空，避免无界增长）。
const semanticCacheLimit = 256

func (s *Service) cachedSemantic(key string) (*engine.SemanticScores, bool) {
	s.semanticMu.Lock()
	defer s.semanticMu.Unlock()
	v, ok := s.semanticCache[key]
	return v, ok
}

func (s *Service) storeSemantic(key string, v *engine.SemanticScores) {
	s.semanticMu.Lock()
	defer s.semanticMu.Unlock()
	if s.semanticCache == nil || len(s.semanticCache) >= semanticCacheLimit {
		s.semanticCache = make(map[string]*engine.SemanticScores)
	}
	s.semanticCache[key] = v
}

// ---- payload 工具 ----

func textField(payload map[string]any, key, fallback string) string {
	v, ok := payload[key]
	if !ok || v == nil {
		return fallback
	}
	if s, ok := v.(string); ok {
		return s
	}
	b, _ := json.Marshal(v)
	return strings.Trim(string(b), `"`)
}

// finiteNumber 只接受有限浮点。NaN/Inf 会让 json.Marshal 直接失败
// （json: unsupported value: +Inf），一旦漏进角色卡就会把整个 SSE done 事件打挂。
func finiteNumber(v any) (float64, bool) {
	f, ok := v.(float64)
	if !ok {
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func numberField(payload map[string]any, key string, fallback float64) float64 {
	if f, ok := finiteNumber(payload[key]); ok {
		return f
	}
	return fallback
}

func stringList(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	var out []string
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func historyOf(v any) []types.HistoryItem {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	raw, _ := json.Marshal(arr)
	var out []types.HistoryItem
	_ = json.Unmarshal(raw, &out)
	return out
}

var topicCleanRe = regexp.MustCompile(`[*#` + "`" + `>]`)

// CleanTopicText 去掉 markdown 符号。
func CleanTopicText(text string) string {
	return strings.TrimSpace(topicCleanRe.ReplaceAllString(text, ""))
}

// ReadPayload 校验 payload 为对象。
func ReadPayload(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

// ---- topic ----

func (s *Service) handleTopic(w http.ResponseWriter, r *http.Request, payload map[string]any, stream bool) {
	company := textField(payload, "company", "")
	jobTitle := textField(payload, "jobTitle", "")
	if company == "" || jobTitle == "" {
		httpx.Err(w, 400, "company 与 jobTitle 必填")
		return
	}
	format := "lgd"
	if payload["format"] == "panel" {
		format = "panel"
	}
	topicType, _ := payload["topicType"].(string)
	prompt := prompts.BuildTopicPrompt(company, jobTitle, prompts.TopicOptions{Format: format, TopicType: topicType})
	if stream {
		sse := httpx.NewSSEWriter(w)
		full, err := s.LLM.CallStream(r.Context(), prompt, TopicTemperature, func(chunk string) {
			sse.Send("delta", map[string]any{"delta": chunk})
		}, "topic")
		if err != nil {
			sse.Send("error", map[string]any{"message": err.Error()})
		} else {
			cleaned := CleanTopicText(full)
			if cleaned == "" {
				cleaned = TopicFailureFallback
			}
			sse.Send("done", map[string]any{"content": cleaned})
		}
		sse.Close()
		return
	}
	full, err := s.LLM.Call(r.Context(), prompt, TopicTemperature, "topic")
	if err != nil {
		throwLlmError(w, err)
		return
	}
	cleaned := CleanTopicText(full)
	if cleaned == "" {
		cleaned = TopicFailureFallback
	}
	httpx.JSON(w, 200, map[string]any{"content": cleaned})
}

func throwLlmError(w http.ResponseWriter, err error) {
	status := 502
	if strings.Contains(err.Error(), "DEEPSEEK_API_KEY") {
		status = 500
	}
	httpx.JSON(w, status, map[string]any{"error": "LLM_CALL_FAILED", "message": err.Error()})
}

// ---- reply ----

// ResolveReplyCard 优先服务端注册表；动态卡做结构校验后使用。
func ResolveReplyCard(payload map[string]any) *types.RoleCard {
	raw, _ := payload["card"].(map[string]any)
	if raw == nil {
		raw = map[string]any{}
	}
	requestedID := textField(raw, "id", "")
	if data.IsHostCard(requestedID) {
		card := data.HostCard
		return &card
	}
	if known := data.FindRoleCard(requestedID); known != nil {
		return known
	}
	return sanitizeCard(raw)
}

func sliceStr(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

func sanitizeCard(raw map[string]any) *types.RoleCard {
	id := textField(raw, "id", "")
	name := textField(raw, "name", "")
	if id == "" || name == "" {
		return nil
	}
	persona, _ := raw["persona"].(map[string]any)
	if persona == nil {
		persona = map[string]any{}
	}
	voice, _ := raw["voice"].(map[string]any)
	if voice == nil {
		voice = map[string]any{}
	}
	behavior, _ := raw["behavior"].(map[string]any)
	if behavior == nil {
		behavior = map[string]any{}
	}
	var traits []string
	for i, t := range stringList(persona["traits"]) {
		if i >= 6 {
			break
		}
		traits = append(traits, t)
	}
	cooperation, ok := finiteNumber(persona["cooperation_level"])
	if !ok {
		cooperation = 0.6
	}
	leadership, ok := finiteNumber(persona["leadership_tendency"])
	if !ok {
		leadership = 0.5
	}
	conflictLevel := "medium"
	if persona["conflict_level"] == "high" || persona["conflict_level"] == "low" {
		conflictLevel = persona["conflict_level"].(string)
	}
	rate, ok := finiteNumber(voice["rate"])
	if !ok {
		rate = 1
	}
	emotionDefault := "neutral"
	if e, ok := voice["emotion_default"].(string); ok {
		switch e {
		case "neutral", "positive", "tense", "serious":
			emotionDefault = e
		}
	}
	speakProb, ok := finiteNumber(behavior["speak_probability"])
	if !ok {
		speakProb = 0.7
	}
	interruptProb, ok := finiteNumber(behavior["interrupt_probability"])
	if !ok {
		interruptProb = 0.3
	}
	avgDuration, ok := finiteNumber(behavior["avg_speak_duration"])
	if !ok {
		avgDuration = 30
	}
	summaryTendency, ok := finiteNumber(behavior["summary_tendency"])
	if !ok {
		summaryTendency = 0.3
	}
	var background *types.CandidateBackground
	if bgRaw, ok := raw["background"].(map[string]any); ok {
		background = &types.CandidateBackground{
			Education:  sliceStr(textField(bgRaw, "education", ""), 16),
			School:     sliceStr(textField(bgRaw, "school", ""), 64),
			Major:      sliceStr(textField(bgRaw, "major", ""), 64),
			Internship: sliceStr(textField(bgRaw, "internship", ""), 128),
		}
	}
	return &types.RoleCard{
		ID:       sliceStr(id, 64),
		Name:     sliceStr(name, 32),
		Industry: sliceStr(textField(raw, "industry", "general"), 32),
		Persona: types.RolePersona{
			Traits:             traits,
			SpeakingStyle:      sliceStr(textField(persona, "speaking_style", "自然口语"), 200),
			ConflictStrategy:   sliceStr(textField(persona, "conflict_strategy", "compromise"), 64),
			CooperationLevel:   cooperation,
			LeadershipTendency: leadership,
			ConflictLevel:      conflictLevel,
		},
		Voice: types.RoleVoice{
			Provider:       "stepfun",
			VoiceID:        sliceStr(textField(voice, "voice_id", "zhengpaiqingnian"), 64),
			Rate:           rate,
			EmotionDefault: emotionDefault,
		},
		Avatar: types.RoleAvatar{PresetID: "consultant_01", EmotionSet: []string{"neutral"}},
		Behavior: types.RoleBehavior{
			SpeakProbability:     speakProb,
			InterruptProbability: interruptProb,
			AvgSpeakDuration:     avgDuration,
			ResponseToChallenge:  sliceStr(textField(behavior, "response_to_challenge", "compromise"), 64),
			SummaryTendency:      summaryTendency,
		},
		Background: background,
	}
}

// BuildReplyPayload 对齐 TS buildReplyPayload 的字段映射。
func BuildReplyPayload(payload map[string]any, card *types.RoleCard) types.ReplyPayload {
	speakerKind := "candidate"
	if payload["speakerKind"] == "host" || payload["speakerKind"] == "interviewer" {
		speakerKind = payload["speakerKind"].(string)
	}
	p := types.ReplyPayload{
		Card:                    *card,
		Topic:                   textField(payload, "topic", ""),
		JobTitle:                textField(payload, "jobTitle", ""),
		History:                 historyOf(payload["history"]),
		Phase:                   textField(payload, "phase", "开局框架阶段"),
		SummaryGuided:           payload["summaryGuided"] == true,
		SummaryVolunteered:      payload["summaryVolunteered"] == true,
		KeyPointDiscussionCount: numberField(payload, "keyPointDiscussionCount", 0),
		AllKeyPointsDiscussed:   payload["allKeyPointsDiscussed"] == true,
		AllKeyPoints:            stringList(payload["allKeyPoints"]),
		CurrentKeyPointIndex:    numberField(payload, "currentKeyPointIndex", 0),
		KeyPointGuide:           payload["keyPointGuide"] == true,
		VoiceMode:               payload["voiceMode"] == true,
		SpeakerKind:             speakerKind,
		Company:                 textField(payload, "company", ""),
	}
	if kp, ok := payload["currentKeyPoint"].(string); ok {
		p.CurrentKeyPoint = &kp
	}
	if ms, ok := finiteNumber(payload["phaseRemainingMs"]); ok {
		p.PhaseRemainingMs = &ms
	}
	if si, ok := payload["selfIntro"].(string); ok {
		p.SelfIntro = si
	}
	if payload["panelDuty"] == "support" {
		p.PanelDuty = "support"
	} else if payload["panelDuty"] == "lead" {
		p.PanelDuty = "lead"
	}
	if p.History == nil {
		p.History = []types.HistoryItem{}
	}
	return p
}

func promptFor(reply types.ReplyPayload) string {
	switch reply.SpeakerKind {
	case "host":
		return prompts.BuildHostPrompt(reply)
	case "interviewer":
		if strings.TrimSpace(reply.SelfIntro) != "" {
			var asked []string
			for _, h := range reply.History {
				if h.SenderID != "user" {
					asked = append(asked, h.Content)
				}
			}
			if len(asked) > 6 {
				asked = asked[len(asked)-6:]
			}
			duty := reply.PanelDuty
			if duty == "" {
				duty = "lead"
			}
			return prompts.BuildPanelQuestionPrompt(prompts.PanelQuestionInput{
				Company:   reply.Company,
				JobTitle:  reply.JobTitle,
				SelfIntro: reply.SelfIntro,
				Phase:     "qa",
				Duty:      duty,
				Asked:     asked,
			})
		}
		return prompts.BuildPanelInterviewerPrompt(reply)
	default:
		return prompts.BuildReplyPrompt(reply)
	}
}

type parsedReplyJSON struct {
	Content               string  `json:"content"`
	Emotion               *string `json:"emotion"`
	Target                *string `json:"target"`
	StepfunTTSInstruction *string `json:"stepfun_tts_instruction"`
}

func parseReply(full, fallbackEmotion string) map[string]any {
	var parsed parsedReplyJSON
	ok := llm.SafeJSONParse(full, &parsed)
	content := full
	if ok && parsed.Content != "" {
		content = parsed.Content
	}
	content = strings.TrimSpace(content)
	if content == "" {
		content = EmptyReplyFallback
	}
	emotion := fallbackEmotion
	var target any
	var instruction any
	if ok {
		if parsed.Emotion != nil {
			emotion = *parsed.Emotion
		}
		if parsed.Target != nil {
			target = *parsed.Target
		}
		if parsed.StepfunTTSInstruction != nil {
			instruction = *parsed.StepfunTTSInstruction
		}
	}
	return map[string]any{
		"content":                 content,
		"emotion":                 emotion,
		"target":                  target,
		"stepfun_tts_instruction": instruction,
	}
}

func (s *Service) handleReply(w http.ResponseWriter, r *http.Request, payload map[string]any, stream bool) {
	card := ResolveReplyCard(payload)
	if card == nil {
		httpx.Err(w, 400, "未知角色卡 id")
		return
	}
	reply := BuildReplyPayload(payload, card)
	prompt := promptFor(reply)
	if stream {
		sse := httpx.NewSSEWriter(w)
		splitter := llm.NewReplyContentSplitter()
		full, err := s.LLM.CallStream(r.Context(), prompt, ReplyTemperature, func(chunk string) {
			if delta := splitter.Push(chunk); delta != "" {
				sse.Send("delta", map[string]any{"delta": delta})
			}
		}, "reply")
		if err != nil {
			sse.Send("error", map[string]any{"message": err.Error()})
		} else {
			parsed := parseReply(full, card.Voice.EmotionDefault)
			if tail := splitter.FlushTail(); tail != "" {
				sse.Send("delta", map[string]any{"delta": tail})
			}
			sse.Send("done", parsed)
		}
		sse.Close()
		return
	}
	full, err := s.LLM.Call(r.Context(), prompt, ReplyTemperature, "reply")
	if err != nil {
		throwLlmError(w, err)
		return
	}
	httpx.JSON(w, 200, parseReply(full, card.Voice.EmotionDefault))
}

// ---- feedback ----

// VoiceShareOf 用户发言占比（0-100 整数）。
func VoiceShareOf(history []types.HistoryItem) int64 {
	if len(history) == 0 {
		return 0
	}
	userCount := 0
	for _, h := range history {
		if h.SenderID == "user" {
			userCount++
		}
	}
	return int64(float64(userCount)/float64(len(history))*100 + 0.5)
}

func (s *Service) handleFeedback(w http.ResponseWriter, r *http.Request, payload map[string]any) {
	topic := textField(payload, "topic", "")
	jobTitle := textField(payload, "jobTitle", "")
	history := historyOf(payload["history"])
	full, err := s.LLM.Call(r.Context(), prompts.BuildFeedbackPrompt(topic, jobTitle, history), FeedbackTemperature, "feedback")
	if err != nil {
		throwLlmError(w, err)
		return
	}
	var parsed struct {
		Timing                 *string   `json:"timing"`
		StructuralContribution *string   `json:"structuralContribution"`
		InterruptionHandling   *string   `json:"interruptionHandling"`
		OverallScore           *float64  `json:"overallScore"`
		Suggestions            *[]string `json:"suggestions"`
	}
	ok := llm.SafeJSONParse(full, &parsed)
	if !ok || parsed.Timing == nil || parsed.StructuralContribution == nil ||
		parsed.InterruptionHandling == nil || parsed.OverallScore == nil || parsed.Suggestions == nil {
		httpx.JSON(w, 502, map[string]any{"error": "LLM_RESPONSE_INVALID", "message": "AI 返回的 JSON 格式不完整"})
		return
	}
	httpx.JSON(w, 200, map[string]any{
		"timing":                 *parsed.Timing,
		"voiceShare":             VoiceShareOf(history),
		"structuralContribution": *parsed.StructuralContribution,
		"interruptionHandling":   *parsed.InterruptionHandling,
		"overallScore":           *parsed.OverallScore,
		"suggestions":            *parsed.Suggestions,
	})
}

// Dispatch 分发 action（analyze 在 analyze.go）。
func (s *Service) Dispatch(ctx context.Context, w http.ResponseWriter, r *http.Request, action string, payload map[string]any, stream bool) {
	switch action {
	case "topic":
		s.handleTopic(w, r, payload, stream)
	case "reply":
		s.handleReply(w, r, payload, stream)
	case "feedback":
		s.handleFeedback(w, r, payload)
	case "analyze":
		s.handleAnalyze(w, r, payload)
	default:
		httpx.Err(w, 400, "未知 action: "+action)
	}
}
