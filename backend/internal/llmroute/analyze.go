package llmroute

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"interview/backend/internal/engine"
	"interview/backend/internal/httpx"
	"interview/backend/internal/llm"
	"interview/backend/internal/prompts"
	"interview/backend/internal/store"
	"interview/backend/internal/types"
)

const defaultAnalyzeDurationMs = 25 * 60 * 1000

// analyzeTranscriptChars 是喂给 LLM 的转写字符上限。
// 规则引擎始终吃全量转写，只有语义分析这一路做截断——21 分钟的群面全量转写
// 上万字，prompt 越长首 token 越慢、成本越高，而语义分并不需要逐字读完。
const analyzeTranscriptChars = 6000

// analyzeChunkChars 是流式解析时「每攒够这么多字符就尝试解析一次 JSON」的阈值。
// 模型通常一次吐完整个 JSON，攒到阈值再解析可以避免每个 SSE delta 都跑一遍解析。
const analyzeChunkChars = 256

// ErrSessionNotFound 会话不存在（handler 映射 404）。
var ErrSessionNotFound = errors.New("SESSION_NOT_FOUND")

// AnalyzeInput 对齐 TS AnalyzeInput。
type AnalyzeInput struct {
	Format         string
	Topic          string
	JobTitle       string
	Company        string
	Transcripts    []types.Message
	Events         []types.GameEvent
	SessionStartAt int64
	DurationMs     int64
	VisualRows     []types.VisualFeatureRow
}

// RunAnalysis 规则引擎 + LLM 语义分 → 面后报告（不落库）。
func (s *Service) RunAnalysis(ctx context.Context, in AnalyzeInput) types.InterviewReport {
	if in.Format == "" {
		in.Format = "lgd"
	}
	var uts []prompts.UserTranscript
	for _, m := range in.Transcripts {
		if m.SenderID == "user" && m.Type == "message" {
			ts := m.Timestamp - in.SessionStartAt
			if ts < 0 {
				ts = 0
			}
			uts = append(uts, prompts.UserTranscript{Content: m.Content, TimestampMs: ts})
		}
	}
	semantic := s.semanticScores(ctx, in, uts)
	var visualStats *types.VisualStats
	if len(in.VisualRows) > 0 {
		visualStats = engine.SummarizeVisual(in.VisualRows)
	}
	return engine.BuildReport(engine.BuildReportInput{
		Format:         in.Format,
		Transcripts:    in.Transcripts,
		Events:         in.Events,
		SessionStartAt: in.SessionStartAt,
		DurationMs:     in.DurationMs,
		Semantic:       semantic,
		VisualEnabled:  visualStats != nil,
		VisualStats:    visualStats,
	})
}

// semanticScores 拿到 LLM 语义分；失败时返回 nil，报告退回纯规则引擎。
//
// 三条提速路径：
//  1. 进程内缓存：同一份转写 + 同一道题只算一次（重试/回放不再重复烧 token）；
//  2. 流式调用：首 token 更早，且能在 JSON 攒够时立刻解析，不必等整段生成完；
//  3. 转写截断：只把前 analyzeTranscriptChars 字喂给模型。
func (s *Service) semanticScores(ctx context.Context, in AnalyzeInput, uts []prompts.UserTranscript) *engine.SemanticScores {
	if len(uts) == 0 {
		return nil
	}
	prompt := prompts.BuildAnalyzePrompt(prompts.AnalyzePromptInput{
		Format:     in.Format,
		JobTitle:   in.JobTitle,
		Company:    in.Company,
		Topic:      in.Topic,
		Transcript: truncateRunes(buildTranscriptText(uts), analyzeTranscriptChars),
		Metrics:    map[string]any{},
	})
	if cached, ok := s.cachedSemantic(prompt); ok {
		return cached
	}
	started := time.Now()
	var buf strings.Builder
	var parsed *engine.SemanticScores
	full, err := s.LLM.CallStream(ctx, prompt, analyzeTemperature, func(delta string) {
		buf.WriteString(delta)
		if parsed != nil || buf.Len() < analyzeChunkChars {
			return
		}
		if got := tryParseSemantic(buf.String()); got != nil {
			parsed = got
			slog.Info("analyze 语义分已解析（流式）", "ms", time.Since(started).Milliseconds())
		}
	}, "analyze")
	if err != nil {
		slog.Error("analyzeSession LLM 失败，退回规则引擎", "error", err, "ms", time.Since(started).Milliseconds())
		return nil
	}
	if parsed == nil {
		parsed = tryParseSemantic(full)
	}
	if parsed == nil {
		slog.Warn("analyze 语义分解析失败，退回规则引擎", "ms", time.Since(started).Milliseconds(), "chars", len(full))
		return nil
	}
	slog.Info("analyze 语义分完成", "ms", time.Since(started).Milliseconds())
	s.storeSemantic(prompt, parsed)
	return parsed
}

