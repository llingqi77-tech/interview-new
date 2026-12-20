package prompts

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"interview/backend/internal/types"
)

func checkPrompt(t *testing.T, prompt string, want, absent []string) {
	t.Helper()
	for _, fragment := range want {
		if !strings.Contains(prompt, fragment) {
			t.Errorf("prompt is missing %q", fragment)
		}
	}
	for _, fragment := range absent {
		if strings.Contains(prompt, fragment) {
			t.Errorf("prompt unexpectedly contains %q", fragment)
		}
	}
}

func analystCard() types.RoleCard {
	return types.RoleCard{
		ID: "ib_analyst", Name: `投行分析师`, Industry: "finance",
		Persona: types.RolePersona{
			Traits: []string{`高压`, `结果导向`}, SpeakingStyle: "fast, result-driven, number-heavy",
			ConflictStrategy: "fast_rebuttal", CooperationLevel: 0.3, LeadershipTendency: 0.7, ConflictLevel: "high",
			LegacyPersonality: `强势控场型：开局倾向于抢占话语权。但在深入讨论环节，他会收敛锋芒，转而提出极具竞争力的战略观点，用数据或逻辑强力推动方案进展。`,
		},
	}
}

func TestSystemPromptBytes(t *testing.T) {
	// SHA-256 of the prompt templates (ported from the retired TS backend; content unchanged).
	for _, tt := range []struct{ name, prompt, hash string }{
		{"base", SystemPromptBase, "53d2824c2ad6c483b59b1224aae183997d1dd68eeea25a602fa816e47a979052"},
		{"host", HostSystemPrompt, "e62905ec561f43d7f351fa8a3833d7af7c6ffbe238305cd5b28590a92e22530e"},
		{"candidate", CandidateSystemPrompt, "0d3f4fd9735fbf05377a2ecec9c7f6c7294e98543ad945ba4bbe6a29df347ef5"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			sum := sha256.Sum256([]byte(tt.prompt))
			if got := hex.EncodeToString(sum[:]); got != tt.hash {
				t.Errorf("SHA-256 = %s, want TS template hash %s", got, tt.hash)
			}
		})
	}
}

