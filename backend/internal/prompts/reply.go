package prompts

import (
	"fmt"
	"math"
	"slices"
	"strings"

	"interview/backend/internal/types"
)

// BuildSelfIntroPrompt asks a candidate to introduce only their background
// (school / major / internship), without responding to or continuing others.
func BuildSelfIntroPrompt(p types.ReplyPayload) string {
	background := `你的学校、专业和实习背景。`
	if bg := p.Card.Background; bg != nil {
		background = fmt.Sprintf(`学校：%s；专业：%s；学历：%s；实习：%s`, bg.School, bg.Major, bg.Education, bg.Internship)
	}
	voiceHint := ""
	if p.VoiceMode {
		voiceHint = `
【输出格式（必须严格遵守）】只输出一行 JSON，不要输出任何其他文字：
{"content": "你的自我介绍（100字以内）", "emotion": "neutral|positive", "target": null, "stepfun_tts_instruction": "语气指令，如：自然、自信"}`
	}
	return fmt.Sprintf(`你正在参加一场【%s】岗位的无领导小组讨论面试，当前是【自我介绍】环节。
你是：%s（%s）

你的真实背景（必须照实介绍，不得编造或改动）：
%s

任务：做一段 1 分钟以内的自我介绍，只介绍自己的学校、专业和实习背景。

硬性规则：
- 只陈述自己的背景，不要评价、回应、承接或延续前面任何人的发言。
- 不要使用"刚才XX说"、"我同意XX"、"我也赞同"、"承接前面"等表达。
- 不要提问，不要进入自由讨论，不要发表对题目的观点。
- 口语自然，2-4 句，绝对禁止 Markdown 格式。
%s`, p.JobTitle, p.Card.Name, PersonaDescription(p.Card), background, voiceHint)
}

