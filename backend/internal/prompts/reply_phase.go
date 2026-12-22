package prompts

import (
	"fmt"
	"math"
	"slices"
	"strings"

	"interview/backend/internal/types"
)

func replyPhaseHint(p types.ReplyPayload, recent []types.HistoryItem, topicPoints []string, displayRole string, opening bool) string {
	points := p.AllKeyPoints
	if len(points) == 0 {
		points = topicPoints
	}
	switch {
	case opening:
		return replyOpeningHint(p.Topic, p.History)
	case strings.Contains(p.Phase, `深入讨论`):
		base := `
【阶段要求：深入讨论与方案贡献 - 必须严格遵守】
- **提出自己的观点**，分析和评判其他人的观点，推进讨论
- **必须针对具体问题提出建设性观点**，推动整体方案向前发展
- 可以质疑、补充、延伸他人的观点，但要提出自己的见解
- **关注方案的可行性和完整性**，为整体方案贡献具体内容
- **针对其他人的观点进行分析和评判**，选取合适的，去掉不合适的
- 你的发言必须符合深入讨论与方案贡献阶段的特点，不能偏离到其他阶段的内容`
		return base + "\n" + roleDutyHint(displayRole) + "\n" + replyEvaluationHint(recent) + "\n" + replyKeyPointHint(p, points)
	case containsAny(p.Phase, `总结`, `收尾`):
		return replySummaryHint(p, recent, points, displayRole == "STRUCTURED")
	default:
		return `
【阶段要求：最后补充与面试收尾 - 必须严格遵守】
- **针对汇报者已汇报的内容**，进行适当的补充，也可默认不补充，不再进行任何发言
- 可以指出汇报中的遗漏点，或简洁认同
- **引导面试结束**，避免重复已经说过的内容
- 你的发言必须符合最后补充与面试收尾阶段的特点`
	}
}

func replyEvaluationHint(recent []types.HistoryItem) string {
	for _, m := range recent {
		if evaluativeStatement.MatchString(m.Content) {
			return `
【禁止重复评价】前面已经有人说过类似"XXX提到的XXX，都是/是XXX的好方向"这种评价性句式，你不能再重复这种句式。你应该直接提出自己的观点和建议，不要重复相同的评价性表达。`
		}
	}
	return ""
}

func roleDutyHint(displayRole string) string {
	switch displayRole {
	case "STRUCTURED":
		return `【你的固定职责：议程推进者】主动管理讨论节奏：提出当前小问的判断、时间取舍和暂定结论；每完成一问都明确“这一问结论是……，接下来进入第N问”。不能只等待真人确认。`
	case "AGGRESSIVE":
		return `【你的固定职责：观点与质疑者】必须主动提出自己的立场、反例和取舍；至少指出一个方案风险或不成立的边界，再给出替代方案。不能只追问真人，也不能只说“你怎么看”。`
	default:
		return `【你的固定职责：落地补充者】主动把讨论落到供给、流量、用户、指标和风险中的具体执行细节；提出可操作方案和3-5个衡量指标，补齐其他角色遗漏的落地问题。不能只附和或等待确认。`
	}
}