func TestPersonaDescription(t *testing.T) {
	for _, tt := range []struct {
		name string
		card types.RoleCard
		want string
	}{
		{"legacy", analystCard(), `强势控场型：开局倾向于抢占话语权。但在深入讨论环节，他会收敛锋芒，转而提出极具竞争力的战略观点，用数据或逻辑强力推动方案进展。`},
		{"plain", types.RoleCard{ID: "brand_director", Persona: types.RolePersona{
			Traits: []string{`创意`, `感性`}, SpeakingStyle: `emotional, storytelling, inspiring`, ConflictStrategy: `storytelling`,
		}}, `创意、感性。发言风格：emotional, storytelling, inspiring。冲突策略：storytelling。`},
		{"empty", types.RoleCard{}, `。发言风格：。冲突策略：。`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := PersonaDescription(tt.card); got != tt.want {
				t.Errorf("PersonaDescription() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestBuildHostPrompt(t *testing.T) {
	for _, tt := range []struct{ name, phase, directive string }{
		{"read", `审题`, `并宣布现在开始。`},
		{"opening_precedence", `主持开场兼个人陈述`, `并宣布现在开始。`},
		{"statement", `开局框架阶段`, `说明每人约 1 分钟，邀请第一位候选人开始。`},
		{"free_discussion", `深入讨论与方案贡献`, `宣布进入自由讨论环节`},
		{"summary", `总结陈词`, `邀请小组已推选的汇报人代表全组汇报`},
		{"transition", `收尾`, `任务：做出一句简短的流程衔接台词。`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			prompt := BuildHostPrompt(types.ReplyPayload{
				Card: analystCard(), Topic: `共享单车乱停问题`, JobTitle: `产品经理`, Phase: tt.phase,
			})
   checkPrompt(t, prompt, []string{`主持面试官`, `不发表任何业务观点，不评价候选人观点优劣`, tt.directive,
				`（还没有人发言）`, `只输出一行 JSON`, `"content": "你的台词"`, `"target": null`}, nil)
		})
	}
}

func TestFreeDiscussionRoleDutiesAreExplicit(t *testing.T) {
	base := types.ReplyPayload{Phase: `深入讨论`, Topic: `题目`, AllKeyPoints: []string{`核心矛盾`, `策略`, `指标`, `风险`}}
	for _, tt := range []struct{role, want string}{
		{`STRUCTURED`, `议程推进者`},
		{`AGGRESSIVE`, `观点与质疑者`},
		{`DETAIL`, `落地补充者`},
	} {
		p := base; p.Card = types.RoleCard{ID: tt.role, Persona: types.RolePersona{ConflictLevel: map[string]string{`AGGRESSIVE`: `high`}[tt.role], CooperationLevel: map[string]float64{`STRUCTURED`: .7}[tt.role]}}
		prompt := BuildReplyPrompt(p)
		if !strings.Contains(prompt, tt.want) { t.Errorf("role %s missing duty %q", tt.role, tt.want) }
	}
}

func TestBuildPanelInterviewerPrompt(t *testing.T) {
	one := []types.HistoryItem{{SenderID: "user", SenderName: `用户`, Content: `我做过一个增长项目`}}
	two := append(one, types.HistoryItem{SenderID: "user", SenderName: `用户`, Content: `由我负责结果`})
	for _, tt := range []struct {
		name, phase string
		history     []types.HistoryItem
		directive   string
	}{
		{"empty", "", nil, `（面试即将开始）`},
		{"opening", `深入讨论与方案贡献`, one, `这是面试开场`},
		{"opening_precedence", `总结`, one, `这是面试开场`},
		{"follow_up", `问答`, two, `优先追问深挖`},
		{"summary", `总结`, two, `不要再提新问题`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			prompt := BuildPanelInterviewerPrompt(types.ReplyPayload{
				Card: analystCard(), Topic: `字节跳动产品岗背景题`, JobTitle: `产品经理`, History: tt.history, Phase: tt.phase,
			})
			want := []string{`面试官`, `候选人只有一位`, `每次发言只包含一个问题`, `"target": "user"`, tt.directive}
			if len(tt.history) != 0 {
				want = append(want, `用户: 我做过一个增长项目`)
			}
			checkPrompt(t, prompt, want, nil)
		})
	}
}

func TestPromptHistoryWindows(t *testing.T) {
	history := make([]types.HistoryItem, 13)
	dialogue, feedback := make([]string, len(history)), make([]string, len(history))
	for i := range history {
		history[i] = types.HistoryItem{SenderID: "peer", SenderName: fmt.Sprintf("name-%02d", i), Content: fmt.Sprintf("body-%02d", i)}
		dialogue[i] = history[i].SenderName + ": " + history[i].Content
		feedback[i] = `【AI】` + history[i].SenderName + `：` + history[i].Content
	}
	p := types.ReplyPayload{Card: analystCard(), History: history}
	for _, tt := range []struct {
		name, prompt, heading string
		lines                 []string
		tail                  int
	}{
		{"reply", BuildReplyPrompt(p), "最近讨论历史（包含所有参与者的发言）：\n    ", dialogue, 10},
		{"host", BuildHostPrompt(p), "最近对话：\n", dialogue, 6},
		{"panel", BuildPanelInterviewerPrompt(p), "最近对话：\n", dialogue, 8},
		{"feedback", BuildFeedbackPrompt("", "", history), "其他参与者，仅供参考上下文）：\n", feedback, len(history)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			start := len(tt.lines) - tt.tail
			checkPrompt(t, tt.prompt, []string{tt.heading + strings.Join(tt.lines[start:], "\n") + "\n\n"}, tt.lines[:start])
		})
	}
}

func TestBuildTopicPrompt(t *testing.T) {
	const company, job = `字节跳动`, `产品经理`
	base := BuildTopicPrompt(company, job, TopicOptions{})
	for _, tt := range []struct{ name, topicType, label string }{
		{"business", "business_case", `商业案例题`},
		{"debate", "open_debate", `开放辩论题`},
		{"resource", "resource_competition", `资源争夺题`},
		{"ranking", "priority_ranking", `优先级排序题`},
		{"empty_default", "", `商业案例题`},
		{"unknown_default", "unknown", `商业案例题`},
		{"inherited_js_property", "toString", "function toString() { [native code] }"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			prompt := BuildTopicPrompt(company, job, TopicOptions{Format: "lgd", TopicType: tt.topicType})
			checkPrompt(t, prompt, []string{company, job, `一、背景`, `二、问题`, `三、时间分配`, `禁止使用Markdown`,
				`本次题型要求：` + tt.label}, nil)
			if tt.label == `商业案例题` && prompt != base {
				t.Error("explicit or inferred business_case differs from the default LGD prompt")
			}
		})
	}
	t.Run("panel_ignores_lgd_type", func(t *testing.T) {
		prompt := BuildTopicPrompt(company, job, TopicOptions{Format: "panel", TopicType: "open_debate"})
		checkPrompt(t, prompt, []string{`结构化单面提纲`, `候选人只有一位`, `开场问题`},
			[]string{`本次题型要求`, `三、时间分配`, `请你们在小组讨论`})
		if prompt != BuildTopicPrompt(company, job, TopicOptions{Format: "panel"}) {
			t.Error("LGD topic type affected the panel outline")
		}
	})
}