// BuildReplyPrompt assembles one LGD candidate's speaking instructions.
func BuildReplyPrompt(p types.ReplyPayload) string {
	if strings.Contains(p.Phase, `自我介绍`) {
		return BuildSelfIntroPrompt(p)
	}
	recent := historyTail(p.History, 10)
	first := len(p.History) == 0 || (len(p.History) == 1 && p.History[0].SenderID == p.Card.ID)
	lastIsUser := false
	if li := lastNonHostIndex(recent); li >= 0 {
		lastIsUser = recent[li].SenderID == "user"
	}
	opening := strings.Contains(p.Phase, `开局框架`)
	displayRole := cardDisplayRole(p.Card)
	persona := PersonaDescription(p.Card)
	topicKeyPoints := extractKeyPoints(p.Topic)

	base := SystemPromptBase
	for _, replacement := range [][2]string{
		{"{jobTitle}", p.JobTitle},
		{"{topic}", p.Topic},
		{"{characterName}", p.Card.Name},
		{"{characterRole}", displayRole},
		{"{characterPersonality}", persona},
		{"{phase}", p.Phase},
		{"{userName}", userName},
	} {
		base = jsReplaceFirst(base, replacement[0], replacement[1])
	}

	logicHint := replyLogicHint(first, len(p.History) <= 2)
	contextHint := replyContextHint(recent, p.Card.ID, opening, lastIsUser)
	phaseHint := replyPhaseHint(p, recent, topicKeyPoints, displayRole, opening)
	comprehensiveHint := replyComprehensiveHint(recent, p.Card.Name)
	userHint := replyUserHint(recent, lastIsUser)
	guidanceHint := replyGuidanceHint(recent, topicKeyPoints)
	styleHint := fmt.Sprintf(replyStyleTemplate, persona)

	remainingHint := ""
	if p.PhaseRemainingMs != nil && *p.PhaseRemainingMs >= 0 {
		remainingHint = fmt.Sprintf(`
【时间提醒】当前阶段剩余 %s 秒，倒计时结束将强制进入下一阶段，请合理安排发言。`, jsNumber(math.Ceil(*p.PhaseRemainingMs/1000)))
	}
	voiceHint := ""
	if p.VoiceMode {
		voiceHint = `
【输出格式（必须严格遵守）】只输出一行 JSON，不要输出任何其他文字：
{"content": "你的发言内容（100字以内）", "emotion": "neutral|positive|tense|serious", "target": "user|ai_id|null", "stepfun_tts_instruction": "语气指令，如：语速稍快、坚定有力"}
其中 emotion 同时驱动语音合成语气与形象表情；target 指向你要回应的对象。`
	}

	speakerDirective := `【核心要求】必须基于前述1-2个发言者的具体发言内容进行回应，必须引用他们的具体观点，不能自说自话`
	citeDirective := `必须引用前述1-2个发言者的具体观点或内容，然后在此基础上提出自己的观点`
	considerDirective := `同时要综合考虑讨论历史中其他所有参与者的发言，体现出对整体讨论的关注`
	analysisDirective := `在综合考虑前述人的发言基础上，进行分析并给出自己的观点，要有自己的评判标准`
	if first {
		speakerDirective = `你是第一个发言者，直接提出你的框架和观点，不要使用"刚才"、"大家提到"、"前面说的"等表达`
		citeDirective = ""
		considerDirective = ""
		analysisDirective = `直接提出整体分析框架，例如按照什么顺序来分析，以及进行时间分配，然后发表自己的观点`
	}

	return fmt.Sprintf(`
    %s

    最近讨论历史（包含所有参与者的发言）：
    %s

    %s
    %s
    %s
    %s
    %s
    %s
    %s
    %s
    %s

    请发表你的言论：
    - **【最重要】必须严格遵守当前阶段（%s）的发言特点和要求**，不能偏离到其他阶段的内容。
    - %s
    - %s
    - %s
    - **重要**：不要用"我同意XXX，也同意XXX的观点"这种固定句式
    - **【禁止重复 - 适用于所有AI角色】你的发言中不能有连续的10个字与前述发言者完全一样，不能重复前述发言人已经说过的内容**
    - %s
    - **【有效性要求】必须是有观点和内容的有效发言**：不能只是简单附和或者质疑，必须提出具体的观点、分析或建议
    - 使用自然真实的表达方式
    - **【关键要求】如果讨论历史中有用户（%s）的发言，你必须在他的发言基础上进行回应，不能仅仅与其他AI角色互动而忽略用户的发言**
    - **【阶段原则检查】在生成回复前，请确认你的发言完全符合当前阶段（%s）的要求，这是强制要求，必须严格遵守。
  `, base, dialogue(recent, `（目前还没有讨论内容）`), logicHint, contextHint, phaseHint,
		comprehensiveHint, userHint, guidanceHint, styleHint, remainingHint, voiceHint,
		p.Phase, speakerDirective, citeDirective, considerDirective, analysisDirective, userName, p.Phase) + collaborationHint(p)
}

func replyLogicHint(first, early bool) string {
	if !first && !early {
		return ""
	}
	speaker, content := `前几个`, `几乎没有`
	if first {
		speaker, content = `第一个`, `没有任何`
	}
	return fmt.Sprintf(`
【重要逻辑检查】你是%s发言者，讨论历史中%s之前的讨论内容。因此：
- **绝对禁止**使用"刚才"、"大家提到"、"前面说的"、"之前讨论的"等表达
- **绝对禁止**引用不存在的讨论内容
- 如果是第一个发言者，直接提出你的框架和观点，不要说"刚才"、"大家"等
- 如果是前几个发言者，只能引用确实存在的、在你之前发言者的内容`, speaker, content)
}

const replyStyleTemplate = `
发言风格要求：
- **避免固定句式**：不要总是用"我同意XXX的观点"、"我反对XXX"、"我要补充XXX"这种固定开头
- **使用自然表达**：可以直接说"我也赞同，我补充一点..."、"我认为..."、"从另一个角度看..."、"这里有个问题..."等
- **可以直接说观点**：不需要每次都先表态，可以直接切入主题
- **禁止重复内容**：前述发言人已经说过的内容，你不能重复。你的发言中不能有连续的10个字与前述发言者完全一样。这适用于所有AI角色，必须严格遵守
- **特别禁止重复固定表达**：不能重复相同的表达，如"我赞同按题目顺序"、"按题目顺序推进"等
- **特别禁止重复评价性语句**：不能重复相同的评价性语句，如"XXX提到的XXX确实是核心痛点"、"XXX的思路很清晰"等
- **【关键禁止】禁止重复评价性句式**：如果前面已经有人说过类似"XXX提到的XXX，都是/是XXX的好方向"这种评价性句式，你不能再重复这种句式
- **避免重复引导和总结**：如果前面已经有人引导到下一部分/阶段并进行了总结，你应该直接进入该部分的讨论
- **必须针对用户的具体内容进行回应**：如果用户提出了具体的决策路径、框架或方案，你不能只说"我赞同"，必须针对这个具体内容进行分析、补充、细化或提出不同角度，给出实质性反馈
- **内容简短有效**：控制在100字以内，内容要简短且有效，不要冗长
- 在综合考虑他人观点的基础上，要有自己的分析和评判标准，且不能偏离题目的核心
- 必须基本符合你的性格特点：%s
`

