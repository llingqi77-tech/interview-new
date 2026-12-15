package store

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"interview/backend/internal/db"
	"interview/backend/internal/dbtest"
	"interview/backend/internal/writer"
)

// newStore 起一个指向独立 schema 的 Store（组提交协程已启动）。
func newStore(t *testing.T) *Store {
	t.Helper()
	d := dbtest.Open(t, db.Options{})
	w := writer.New(d, nil)
	w.Start()
	t.Cleanup(func() { _ = w.Shutdown(context.Background()) })
	return New(d, w)
}

func mustSession(t *testing.T, s *Store) map[string]any {
	t.Helper()
	wallet := "0x" + strings.Repeat("ab", 20)
	row, err := s.CreateSession(context.Background(), CreateSessionInput{
		Company:       "测试公司",
		JobTitle:      "后端工程师",
		Topic:         "测试题目",
		TopicType:     "lgd",
		Roles:         []map[string]any{{"id": "host", "name": "主持人"}},
		VoiceEnabled:  true,
		CameraEnabled: false,
		WalletAddress: &wallet,
		Format:        "lgd",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	return row
}

// 回归：JSONB / BOOLEAN / TIMESTAMPTZ 必须按前端契约的 JSON 形状返回。
// roles 是数组不是字符串、voice_enabled 是 bool 不是 "t"、created_at 是 RFC3339 毫秒串。
func TestCreateSessionJSONShapes(t *testing.T) {
	s := newStore(t)
	row := mustSession(t, s)

	if _, ok := row["roles"].([]any); !ok {
		t.Fatalf("roles 应为 JSON 数组，实际 %T: %v", row["roles"], row["roles"])
	}
	if row["voice_enabled"] != true {
		t.Fatalf("voice_enabled 应为 bool true，实际 %T: %v", row["voice_enabled"], row["voice_enabled"])
	}
	if row["camera_enabled"] != false {
		t.Fatalf("camera_enabled 应为 bool false，实际 %T: %v", row["camera_enabled"], row["camera_enabled"])
	}
	created, _ := row["created_at"].(string)
	if _, err := time.Parse("2006-01-02T15:04:05.000Z", created); err != nil {
		t.Fatalf("created_at 不是 RFC3339 毫秒串: %q (%v)", created, err)
	}
	if row["started_at"] == nil {
		t.Fatal("创建会话应写 started_at")
	}
	if row["status"] != "DISCUSSING" {
		t.Fatalf("初始状态应为 DISCUSSING，实际 %v", row["status"])
	}
}

// 回归：ListSessions 的过滤列是白名单，未知列必须报错而不是拼进 SQL。
func TestListSessionsRejectsUnknownColumn(t *testing.T) {
	s := newStore(t)
	if _, err := s.ListSessions(context.Background(), "1=1 OR wallet_address", "x"); err == nil {
		t.Fatal("未知过滤列应报错（SQL 注入面）")
	}
}

// 回归：钱包过滤只回自己的会话，且空结果返回 [] 而不是 null。
func TestListSessionsByWallet(t *testing.T) {
	s := newStore(t)
	row := mustSession(t, s)
	wallet := row["wallet_address"].(string)

	list, err := s.ListSessions(context.Background(), "wallet_address", wallet)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 {
		t.Fatalf("钱包过滤应回 1 条，实际 %d", len(list))
	}

	other, err := s.ListSessions(context.Background(), "wallet_address", "0x"+strings.Repeat("cd", 20))
	if err != nil {
		t.Fatal(err)
	}
	if other == nil {
		t.Fatal("空结果必须是 []，不能是 nil（前端 JSON.parse 会炸）")
	}
	if len(other) != 0 {
		t.Fatalf("别的钱包不该看到会话，实际 %d 条", len(other))
	}
}

// 回归：FINISHED 必须写 ended_at，其它状态不能覆盖已有的 ended_at。
func TestUpdateSessionStatusEndedAt(t *testing.T) {
	s := newStore(t)
	row := mustSession(t, s)
	id := row["id"].(int64)

	updated, err := s.UpdateSessionStatus(context.Background(), id, "FINISHED")
	if err != nil {
		t.Fatal(err)
	}
	if updated["ended_at"] == nil {
		t.Fatal("FINISHED 应写 ended_at")
	}
	endedAt := updated["ended_at"]

	// 再改回 DISCUSSING：ended_at 必须保留（CASE WHEN 只对 FINISHED 生效）。
	back, err := s.UpdateSessionStatus(context.Background(), id, "DISCUSSING")
	if err != nil {
		t.Fatal(err)
	}
	if back["ended_at"] != endedAt {
		t.Fatalf("非 FINISHED 状态不该改写 ended_at: %v → %v", endedAt, back["ended_at"])
	}
}

// 回归：级联删除必须清空四张子表，但保留支付订单（财务审计记录）。
func TestDeleteSessionCascade(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	row := mustSession(t, s)
	id := row["id"].(int64)

	if _, err := s.InsertMessage(ctx, id, "user", "user", "u1", "陈明", "我先定个框架", 1, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.InsertEvents(ctx, id, [][]any{{id, "speak_grant", "user", "", int64(1000), `{}`}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.InsertVisual(ctx, [][]any{{id, 1000.0, 0.8, "neutral", `{"pitch":1}`, 0.9}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.InsertReport(ctx, id, ptrF(85), `{"content":80}`, `[]`, `["多说数据"]`, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	wallet := row["wallet_address"].(string)
	if _, err := s.CreateOrder(ctx, CreateOrderInput{
		OutTradeNo: "GM-CASCADE-1", SKU: "practice_5", Subject: "练习 5 场",
		TotalAmount: "9.90", WalletAddress: &wallet, SessionID: &id,
	}); err != nil {
		t.Fatal(err)
	}

	if err := s.DeleteSessionCascade(ctx, id); err != nil {
		t.Fatal(err)
	}

	if got, _ := s.GetSession(ctx, id); got != nil {
		t.Fatal("会话未删除")
	}
	if msgs, _ := s.ListMessages(ctx, id); len(msgs) != 0 {
		t.Fatalf("转写残留 %d 条", len(msgs))
	}
	if evs, _ := s.ListEvents(ctx, id); len(evs) != 0 {
		t.Fatalf("事件残留 %d 条", len(evs))
	}
	if vis, _ := s.ListVisual(ctx, id); len(vis) != 0 {
		t.Fatalf("视觉残留 %d 条", len(vis))
	}
	if rep, _ := s.LatestReport(ctx, id); rep != nil {
		t.Fatal("报告残留")
	}
	if order, _ := s.FindOrder(ctx, "GM-CASCADE-1"); order == nil {
		t.Fatal("支付订单不该随会话删除（财务审计记录）")
	}
}

// 回归：转写按 created_at 升序返回，且可空字段（start_ms/confidence）不炸扫描。
func TestInsertMessageOrdering(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	row := mustSession(t, s)
	id := row["id"].(int64)

	for _, text := range []string{"第一句", "第二句", "第三句"} {
		if _, err := s.InsertMessage(ctx, id, "user", "user", "u1", "陈明", text, 1, nil, nil, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	msgs, err := s.ListMessages(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 3 {
		t.Fatalf("应有 3 条转写，实际 %d", len(msgs))
	}
	for i, want := range []string{"第一句", "第二句", "第三句"} {
		if msgs[i]["message"] != want {
			t.Fatalf("第 %d 条应为 %q，实际 %v", i, want, msgs[i]["message"])
		}
	}
}

// 回归：events 的 metadata 是 JSONB，读回来必须是对象而不是字符串。
func TestInsertEventsJSONMetadata(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	row := mustSession(t, s)
	id := row["id"].(int64)

	n, err := s.InsertEvents(ctx, id, [][]any{
		{id, "speak_grant", "user", "", int64(2000), `{"reason":"turn"}`},
		{id, "interrupt", "ai", "host", int64(1000), `{}`},
	})
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("应插入 2 条，实际 %d", n)
	}

	evs, err := s.ListEvents(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 2 {
		t.Fatalf("应读回 2 条，实际 %d", len(evs))
	}
	// 按 timestamp_ms 升序：interrupt(1000) 在前。
	if evs[0]["event_type"] != "interrupt" {
		t.Fatalf("事件未按 timestamp_ms 升序: %v", evs[0]["event_type"])
	}
	meta, ok := evs[1]["metadata"].(map[string]any)
	if !ok {
		t.Fatalf("metadata 应为 JSON 对象，实际 %T: %v", evs[1]["metadata"], evs[1]["metadata"])
	}
	if meta["reason"] != "turn" {
		t.Fatalf("metadata 内容不符: %v", meta)
	}
}

// 回归：LatestReport 取最新一条；ReplaceReport 覆盖而不是追加。
func TestReportLatestAndReplace(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	row := mustSession(t, s)
	id := row["id"].(int64)

	if _, err := s.InsertReport(ctx, id, ptrF(70), `{"content":70}`, `[]`, `["旧建议"]`, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	latest, err := s.LatestReport(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if latest["overall_score"] != 70.0 {
		t.Fatalf("首份报告分数应为 70，实际 %v", latest["overall_score"])
	}

	if err := s.ReplaceReport(ctx, id, 90, `{"content":90}`, `[]`, `["新建议"]`); err != nil {
		t.Fatal(err)
	}
	latest, err = s.LatestReport(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if latest["overall_score"] != 90.0 {
		t.Fatalf("ReplaceReport 后分数应为 90，实际 %v", latest["overall_score"])
	}

	// 覆盖语义：同一会话只应留一条报告。
	all, err := queryMaps(ctx, s.DB.Read, `SELECT id FROM reports WHERE session_id = $1`, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 1 {
		t.Fatalf("ReplaceReport 应覆盖而非追加，实际 %d 条", len(all))
	}
}

// 回归：金额一律定点字符串 + 整数分运算，禁止浮点比较。
func TestMoneyFixedPoint(t *testing.T) {
	cases := []struct {
		amount string
		cents  int64
	}{
		{"0.01", 1},
		{"9.90", 990},
		{"19.90", 1990},
		{"100.00", 10000},
		{"0.1", 10},
		{"3", 300},
	}
	for _, c := range cases {
		got, ok := centsOf(c.amount)
		if !ok || got != c.cents {
			t.Fatalf("centsOf(%q) = %d,%v want %d", c.amount, got, ok, c.cents)
		}
		// amountOf 统一两位小数；往返后必须回到同一个分值。
		back := amountOf(got)
		backCents, ok := centsOf(back)
		if !ok || backCents != c.cents {
			t.Fatalf("amountOf(%d) = %q 往返后 = %d,%v want %d", got, back, backCents, ok, c.cents)
		}
	}
	// 负数合法：退款金额走同一条定点解析路径。
	if got, ok := centsOf("-1.00"); !ok || got != -100 {
		t.Fatalf("centsOf(\"-1.00\") = %d,%v want -100", got, ok)
	}
	for _, bad := range []string{"", "abc", "1.2.3", "1.234", ".5"} {
		if _, ok := centsOf(bad); ok {
			t.Fatalf("centsOf(%q) 应失败", bad)
		}
	}
}

// 回归：商户订单号必须并发唯一（out_trade_no 有 UNIQUE 约束，碰撞会直接 500）。
func TestNewOutTradeNoUnique(t *testing.T) {
	const n = 2000
	seen := make(map[string]struct{}, n)
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := NewOutTradeNo("GM")
			mu.Lock()
			defer mu.Unlock()
			if _, dup := seen[id]; dup {
				t.Errorf("订单号碰撞: %s", id)
			}
			seen[id] = struct{}{}
		}()
	}
	wg.Wait()
	if len(seen) != n {
		t.Fatalf("应生成 %d 个唯一订单号，实际 %d", n, len(seen))
	}
	for id := range seen {
		if !strings.HasPrefix(id, "GM") || len(id) > 64 {
			t.Fatalf("订单号格式不符: %q", id)
		}
	}
}

// 回归：MarkPaidIdempotent 第二次调用必须返回 false（支付宝会重发通知）。
func TestMarkPaidIdempotent(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()

	if _, err := s.CreateOrder(ctx, CreateOrderInput{
		OutTradeNo: "GM-IDEM-1", SKU: "practice_5", Subject: "练习 5 场", TotalAmount: "9.90",
	}); err != nil {
		t.Fatal(err)
	}

	first, err := s.MarkPaidIdempotent(ctx, PaidInput{
		OutTradeNo: "GM-IDEM-1", TradeNo: "2026112622001", AppID: "2021000000000000",
		RawParams: map[string]any{"trade_status": "TRADE_SUCCESS"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !first {
		t.Fatal("首次标记应为 true")
	}

	second, err := s.MarkPaidIdempotent(ctx, PaidInput{
		OutTradeNo: "GM-IDEM-1", TradeNo: "2026112622001", AppID: "2021000000000000",
		RawParams: map[string]any{"trade_status": "TRADE_SUCCESS"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if second {
		t.Fatal("重复通知必须返回 false（幂等）")
	}

	order, err := s.FindOrder(ctx, "GM-IDEM-1")
	if err != nil {
		t.Fatal(err)
	}
	if order["status"] != "PAID" {
		t.Fatalf("订单状态应为 PAID，实际 %v", order["status"])
	}
}

// 回归：退款后迟到的 TRADE_SUCCESS 不得把 REFUNDED/PARTIAL_REFUNDED 翻回 PAID。
func TestMarkPaidIdempotentDoesNotReviveRefunded(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()

	if _, err := s.CreateOrder(ctx, CreateOrderInput{
		OutTradeNo: "GM-IDEM-REF", SKU: "practice_5", Subject: "练习 5 场", TotalAmount: "9.90",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MarkPaidIdempotent(ctx, PaidInput{
		OutTradeNo: "GM-IDEM-REF", TradeNo: "T1", AppID: "app", RawParams: map[string]any{},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ApplyRefund(ctx, "GM-IDEM-REF", "9.90"); err != nil {
		t.Fatal(err)
	}

	changed, err := s.MarkPaidIdempotent(ctx, PaidInput{
		OutTradeNo: "GM-IDEM-REF", TradeNo: "T1", AppID: "app", RawParams: map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	if changed {
		t.Fatal("已退款订单不得再次迁移到 PAID（会重复发货）")
	}
	order, err := s.FindOrder(ctx, "GM-IDEM-REF")
	if err != nil {
		t.Fatal(err)
	}
	if order["status"] != "REFUNDED" {
		t.Fatalf("订单状态应保持 REFUNDED，实际 %v", order["status"])
	}
}

// 回归：notify_id 去重（支付宝同一通知会重投多次）。
func TestRecordNotifyEventDedupe(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()

	first, err := s.RecordNotifyEvent(ctx, "notify-1", "GM-N-1", nil, nil, map[string]string{"a": "1"})
	if err != nil {
		t.Fatal(err)
	}
	if !first {
		t.Fatal("首次通知应为 true")
	}
	second, err := s.RecordNotifyEvent(ctx, "notify-1", "GM-N-1", nil, nil, map[string]string{"a": "1"})
	if err != nil {
		t.Fatal(err)
	}
	if second {
		t.Fatal("重复 notify_id 必须返回 false")
	}
}

// 回归：退款金额累加，且不能超过订单金额。
func TestApplyRefund(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()

	if _, err := s.CreateOrder(ctx, CreateOrderInput{
		OutTradeNo: "GM-REF-1", SKU: "practice_5", Subject: "练习 5 场", TotalAmount: "9.90",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MarkPaidIdempotent(ctx, PaidInput{
		OutTradeNo: "GM-REF-1", TradeNo: "T1", AppID: "app", RawParams: map[string]any{},
	}); err != nil {
		t.Fatal(err)
	}

	row, err := s.ApplyRefund(ctx, "GM-REF-1", "4.90")
	if err != nil {
		t.Fatal(err)
	}
	if row["refunded_amount"] != "4.90" {
		t.Fatalf("退款金额应为 4.90，实际 %v", row["refunded_amount"])
	}

	row, err = s.ApplyRefund(ctx, "GM-REF-1", "5.00")
	if err != nil {
		t.Fatal(err)
	}
	if row["refunded_amount"] != "9.90" {
		t.Fatalf("累计退款应为 9.90，实际 %v", row["refunded_amount"])
	}
	if row["status"] != "REFUNDED" {
		t.Fatalf("全额退款后状态应为 REFUNDED，实际 %v", row["status"])
	}

	// 已全额退款后再退 → 必须拒绝，累计金额不得超订单金额
	if _, err := s.ApplyRefund(ctx, "GM-REF-1", "0.01"); err == nil {
		t.Fatal("超额退款必须返回错误")
	}
	order, err := s.FindOrder(ctx, "GM-REF-1")
	if err != nil {
		t.Fatal(err)
	}
	if order["refunded_amount"] != "9.90" || order["status"] != "REFUNDED" {
		t.Fatalf("超额退款污染了订单: %v %v", order["refunded_amount"], order["status"])
	}
}

// 回归：订单结果 JSON 往返（Machine Pay 复用同一订单的结果）。
func TestOrderResultRoundTrip(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()

	if _, err := s.CreateOrder(ctx, CreateOrderInput{
		OutTradeNo: "GM-RES-1", SKU: "agent_interview", Subject: "AI 群面", TotalAmount: "3.00",
	}); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{"report": "ok", "score": 88}
	if err := s.SaveOrderResult(ctx, "GM-RES-1", payload); err != nil {
		t.Fatal(err)
	}
	got, err := s.FindOrderResult(ctx, "GM-RES-1")
	if err != nil {
		t.Fatal(err)
	}
	m, ok := got.(map[string]any)
	if !ok {
		t.Fatalf("结果应为 JSON 对象，实际 %T", got)
	}
	if m["report"] != "ok" {
		t.Fatalf("结果内容不符: %v", m)
	}
	// 顺带确认 JSON 可序列化（handler 直接写响应体）。
	if _, err := json.Marshal(got); err != nil {
		t.Fatalf("结果不可序列化: %v", err)
	}
}

func ptrF(v float64) *float64 { return &v }

// 秒级时间戳之后保留至少 128 位随机值，避免高并发订单生日碰撞。
func TestNewOutTradeNoEntropy(t *testing.T) {
	for _, prefix := range []string{"GM", ""} {
		id := NewOutTradeNo(prefix)
		if len(id) != 48 || !strings.HasPrefix(id, "GM") {
			t.Fatalf("订单号应含14位时间戳与32位十六进制随机值: %q", id)
		}
	}
}
