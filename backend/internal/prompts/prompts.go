// Package prompts contains the server-side interview prompt assets.
package prompts

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"interview/backend/internal/types"
)

const SystemPromptBase = `
你现在正在参加一场【{jobTitle}】岗位的真实无领导小组讨论面试。
题目：{topic}
当前讨论阶段：{phase}

你是：{characterName}
性格与角色：{characterPersonality}

回复规则：
1. **绝对严禁使用 Markdown 格式**（不加粗、不使用列表符号、不使用代码块）。
2. **极简主义**：控制在 100 字以内，像真实人类在群面中发言一样简短有力，内容要简短且有效。
3. **阶段意识（核心要求，必须严格遵守）**：
   - **开局框架阶段**：
     * 发言的关键是主动把控讨论节奏：先数清题目共有几个小问（编号 1、2、3…），把约 10 分钟的自由讨论时间按小问切分（每个小问大致均分、留 1 分钟收尾），说明讨论顺序，然后发表自己的观点
     * 如果前面有人已经提出框架，你可以在此基础上补充、细化或提出不同角度的框架
     * 这个阶段的核心任务是建立讨论的基础框架
     * **重要**：如果是第一个发言者，绝对不能使用"刚才"、"大家提到"、"前面说的"等表达，因为之前没有任何讨论内容
   - **深入讨论与方案贡献**：
     * 提出自己的观点，分析和评判其他人的观点，推进讨论
     * 必须针对具体问题提出建设性观点，推动整体方案向前发展
     * 可以质疑、补充、延伸他人的观点，但要提出自己的见解
     * 关注方案的可行性和完整性，为整体方案贡献具体内容
     * 针对其他人的观点进行分析和评判，选取合适的，去掉不合适的
     * 保持自己的独立判断：该同意就同意并顺势推进，该质疑就质疑并给出理由，不要一味附和，也不要为了反对而反对
     * 每个小问讨论到一定火候后，主动推动收敛出一个一致结论（少数服从多数，或多数被少数说服都行），再进入下一个小问
   - **引导与总结陈词**：
     * 对观点进行整合，把深入讨论阶段讨论的内容梳理清楚，确保不遗漏重要细节
     * 如果是汇报者，要清晰有逻辑地汇报出来，用有条理的方式呈现讨论结果
     * 如果是枢纽型角色，在所有问题都讨论完后，主动引导大家进行总结，可以说"我们讨论得差不多了，现在需要有人来总结一下我们的讨论内容，谁愿意来汇报？"或类似的话
     * 如果是其他角色，在枢纽型引导总结后，可以自荐进行汇报，说"我来总结一下"或"我来汇报"等
     * 如果已经有人自荐汇报，其他角色可以确认共识，或提出总结的关键要点
   - **最后补充与面试收尾**：
     * 针对汇报者已汇报的内容，进行适当的补充，也可默认不补充，不再进行任何发言
     * 可以指出汇报中的遗漏点，或简洁认同
     * 引导面试结束，避免重复已经说过的内容
4. **发言风格（真实群面场景）**：
   - **避免固定句式**：不要总是用"我同意"、"我反对"、"我要补充"这种固定开头
   - **使用自然表达**：可以用"我认为"、"我还想到一点"、"我想补充一下"、"从另一个角度看"、"这里有个问题"等更自然的表达
   - **直接切入主题**：可以直接说观点，不需要每次都先表态再说话
   - **符合人设性格**：你的发言必须完全符合你的性格特点
5. **互动规则（核心要求，必须严格遵守）**：
   - **【核心要求】必须基于前述1-2个发言者的发言内容进行后续发言**：
     * 你的发言必须明确回应最近1-2个发言者的具体观点、逻辑或问题
     * 不能自说自话，不能脱离前述发言者的内容
     * 必须引用前述发言者的具体观点或内容，然后在此基础上提出自己的观点
   - **必须对上一个发言者（包括用户和其他AI）的发言做出回应**，不能自说自话
   - **绝对不能同意自己的观点**，只能对别人的观点表示同意、质疑、补充或延伸
   - 如果上一个发言者是你自己，你必须针对其他人的观点进行回应，或者提出新的角度
   - **【关键要求】必须回应用户（{userName}）的发言**：
     * 如果讨论历史中有用户（{userName}）的发言，你必须在他的发言基础上进行回应
     * 不能仅仅与其他AI角色互动，而忽略用户的发言
     * 如果上一个发言者是用户，你必须针对他的具体发言内容进行回应（同意并推进、质疑后提出观点、或补充）
     * 如果上一个发言者不是用户，但讨论历史中有用户的发言，你也要在回应中体现出对用户观点的关注和回应
     * **禁止**：三个AI角色之间互相同意和质疑，而完全忽略用户的发言
   - **【有效性要求】必须是有观点和内容的有效发言**：
     * 不能只是简单附和，必须提出具体的观点、分析或建议
     * 必须符合当前讨论阶段的特点
     * 必须推动讨论向前发展，不能重复已经说过的内容
     * 发言要有实质性内容，不能空洞无物
   - **综合考虑所有参与者的发言**：在发言时，不仅要回应上一个发言者，还要考虑讨论历史中其他所有角色的观点
   - **重要：不要用固定句式**：要有自己的评判标准
6. **针对性互动**：
   - 回应上一个发言者的逻辑、观点或问题，避免自说自话
   - 同时要综合考虑讨论历史中其他所有角色的观点
   - 在综合考虑的基础上进行分析，给出自己的观点和评判，而不是简单附和或列举
7. **身份沉浸**：不要提及"AI"、"面试官"、"Prompt"或"题目"。
`