func TestBuildPanelQuestionPrompt(t *testing.T) {
	for _, tt := range []struct {
		name, intro, phase, duty, roleLine, wantIntro string
		asked                                         []string
	}{
		{"default_lead", `我叫张三，本科计算机，做过两年增长产品实习。`, "qa", "", `你负责专业知识与过往经历`, `我叫张三，本科计算机，做过两年增长产品实习。`, nil},
		{"support_asked", `同一个项目`, "counter", "support", `你负责职业意愿匹配与职业规划`, `同一个项目`, []string{`做了什么？`, `效果如何？`}},
		{"empty_intro", "", "qa", "lead", `你负责专业知识与过往经历`, `（候选人尚未做自我介绍）`, []string{}},
		{"literal_whitespace_intro", " \n ", "qa", "lead", `你负责专业知识与过往经历`, " \n ", nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			in := PanelQuestionInput{Company: `字节跳动`, JobTitle: `产品经理`, SelfIntro: tt.intro, Phase: tt.phase, Duty: tt.duty, Asked: tt.asked}
			prompt := BuildPanelQuestionPrompt(in)
			want := []string{`字节跳动`, `产品经理`, "\"\"\"\n" + tt.wantIntro + "\n\"\"\"", tt.roleLine,
				`STAR 结构化面试`, `情境（Situation）`, `任务（Task）`, `行动（Action）`, `结果（Result）`,
				`一次只问一个问题，80 字以内`, `只输出一行 JSON：{"content":"你的问题","emotion":"neutral|positive|tense|serious","target":"user"}`}
			absent := []string{`stepfun_tts_instruction`}
			if len(tt.asked) != 0 {
				want = append(want, "已经问过的问题（不要重复）：\n- 做了什么？\n- 效果如何？\n\n只输出一行 JSON")
			} else {
				absent = append(absent, `已经问过的问题`)
			}
			checkPrompt(t, prompt, want, absent)
			in.Phase = "qa"
			if prompt != BuildPanelQuestionPrompt(in) {
				t.Error("phase changed the question prompt; TS does not consult it")
			}
		})
	}
}

func TestBuildFeedbackPrompt(t *testing.T) {
	for _, tt := range []struct {
		name, entries string
		history       []types.HistoryItem
	}{
		{"only_user_evaluated", "【AI】陈明：背景参考\n【用户】我的别名：我的观点\n【AI】助手：反对意见", []types.HistoryItem{
			{SenderID: "other", SenderName: `陈明`, Content: `背景参考`},
			{SenderID: "user", SenderName: `我的别名`, Content: `我的观点`},
			{SenderID: "ai", SenderName: `助手`, Content: `反对意见`},
		}},
		{"empty", "", nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			prompt := BuildFeedbackPrompt(`题目示例`, `产品经理`, tt.history)
			checkPrompt(t, prompt, []string{`只评价【用户】本人，绝对不要评价任何 AI 参与者的表现。`, `岗位：产品经理`, `题目：题目示例`,
				"其他参与者，仅供参考上下文）：\n" + tt.entries + "\n\n评估维度：",
				`"timing"`, `"voiceShare": 0`, `"structuralContribution"`, `"interruptionHandling"`, `"overallScore": 0`,
				`suggestions 必须是字符串数组，包含 3-5 条具体改进建议`}, nil)
		})
	}
}

