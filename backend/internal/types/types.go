// Package types 定义前后端共享的数据结构。
// JSON 字段名与 src/types.ts 逐字对齐（前端零改动契约）。
package types

// ---- 角色卡（src/types.ts RoleCard）----

type RolePersona struct {
	Traits             []string `json:"traits"`
	SpeakingStyle      string   `json:"speaking_style"`
	ConflictStrategy   string   `json:"conflict_strategy"`
	CooperationLevel   float64  `json:"cooperation_level"`
	LeadershipTendency float64  `json:"leadership_tendency"`
	ConflictLevel      string   `json:"conflict_level"` // high | medium | low
	LegacyPersonality  string   `json:"legacy_personality,omitempty"`
	LegacyID           string   `json:"legacy_id,omitempty"`
	LegacyName         string   `json:"legacy_name,omitempty"`
}

type RoleVoice struct {
	Provider        string  `json:"provider"` // stepfun
	VoiceID         string  `json:"voice_id"`
	RealtimeVoiceID string  `json:"realtime_voice_id,omitempty"`
	Rate            float64 `json:"rate"`
	EmotionDefault  string  `json:"emotion_default"`
}

type RoleAvatar struct {
	PresetID   string   `json:"preset_id"`
	EmotionSet []string `json:"emotion_set"`
}

type RoleBehavior struct {
	SpeakProbability     float64 `json:"speak_probability"`
	InterruptProbability float64 `json:"interrupt_probability"`
	AvgSpeakDuration     float64 `json:"avg_speak_duration"`
	ResponseToChallenge  string  `json:"response_to_challenge"`
	SummaryTendency      float64 `json:"summary_tendency"`
}

type CandidateBackground struct {
	Education  string `json:"education"`
	School     string `json:"school"`
	Major      string `json:"major"`
	Internship string `json:"internship"`
}

type RoleCard struct {
	ID         string               `json:"id"`
	Name       string               `json:"name"`
	Industry   string               `json:"industry"`
	Persona    RolePersona          `json:"persona"`
	Voice      RoleVoice            `json:"voice"`
	Avatar     RoleAvatar           `json:"avatar"`
	Behavior   RoleBehavior         `json:"behavior"`
	Background *CandidateBackground `json:"background,omitempty"`
}

// ---- 预设形象（src/data/avatars.ts AvatarPreset）----

type AvatarPreset struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Industry        string   `json:"industry"`
	Type            string   `json:"type"` // preset | uploaded
	AssetURL        string   `json:"asset_url"`
	VisemeAssetURL  *string  `json:"viseme_asset_url"`
	EmotionAssetURL *string  `json:"emotion_asset_url"`
	DefaultVoiceID  string   `json:"default_voice_id"`
	Tags            []string `json:"tags"`
}

// ---- 面试官形象卡（src/data/interviewerCards.ts InterviewerCard）----

type InterviewerCard struct {
	ID              string   `json:"id"`
	Archetype       string   `json:"archetype"`
	Name            string   `json:"name"`
	Title           string   `json:"title"`
	Company         string   `json:"company"`
	Level           string   `json:"level"`
	YearsExperience int      `json:"yearsExperience"`
	JobFamilies     []string `json:"jobFamilies"`
	Avatar          string   `json:"avatar"`
	VoiceID         string   `json:"voiceId"`
	Role            string   `json:"role"` // host | lead | support
	Bio             string   `json:"bio"`
}

// ---- 会话消息（src/types.ts Message；JSON camelCase）----

type Message struct {
	ID               string   `json:"id"`
	SenderID         string   `json:"senderId"`
	SenderName       string   `json:"senderName"`
	Content          string   `json:"content"`
	Timestamp        int64    `json:"timestamp"`
	Type             string   `json:"type"` // system | message
	StartMs          *float64 `json:"startMs,omitempty"`
	EndMs            *float64 `json:"endMs,omitempty"`
	Confidence       *float64 `json:"confidence,omitempty"`
	StepfunSegmentID *string  `json:"stepfunSegmentId,omitempty"`
	Emotion          string   `json:"emotion,omitempty"`
	Speaker          string   `json:"speaker,omitempty"`
	Source           string   `json:"source,omitempty"`
}

// ---- 发言权调度事件（events 表）----

type GameEvent struct {
	EventType   string         `json:"event_type"`
	Actor       string         `json:"actor"`
	Target      string         `json:"target"`
	TimestampMs int64          `json:"timestamp_ms"`
	Metadata    map[string]any `json:"metadata,omitempty"`
}