// tryParseSemantic 从模型输出里取出 scores 字段；允许前后夹带多余文字。
func tryParseSemantic(raw string) *engine.SemanticScores {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var parsed struct {
		Scores *engine.SemanticScores `json:"scores"`
	}
	if llm.SafeJSONParse(raw, &parsed) && parsed.Scores != nil {
		return parsed.Scores
	}
	return nil
}

// buildTranscriptText 拼出喂给 LLM 的转写文本（mm:ss 前缀，便于模型引用时间戳）。
func buildTranscriptText(uts []prompts.UserTranscript) string {
	lines := make([]string, len(uts))
	for i, t := range uts {
		lines[i] = prompts.FormatTs(t.TimestampMs) + ` ` + t.Content
	}
	return strings.Join(lines, "\n")
}

func truncateRunes(s string, limit int) string {
	if limit <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= limit {
		return s
	}
	return string(runes[:limit])
}

func (s *Service) handleAnalyze(w http.ResponseWriter, r *http.Request, payload map[string]any) {
	format := "lgd"
	if textField(payload, "format", "") == "panel" {
		format = "panel"
	}
	in := AnalyzeInput{
		Format:         format,
		Topic:          textField(payload, "topic", ""),
		JobTitle:       textField(payload, "jobTitle", ""),
		Company:        textField(payload, "company", ""),
		SessionStartAt: time.Now().UnixMilli(),
		DurationMs:     defaultAnalyzeDurationMs,
	}
	if v, ok := finiteNumber(payload["sessionStartAt"]); ok {
		in.SessionStartAt = int64(v)
	}
	if v, ok := finiteNumber(payload["durationMs"]); ok {
		in.DurationMs = int64(v)
	}
	in.Transcripts = decodeSlice[types.Message](payload["messages"])
	in.Events = decodeSlice[types.GameEvent](payload["events"])
	in.VisualRows = decodeSlice[types.VisualFeatureRow](payload["visual_rows"])
	report := s.RunAnalysis(r.Context(), in)
	if v, ok := finiteNumber(payload["session_id"]); ok {
		id := int64(v)
		report.SessionID = &id
	}
	httpx.JSON(w, 200, report)
}

func decodeSlice[T any](v any) []T {
	arr, ok := v.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	raw, _ := json.Marshal(arr)
	var out []T
	_ = json.Unmarshal(raw, &out)
	return out
}

func parseTS(ts string) (int64, bool) {
	t, err := time.Parse("2006-01-02T15:04:05.000Z", ts)
	if err != nil {
		t, err = time.Parse(time.RFC3339, ts)
		if err != nil {
			return 0, false
		}
	}
	return t.UnixMilli(), true
}

func rowToMessage(r map[string]any, i int, sessionStartAt int64) types.Message {
	isUser := store.StringOf(r, "speaker") == "user" || store.StringOf(r, "speaker_type") == "user"
	senderID := store.StringOf(r, "speaker_id")
	if senderID == "" {
		senderID = store.StringOf(r, "speaker")
	}
	if isUser {
		senderID = "user"
	} else if senderID == "" {
		senderID = "ai"
	}
	senderName := store.StringOf(r, "speaker_name")
	if senderName == "" {
		if isUser {
			senderName = "陈明"
		} else {
			senderName = "AI"
		}
	}
	timestamp := sessionStartAt
	if ts, ok := parseTS(store.StringOf(r, "created_at")); ok {
		timestamp = ts
	}
	id := strconv.Itoa(i)
	if n, ok := r["id"].(int64); ok {
		id = strconv.FormatInt(n, 10)
	}
	m := types.Message{
		ID: id, SenderID: senderID, SenderName: senderName,
		Content: store.StringOf(r, "message"), Timestamp: timestamp, Type: "message",
	}
	if v, ok := r["start_ms"].(float64); ok {
		m.StartMs = &v
	}
	if v, ok := r["end_ms"].(float64); ok {
		m.EndMs = &v
	}
	if v, ok := r["confidence"].(float64); ok {
		m.Confidence = &v
	}
	if v := store.StringOf(r, "stepfun_segment_id"); v != "" {
		m.StepfunSegmentID = &v
	}
	return m
}