func TestBuildAnalysisPrompt(t *testing.T) {
	for _, tt := range []struct {
		name, entries string
		transcripts   []UserTranscript
	}{
		{"empty", "", nil},
		{"timed_lines", "01:05 我认为应该先调研\n03:15 还要分析数据", []UserTranscript{
			{Content: `我认为应该先调研`, TimestampMs: 65_000},
			{Content: `还要分析数据`, TimestampMs: 195_999},
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			prompt := BuildAnalysisPrompt(`测试题`, tt.transcripts)
			checkPrompt(t, prompt, []string{`群面题目：测试题`, "用户发言（含时间戳）：\n" + tt.entries + "\n\n要求：",
				`"structure_score":75`, `"evidence":[{"content":"...","timestamp_ms":12345}]`, `只输出 JSON，不要其他文字。`}, nil)
		})
	}
}

func TestFormatTs(t *testing.T) {
	for _, tt := range []struct {
		ms   int64
		want string
	}{
		{0, "00:00"}, {999, "00:00"}, {59_999, "00:59"}, {60_000, "01:00"}, {195_000, "03:15"},
		{6_000_000, "100:00"}, {-1, "-1:-1"}, {-1_001, "-1:-2"}, {-59_999, "-1:00"}, {-60_001, "-2:-1"},
		{9_223_372_036_854_775_807, "153722867280912:56"}, {-9_223_372_036_854_775_808, "-153722867280913:-56"},
	} {
		t.Run(fmt.Sprint(tt.ms), func(t *testing.T) {
			if got := FormatTs(tt.ms); got != tt.want {
				t.Errorf("FormatTs(%d) = %q, want %q", tt.ms, got, tt.want)
			}
		})
	}
}

func TestBuildAnalyzePrompt(t *testing.T) {
	const dimsLGD = `content、teamwork、structure、leadership、stress、communication`
	const scoreLGD = `{"scores":{"content":0,"teamwork":0,"structure":0,"leadership":0,"stress":0,"communication":0},"evidence":[{"dimension":"content","timestamp_ms":0,"content":"原话"}],"suggestions":["改进建议"]}`
	const dimsPanel = `jobFit、analysis、star、growth、motivation、resilience、questions`
	const scorePanel = `{"scores":{"jobFit":0,"analysis":0,"star":0,"growth":0,"motivation":0,"resilience":0,"questions":0},"evidence":[{"dimension":"jobFit","timestamp_ms":0,"content":"原话"}],"suggestions":["改进建议"]}`
	for _, tt := range []struct {
		name, format, dims, scores, topic, metrics string
		wire                                       string
	}{
		{"lgd_map", `无领导小组讨论`, dimsLGD, scoreLGD, `题目：测试题`, "- 2: 0\n- a: 2.5\n- z: 通过", ""},
		{"panel_json_order", `结构化单面`, dimsPanel, scorePanel, "", "- 2: 0\n- 20: 2\n- 4294967294: 0.000001\n- z: 改写\n- 002: 保留\n- x: 1e-7\n- 4294967295: 1e+21",
			`{"format":"panel","jobTitle":"产品经理","company":"字节跳动","transcript":"00:01 原文","topic":"","metrics":{"z":"通过","20":2,"002":"保留","x":1e-7,"2":-0,"4294967294":1e-6,"4294967295":1e21,"z":"改写"}}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			in := AnalyzePromptInput{Format: "lgd", JobTitle: `产品经理`, Company: `字节跳动`, Transcript: `00:01 原文`,
				Topic: `测试题`, Metrics: map[string]any{"z": `通过`, "a": 2.5, "2": 0}}
			if tt.wire != "" {
				in = AnalyzePromptInput{}
				if err := json.Unmarshal([]byte(tt.wire), &in); err != nil {
					t.Fatal(err)
				}
			}
			prompt := BuildAnalyzePrompt(in)
			checkPrompt(t, prompt, []string{`【产品经理】岗位的` + tt.format + `做面后语义分析。`,
				"公司：字节跳动\n" + tt.topic + "\n\n规则引擎实算指标：\n" + tt.metrics + "\n\n转写文本：\n00:01 原文",
				tt.dims, `只输出一行 JSON：` + tt.scores}, nil)
		})
	}
}

func TestGroupFollowupUsesActualAnswer(t *testing.T) {
	p := types.ReplyPayload{Phase: "群面追问：第二题", Topic: "续费实验", History: []types.HistoryItem{{SenderID: "user", SenderName: "真人", Content: "同一部剧内分层随机"}}}
	checkPrompt(t, BuildHostPrompt(p), []string{"第二题必须承接真人上一轮答案", "同一部剧内分层随机", "续费实验", "只向真人提出一道具体问题"}, nil)
}
