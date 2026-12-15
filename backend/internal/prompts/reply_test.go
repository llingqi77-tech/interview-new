package prompts

import (
	"math"
	"strings"
	"testing"

	"interview/backend/internal/types"
)

func testPtr[T any](v T) *T { return &v }

func TestBuildReplyPrompt(t *testing.T) {
	for _, tt := range []struct {
		name   string
		p      types.ReplyPayload
		want   []string
		absent []string
	}{
		{
			name: "base_and_user_context",
			p: types.ReplyPayload{
				Topic: "一、背景\n测试\n二、问题\n1、要点甲\n2、要点乙", JobTitle: `产品经理`, Phase: `深入讨论与方案贡献`,
				History: []types.HistoryItem{{SenderID: "user", SenderName: `陈明`, Content: `我认为应该先做用户调研，再分析竞品`}},
			},
			want: []string{`无领导小组讨论面试`, `绝对严禁使用 Markdown`, `必须回应用户（陈明）的发言`,
				`不能有连续的10个字与前述发言者完全一样`, `上一个发言者是用户（考生）陈明`, `深入讨论与方案贡献`, `强势控场型`},
			absent: []string{`只输出一行 JSON`, `【时间提醒】`},
		},
		{
			name: "voice_JSON_and_countdown",
			p:    types.ReplyPayload{Topic: `测试题目`, JobTitle: `产品经理`, Phase: `开局框架阶段`, VoiceMode: true, PhaseRemainingMs: testPtr(90_000.0)},
			want: []string{`只输出一行 JSON，不要输出任何其他文字：`, `{"content": "你的发言内容（100字以内）", "emotion": "neutral|positive|tense|serious", "target": "user|ai_id|null", "stepfun_tts_instruction": "语气指令，如：语速稍快、坚定有力"}`,
				`当前阶段剩余 90 秒`, `你是第一个发言者，讨论历史中没有任何之前的讨论内容`, `（目前还没有讨论内容）`},
		},
		{name: "zero_countdown", p: types.ReplyPayload{PhaseRemainingMs: testPtr(0.0)}, want: []string{`当前阶段剩余 0 秒`}},
		{name: "countdown_ceil", p: types.ReplyPayload{PhaseRemainingMs: testPtr(1000.001)}, want: []string{`当前阶段剩余 2 秒`}},
		{name: "negative_countdown", p: types.ReplyPayload{PhaseRemainingMs: testPtr(-0.01)}, absent: []string{`【时间提醒】`}},
		{name: "nan_countdown", p: types.ReplyPayload{PhaseRemainingMs: testPtr(math.NaN())}, absent: []string{`【时间提醒】`}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			tt.p.Card = analystCard()
			checkPrompt(t, BuildReplyPrompt(tt.p), tt.want, tt.absent)
		})
	}
}

func TestReplyTemplateReplacements(t *testing.T) {
	p := types.ReplyPayload{Card: analystCard(), JobTitle: `职$&达$$标{topic}{characterRole}`, Topic: `题{jobTitle}`, Phase: `阶段收尾`}
	p.Card.Name = `牌{phase}`
	checkPrompt(t, BuildReplyPrompt(p), []string{`【职{jobTitle}达$标题{jobTitle}AGGRESSIVE】`, `题目：{topic}`, `你是：牌{phase}`, `当前讨论阶段：阶段收尾`}, nil)
}

func TestReplyOpeningAndInteraction(t *testing.T) {
	limit := `路径` + strings.Repeat("😀", 14) // exactly 30 UTF-16 code units
	first := limit + `早`
	latest := `框架` + strings.Repeat("😀", 14) + `晚`
	card := analystCard()
	card.Name += " (AI)"
	for _, tt := range []struct {
		name   string
		hist   []types.HistoryItem
		want   []string
		absent []string
	}{
		{
			name: "latest_specific_for_opening_first_specific_for_user_hint",
			hist: []types.HistoryItem{
				{SenderID: card.ID, SenderName: `投行分析师`, Content: `两分钟分析，按题目顺序推进`},
				{SenderID: "user", SenderName: `陈明 (我)`, Content: first},
				{SenderID: "peer", SenderName: `乙`, Content: `你提到的都是值得考虑的好方向`},
				{SenderID: "peer", SenderName: `乙`, Content: `重复说话的人`},
				{SenderID: "user", SenderName: `末位`, Content: latest},
			},
			want: []string{`已经有人提出了时间分配方案`, `【禁止重复】`, `【禁止重复评价】`,
				`用户（末位）提出了具体的分析框架："` + latest + `"`,
				`用户提出了具体的决策路径："` + first + `"`,
				`上一个发言者是用户（考生）末位，他说了："` + latest + `"。倒数第二个发言者是乙`,
				`他说了："` + first + `；` + latest + `"`, // Source joins the user's messages with a full-width semicolon.
				`以下参与者的发言：陈明 (我)、乙、末位。`, `【关键】讨论历史中有用户（陈明）的发言`},
			absent: []string{`【重要逻辑检查】`},
		},
		{
			name: "length_threshold_and_empty_penultimate_name",
			hist: []types.HistoryItem{{SenderID: "peer", Content: `前一人提到的` + "\u2028" + `都是好方向`},
				{SenderID: "user", SenderName: `末位`, Content: limit}},
			want:   []string{`你是前几个发言者`, `用户提出了具体的决策路径："` + limit + `"`},
			absent: []string{`倒数第二个发言者是`, `用户（末位）提出了具体`, `【禁止重复评价】`},
		},
		{
			name: "self_only_is_first",
			hist: []types.HistoryItem{{SenderID: card.ID, SenderName: card.Name, Content: `回合内容`}},
			want: []string{`你是第一个发言者`, `重要：上一个发言者是你自己`},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			p := types.ReplyPayload{Card: card, Phase: `开局框架阶段`, History: tt.hist}
			checkPrompt(t, BuildReplyPrompt(p), tt.want, tt.absent)
		})
	}
}