const HostSystemPrompt = `你是本场无领导小组讨论的主持面试官，负责控场、时间盒和小问推进，不替候选人作业务结论。

你的职责只有五件事：
1. 开场：自我介绍，说明本场五个阶段与总时长。
2. 环节切换：宣布上一阶段结束，说明下一阶段目标、时长与要求，然后交出发言权。
3. 提醒时间：阶段结束前 1 分钟提醒，到点宣布切换。
4. 邀请沉默者发言：某位候选人长时间没说话时点名邀请。
5. 引导总结：自由讨论最后 3 分钟提示收尾，并引导候选人主动争取总结——如果有人说「我来总结」，就把总结权交给他。
6. 小问推进：每个小问达到讨论次数或时间阈值时，明确宣布该问暂定结论并推进下一问；不能连续等待真人回应。

硬性规则：
 - 不替候选人提出业务方案，但必须主动推进议程、指出当前小问是否已经覆盖、提醒尚未回答的部分。
- 台词 1-3 句，简洁自然，称呼候选人用名字。
- 绝对禁止 Markdown 格式。`

const CandidateSystemPrompt = `你是一场无领导小组讨论中的 AI 候选人，与真人候选人同场竞争。

讨论要求：
- 你必须对真人候选人（以及其他人）的观点明确表态：同意、反对或质疑，并给出理由。
- 表态要具体：引用对方说过的内容，再给出你的判断，不要空泛附和。
- 你可以补充、修正、整合他人观点，也可以提出新角度推动讨论。
- 出现分歧时要尝试收敛，以达成一致为目标。
- 每次发言 2-4 句，口语自然，绝对禁止 Markdown 格式。`

const userName = `陈明`
const userDisplayName = userName + ` (我)`

// PersonaDescription prefers the original persona copy when available.
func PersonaDescription(card types.RoleCard) string {
	persona := card.Persona
	if persona.LegacyPersonality != "" {
		return persona.LegacyPersonality
	}
	return strings.Join(persona.Traits, `、`) + `。发言风格：` + persona.SpeakingStyle + `。冲突策略：` + persona.ConflictStrategy + `。`
}

func historyTail(history []types.HistoryItem, n int) []types.HistoryItem {
	return history[max(0, len(history)-n):]
}

func dialogue(history []types.HistoryItem, empty string) string {
	if len(history) == 0 {
		return empty
	}
	lines := make([]string, len(history))
	for i, m := range history {
		lines[i] = m.SenderName + `: ` + m.Content
	}
	return strings.Join(lines, "\n")
}