func replyOpeningHint(topic string, recent []types.HistoryItem) string {
	hasTimeAllocation := slices.ContainsFunc(recent, func(m types.HistoryItem) bool {
		if m.SenderID == hostSenderID {
			return false
		}
		return strings.Contains(m.Content, `时间分配`) ||
			(containsAny(m.Content, `分钟`) && containsAny(m.Content, `小问`, `每个`, `留`, `收尾`, `讨论`, `分析`, `阅读`, `汇报`))
	})
	timeAllocationHint := ""
	if hasTimeAllocation {
		timeAllocationHint = `
【重要】前面已经有人提出了时间分配方案，你不需要再重复分配时间。你应该直接提出自己的分析框架和观点，或者对已有的框架进行补充、细化。`
	} else if subQ := countSubQuestions(topic); subQ > 1 {
		perQ := int(math.Floor(9.0 / float64(subQ)))
		if perQ < 1 {
			perQ = 1
		}
		timeAllocationHint = fmt.Sprintf(`
【关键：主动把控时间分配】现在还没人分配时间，你要主动跳出来把控讨论节奏：
- 先数清题目共有 %d 个小问（编号 1、2、3…）。
- 把约 10 分钟的自由讨论按小问切分：每个小问约 %d 分钟，留 1 分钟左右收尾确认一致结论。
- 说明讨论顺序：按小问 1 → %d 依次进行。
- 说完时间分配后，直接进入第 1 个小问，发表你自己的观点。`, subQ, perQ, subQ)
	} else {
		timeAllocationHint = `
【关键：主动把控时间分配】现在还没人分配时间，你要主动跳出来把控讨论节奏：先数清题目有几个小问，把约 10 分钟按小问切分（留 1 分钟收尾确认结论），说明讨论顺序，然后直接进入第 1 个小问发表观点。`
	}
	topicOrderHint := ""
	if slices.ContainsFunc(recent, func(m types.HistoryItem) bool {
		return containsAny(m.Content, `按题目顺序`, `按题目`, `按顺序`) && containsAny(m.Content, `讨论`, `推进`, `进行`)
	}) {
		topicOrderHint = `
【禁止重复】前面已经有人说过"按题目顺序"、"按题目顺序讨论"等表达，你不需要再重复这个表达。你应该直接提出分析框架和观点，或者对已有的框架进行补充和细化。`
	}
	userContentHint := ""
	for i := len(recent) - 1; i >= 0; i-- {
		m := recent[i]
		if !isSpecificUserMessage(m) {
			continue
		}
		kind := `方案`
		if strings.Contains(m.Content, `路径`) {
			kind = `决策路径`
		} else if strings.Contains(m.Content, `框架`) {
			kind = `分析框架`
		}
		userContentHint = fmt.Sprintf(`
【关键要求】用户（%s）提出了具体的%s："%s"。你必须针对这个具体内容进行回应：
- **不能只说"我赞同"**，必须针对用户提出的具体内容进行分析、补充、细化或提出不同角度
- **必须给出实质性反馈**，例如：分析这个路径/框架的合理性、补充遗漏的环节、提出优化建议、或从不同角度提出观点
- 这是群面讨论，你必须回应用户提出的具体内容，不能忽略或简单附和`, m.SenderName, kind, m.Content)
		break
	}
	return fmt.Sprintf(`
【阶段要求：开局框架阶段 - 必须严格遵守】
- **发言的关键是提出整体分析框架**，例如按照什么顺序来分析，然后发表自己的观点
%s
%s
%s
%s
- 如果前面有人已经提出框架，你可以在此基础上补充、细化或提出不同角度的框架
- **这个阶段的核心任务是建立讨论的基础框架**
- **重要**：如果是第一个发言者，绝对不能使用"刚才"、"大家提到"、"前面说的"等表达，因为之前没有任何讨论内容
- 你的发言必须符合开局框架阶段的特点，不能偏离到其他阶段的内容`,
		timeAllocationHint, topicOrderHint, userContentHint, replyEvaluationHint(recent))
}

func replyKeyPointHint(p types.ReplyPayload, points []string) string {
	if len(points) == 0 {
		return ""
	}
	if p.AllKeyPointsDiscussed {
		return fmt.Sprintf(`
【核心要点讨论状态】所有核心要点（%s）都已经讨论完毕。现在可以引导大家进行总结，或者对讨论内容进行整合。`, strings.Join(points, `、`))
	}
	// The shared Go payload represents the optional TS numeric index as a value.
	index := p.CurrentKeyPointIndex
	current := ""
	if p.CurrentKeyPoint != nil {
		current = *p.CurrentKeyPoint
	}
	if current == "" {
		current, _ = pointAt(points, index)
	}
	if current != "" {
		if 10-p.KeyPointDiscussionCount <= 0 {
			if next := index + 1; next < float64(len(points)) {
				return fmt.Sprintf(`
【核心要点讨论状态】当前要点"%[1]s"的讨论次数已达上限（10次）。你要先推动大家就"%[1]s"形成一个一致结论（少数服从多数、或多数被少数说服都行），用一句话把结论定下来，然后引导大家进入下一个要点"%[2]s"的讨论。可以说"关于%[1]s，我们的结论是……，接下来我们讨论%[2]s"或类似的话。`, current, pointLabel(points, next))
			}
			return fmt.Sprintf(`
【核心要点讨论状态】当前要点"%s"的讨论次数已达上限（10次）。这是最后一个要点，你要先推动大家就"%s"形成一个一致结论，再引导大家进行总结。`, current, current)
		}
		return fmt.Sprintf(`
【核心要点讨论状态】当前正在讨论要点"%s"（已讨论%s次，最多10次）。请继续针对这个要点提出观点和建议。
- 如果大家在这个要点上有分歧，主动推动收敛：先摆出双方理由，再给出你的判断，推动形成一致结论，不要无限发散。`, current, jsNumber(p.KeyPointDiscussionCount))
	}
	if index < float64(len(points)) {
		return fmt.Sprintf(`
【核心要点讨论状态】需要开始讨论要点"%s"。请针对这个要点提出观点和建议。`, pointLabel(points, index))
	}
	return ""
}

