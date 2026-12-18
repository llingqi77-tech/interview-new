// Package llm 是统一 LLM 访问层：任意 OpenAI 兼容 /chat/completions 端点。
// API Key 只从服务端配置快照读取，前端永不持有（C9）。
package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultBaseURL = "https://api.deepseek.com/v1"
	DefaultModel   = "deepseek-chat"
	// defaultCallTimeout 是单次 LLM 调用的默认上限（可用 DEEPSEEK_TIMEOUT_MS[_<ACTION>] 覆盖）。
	defaultCallTimeout = 180 * time.Second
)

// Client 通过 getenv 读配置快照（热路径，零磁盘）。
type Client struct {
	Getenv func(string) string
	HTTP   *http.Client
}

func NewClient(getenv func(string) string) *Client {
	return &Client{Getenv: getenv, HTTP: &http.Client{}}
}

func (c *Client) env(key string) string { return strings.TrimSpace(c.Getenv(key)) }

// IsConfigured 报告 LLM 是否已配置。
func (c *Client) IsConfigured() bool { return c.env("DEEPSEEK_API_KEY") != "" }

func (c *Client) apiKey() (string, error) {
	key := c.env("DEEPSEEK_API_KEY")
	if key == "" {
		return "", fmt.Errorf("DEEPSEEK_API_KEY 未配置（服务端环境变量）")
	}
	return key, nil
}

// BaseURL 归一化为 /v1 根（允许填到 /chat/completions）。
func (c *Client) BaseURL() string {
	raw := c.env("DEEPSEEK_BASE_URL")
	if raw == "" {
		raw = DefaultBaseURL
	}
	raw = strings.TrimRight(raw, "/")
	return strings.TrimSuffix(raw, "/chat/completions")
}

// ModelFor 按 action 解析模型（DEEPSEEK_MODEL_<ACTION> 优先）。
func (c *Client) ModelFor(action string) string {
	if action != "" {
		if v := c.env("DEEPSEEK_MODEL_" + strings.ToUpper(action)); v != "" {
			return v
		}
	}
	if v := c.env("DEEPSEEK_MODEL"); v != "" {
		return v
	}
	return DefaultModel
}

func (c *Client) temperature(requested float64) float64 {
	if v := c.env("DEEPSEEK_TEMPERATURE"); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil {
			return f
		}
	}
	return requested
}

func (c *Client) maxTokens() int {
	if v := c.env("DEEPSEEK_MAX_TOKENS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return 8192
}

// MaxTokensFor 按 action 解析 max_tokens（DEEPSEEK_MAX_TOKENS_<ACTION> 优先）。
// 报告分析只输出一段 JSON，不需要 8192 的预算；压低能显著缩短生成时间。
func (c *Client) MaxTokensFor(action string) int {
	if action != "" {
		if v := c.env("DEEPSEEK_MAX_TOKENS_" + strings.ToUpper(action)); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				return n
			}
		}
	}
	return c.maxTokens()
}

// TimeoutFor 按 action 解析单次调用超时（DEEPSEEK_TIMEOUT_MS_<ACTION> 优先）。
func (c *Client) TimeoutFor(action string) time.Duration {
	if action != "" {
		if v := c.env("DEEPSEEK_TIMEOUT_MS_" + strings.ToUpper(action)); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				return time.Duration(n) * time.Millisecond
			}
		}
	}
	if v := c.env("DEEPSEEK_TIMEOUT_MS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Millisecond
		}
	}
	return defaultCallTimeout
}

func (c *Client) reasoning() string {
	v := c.env("DEEPSEEK_REASONING")
	if v == "low" || v == "medium" || v == "high" {
		return v
	}
	return ""
}

