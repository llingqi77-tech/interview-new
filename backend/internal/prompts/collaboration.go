package prompts

import (
	"fmt"
	"strings"

	"interview/backend/internal/types"
)

// collaborationHint keeps the agenda and earlier contributions available after
// they have fallen outside the short conversational window.
func collaborationHint(p types.ReplyPayload) string {
	if !containsAny(p.Phase, "开局框架", "深入讨论", "总结", "收尾") {
		return ""
	}
	var b strings.Builder
	b.WriteString(`
【小组协作规则，优先于通用措辞要求】
你与真人、另外两位AI都是平等候选人。按题面约束、证据、成本和收益形成独立判断。
每次先接住最近一位同伴的具体主张，再贡献一个新理由、反例、实施细节或修正方案。
合理时肯定，存在漏洞时说明原因并提出替代方案，被说服时明确修正自己的立场。
真人已经获得具体回应后，可以继续回应其他同伴，不必每轮重复引用真人。
少数意见也可能更有道理。需要表决时先列清具体备选项，只统计确实表态的人。
沉默和未发言不等于赞成，不得编造真人观点、票数、数据或“全员一致”。
每问收敛时说明采纳的方案、理由、尚存异议，再邀请真人确认或修正。
转题时使用明确的“这一问暂定结论是……，接下来进入第N问”；最后一问使用“这一问结论是……，全部小问讨论完，准备汇报”。
这些是议程推进信号，暂定结论仍可被后续发言修正。
`)
	if len(p.AllKeyPoints) > 0 {
		b.WriteString("\n题面任务小问（逐项覆盖）\n")
		for i, question := range p.AllKeyPoints {
			fmt.Fprintf(&b, "%d. %s\n", i+1, question)
		}
		if p.PhaseRemainingMs != nil && containsAny(p.Phase, "开局框架", "深入讨论") {
			remaining := max(0, *p.PhaseRemainingMs/1000)
			questionCount := float64(len(p.AllKeyPoints))
			deadline := 60 + (questionCount-p.CurrentKeyPointIndex-1)*540/questionCount
			fmt.Fprintf(&b, "当前第%d问，剩余约%.0f秒。按9分钟分配各小问、预留1分钟确认结论与汇报人。\n", int(p.CurrentKeyPointIndex)+1, remaining)
			if remaining <= deadline+35 || p.KeyPointDiscussionCount >= 8 {
				b.WriteString("当前小问时间接近用完：比较已有主张，给出有理由的暂定结论并邀请修正，随后明确转入下一问。别继续重复相同论点。\n")
			}
			if remaining <= 90 {
				b.WriteString("自由讨论即将结束：逐项检查所有小问，补齐遗漏的答案，区分已确认结论与暂定方案。尚未推选汇报人时主动自荐‘我来汇报’，给真人接手机会。此时先确认提纲，正式报告留到总结陈词环节。\n")
			}
		}
	}
	if p.SummarySpeakerID != "" {
		fmt.Fprintf(&b, "\n已确定汇报人：%s（%s）。其他人帮助确认提纲与补漏。\n", p.SummarySpeakerName, p.SummarySpeakerID)
		if containsAny(p.Phase, "总结", "收尾") && p.Card.ID == p.SummarySpeakerID {
			b.WriteString("你是汇报人，现在正式汇报。按小问逐项概括方案、理由和执行措施，保留实际存在的分歧。只使用真实讨论内容。本轮可用300到500字，优先于100字通用限制；后续发言只补遗漏，避免重复整篇报告。\n")
		}
	}
	if len(p.History) > 10 {
		b.WriteString("\n较早的讨论原话（供回顾方案、异议与本人立场，不是已确认共识）\n")
		b.WriteString(dialogue(p.History[:len(p.History)-10], ""))
	}
	return b.String()
}
