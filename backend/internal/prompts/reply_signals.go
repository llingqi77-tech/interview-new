package prompts

import (
	"math"
	"regexp"
	"strings"

	"interview/backend/internal/types"
)

func cardDisplayRole(card types.RoleCard) string {
	if card.Persona.ConflictLevel == "high" {
		return "AGGRESSIVE"
	}
	if card.Persona.CooperationLevel >= 0.7 || card.Persona.LeadershipTendency >= 0.75 {
		return "STRUCTURED"
	}
	return "DETAIL"
}

// hostSenderID 是群面主持面试官的角色 ID：只做流程播报、不参与业务讨论，
// 因此在「回应上一个发言者」「是否已有人分配时间」等判断里都要跳过它。
const hostSenderID = `interviewer_host`

// lastNonHostIndex 返回最近一条非主持人发言的下标；全是主持人时返回 -1。
func lastNonHostIndex(history []types.HistoryItem) int {
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].SenderID != hostSenderID {
			return i
		}
	}
	return -1
}

func lastNonHost(history []types.HistoryItem) *types.HistoryItem {
	i := lastNonHostIndex(history)
	if i < 0 {
		return nil
	}
	return &history[i]
}

func containsAny(s string, words ...string) bool {
	for _, w := range words {
		if strings.Contains(s, w) {
			return true
		}
	}
	return false
}

func proposesSummary(text string) bool {
	return (strings.Contains(text, `总结`) && containsAny(text, `汇报`, `谁愿意`, `谁来`)) ||
		containsAny(text, `我来总结`, `我来汇报`)
}

func guidanceLead(text string) bool {
	return containsAny(text, `接下来`, `现在`, `下面`, `应该`, `进入`, `推进`, `转到`, `开始`)
}

func guidesToNextKeyPoint(text string) bool {
	return guidanceLead(text) && containsAny(text, `讨论`, `规划`, `设计`, `分析`, `小问`, `问题`, `第`)
}

func hasDecisionPath(content string) bool {
	return containsAny(content, `路径`, `流程`, `步骤`)
}

func hasFramework(content string) bool {
	return containsAny(content, `框架`, `方案`, `策略`)
}

func isSpecificUserMessage(m types.HistoryItem) bool {
	return m.SenderID == "user" && (hasDecisionPath(m.Content) || hasFramework(m.Content)) && jsLength(m.Content) > 30
}

// Without the s flag, JS dot excludes all four line terminators.
const jsDot = `[^\r\n\x{2028}\x{2029}]`

var evaluativeStatement = regexp.MustCompile(`(?:提到的|说的)` + jsDot + `*(?:(?:都是|是)` + jsDot + `*好方向|都很好|很好)`)
var keyPointSeparator = regexp.MustCompile(`[与和、，,]`)

// JS whitespace differs from Go's Unicode space set (notably FEFF and 0085).
const jsSpaceClass = `[\x09-\x0D\x20\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]`

var numberedKeyPoint = regexp.MustCompile(`[0-9]+[、.]` + jsSpaceClass + `*([^0-9\n]+)`)

func jsSpace(r rune) bool {
	return (r >= '\t' && r <= '\r') || (r >= '\u2000' && r <= '\u200a') ||
		strings.ContainsRune(" \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff", r)
}

func extractFromSection(text, header string) []string {
	wide, narrow := header+`：`, header+":"
	wideAt, narrowAt := strings.Index(text, wide), strings.Index(text, narrow)
	var section string
	switch {
	case wideAt >= 0 && (narrowAt < 0 || wideAt < narrowAt):
		section = text[wideAt+len(wide):]
	case narrowAt >= 0:
		section = text[narrowAt+len(narrow):]
	default:
		return nil
	}
	section = strings.TrimLeftFunc(section, jsSpace)
	// Stop at the first boundary from the TS lookahead, after greedy whitespace.
	for _, boundary := range []string{"\n\n", "\n三、"} {
		if i := strings.Index(section, boundary); i >= 0 {
			section = section[:i]
		}
	}
	var points []string
	for _, m := range numberedKeyPoint.FindAllStringSubmatch(section, -1) {
		if point := strings.TrimFunc(m[1], jsSpace); point != "" {
			points = append(points, point)
		}
	}
	return points
}

func extractKeyPoints(topic string) []string {
	for _, header := range []string{`核心要点`, `要点`, `问题`} {
		if points := extractFromSection(topic, header); len(points) > 0 {
			return points
		}
	}
	return nil
}

// countSubQuestions 统计题目中「请小组…」引导语之后列出的任务小问数量（编号 1、2、3…），
// 用于开局阶段让候选人主动按小问切分讨论时间。找不到清晰的小问清单时返回 0，调用方兜底。
func countSubQuestions(topic string) int {
	leadIn := -1
	for _, marker := range []string{`请小组`, `请你们`} {
		if i := strings.LastIndex(topic, marker); i > leadIn {
			leadIn = i
		}
	}
	if leadIn < 0 {
		return 0
	}
	section := topic[leadIn:]
	colon := strings.IndexAny(section, `：:`)
	if colon < 0 {
		return 0
	}
	section = section[colon+1:]
	if i := strings.Index(section, "\n\n"); i >= 0 {
		section = section[:i]
	}
	count := 0
	for _, m := range numberedKeyPoint.FindAllStringSubmatch(section, -1) {
		if strings.TrimFunc(m[1], jsSpace) != "" {
			count++
		}
	}
	return count
}

func pointAt(points []string, index float64) (string, bool) {
	if index >= 0 && index < float64(len(points)) && math.Trunc(index) == index {
		return points[int(index)], true
	}
	return "", false
}

func pointLabel(points []string, index float64) string {
	if point, ok := pointAt(points, index); ok {
		return point
	}
	return "undefined"
}

func sliceFrom(points []string, index float64) []string {
	index = math.Trunc(index)
	switch {
	case math.IsNaN(index):
		index = 0
	case index < 0:
		index = max(float64(len(points))+index, 0)
	default:
		index = min(index, float64(len(points)))
	}
	return points[int(index):]
}