// reasoningFor keeps interactive Step 5 replies within a lower reasoning budget.
// Explicit action and global settings take priority; reports retain their current policy.
func (c *Client) reasoningFor(action string) string {
	if action != "" {
		switch value := c.env("DEEPSEEK_REASONING_" + strings.ToUpper(action)); value {
		case "low", "medium", "high":
			return value
		}
	}
	if value := c.reasoning(); value != "" {
		return value
	}
	if action != "reply" {
		return ""
	}
	model := c.ModelFor(action)
	if model != "step-5" && model != "step-5-preview" {
		return ""
	}
	endpoint, err := url.Parse(c.BaseURL())
	if err != nil || endpoint.Scheme != "https" {
		return ""
	}
	switch strings.ToLower(endpoint.Hostname()) {
	case "api.stepfun.com", "api.stepfun.ai":
		return "low"
	}
	return ""
}

func (c *Client) requestBody(prompt string, temperature float64, action string, stream bool) map[string]any {
	body := map[string]any{
		"model":       c.ModelFor(action),
		"messages":    []map[string]any{{"role": "user", "content": prompt}},
		"temperature": c.temperature(temperature),
		"max_tokens":  c.MaxTokensFor(action),
	}
	if stream {
		body["stream"] = true
	}
	if r := c.reasoningFor(action); r != "" {
		body["reasoning_effort"] = r
	}
	return body
}

func (c *Client) post(ctx context.Context, body map[string]any) (*http.Response, error) {
	key, err := c.apiKey()
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL()+"/chat/completions", bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("LLM API 请求失败: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text, _ := io.ReadAll(io.LimitReader(resp.Body, 2000))
		_ = resp.Body.Close()
		return nil, fmt.Errorf("LLM API 请求失败: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(text)))
	}
	return resp, nil
}

// Call 非流式调用；剥掉内联推理块后返回正文。
func (c *Client) Call(ctx context.Context, prompt string, temperature float64, action string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, c.TimeoutFor(action))
	defer cancel()
	resp, err := c.post(ctx, c.requestBody(prompt, temperature, action, false))
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return "", fmt.Errorf("LLM API 请求失败: %w", err)
	}
	if parsed.Error.Message != "" {
		return "", fmt.Errorf("LLM API 请求失败: %s", parsed.Error.Message)
	}
	if len(parsed.Choices) == 0 {
		return "", fmt.Errorf("LLM API 响应格式异常，未找到生成内容")
	}
	content := StripThinkBlocks(strings.TrimSpace(parsed.Choices[0].Message.Content))
	if content == "" {
		return "", fmt.Errorf("LLM API 响应格式异常，未找到生成内容（finish_reason=%s，可能 max_tokens 被推理链占满）", parsed.Choices[0].FinishReason)
	}
	return content, nil
}

// CallStream 流式调用，逐段回调（已过 think 过滤）；返回累计全文。
func (c *Client) CallStream(ctx context.Context, prompt string, temperature float64, onDelta func(string), action string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, c.TimeoutFor(action))
	defer cancel()
	resp, err := c.post(ctx, c.requestBody(prompt, temperature, action, true))
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	var full strings.Builder
	filter := NewThinkStreamFilter()
	reader := bufio.NewReaderSize(resp.Body, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		if line != "" {
			trimmed := strings.TrimRight(line, "\r\n")
			if strings.HasPrefix(trimmed, "data: ") {
				payload := strings.TrimSpace(trimmed[6:])
				if payload != "" && payload != "[DONE]" {
					var chunk struct {
						Choices []struct {
							Delta struct {
								Content string `json:"content"`
							} `json:"delta"`
						} `json:"choices"`
						Error struct {
							Message string `json:"message"`
						} `json:"error"`
					}
					if json.Unmarshal([]byte(payload), &chunk) == nil {
						if chunk.Error.Message != "" {
							return full.String(), fmt.Errorf("LLM API 请求失败: %s", chunk.Error.Message)
						}
						if len(chunk.Choices) > 0 && chunk.Choices[0].Delta.Content != "" {
							visible := filter.Push(chunk.Choices[0].Delta.Content)
							if visible != "" {
								full.WriteString(visible)
								onDelta(visible)
							}
						}
					}
				}
			}
		}
		if err != nil {
			if err == io.EOF {
				break
			}
			return full.String(), fmt.Errorf("LLM API 请求失败: %w", err)
		}
	}
	if tail := filter.Flush(); tail != "" {
		full.WriteString(tail)
		onDelta(tail)
	}
	return full.String(), nil
}