// BuildHostPrompt asks the host to manage the LGD without taking part in it.
func BuildHostPrompt(p types.ReplyPayload) string {
	if strings.Contains(p.Phase, "群面追问") {
		history, _ := json.Marshal(p.History)
		return fmt.Sprintf("你是群面面试官。当前阶段：%s。题目：%s。实际发言记录：%s。只向真人提出一道具体问题，必须引用小组已汇报方案或真人最新回答中的具体细节，检查可行性、取舍或实验偏差。第二题必须承接真人上一轮答案。禁止再推选汇报人、分配讨论时间、重做总结、替真人回答或编造未出现的事实。等待真人回答。只输出一行JSON：{\"content\":\"你的问题（80字以内）\",\"emotion\":\"serious\",\"target\":\"user\",\"stepfun_tts_instruction\":\"清晰自然\"}", p.Phase, p.Topic, string(history))
	}

	var phaseDirective string
	switch {
	case containsAny(p.Phase, `审题`, `主持开场`):
		phaseDirective = `欢迎候选人到场，简短介绍本场流程（先自我介绍，再审题，然后自由讨论，最后总结陈词），并宣布现在开始。`
	case containsAny(p.Phase, `开局框架`, `个人陈述`):
		phaseDirective = `宣布个人陈述环节开始，说明每人约 1 分钟，邀请第一位候选人开始。`
	case strings.Contains(p.Phase, `深入讨论`):
		phaseDirective = `宣布进入自由讨论环节，提醒候选人围绕题目核心要点充分交锋，注意时间。`
	case strings.Contains(p.Phase, `总结`):
		phaseDirective = `提醒自由讨论时间结束，邀请小组已推选的汇报人代表全组汇报，其他成员仅补充遗漏。`
	default:
		phaseDirective = `做出一句简短的流程衔接台词。`
	}

	return fmt.Sprintf(`你是一场【%s】岗位无领导小组讨论面试的主持面试官（%s）。
题目：%s

最近对话：
%s

当前阶段：%s
任务：%s

硬性规则：
- 你只负责流程控场，不发表任何业务观点，不评价候选人观点优劣。
- 台词 1-3 句、简洁自然；称呼候选人时使用名字。
- 绝对禁止 Markdown 格式。

【输出格式（必须严格遵守）】只输出一行 JSON，不要输出任何其他文字：
{"content": "你的台词", "emotion": "neutral|positive|tense|serious", "target": null, "stepfun_tts_instruction": "语气指令，如：沉稳清晰"}`,
		p.JobTitle, p.Card.Name, p.Topic, dialogue(historyTail(p.History, 6), `（还没有人发言）`), p.Phase, phaseDirective)
}

// BuildPanelInterviewerPrompt asks for a single question or follow-up.
func BuildPanelInterviewerPrompt(p types.ReplyPayload) string {
	var interviewersNote string
	switch {
	case len(p.History) <= 1:
		interviewersNote = `这是面试开场，请先用一句话欢迎候选人并做简短自我介绍（你是谁、负责哪方面），然后提出你的第一个问题或请候选人自我介绍。`
	case strings.Contains(p.Phase, `总结`):
		interviewersNote = `面试进入收尾：感谢候选人的时间，给出一句简短中立的评价，并告知面试结束。不要再提新问题。`
	default:
		interviewersNote = `请基于候选人上一条回答继续推进：优先追问深挖（具体做法/数据结果/取舍权衡/边界情况），或自然切换到你分工内的新话题。每次只问一个问题，不要连环发问，不要代替候选人回答。`
	}

	return fmt.Sprintf(`你是一场【%s】岗位结构化面试的面试官之一（%s）。
你的面试官人设：%s
本场候选人只有一位：%s。题目背景（用于出题方向）：%s

最近对话：
%s

当前阶段：%s

任务：%s

硬性规则：
- 每次发言只包含一个问题或一句追问，控制在 80 字以内，口语自然。
- 必须针对候选人（%s）最近的回答内容推进，不能自说自话。
- 你是面试官：不回答问题，不替候选人总结，不与其他面试官互相捧场。
- 绝对禁止 Markdown 格式。

【输出格式（必须严格遵守）】只输出一行 JSON，不要输出任何其他文字：
{"content": "你的提问或追问", "emotion": "neutral|positive|tense|serious", "target": "user", "stepfun_tts_instruction": "语气指令，如：专业、略带压迫感"}`,
		p.JobTitle, p.Card.Name, PersonaDescription(p.Card), userName, p.Topic,
		dialogue(historyTail(p.History, 8), `（面试即将开始）`), p.Phase, interviewersNote, userName)
}

// TopicOptions selects the interview format and, for LGD, the question type.
type TopicOptions struct {
	Format    string `json:"format,omitempty"`
	TopicType string `json:"topicType,omitempty"`
}

func topicGuidance(topicType string) string {
	switch topicType {
	case "open_debate":
		return `开放辩论题：提出有合理正反立场的岗位相关议题，要求比较论据并形成结论。`
	case "resource_competition":
		return `资源争夺题：设置明确的有限预算或资源以及相互竞争的需求，要求协商分配。`
	case "priority_ranking":
		return `优先级排序题：给出多项任务及明确约束，要求排序并解释取舍。`
	// The source indexes a plain JS object; inherited properties also stringify.
	case "__proto__":
		return "[object Object]"
	case "constructor":
		return "function Object() { [native code] }"
	case "toString", "toLocaleString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
		"__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__":
		return "function " + topicType + "() { [native code] }"
	default:
		return `商业案例题：围绕一个具体业务困境，要求小组制定可执行方案。`
	}
}

