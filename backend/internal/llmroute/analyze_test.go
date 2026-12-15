package llmroute

import (
	"testing"

	"interview/backend/internal/engine"
	"interview/backend/internal/prompts"
)

// 回归：转写超长时必须截断，否则 prompt 会随面试时长线性膨胀。
func TestTruncateRunes(t *testing.T) {
	if got := truncateRunes("你好世界", 2); got != "你好" {
		t.Fatalf("应按字符截断，实际 %q", got)
	}
	if got := truncateRunes("你好", 10); got != "你好" {
		t.Fatalf("未超限应原样返回，实际 %q", got)
	}
	if got := truncateRunes("你好", 0); got != "" {
		t.Fatalf("limit=0 应返回空串，实际 %q", got)
	}
	// 中文按 rune 计数，不能按 byte 截断出半个字
	long := ""
	for i := 0; i < analyzeTranscriptChars+100; i++ {
		long += "字"
	}
	if n := len([]rune(truncateRunes(long, analyzeTranscriptChars))); n != analyzeTranscriptChars {
		t.Fatalf("截断后字符数应为 %d，实际 %d", analyzeTranscriptChars, n)
	}
}

// 回归：转写文本必须带 mm:ss 前缀，模型才能引用时间戳作为证据。
func TestBuildTranscriptText(t *testing.T) {
	got := buildTranscriptText([]prompts.UserTranscript{
		{Content: "我先说框架", TimestampMs: 65_000},
		{Content: "再补充一点", TimestampMs: 130_000},
	})
	want := "01:05 我先说框架\n02:10 再补充一点"
	if got != want {
		t.Fatalf("转写格式不符：\n got=%q\nwant=%q", got, want)
	}
}

// 回归：模型输出前后夹带文字时，仍要能取出 scores。
func TestTryParseSemantic(t *testing.T) {
	ok := tryParseSemantic(`好的，结果如下：{"scores":{"content":80,"teamwork":70},"evidence":[],"suggestions":["多收敛"]}`)
	if ok == nil || ok.Content == nil || *ok.Content != 80 {
		t.Fatalf("未解析出 content 语义分：%+v", ok)
	}
	if ok.Teamwork == nil || *ok.Teamwork != 70 {
		t.Fatalf("未解析出 teamwork 语义分：%+v", ok)
	}
	for _, bad := range []string{"", "   ", "没有 JSON", `{"evidence":[]}`} {
		if got := tryParseSemantic(bad); got != nil {
			t.Fatalf("输入 %q 不应解析出语义分，实际 %+v", bad, got)
		}
	}
}

// 回归：语义分缓存命中后不再调用 LLM；超过上限要整体清空而不是无限增长。
func TestSemanticCache(t *testing.T) {
	s := NewService(nil)
	if _, ok := s.cachedSemantic("k"); ok {
		t.Fatal("空缓存不应命中")
	}
	score := 88.0
	s.storeSemantic("k", &engine.SemanticScores{Content: &score})
	got, ok := s.cachedSemantic("k")
	if !ok || got == nil || got.Content == nil || *got.Content != 88 {
		t.Fatalf("缓存未命中或值不对：%+v", got)
	}
	for i := 0; i < semanticCacheLimit; i++ {
		s.storeSemantic(string(rune('a'+i%26))+string(rune(i)), &engine.SemanticScores{})
	}
	if len(s.semanticCache) > semanticCacheLimit {
		t.Fatalf("缓存超过上限未清理：%d", len(s.semanticCache))
	}
}
