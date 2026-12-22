package prompts

import (
	"fmt"
	"regexp"
	"strconv"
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
可以接住最近一位同伴的具体主张，再贡献新理由、反例或实施细节；也可以直接提出新的独立观点。
评价观点时说明依据和影响，不把真人当作需要纠正的人；有新证据时可以更新自己的判断，但不要求他人改口。
真人和AI候选人地位平等，不要求每轮点名真人或特意等真人确认。
少数意见也可能更有道理。需要表决时先列清具体备选项，只统计确实表态的人。
沉默和未发言不等于赞成，不得编造真人观点、票数、数据或“全员一致”。
每问讨论后用一句话概括当前判断和仍存分歧即可，不要要求陈明或任何同伴确认、批准或修正观点。
仅由被指定的议程推进候选人负责发起小问转换；其他AI看到真人或同伴已说出“进入第N问”等推进话语时，直接讨论新问题，不复述推进口号。真人随时可以自行推进，不受此角色分工限制。
结论可以保留少数意见，不要求制造全员一致；任何人都可以在有新理由时补充或改变自己的观点。
`)
	guideName := ""
	if len(p.AllKeyPoints) > 0 {
		// 本场开场顺序首位候选人作为唯一 AI 议程推进者。若历史中真人已推进当前议程，
		// 则无人需要重复提示；真人始终可在任何时候自行推进。
		guideName = "你不是AI议程推进者，不要提出题号或转题口号；直接贡献观点。"
		if p.KeyPointGuide {
			guideName = "你是本场自我介绍顺序第一位的AI候选人，也是唯一负责发起AI小问推进的人。"
		}
		b.WriteString("\n议程推进分工：" + guideName + "\n")
	}
	if len(p.AllKeyPoints) > 0 {
		b.WriteString("\n题面任务小问（逐项覆盖）\n")
		for i, question := range p.AllKeyPoints {
			fmt.Fprintf(&b, "%d. %s\n", i+1, question)
		}
		if p.PhaseRemainingMs != nil && containsAny(p.Phase, "开局框架", "深入讨论") {
			remaining := max(0, *p.PhaseRemainingMs/1000)
			questionCount := float64(len(p.AllKeyPoints))
			deadline := 60 + (questionCount-p.CurrentKeyPointIndex-1)*540/questionCount
			fmt.Fprintf(&b, "当前第%d问，剩余约%.0f秒。自由讨论总计10分钟，按题目小问顺序覆盖，最后约1分钟整理结论。\n", int(p.CurrentKeyPointIndex)+1, remaining)
			if remaining <= deadline+20 || p.KeyPointDiscussionCount >= 6 {
				if p.KeyPointGuide && !userAlreadyGuided(p.History, p.CurrentKeyPointIndex+2) {
					b.WriteString("你是本场唯一负责发起AI议程转换的候选人。当前小问已有基本分析时，用一句简短判断点出下一小问并转入讨论；不要等待一致结论，也不要要求真人修正。若真人或同伴已经明确推进，禁止再说推进话术，直接讨论当前小问。\n")
				} else {
					b.WriteString("你不负责发起AI议程转换。真人或议程推进候选人一旦明确进入下一小问，你就直接讨论该小问，不要重复报题号、时间安排或转题口号。\n")
				}
				b.WriteString("围绕当前小问提出新观点、评价已有方案并指出理由，不要重复相同论点。\n")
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

var userQuestionNumber = regexp.MustCompile(`第\s*([一二三四五六七八九十\d]+)\s*(?:个)?\s*(?:小问|问题|问|题)`)

func userAlreadyGuided(history []types.HistoryItem, index float64) bool {
	for _, item := range history {
		if item.SenderID == "user" && guidesToNextKeyPoint(item.Content) {
			match := userQuestionNumber.FindStringSubmatch(item.Content)
			if len(match) == 2 && parseChineseNumber(match[1]) == int(index) {
				return true
			}
		}
	}
	return false
}

func parseChineseNumber(raw string) int {
	if n, err := strconv.Atoi(raw); err == nil {
		return n
	}
	values := map[rune]int{'一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10}
	if raw == "十" {
		return 10
	}
	if len([]rune(raw)) == 2 && []rune(raw)[0] == '十' {
		return 10 + values[[]rune(raw)[1]]
	}
	if len([]rune(raw)) == 2 && []rune(raw)[1] == '十' {
		return values[[]rune(raw)[0]] * 10
	}
	return values[[]rune(raw)[0]]
}