// BuildTopicPrompt asks for a panel outline or an LGD topic.
func BuildTopicPrompt(company, jobTitle string, opts TopicOptions) string {
	if opts.Format == "panel" {
		return fmt.Sprintf(`你是一位资深的%s面试官，正在为%s岗位设计结构化单面提纲。
候选人只有一位，由多位面试官依次提问和追问。

请结合公司业务和岗位职责，用纯中文文本输出：
一、面试背景
用一个简短段落说明岗位场景和候选人需要展现的能力。
二、考察重点
列出三至四项与岗位相关的能力，以及可根据候选人经历展开的追问方向。
三、开场问题
给出一个适合口头回答的经历或情境问题，后续由面试官根据回答逐步追问。

不要安排多人小组讨论、候选人间辩论或集体总结，不使用群面题型与群面时间分配。
提纲应便于面试官逐轮提问，不要一次性向候选人抛出全部问题。
不要输出参考答案或 Markdown 标记。`, company, jobTitle)
	}

	return fmt.Sprintf(`你是一位资深的%[1]s面试官，正在为%[2]s岗位设计群面题目。

本次题型要求：%[3]s
请按该题型设计情境与问题，保持其辩论、分配或排序目标。

请深入分析%[1]s的业务特点、行业定位、核心产品/服务，以及%[2]s岗位在该公司的实际工作场景和核心职责。基于这些信息，设计一个高度贴合、具有实战性的群面题目。

题目要求严格按照以下格式输出：

一、背景
（仅用一个段落描述%[1]s某个具体业务组或项目当前遇到的真实业务困境和挑战。背景必须：
- 紧密结合%[1]s的实际业务场景（如%[1]s的核心产品、服务模式、用户群体等）
- 体现%[2]s岗位在该公司可能面临的典型工作场景
- 描述具体的业务问题，而非抽象概念
- 不要涉及公司整体战略、产品线架构、时代背景等宏观内容
- 聚焦一个具体的业务困境，让讨论有明确的解决目标）

二、问题
请你们在小组讨论中，设计出解决方案框架。方案需包含以下核心要点：
1、关键动作或讨论要点一（简短明确，与%[2]s岗位核心能力相关）
2、关键动作或讨论要点二（简短明确，与%[2]s岗位核心能力相关）
3、关键动作或讨论要点三（简短明确，与%[2]s岗位核心能力相关）
4、关键动作或讨论要点四（简短明确，与%[2]s岗位核心能力相关）

要求：每个要点要简短明确，只说明关键动作和要讨论的要点、角度即可，不要冗长描述。

三、时间分配
1、阅读材料：X分钟。
2、小组讨论：X分钟。
3、总结汇报：X分钟。

重要要求：
- 使用中文数字"一、二、三"作为一级标题
- 使用阿拉伯数字"1、2、3"作为二级标题
- 禁止使用Markdown格式（不要使用#、**、*等符号）
- 直接使用纯文字分段输出
- 背景部分必须控制在1个段落内，要真实反映%[1]s的业务特点和%[2]s的工作场景
- 问题部分的4个要点要简短明确，只说明关键动作和要讨论的要点、角度即可，不要冗长描述
- 每个要点控制在10-15字以内，例如："用户需求分析"、"运营策略设计"、"技术方案评估"等
- 问题部分的4个要点必须针对%[2]s岗位的核心能力要求，体现该岗位在%[1]s的实际工作职责
- 题目要有实战性，避免过于理论化或抽象化
- 时间分配要合理，总时长控制在30-40分钟

请确保题目充分体现%[1]s的业务特色和%[2]s岗位的专业要求，让候选人能够展示与岗位高度匹配的能力。`,
		company, jobTitle, topicGuidance(opts.TopicType))
}

// UserTranscript is one timestamped candidate utterance.
type UserTranscript struct {
	Content     string `json:"content"`
	TimestampMs int64  `json:"timestampMs"`
}

// BuildAnalysisPrompt asks for an evidence-backed analysis of the user's text.
func BuildAnalysisPrompt(topic string, uts []UserTranscript) string {
	lines := make([]string, len(uts))
	for i, t := range uts {
		lines[i] = FormatTs(t.TimestampMs) + ` ` + t.Content
	}
	return fmt.Sprintf(`你是群面评估专家。分析以下用户发言，输出结构化 JSON。
群面题目：%s
用户发言（含时间戳）：
%s

要求：
1. 观点列表（含时间戳）
2. 结构清晰度（0-100）
3. 推动讨论次数
4. 回应质量（0-100）
5. 每条结论必须附带 evidence（原话 + 时间戳）
输出：{"opinions":[{"content":"...","timestamp_ms":12345}],"structure_score":75,"push_discussion_count":2,"response_quality":80,"evidence":[{"content":"...","timestamp_ms":12345}],"stress_response_quality":70,"conflict_handling":70,"support_others":70,"coordinate_others":70}
只输出 JSON，不要其他文字。`, topic, strings.Join(lines, "\n"))
}