func specificUserResponseHint(content string, isPath bool) string {
	if isPath {
		return fmt.Sprintf(`
【关键要求】用户提出了具体的决策路径："%s"。你必须针对这个路径进行回应：
- **不能只说"我赞同"**，必须针对这个路径进行分析、补充、细化或提出不同角度
- **必须给出实质性反馈**，例如：分析这个路径的合理性、补充遗漏的环节、提出优化建议、或从不同角度提出观点`, content)
	}
	return fmt.Sprintf(`
【关键要求】用户提出了具体的框架/方案："%s"。你必须针对这个框架/方案进行回应：
- **不能只说"我赞同"**，必须针对这个框架/方案进行分析、补充、细化或提出不同角度
- **必须给出实质性反馈**，例如：分析这个框架的合理性、补充遗漏的要点、提出优化建议、或从不同角度提出观点`, content)
}

func replyContextHint(recent []types.HistoryItem, cardID string, opening, lastIsUser bool) string {
	// 主持人只做流程播报、不参与业务讨论，跳过它来定位「上一个发言者」。
	lastIdx := lastNonHostIndex(recent)
	if lastIdx < 0 {
		return ""
	}
	last := recent[lastIdx]
	lastIsUser = last.SenderID == "user"
	var secondLast *types.HistoryItem
	secondMention, secondConsideration := "", ""
	if lastIdx >= 1 {
		if prev := lastNonHost(recent[:lastIdx]); prev != nil {
			secondLast = prev
			if secondLast.SenderName != "" {
				secondMention = fmt.Sprintf(`倒数第二个发言者是%s，他说了："%s"。`, secondLast.SenderName, secondLast.Content)
				secondConsideration = `同时要考虑` + secondLast.SenderName + `的观点，综合回应`
			}
		}
	}

	if lastIsUser {
		specific := ""
		if hasDecisionPath(last.Content) {
			specific = specificUserResponseHint(last.Content, true) + `
- 这是群面讨论，你必须回应用户提出的具体路径，不能忽略或简单附和`
		} else if hasFramework(last.Content) {
			specific = specificUserResponseHint(last.Content, false) + `
- 这是群面讨论，你必须回应用户提出的具体框架/方案，不能忽略或简单附和`
		}
		if opening {
			return fmt.Sprintf(`
【核心要求】上一个发言者是用户（考生）%s，他说了："%s"。%s当前是开局框架阶段。你必须基于前述1-2个发言者的具体内容进行回应：
%s
- **必须引用前述发言者的具体观点**，不能自说自话
- 如果用户提出了框架，你可以在此基础上补充、细化或提出不同角度的框架
- 如果用户提出了观点，你可以同意并推进，或质疑后提出自己的框架思路
- %s
- 不能只说"我同意"，必须针对具体内容做出实质性回应，提出有观点和内容的有效发言
- 必须符合当前阶段（开局框架阶段）的特点
这是群面讨论，你必须回应用户的发言内容，不能忽略他。`, last.SenderName, last.Content, secondMention, specific, secondConsideration)
		}
		return fmt.Sprintf(`
【核心要求】上一个发言者是用户（考生）%s，他说了："%s"。%s你必须基于前述1-2个发言者的具体内容进行回应：
%s
- **必须引用前述发言者的具体观点**，不能自说自话
- **同意并推进**：如果你同意他的观点，要在此基础上推进讨论，提出下一步或延伸思考
- **质疑后提出观点**：如果你不同意或认为有问题，要明确指出问题所在，然后提出自己的观点
- **补充**：如果你认为他的观点不完整，要补充具体的细节或角度
- %s
- 不能只说"我同意"或"我反对"，必须针对具体内容做出实质性回应，提出有观点和内容的有效发言
- 必须符合当前阶段的特点
这是群面讨论，你必须回应用户的发言内容，不能忽略他。`, last.SenderName, last.Content, secondMention, specific, secondConsideration)
	}
	if last.SenderID == cardID {
		if secondLast != nil {
			return fmt.Sprintf(`
【核心要求】上一个发言者是你自己，你不能同意自己的观点。你必须基于倒数第二个发言者%s的发言内容进行回应："%s"。请针对他的具体观点进行回应，提出有观点和内容的有效发言，必须符合当前阶段的特点。`, secondLast.SenderName, secondLast.Content)
		}
		return `重要：上一个发言者是你自己，你不能同意自己的观点。请针对讨论中其他人的观点进行回应，或者提出新的角度。`
	}
	if last.SenderName == "" {
		return ""
	}
	if opening {
		return fmt.Sprintf(`
【核心要求】上一个发言者是%s，他说了："%s"。%s当前是开局框架阶段。你必须基于前述1-2个发言者的具体内容进行回应：
- **必须引用前述发言者的具体观点**，不能自说自话
- 不能只说"我同意"，要在此基础上提出框架思路、补充框架要点或提出不同角度的框架
- %s
- 必须提出有观点和内容的有效发言，符合当前阶段（开局框架阶段）的特点`, last.SenderName, last.Content, secondMention, secondConsideration)
	}
	return fmt.Sprintf(`
【核心要求】上一个发言者是%s，他说了："%s"。%s你必须基于前述1-2个发言者的具体内容进行回应：
- **必须引用前述发言者的具体观点**，不能自说自话
- 请对他的发言做出回应，但要提出自己的见解
- %s
- 必须提出有观点和内容的有效发言，符合当前阶段的特点`, last.SenderName, last.Content, secondMention, secondConsideration)
}