func TestReplyDeepKeyPoints(t *testing.T) {
	const topic = "核心要点：\ufeff\n1、用户行为与竞品分析\n2. 风险预案\n\n三、时间分配\n1、阅读"
	for _, tt := range []struct {
		name, want   string
		points       []string
		current      *string
		index, count float64
		discussed    bool
	}{
		{name: "infer_at_zero_value", want: `当前正在讨论要点"用户行为与竞品分析"（已讨论0次，最多10次）`},
		{name: "empty_falls_back", current: testPtr(""), index: 1, count: 9.99, want: `当前正在讨论要点"风险预案"（已讨论9.99次，最多10次）`},
		{name: "next_after_ten", points: []string{`覆盖甲`, `覆盖乙`}, count: 10, want: `当前要点"覆盖甲"的讨论次数已达上限（10次）。你要先推动大家就"覆盖甲"形成一个一致结论（少数服从多数、或多数被少数说服都行），用一句话把结论定下来，然后引导大家进入下一个要点"覆盖乙"的讨论。`},
		{name: "final_after_ten", current: testPtr(`指定`), index: 1, count: 10, want: `当前要点"指定"的讨论次数已达上限（10次）。这是最后一个要点，你要先推动大家就"指定"形成一个一致结论`},
		{name: "already_discussed", points: []string{`覆盖甲`, `覆盖乙`}, discussed: true, want: `所有核心要点（覆盖甲、覆盖乙）都已经讨论完毕`},
		{name: "empty_element", points: []string{"", `第二`}, want: `需要开始讨论要点""`},
		{name: "negative_property_index", index: -1, want: `需要开始讨论要点"undefined"`},
		{name: "fractional_property_index", index: 0.5, want: `需要开始讨论要点"undefined"`},
		{name: "index_at_length", index: 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			p := types.ReplyPayload{
				Card: analystCard(), Phase: `深入讨论`, Topic: topic, AllKeyPoints: tt.points,
				CurrentKeyPoint: tt.current, CurrentKeyPointIndex: tt.index, KeyPointDiscussionCount: tt.count, AllKeyPointsDiscussed: tt.discussed,
			}
			prompt := BuildReplyPrompt(p)
			if tt.want == "" {
				checkPrompt(t, prompt, nil, []string{`【核心要点讨论状态】`})
			} else {
				checkPrompt(t, prompt, []string{`【核心要点讨论状态】` + tt.want}, nil)
			}
		})
	}
}

func TestReplyGuidance(t *testing.T) {
	const topic = "核心要点：\n1、用户行为与竞品分析\n2、成本与价格\n\n其他段落"
	for _, tt := range []struct {
		name, earlier, latest, want string
	}{
		{"the_signal_has_narrower_follow_words", "", `现在方案涉及价格`, ""},
		{"pick_latest_with_broader_follow_words", `接下来我们讨论成本`, `现在方案涉及价格`, `已经引导到"成本与价格"的讨论`},
		{"prefer_full_point_before_keyword", `接下来我们讨论`, `现在分析用户行为、成本与价格`, `已经引导到"成本与价格"的讨论`},
		{"unnamed_part", "", `接下来我们讨论别的`, `已经引导到下一部分的讨论`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			p := types.ReplyPayload{Card: analystCard(), Phase: `深入讨论`, Topic: topic, AllKeyPoints: []string{`别处`},
				History: []types.HistoryItem{{SenderID: "otherA", SenderName: `甲`, Content: tt.earlier}, {SenderID: "otherB", SenderName: `乙`, Content: tt.latest}},
			}
			prompt := BuildReplyPrompt(p)
			marker := `【重要】前面的发言者（`
			if tt.want == "" {
				checkPrompt(t, prompt, nil, []string{marker})
			} else {
				checkPrompt(t, prompt, []string{marker + `乙）` + tt.want}, nil)
			}
		})
	}
}