func replySummaryHint(p types.ReplyPayload, recent []types.HistoryItem, points []string, structured bool) string {
	hasSummaryGuidance := slices.ContainsFunc(recent, func(m types.HistoryItem) bool {
		return proposesSummary(m.Content)
	})
	// The other TS volunteering phrases all contain “我来”. SummaryGuided in
	// the payload is not read by the TS builder; only the history is checked.
	hasVolunteered := p.SummaryVolunteered || slices.ContainsFunc(recent, func(m types.HistoryItem) bool {
		return containsAny(m.Content, `我来汇报`, `我来总结`, `我负责汇报`, `由我汇报`)
	})
	if structured && !hasSummaryGuidance {
		if p.AllKeyPointsDiscussed || len(points) == 0 {
			return `
【阶段要求：引导与总结陈词 - 必须严格遵守】
- **你是枢纽型角色**，在所有问题都讨论完后，主动引导大家进行总结
- **先锁定一致结论**：引导总结前，先用一句话把已达成的一致结论概括出来，再邀请大家确认或补充
- 可以说"我们讨论得差不多了，现在需要有人来总结一下我们的讨论内容，谁愿意来汇报？"或类似的话
- **对观点进行整合**，把深入讨论阶段讨论的内容梳理清楚，确保不遗漏重要细节
- 你的发言必须符合引导与总结陈词阶段的特点`
		}
		summaryControlHint := fmt.Sprintf(`
【重要限制】核心要点还没有全部讨论完。还有以下要点需要讨论：%s。你不能引导总结，应该继续讨论这些要点。`,
			strings.Join(sliceFrom(points, p.CurrentKeyPointIndex), `、`))
		return fmt.Sprintf(`
【阶段要求：引导与总结陈词 - 必须严格遵守】
%s
- **你是枢纽型角色**，但核心要点还没有全部讨论完，不能引导总结
- 应该继续讨论剩余的要点，或者引导大家进入下一个要点的讨论
- 你的发言必须符合当前阶段的特点`, summaryControlHint)
	}
	if hasSummaryGuidance && !hasVolunteered {
		return `
【阶段要求：引导与总结陈词 - 必须严格遵守】
- **已经有人引导总结**，但还没有人自荐汇报
- **主动争取汇报**：如果还没人自荐，你要主动跳出来承担汇报角色，说"我来总结一下"或"我来汇报"等
- **如果自荐，你需要对前述整体的讨论内容进行总结**，并用有条理的方式呈现和表述出来
- **对观点进行整合**，把深入讨论阶段讨论的内容梳理清楚，确保不遗漏重要细节
- 如果是汇报者，要清晰有逻辑地汇报出来，用有条理的方式呈现讨论结果
- 你的发言必须符合引导与总结陈词阶段的特点`
	}
	if hasVolunteered {
		return `
【阶段要求：引导与总结陈词 - 必须严格遵守】
- **已经有人自荐进行总结汇报**
- 你可以对总结进行补充，指出遗漏的重要细节，或者简洁地表示同意
- **避免重复已经说过的内容**
- **对观点进行整合**，把深入讨论阶段讨论的内容梳理清楚，确保不遗漏重要细节
- 如果已经有人自荐汇报，其他角色可以确认共识，或提出总结的关键要点
- 你的发言必须符合引导与总结陈词阶段的特点`
	}
	return `
【阶段要求：引导与总结陈词 - 必须严格遵守】
- **对观点进行整合**，把深入讨论阶段讨论的内容梳理清楚，确保不遗漏重要细节
- 如果是汇报者，要清晰有逻辑地汇报出来，用有条理的方式呈现讨论结果
- 你的发言必须符合引导与总结陈词阶段的特点`
}