func replyComprehensiveHint(recent []types.HistoryItem, cardName string) string {
	baseName, _, _ := strings.Cut(cardName, " (")
	seen := make(map[string]bool, len(recent))
	var otherParticipants []string
	for _, m := range recent {
		name := m.SenderName
		if !seen[name] && name != baseName {
			otherParticipants = append(otherParticipants, name)
		}
		seen[name] = true
	}
	if len(seen) <= 1 {
		return ""
	}
	examples := [2]string{"XX", "XX"}
	for i := range min(len(otherParticipants), len(examples)) {
		if otherParticipants[i] != "" {
			examples[i] = otherParticipants[i]
		}
	}
	userHint := ""
	if seen[userName] || seen[userDisplayName] {
		userHint = `- **【关键】讨论历史中有用户（` + userName + `）的发言，你必须体现出对他的关注和回应，不能仅仅与其他AI角色互动**`
	}
	return fmt.Sprintf(`
【重要】这是小组讨论，讨论历史中包含了以下参与者的发言：%s。你在发言时：
- **必须回应前述发言者**，这是基本要求
- **同时要综合考虑其他所有参与者的观点**，体现出你在认真倾听所有人的发言
- **关键：不要用固定句式**：不要总是说"我同意XXX，也同意XXX的观点"这种固定句式
- **要有自己的分析和评判**：在综合考虑前述人的发言基础上，进行分析并给出自己的观点，要有自己的评判标准
- 可以自然地引用其他角色的观点作为分析的基础，例如"刚才%s提到的...让我想到...，还有%s说的...，从我的角度看..."，然后给出自己的分析和判断
- 要有自己的评判标准，对不同的观点进行分析、比较、筛选，然后提出自己的见解
- 让讨论更有互动性，不要只关注一个人，要体现出对整体讨论的关注
%s`, strings.Join(otherParticipants, `、`), examples[0], examples[1], userHint)
}