// AnalyzeSession 服务端分析路径：读 DB → 规则引擎 + LLM → 幂等落库。
func AnalyzeSession(ctx context.Context, st *store.Store, s *Service, sessionID int64) (types.InterviewReport, bool, error) {
	session, err := st.GetSession(ctx, sessionID)
	if err != nil {
		return types.InterviewReport{}, false, err
	}
	if session == nil {
		return types.InterviewReport{}, false, ErrSessionNotFound
	}
	topic := store.StringOf(session, "topic")
	jobTitle := store.StringOf(session, "job_title")
	company := store.StringOf(session, "company")
	// 三个列表查询互不依赖，并行发出：21 分钟的群面视觉特征上千行，
	// 串行四次往返是报告首字延迟里最容易被忽略的一截。
	var (
		transcriptRows, eventRows, visualRows []map[string]any
		wg                                    sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		if rows, err := st.ListMessages(ctx, sessionID); err == nil {
			transcriptRows = rows
		}
	}()
	go func() {
		defer wg.Done()
		if rows, err := st.ListEvents(ctx, sessionID); err == nil {
			eventRows = rows
		}
	}()
	go func() {
		defer wg.Done()
		if rows, err := st.ListVisual(ctx, sessionID); err == nil {
			visualRows = rows
		}
	}()
	wg.Wait()
	now := time.Now().UnixMilli()
	sessionStartAt := now
	if ts, ok := parseTS(store.StringOf(session, "started_at")); ok {
		sessionStartAt = ts
	}
	endedAt := now
	if ts, ok := parseTS(store.StringOf(session, "ended_at")); ok {
		endedAt = ts
	}
	durationMs := endedAt - sessionStartAt
	if durationMs < 60000 {
		durationMs = 60000
	}
	transcripts := make([]types.Message, 0, len(transcriptRows))
	for i, r := range transcriptRows {
		transcripts = append(transcripts, rowToMessage(r, i, sessionStartAt))
	}
	events := make([]types.GameEvent, 0, len(eventRows))
	for _, r := range eventRows {
		ev := types.GameEvent{
			EventType: store.StringOf(r, "event_type"),
			Actor:     store.StringOf(r, "actor"),
			Target:    store.StringOf(r, "target"),
		}
		if n, ok := r["timestamp_ms"].(int64); ok {
			ev.TimestampMs = n
		}
		if md, ok := r["metadata"].(map[string]any); ok {
			ev.Metadata = md
		}
		events = append(events, ev)
	}
	var visuals []types.VisualFeatureRow
	for _, r := range visualRows {
		v := types.VisualFeatureRow{Emotion: store.StringOf(r, "emotion")}
		if f, ok := r["timestamp_ms"].(float64); ok {
			v.TimestampMs = f
		}
		if f, ok := r["eye_contact"].(float64); ok {
			v.EyeContact = f
		}
		if f, ok := r["engagement"].(float64); ok {
			v.Engagement = f
		}
		if hp, ok := r["head_pose"].(map[string]any); ok {
			raw, _ := json.Marshal(hp)
			_ = json.Unmarshal(raw, &v.HeadPose)
		}
		visuals = append(visuals, v)
	}
	format := store.StringOf(session, "format")
	if format == "" {
		format = "lgd"
	}
	report := s.RunAnalysis(ctx, AnalyzeInput{
		Format: format, Topic: topic, JobTitle: jobTitle, Company: company,
		Transcripts: transcripts, Events: events,
		SessionStartAt: sessionStartAt, DurationMs: durationMs, VisualRows: visuals,
	})
	report.SessionID = &sessionID
	persisted := false
	if err := st.ReplaceReport(ctx, sessionID, report.OverallScore,
		store.JSONOf(report.Dimensions), store.JSONOf(engine.CollectEvidence(report)), store.JSONOf(report.Suggestions)); err != nil {
		slog.Error("reports 落库失败", "error", err)
	} else {
		persisted = true
	}
	return report, persisted, nil
}