// ---- 视觉聚合特征（visual_features 表，每秒一行）----

type VisualHeadPose struct {
	Pitch float64 `json:"pitch"`
	Yaw   float64 `json:"yaw"`
	Roll  float64 `json:"roll"`
}

type VisualFeatureRow struct {
	TimestampMs float64        `json:"timestamp_ms"`
	EyeContact  float64        `json:"eye_contact"`
	Emotion     string         `json:"emotion"` // neutral | happy | nervous | serious
	HeadPose    VisualHeadPose `json:"head_pose"`
	Engagement  float64        `json:"engagement"`
}

// ---- 证据池 ----

type Evidence struct {
	ID            string `json:"id"`
	Modality      string `json:"modality"` // text | voice | visual | event
	TimestampMs   int64  `json:"timestamp_ms"`
	Content       string `json:"content"`
	DimensionHint string `json:"dimension_hint"` // content | voice | visual | stress | teamwork
	MessageIndex  *int   `json:"message_index,omitempty"`
}

// ---- 视觉统计（summarizeVisual 输出）----

type VisualStats struct {
	ValidRows       int        `json:"validRows"`
	EyeContactRatio float64    `json:"eyeContactRatio"`
	NervousRatio    float64    `json:"nervousRatio"`
	HeadDownRatio   float64    `json:"headDownRatio"`
	HeadTurnRatio   float64    `json:"headTurnRatio"`
	HeadPoseRatio   float64    `json:"headPoseRatio"`
	EngagementRatio float64    `json:"engagementRatio"`
	RawScore        float64    `json:"rawScore"`
	Evidence        []Evidence `json:"evidence"`
}

// ---- 报告 ----

type DimensionResult struct {
	Score    float64        `json:"score"`
	Max      float64        `json:"max"`
	Evidence []Evidence     `json:"evidence"`
	Metrics  map[string]any `json:"metrics,omitempty"`
	Note     string         `json:"note,omitempty"`
	Status   string         `json:"status,omitempty"` // enabled | not_enabled
}

type InterviewReport struct {
	SessionID    *int64                     `json:"session_id"`
	Format       string                     `json:"format"` // lgd | panel
	OverallScore float64                    `json:"overall_score"`
	Band         string                     `json:"band"`
	BandAdvice   string                     `json:"band_advice"`
	CoreFocus    string                     `json:"core_focus"`
	Dimensions   map[string]DimensionResult `json:"dimensions"`
	Weights      map[string]float64         `json:"weights"`
	Suggestions  []string                   `json:"suggestions"`
	CreatedAt    string                     `json:"created_at,omitempty"`
}

// ---- prompt 载荷 ----

type HistoryItem struct {
	SenderID   string `json:"senderId"`
	SenderName string `json:"senderName"`
	Content    string `json:"content"`
}

type ReplyPayload struct {
	Company                 string        `json:"company,omitempty"`
	SelfIntro               string        `json:"selfIntro,omitempty"`
	PanelDuty               string        `json:"panelDuty,omitempty"` // lead | support
	Card                    RoleCard      `json:"card"`
	Topic                   string        `json:"topic"`
	JobTitle                string        `json:"jobTitle"`
	History                 []HistoryItem `json:"history"`
	Phase                   string        `json:"phase"`
	SummaryGuided           bool          `json:"summaryGuided,omitempty"`
	SummaryVolunteered      bool          `json:"summaryVolunteered,omitempty"`
	SummarySpeakerID        string        `json:"summarySpeakerId,omitempty"`
	SummarySpeakerName      string        `json:"summarySpeakerName,omitempty"`
	CurrentKeyPoint         *string       `json:"currentKeyPoint,omitempty"`
	KeyPointDiscussionCount float64       `json:"keyPointDiscussionCount,omitempty"`
	AllKeyPointsDiscussed   bool          `json:"allKeyPointsDiscussed,omitempty"`
	AllKeyPoints            []string      `json:"allKeyPoints,omitempty"`
	CurrentKeyPointIndex    float64       `json:"currentKeyPointIndex,omitempty"`
	KeyPointGuide           bool          `json:"keyPointGuide,omitempty"`
	VoiceMode               bool          `json:"voiceMode,omitempty"`
	PhaseRemainingMs        *float64      `json:"phaseRemainingMs,omitempty"`
	SpeakerKind             string        `json:"speakerKind,omitempty"` // candidate | host | interviewer
}
