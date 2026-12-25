// Package config 是配置快照热路径：启动时把环境变量 + .runtime-config.json
// 合并成不可变快照，atomic.Pointer 发布；所有 handler 读快照，零磁盘穿透。
// 设置页保存 → 写盘（0600，原子 rename）→ 重建快照 → 原子替换。
package config

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// Field 是设置页的一个配置项。
type Field struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Hint        string `json:"hint,omitempty"`
	Secret      bool   `json:"secret,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
}

// Group 是设置页分组。
type Group struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Description string  `json:"description"`
	ReadOnly    bool    `json:"readOnly,omitempty"`
	AdminOnly   bool    `json:"adminOnly,omitempty"`
	Fields      []Field `json:"fields"`
}

// Groups 是设置页分组契约
// （数据库分组只读：连接串由部署环境固定，页面不提供填写入口）。
var Groups = []Group{
	{
		ID:    "llm",
		Title: "LLM 文本",
		Description: "选厂商 → 填 Base URL 与 Key → 导入模型。key 只存服务端，前端 bundle 永不持有；" +
			"temperature / max_tokens / reasoning 属于调参，只在环境变量里设。",
		Fields: []Field{
			{Key: "LLM_PROVIDER", Label: "厂商", Hint: "选厂商自动填 Base URL；换厂商后重新导入模型"},
			{Key: "DEEPSEEK_API_KEY", Label: "API Key", Secret: true, Hint: "厂商控制台签发的 key，只存服务端"},
			{Key: "DEEPSEEK_BASE_URL", Label: "Base URL", Placeholder: "https://api.moonshot.cn/v1", Hint: "OpenAI 兼容端点，填到 /v1 这一层"},
			{Key: "DEEPSEEK_MODEL", Label: "模型", Placeholder: "点「导入模型」拉取真实列表"},
		},
	},
	{
		ID:          "voice",
		Title:       "语音",
		Description: "真人识别可选 StepFun 或 MiniMax asr-1.0 分段流式 ASR；AI 播报走 Qwen TTS。密钥仅保存在服务端。",
		Fields: []Field{
			{Key: "ASR_PROVIDER", Label: "真人识别服务", Placeholder: "minimax", Hint: "默认 minimax；也可选 stepfun。MiniMax 会按停顿切段并流式回字"},
			{Key: "MINIMAX_API_KEY", Label: "MiniMax API Key", Secret: true, Hint: "服务端密钥；申请 https://platform.minimax.io/"},
			{Key: "MINIMAX_BASE_URL", Label: "MiniMax ASR Base URL", Placeholder: "https://api.minimax.io", Hint: "国际站用 api.minimax.io；国内账号按控制台地域填写"},
			{Key: "MINIMAX_ASR_MODEL", Label: "MiniMax ASR 模型", Placeholder: "asr-1.0"},
			{Key: "STEPFUN_API_KEY", Label: "API Key", Secret: true},
			{Key: "STEPFUN_REALTIME_API_KEY", Label: "Realtime API Key", Secret: true, Hint: "可选：专门用于 Step Plan 2.5 Realtime / 流式 ASR；留空则复用上面的 API Key"},
			{Key: "TTS_PROVIDER", Label: "播报服务", Placeholder: "stepfun", Hint: "默认 stepfun；仅在 Qwen 凭证有效时选择 qwen"},
			{Key: "STEPFUN_ASR_MODEL", Label: "识别模型", Placeholder: "stepaudio-2.5-asr"},
			{Key: "STEPFUN_REALTIME_MODEL", Label: "实时模型", Placeholder: "stepaudio-2.5-realtime"},
			{Key: "STEPFUN_REALTIME_ENDPOINT", Label: "实时模型端点", Placeholder: "wss://api.stepfun.com/step_plan/v1/realtime", Hint: "Step Plan 使用 /step_plan/v1/realtime；按量账号可改为 /v1/realtime"},
			{Key: "STEPFUN_TTS_REALTIME_MODEL", Label: "播报实时模型", Placeholder: "step-audio-2-mini", Hint: "输出型播报独立于输入 Realtime"},
			{Key: "STEPFUN_TTS_REALTIME_ENDPOINT", Label: "播报实时端点", Placeholder: "wss://api.stepfun.com/v1/realtime"},
			{Key: "STEPFUN_ASR_STREAM_MODEL", Label: "流式识别模型", Placeholder: "stepaudio-2.5-asr-stream", Hint: "专用双向流式 ASR；不可用时自动回退 Realtime"},
			{Key: "STEPFUN_ASR_STREAM_ENDPOINT", Label: "流式识别端点", Placeholder: "wss://api.stepfun.com/v1/realtime/asr/stream"},
			{Key: "OPENAI_NEXT_API_KEY", Label: "OpenAI Next API Key", Secret: true},
			{Key: "QWEN_TTS_MODEL", Label: "TTS 模型", Placeholder: "qwen3-tts-flash"},
			{Key: "QWEN_TTS_VOICE", Label: "TTS 音色", Placeholder: "Cherry"},
		},
	},
	{
		ID:        "db",
		Title:     "数据库",
		ReadOnly:  true,
		AdminOnly: true,
		Description: "数据库由部署环境固定（DATABASE_URL），设置页只读，不提供填写入口。" +
			"更换数据库请改服务端环境变量或 .runtime-config.json 后重启。",
		Fields: []Field{},
	},
	{
		ID:          "alipay",
		Title:       "支付宝",
		AdminOnly:   true,
		Description: "AI 网页应用收款。APP_ID / 应用私钥 / 支付宝公钥三项齐全才算配置完成。",
		Fields: []Field{
			{Key: "ALIPAY_APP_ID", Label: "APP_ID"},
			{Key: "ALIPAY_PRIVATE_KEY", Label: "应用私钥", Secret: true, Hint: "完整 PEM 或纯 base64 单行都行"},
			{Key: "ALIPAY_PUBLIC_KEY", Label: "支付宝公钥", Secret: true},
			{Key: "ALIPAY_GATEWAY", Label: "网关", Placeholder: "https://openapi.alipay.com/gateway.do"},
			{Key: "ALIPAY_NOTIFY_URL", Label: "异步通知地址", Placeholder: "https://your.domain/api/pay?action=notify"},
			{Key: "ALIPAY_RETURN_URL", Label: "同步回跳地址", Placeholder: "https://your.domain/api/pay?action=return"},
			{Key: "ALIPAY_KEY_TYPE", Label: "密钥格式", Placeholder: "PKCS1 | PKCS8"},
			{Key: "ALIPAY_SIGN_TYPE", Label: "签名算法", Placeholder: "RSA2 | RSA"},
			{Key: "ALIPAY_SELLER_ID", Label: "卖家 ID"},
			{Key: "ALIPAY_SELLER_EMAIL", Label: "卖家邮箱"},
			{Key: "ALIPAY_ADMIN_TOKEN", Label: "管理令牌", Secret: true, Hint: "退款 / 关单接口的 x-admin-token"},
		},
	},
	{
		ID:          "security",
		Title:       "安全",
		AdminOnly:   true,
		Description: "设置页写保护。留空时只允许本机 / 内网地址写入。",
		Fields: []Field{
			{Key: "SETTINGS_ADMIN_TOKEN", Label: "设置页令牌", Secret: true, Hint: "设置后，保存配置必须带这个令牌（页面会提示输入）"},
		},
	},
}

// PublicGroups 是用户配置页可见的分组：只有 LLM 文本与语音。
var PublicGroups = func() []Group {
	out := make([]Group, 0, len(Groups))
	for _, g := range Groups {
		if !g.AdminOnly {
			out = append(out, g)
		}
	}
	return out
}()

// GroupsFor 返回指定范围的配置分组；admin=false 时绝不返回支付宝 / 安全 / 数据库。
func GroupsFor(admin bool) []Group {
	if admin {
		return Groups
	}
	return PublicGroups
}

// LockedKeys 由部署环境管理：设置页只读，只允许从环境变量 / .runtime-config.json 加载。
var LockedKeys = []string{"DATABASE_URL", "READ_POOL_SIZE"}

// Keys 是允许落盘与加载的白名单（页面可写 key + 部署环境 key）。
var Keys = func() []string {
	var out []string
	for _, g := range Groups {
		for _, f := range g.Fields {
			out = append(out, f.Key)
		}
	}
	return append(out, LockedKeys...)
}()

var keySet = func() map[string]bool {
	m := make(map[string]bool, len(Keys))
	for _, k := range Keys {
		m[k] = true
	}
	return m
}()

var publicWritableSet = func() map[string]bool {
	m := make(map[string]bool)
	for _, g := range PublicGroups {
		for _, f := range g.Fields {
			m[f.Key] = true
		}
	}
	return m
}()

var adminWritableSet = func() map[string]bool {
	m := make(map[string]bool)
	for _, g := range Groups {
		for _, f := range g.Fields {
			m[f.Key] = true
		}
	}
	return m
}()

// adminOnlySet 是用户配置页不可写的 key（支付宝 / 设置页令牌）。
var adminOnlySet = func() map[string]bool {
	m := make(map[string]bool)
	for k := range adminWritableSet {
		if !publicWritableSet[k] {
			m[k] = true
		}
	}
	return m
}()

var lockedSet = func() map[string]bool {
	m := make(map[string]bool, len(LockedKeys))
	for _, k := range LockedKeys {
		m[k] = true
	}
	return m
}()

// Snapshot 是不可变配置快照。
type Snapshot struct {
	values map[string]string
}

// Get 读取配置值（runtime 覆盖 > 基线环境 > 空串）。
func (s *Snapshot) Get(key string) string { return s.values[key] }

// Store 管理快照的原子发布与持久化。
type Store struct {
	ptr      atomic.Pointer[Snapshot]
	baseEnv  map[string]string
	filePath string
	fileMu   sync.Mutex
}

// NewStore 拍基线环境快照，叠加 runtime 配置文件。
func NewStore(configFile string) *Store {
	base := make(map[string]string)
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 {
			base[kv[:i]] = kv[i+1:]
		}
	}
	if configFile == "" {
		configFile = strings.TrimSpace(base["RUNTIME_CONFIG_FILE"])
	}
	if configFile == "" {
		cwd, _ := os.Getwd()
		configFile = filepath.Join(cwd, ".runtime-config.json")
	}
	st := &Store{baseEnv: base, filePath: configFile}
	st.ptr.Store(st.build(st.readFile()))
	return st
}

// Load 返回当前快照（热路径读，atomic）。
func (s *Store) Load() *Snapshot { return s.ptr.Load() }

// FilePath 返回配置文件路径。
func (s *Store) FilePath() string { return s.filePath }

func (s *Store) readFile() map[string]string {
	out := make(map[string]string)
	raw, err := os.ReadFile(s.filePath)
	if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
		return out
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return out
	}
	for k, v := range parsed {
		if !keySet[k] {
			continue
		}
		if str, ok := v.(string); ok {
			out[k] = str
		}
	}
	return out
}

func (s *Store) build(runtime map[string]string) *Snapshot {
	values := make(map[string]string, len(s.baseEnv)+len(runtime))
	for k, v := range s.baseEnv {
		values[k] = v
	}
	for k, v := range runtime {
		if v == "" {
			// 空串 = 清除页面配置，回落基线环境（基线没有则删除）。
			if base, ok := s.baseEnv[k]; ok {
				values[k] = base
			} else {
				delete(values, k)
			}
			continue
		}
		values[k] = v
	}
	return &Snapshot{values: values}
}

// EntryStatus 是设置页单项状态。
type EntryStatus struct {
	Key        string  `json:"key"`
	Configured bool    `json:"configured"`
	Source     string  `json:"source"` // runtime | env | none
	Preview    *string `json:"preview"`
}

// MaskValue 密钥掩码。
func MaskValue(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	if len(trimmed) <= 10 {
		return "••••••"
	}
	return trimmed[:4] + "••••••" + trimmed[len(trimmed)-4:]
}

// Entries 返回指定范围的配置项状态；admin=false 时只含用户配置页的 key。
// reveal=false 时不回显任何片段。
func (s *Store) Entries(reveal, admin bool) map[string]EntryStatus {
	runtime := s.readFile()
	snap := s.Load()
	out := make(map[string]EntryStatus)
	for _, g := range GroupsFor(admin) {
		for _, f := range g.Fields {
			rv, hasRuntime := runtime[f.Key]
			hasRuntime = hasRuntime && rv != ""
			effective := rv
			if !hasRuntime {
				effective = snap.Get(f.Key)
			}
			configured := strings.TrimSpace(effective) != ""
			source := "none"
			if hasRuntime {
				source = "runtime"
			} else if configured {
				source = "env"
			}
			entry := EntryStatus{Key: f.Key, Configured: configured, Source: source}
			if reveal && configured {
				preview := effective
				if f.Secret {
					preview = MaskValue(effective)
				}
				entry.Preview = &preview
			}
			out[f.Key] = entry
		}
	}
	return out
}

// SaveResult 与 TS SaveResult 对齐。
type SaveResult struct {
	Changed []string `json:"changed"`
}

// LockedKeyError 表示页面尝试写部署环境管理的 key。
type LockedKeyError struct {
	Keys []string
}

func (e *LockedKeyError) Error() string {
	return strings.Join(e.Keys, "、") + " 由部署环境管理，设置页不可修改"
}

// AdminOnlyKeyError 表示用户配置页尝试写管理后台专属 key。
type AdminOnlyKeyError struct {
	Keys []string
}

func (e *AdminOnlyKeyError) Error() string {
	return strings.Join(e.Keys, "、") + " 只能在管理后台修改（/admin）"
}

// DatabaseTarget 是设置页只读展示的连接目标；不含用户名 / 密码。
type DatabaseTarget struct {
	Configured bool    `json:"configured"`
	Source     string  `json:"source"` // runtime | env | none
	Host       *string `json:"host"`
	Port       *int    `json:"port"`
	Database   *string `json:"database"`
	SSLMode    *string `json:"sslMode"`
}

// DatabaseTarget 返回有效 DATABASE_URL 的主机 / 端口 / 库名 / SSL 模式。
// reveal=false 时只回 configured / source，不回显主机。
func (s *Store) DatabaseTarget(reveal bool) DatabaseTarget {
	runtimeValue := strings.TrimSpace(s.readFile()["DATABASE_URL"])
	effective := runtimeValue
	if effective == "" {
		effective = strings.TrimSpace(s.Load().Get("DATABASE_URL"))
	}
	out := DatabaseTarget{Configured: effective != "", Source: "none"}
	if runtimeValue != "" {
		out.Source = "runtime"
	} else if out.Configured {
		out.Source = "env"
	}
	if !out.Configured || !reveal {
		return out
	}
	u, err := url.Parse(effective)
	if err != nil || u.Hostname() == "" {
		return out
	}
	host := u.Hostname()
	port := 5432
	if p := u.Port(); p != "" {
		if n, err := strconv.Atoi(p); err == nil {
			port = n
		}
	}
	dbName := strings.TrimPrefix(u.Path, "/")
	sslMode := u.Query().Get("sslmode")
	if sslMode == "" {
		sslMode = "prefer"
	}
	out.Host = &host
	out.Port = &port
	out.Database = &dbName
	out.SSLMode = &sslMode
	return out
}

// Save 合并写入白名单 key；admin=false 时拒绝管理后台专属 key。
// 写盘成功后才原子替换快照。
func (s *Store) Save(patch map[string]string, admin bool) (SaveResult, error) {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()

	clean := make(map[string]string)
	var locked, forbidden []string
	for k, v := range patch {
		switch {
		case lockedSet[k]:
			locked = append(locked, k)
		case !admin && adminOnlySet[k]:
			forbidden = append(forbidden, k)
		case admin && adminWritableSet[k]:
			clean[k] = strings.TrimSpace(v)
		case !admin && publicWritableSet[k]:
			clean[k] = strings.TrimSpace(v)
		}
	}
	if len(locked) > 0 {
		sort.Strings(locked)
		return SaveResult{}, &LockedKeyError{Keys: locked}
	}
	if len(forbidden) > 0 {
		sort.Strings(forbidden)
		return SaveResult{}, &AdminOnlyKeyError{Keys: forbidden}
	}
	if len(clean) == 0 {
		return SaveResult{Changed: []string{}}, nil
	}
	current := s.readFile()
	next := make(map[string]string, len(current))
	for k, v := range current {
		next[k] = v
	}
	var changed []string
	for k, v := range clean {
		before := current[k]
		if before == v {
			continue
		}
		changed = append(changed, k)
		if v == "" {
			delete(next, k)
		} else {
			next[k] = v
		}
	}
	if len(changed) == 0 {
		return SaveResult{Changed: []string{}}, nil
	}

	raw, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return SaveResult{}, err
	}
	raw = append(raw, '\n')
	if err := os.MkdirAll(filepath.Dir(s.filePath), 0o755); err != nil {
		return SaveResult{}, err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", s.filePath, os.Getpid())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return SaveResult{}, err
	}
	if err := os.Rename(tmp, s.filePath); err != nil {
		_ = os.Remove(tmp)
		return SaveResult{}, err
	}
	_ = os.Chmod(s.filePath, 0o600)

	s.ptr.Store(s.build(next))
	return SaveResult{Changed: changed}, nil
}