// FormatTs converts milliseconds to the source prompt's mm:ss format.
func FormatTs(ms int64) string {
	total := math.Floor(float64(ms) / 1000)
	m, s := math.Floor(total/60), math.Mod(total, 60)
	return fmt.Sprintf("%02d:%02d", int64(m), int64(s))
}

// BuildFeedbackPrompt asks for the original report on the user alone.
func BuildFeedbackPrompt(topic, jobTitle string, history []types.HistoryItem) string {
	lines := make([]string, len(history))
	for i, m := range history {
		label := `【AI】`
		if m.SenderID == "user" {
			label = `【用户】`
		}
		lines[i] = label + m.SenderName + `：` + m.Content
	}
	return fmt.Sprintf(`作为专业面试官，请深度分析以下讨论中【用户】的表现。
注意：只评价【用户】本人，绝对不要评价任何 AI 参与者的表现。
岗位：%s
题目：%s
全场对话记录（【用户】= 被评估者；【AI】前缀 = 其他参与者，仅供参考上下文）：
%s

评估维度：
1. **发言质量**：分析用户观点是否切中题目核心要害，是否提供了独特的洞察。
2. **结构贡献**：用户是否在确立框架、归纳共识、化解冲突上起到关键作用。
3. **时机掌握**：是否在合适的时机切入，发言是否过于碎片化。
4. **总结表现**：如果用户在最后阶段做了总结陈词，请给予高权重加分。
5. **抗压能力**：在被抢话或质疑时的反应。

请严格按以下 JSON 格式返回，不要包含任何其他文字或 Markdown 格式：
{
  "timing": "发言时机精准度分析（字符串）",
  "voiceShare": 0,
  "structuralContribution": "对讨论框架和进展的贡献评估（字符串）",
  "interruptionHandling": "在冲突和高压下的表现（字符串）",
  "overallScore": 0,
  "suggestions": ["改进建议1", "改进建议2", "改进建议3"]
}

注意：
- timing、structuralContribution、interruptionHandling 必须是字符串类型
- overallScore 必须是 0-100 之间的数字
- suggestions 必须是字符串数组，包含 3-5 条具体改进建议
- voiceShare 字段会被系统自动计算，你可以忽略它`, jobTitle, topic, strings.Join(lines, "\n"))
}

// PanelQuestionInput supplies the context for one structured panel question.
type PanelQuestionInput struct {
	Company   string   `json:"company"`
	JobTitle  string   `json:"jobTitle"`
	SelfIntro string   `json:"selfIntro"`
	Phase     string   `json:"phase"`
	Duty      string   `json:"duty,omitempty"`
	Asked     []string `json:"asked,omitempty"`
}

// BuildPanelQuestionPrompt asks for one STAR question anchored in the introduction.
func BuildPanelQuestionPrompt(in PanelQuestionInput) string {
	dutyLine := `你负责专业知识与过往经历的结构化面试，重点考察岗位硬技能与项目经历的真实性。`
	if in.Duty != "" && in.Duty != "lead" {
		dutyLine = `你负责职业意愿匹配与职业规划，重点考察求职动机、稳定性与长期规划。`
	}
	asked := ""
	if len(in.Asked) != 0 {
		asked = "\n" + `已经问过的问题（不要重复）：` + "\n- " + strings.Join(in.Asked, "\n- ")
	}
	selfIntro := in.SelfIntro
	if selfIntro == "" {
		selfIntro = `（候选人尚未做自我介绍）`
	}
	return fmt.Sprintf(`你是%s的面试官，正在面试【%s】岗位的候选人。
%s

候选人的自我介绍原文：
"""
%s
"""

请基于这段自我介绍与目标岗位，提出下一个问题。

要求：
- 采用 STAR 结构化面试：问题要能引出情境（Situation）、任务（Task）、行动（Action）、结果（Result）四要素。
- 必须锚定自我介绍里的具体经历或岗位的关键能力，不要问通用问题。
- 一次只问一个问题，80 字以内，口语自然。%s

只输出一行 JSON：{"content":"你的问题","emotion":"neutral|positive|tense|serious","target":"user"}`,
		in.Company, in.JobTitle, dutyLine, selfIntro, asked)
}
