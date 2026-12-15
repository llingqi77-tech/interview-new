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
