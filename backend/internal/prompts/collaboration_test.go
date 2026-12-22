package prompts

import (
	"strings"
	"testing"

	"interview/backend/internal/types"
)

func TestCollaborationRetainsEarlierReasoning(t *testing.T) {
	history := []types.HistoryItem{{SenderID: "user", Content: "保留小流量试验来核实成本"}}
	for range 12 {
		history = append(history, types.HistoryItem{SenderID: "peer", Content: "继续比较方案"})
	}
	remaining := 70.0 * 1000
	p := types.ReplyPayload{Card: analystCard(), Phase: "深入讨论与方案贡献", History: history,
		AllKeyPoints: []string{"项目选择", "实施风险"}, PhaseRemainingMs: &remaining}
	prompt := BuildReplyPrompt(p)
	for _, want := range []string{"保留小流量试验", "独立判断", "沉默和未发言不等于赞成", "主动自荐", "1. 项目选择", "2. 实施风险"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("missing %q", want)
		}
	}
}

func TestCandidateCollaborationUsesSingleAgendaGuideAndEqualCandidateLanguage(t *testing.T) {
	card := analystCard()
	p := types.ReplyPayload{
		Card: card, Phase: "深入讨论", KeyPointGuide: true,
		AllKeyPoints: []string{"价值", "风险"}, CurrentKeyPoint: testPtr("价值"),
		PhaseRemainingMs: testPtr(180_000.0),
	}
	prompt := BuildReplyPrompt(p)
	for _, want := range []string{"你是本场自我介绍顺序第一位的AI候选人，也是唯一负责发起AI小问推进的人", "真人随时可以自行推进", "不要要求陈明或任何同伴确认、批准或修正观点"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("prompt missing %q", want)
		}
	}
	if strings.Contains(prompt, "邀请真人确认或修正") {
		t.Fatal("prompt still treats the user as someone to be corrected or waits for confirmation")
	}

	p.KeyPointGuide = false
	prompt = BuildReplyPrompt(p)
	if !strings.Contains(prompt, "你不是AI议程推进者") {
		t.Fatal("non-guide AI was not told to avoid agenda announcements")
	}

	p.KeyPointGuide = true
	p.History = []types.HistoryItem{{SenderID: "user", SenderName: "陈明", Content: "现在我们推进到第2小问，分析验证方案"}}
	prompt = BuildReplyPrompt(p)
	if !strings.Contains(prompt, "你是本场自我介绍顺序第一位的AI候选人，也是议程推进者；时间接近计划节点时可简短指出下一小问") {
		t.Fatal("AI did not retain its single guide role after the user signal named a different point")
	}
	if strings.Contains(prompt, "邀请真人确认或修正") || strings.Contains(prompt, "必须回应用户") {
		t.Fatal("user is still treated as needing correction")
	}
	p.CurrentKeyPointIndex = 1
	p.CurrentKeyPoint = testPtr("风险")
	p.History = []types.HistoryItem{{SenderID: "user", SenderName: "陈明", Content: "现在推进到第2小问，先看验证方案"}}
	prompt = BuildReplyPrompt(p)
	if !strings.Contains(prompt, "你是本场自我介绍顺序第一位的AI候选人") {
		t.Fatal("AI should stop announcing after the user already advanced to the current point")
	}
}

func TestSummaryHonorsSelectedReporter(t *testing.T) {
	p := types.ReplyPayload{Card: analystCard(), Phase: "引导与总结陈词",
		SummarySpeakerID: "user", SummarySpeakerName: "真人"}
	if prompt := BuildReplyPrompt(p); !strings.Contains(prompt, "已确定汇报人：真人") || strings.Contains(prompt, "你是汇报人，现在正式汇报") {
		t.Fatal("AI should support the selected human reporter")
	}
	p.SummarySpeakerID = p.Card.ID
	if !strings.Contains(BuildReplyPrompt(p), "你是汇报人，现在正式汇报") {
		t.Fatal("selected AI should deliver the report")
	}
}