func replyUserHint(recent []types.HistoryItem, lastIsUser bool) string {
	var contents []string
	for _, m := range recent {
		if m.SenderID == "user" {
			contents = append(contents, m.Content)
		}
	}
	if len(contents) == 0 {
		return ""
	}
	userMessageContents := strings.Join(contents, `；`)
	firstSpecific := slices.IndexFunc(recent, isSpecificUserMessage)
	if lastIsUser {
		specific := ""
		if firstSpecific >= 0 {
			content := recent[firstSpecific].Content
			if strings.Contains(content, `路径`) {
				specific = specificUserResponseHint(content, true)
			} else if containsAny(content, `框架`, `方案`) {
				specific = specificUserResponseHint(content, false)
			}
		}
		return fmt.Sprintf(`
【核心要求】上一个发言者是用户（考生）%s，他说了："%s"。你必须针对他的具体发言内容进行回应：
%s
- **同意并推进**：如果你同意他的观点，要在此基础上推进讨论，提出下一步或延伸思考
- **质疑后提出观点**：如果你不同意或认为有问题，要明确指出问题所在，然后提出自己的观点
- **补充**：如果你认为他的观点不完整，要补充具体的细节或角度
- 不能只说"我同意"或"我反对"，必须针对他的具体内容做出实质性回应
- 这是群面讨论，你必须回应用户的发言内容，不能忽略他。`, userName, userMessageContents, specific)
	}

	specific := ""
	if firstSpecific >= 0 {
		content := recent[firstSpecific].Content
		kind := `框架/方案`
		if strings.Contains(content, `路径`) {
			kind = `决策路径`
		}
		specific = fmt.Sprintf(`
【特别提醒】用户提出了具体的%s："%s"。即使上一个发言者不是用户，你也应该在回应中体现出对这个具体内容的关注和反馈，不能忽略。`, kind, content)
	}
	return fmt.Sprintf(`
【关键要求】讨论历史中包含用户（考生）%s的发言："%s"。即使上一个发言者不是用户，你也必须：
%s
- **在回应中体现出对用户观点的关注和回应**，不能仅仅与其他AI角色互动
- **禁止**：三个AI角色之间互相同意和质疑，而完全忽略用户的发言
- 这是群面讨论，所有参与者都应该互相回应，**特别是要回应用户的发言**
- 你可以在回应上一个发言者的同时，自然地引用用户的观点，例如"刚才%s提到的...，结合上一个发言者的观点，我认为..."，然后给出自己的分析和判断`, userName, userMessageContents, specific, userName)
}

func replyGuidanceHint(recent []types.HistoryItem, topicKeyPoints []string) string {
	hasGuidance := slices.ContainsFunc(recent, func(m types.HistoryItem) bool {
		return guidesToNextKeyPoint(m.Content)
	})
	if !hasGuidance {
		return ""
	}
	// The latest message selection uses broader follow-up terms than the signal.
	for i := len(recent) - 1; i >= 0; i-- {
		m := recent[i]
		if !guidanceLead(m.Content) || !containsAny(m.Content, `讨论`, `规划`, `设计`, `分析`, `策略`, `方案`, `框架`) {
			continue
		}
		if nextPart := guidedKeyPoint(m.Content, topicKeyPoints); nextPart != "" {
			return fmt.Sprintf(`
【重要】前面的发言者（%[1]s）已经引导到"%[2]s"的讨论，并进行了总结。你不需要：
- 重复总结前面的内容（如"我们已经明确了..."、"刚才的思路很清晰"等）
- 重复引导性话语（如"接下来我们应该..."、"现在进入..."等）
- 重复评价性话语（如"XXX的思路很清晰"等）
你应该直接针对"%[2]s"的具体内容进行发言，提出自己的观点、建议或补充，直接切入主题。`, m.SenderName, nextPart)
		}
		return fmt.Sprintf(`
【重要】前面的发言者（%s）已经引导到下一部分的讨论。你不需要重复引导和总结性话语，应该直接进入该部分的讨论，提出具体的观点和建议。`, m.SenderName)
	}
	return ""
}

func guidedKeyPoint(content string, topicKeyPoints []string) string {
	for _, point := range topicKeyPoints {
		if strings.Contains(content, point) {
			return point
		}
	}
	for _, point := range topicKeyPoints {
		for _, word := range keyPointSeparator.Split(point, -1) {
			word = strings.TrimFunc(word, jsSpace)
			if jsLength(word) > 1 && strings.Contains(content, word) {
				return point
			}
		}
	}
	return ""
}