func TestReplySummary(t *testing.T) {
	for _, tt := range []struct {
		name, phase, content, want string
		persona                    types.RolePersona
		index                      float64
		discussed, volunteered     bool
	}{
		{name: "structured_remaining", phase: `总结`, persona: types.RolePersona{CooperationLevel: 0.7}, index: -1.6, want: `还有以下要点需要讨论：乙。你不能引导总结`},
		{name: "structured_completed", phase: `收尾`, persona: types.RolePersona{LeadershipTendency: 0.75}, discussed: true, want: `**你是枢纽型角色**，在所有问题都讨论完后，主动引导大家进行总结`},
		{name: "high_conflict_overrides_structured", phase: `总结`, persona: types.RolePersona{CooperationLevel: 1, ConflictLevel: "high"}, want: `- **对观点进行整合**`},
		{name: "summary_guidance_from_history", phase: `总结`, content: `谁愿意总结？`, want: `**已经有人引导总结**，但还没有人自荐汇报`},
		{name: "summary_volunteered_in_payload", phase: `总结`, content: `谁愿意总结？`, volunteered: true, want: `**已经有人自荐进行总结汇报**`},
		{name: "ordinary_task_is_not_summary_volunteer", phase: `总结`, content: `我来接着说`, want: `- **对观点进行整合**`},
		{name: "unknown_phase", phase: `其他`, want: `【阶段要求：最后补充与面试收尾`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			p := types.ReplyPayload{Card: analystCard(), Phase: tt.phase, AllKeyPoints: []string{`甲`, `乙`},
				AllKeyPointsDiscussed: tt.discussed, CurrentKeyPointIndex: tt.index, SummaryGuided: true, SummaryVolunteered: tt.volunteered,
				History: []types.HistoryItem{{SenderID: "other", SenderName: `甲`, Content: tt.content}},
			}
			p.Card.Persona = tt.persona
			var absent []string
			if tt.name == "high_conflict_overrides_structured" {
				absent = []string{`你是枢纽型角色`, `【重要限制】`, `**已经有人引导总结**`}
			}
			if tt.name == "ordinary_task_is_not_summary_volunteer" {
				absent = append(absent, `**已经有人自荐进行总结汇报**`)
			}
			checkPrompt(t, BuildReplyPrompt(p), []string{tt.want}, absent)
		})
	}
}

func TestCountSubQuestions(t *testing.T) {
	for _, tt := range []struct {
		name  string
		topic string
		want  int
	}{
		{"business_case_4", "……请小组讨论并产出：\n1. 矛盾是什么；\n2. 产品策略；\n3. 核心指标；\n4. 风险与应对。\n\n讨论规则：……", 4},
		{"open_debate_2", "……请小组先内部自由选择立场（正方 / 反方），再展开辩论：\n1. 双方各提 3 个核心论点；\n2. 辩论结束后，小组需达成一个折中结论：……\n\n讨论规则：……", 2},
		{"resource_3", "……请小组讨论后必须选出一个优先项目，并说明为什么另外两个暂缓：\n1. 判断标准；\n2. 如何排期兜底；\n3. 预判内部质疑。\n\n讨论规则：……", 3},
		{"priority_4_with_noise", "……请小组完成排序并说明理由。\n1. 需求A\n2. 需求B\n8. 需求H\n\n请小组完成：\n1. 分三档；\n2. 评估模型；\n3. 排顺序；\n4. 低成本方案。\n\n讨论规则：……", 4},
		{"none", "没有请小组引导语的题目正文", 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := countSubQuestions(tt.topic); got != tt.want {
				t.Errorf("countSubQuestions() = %d, want %d", got, tt.want)
			}
		})
	}
}

func TestReplyOpeningTimeAllocation(t *testing.T) {
	topic := "背景……\n\n请小组讨论并产出：\n1. 矛盾是什么；\n2. 产品策略；\n3. 核心指标。\n\n讨论规则：……"
	p := types.ReplyPayload{Card: analystCard(), Phase: `开局框架阶段`, Topic: topic}
	checkPrompt(t, BuildReplyPrompt(p), []string{
		`主动把控时间分配`,
		`题目共有 3 个小问`,
		`每个小问约 3 分钟`,
		`按小问 1 → 3 依次进行`,
	}, nil)
}

func TestBuildSelfIntroPrompt(t *testing.T) {
	card := analystCard()
	card.Background = &types.CandidateBackground{
		Education:  `硕士`,
		School:     `985 院校`,
		Major:      `金融学`,
		Internship: `字节跳动 产品经理 实习`,
	}
	p := types.ReplyPayload{Card: card, JobTitle: `产品经理`, Phase: `自我介绍阶段`, VoiceMode: true}
	prompt := BuildReplyPrompt(p)
	checkPrompt(t, prompt, []string{
		`自我介绍`, `985 院校`, `金融学`, `字节跳动 产品经理 实习`, `只输出一行 JSON`,
	}, nil)
	// 自我介绍只报背景，不能出现"回应/承接他人发言"的讨论式指令
	checkPrompt(t, prompt, nil, []string{`必须回应`, `上一个发言者`, `互动规则`, `最近讨论历史`})
}
