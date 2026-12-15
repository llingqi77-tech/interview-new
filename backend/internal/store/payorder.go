package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ---- 支付订单（pay_orders / pay_notify_events）----
// 金额一律定点字符串（元，两位小数）；运算用整数分，禁止浮点比较。

func fixOrder(row map[string]any) {
	parseJSONFields(row, "raw_notify", "result_json")
}

// centsOf 把定点金额字符串转成整数分；非法返回 false。
func centsOf(amount string) (int64, bool) {
	s := strings.TrimSpace(amount)
	neg := false
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	}
	parts := strings.SplitN(s, ".", 2)
	if parts[0] == "" {
		return 0, false
	}
	yuan, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return 0, false
	}
	frac := ""
	if len(parts) == 2 {
		if len(parts[1]) > 2 {
			return 0, false
		}
		frac = parts[1]
	}
	for len(frac) < 2 {
		frac += "0"
	}
	cents, err := strconv.ParseInt(frac, 10, 64)
	if err != nil {
		return 0, false
	}
	v := yuan*100 + cents
	if neg {
		v = -v
	}
	return v, true
}

func amountOf(cents int64) string {
	sign := ""
	if cents < 0 {
		sign = "-"
		cents = -cents
	}
	return fmt.Sprintf("%s%d.%02d", sign, cents/100, cents%100)
}

// CreateOrderInput 对齐 TS CreateOrderInput。
type CreateOrderInput struct {
	OutTradeNo    string
	SKU           string
	Subject       string
	TotalAmount   string
	WalletAddress *string
	SessionID     *int64
	RequestHash   *string
}

func (s *Store) CreateOrder(ctx context.Context, in CreateOrderInput) (map[string]any, error) {
	var row map[string]any
	err := s.W.Submit(ctx, func(tx *sql.Tx) error {
		rows, err := tx.Query(
			`INSERT INTO pay_orders (out_trade_no, sku, subject, total_amount, wallet_address, session_id, request_hash)
			 VALUES ($1, $2, $3, $4::numeric, $5, $6, $7) RETURNING *`,
			in.OutTradeNo, in.SKU, in.Subject, in.TotalAmount, in.WalletAddress, in.SessionID, in.RequestHash)
		if err != nil {
			return err
		}
		defer rows.Close()
		list, err := scanRows(rows)
		if err != nil {
			return err
		}
		if len(list) == 0 {
			return fmt.Errorf("订单插入后读取失败")
		}
		row = list[0]
		return nil
	})
	if err != nil {
		return nil, err
	}
	fixOrder(row)
	return row, nil
}

func (s *Store) FindOrder(ctx context.Context, outTradeNo string) (map[string]any, error) {
	rows, err := queryMaps(ctx, s.DB.Read, `SELECT * FROM pay_orders WHERE out_trade_no = $1 LIMIT 1`, outTradeNo)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	fixOrder(rows[0])
	return rows[0], nil
}

func (s *Store) ListOrdersByWallet(ctx context.Context, wallet string, limit int64) ([]map[string]any, error) {
	if limit < 1 {
		limit = 1
	}
	if limit > 200 {
		limit = 200
	}
	rows, err := queryMaps(ctx, s.DB.Read,
		`SELECT * FROM pay_orders WHERE wallet_address = $1 ORDER BY created_at DESC LIMIT $2`,
		strings.ToLower(wallet), limit)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		fixOrder(r)
	}
	if rows == nil {
		rows = []map[string]any{}
	}
	return rows, nil
}

// RecordNotifyEvent 通知去重：首次插入 true，重复 false（notify_id 唯一约束）。
func (s *Store) RecordNotifyEvent(ctx context.Context, notifyID, outTradeNo string, tradeNo, tradeStatus *string, rawParams map[string]string) (bool, error) {
	first := false
	err := s.W.Submit(ctx, func(tx *sql.Tx) error {
		res, err := tx.Exec(
			`INSERT INTO pay_notify_events (notify_id, out_trade_no, trade_no, trade_status, raw_params)
			 VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (notify_id) DO NOTHING`,
			notifyID, outTradeNo, tradeNo, tradeStatus, JSONOf(rawParams))
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		first = n > 0
		return nil
	})
	return first, err
}

// PaidInput 对齐 TS PaidInput。
type PaidInput struct {
	OutTradeNo  string
	TradeNo     string
	AppID       string
	SellerID    *string
	BuyerID     *string
	BuyerOpenID *string
	RawParams   any
}

// MarkPaidIdempotent 条件更新保证幂等：已支付/已退款不再改动，返回 false。
// 退款后支付宝可能补发不含 refund_fee 的 TRADE_SUCCESS；若只排除 PAID，
// 会把 REFUNDED/PARTIAL_REFUNDED 翻回 PAID 并重复发货。CLOSED 仍允许迁移：用户确实付了钱。
func (s *Store) MarkPaidIdempotent(ctx context.Context, in PaidInput) (bool, error) {
	changed := false
	err := s.W.Submit(ctx, func(tx *sql.Tx) error {
		res, err := tx.Exec(
			`UPDATE pay_orders
			    SET status = 'PAID', trade_no = $2, app_id = $3, seller_id = $4, buyer_id = $5, buyer_open_id = $6,
			        paid_at = now(), updated_at = now(), raw_notify = $7::jsonb
			  WHERE out_trade_no = $1 AND status NOT IN ('PAID','REFUNDED','PARTIAL_REFUNDED')`,
			in.OutTradeNo, in.TradeNo, in.AppID, in.SellerID, in.BuyerID, in.BuyerOpenID, JSONOf(in.RawParams))
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		changed = n > 0
		return nil
	})
	return changed, err
}

// RecordTradeStatus 记录非付款成功事件；不改变已支付/已退款订单。
func (s *Store) RecordTradeStatus(ctx context.Context, outTradeNo, tradeStatus string, rawParams any) error {
	closed := tradeStatus == "TRADE_CLOSED"
	next := "CREATED"
	if closed {
		next = "CLOSED"
	}
	return s.W.Submit(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(
			`UPDATE pay_orders
			    SET status = CASE WHEN status IN ('PAID','REFUNDED','PARTIAL_REFUNDED') THEN status ELSE $2 END,
			        closed_at = CASE WHEN $3 THEN now() ELSE closed_at END,
			        updated_at = now(), raw_notify = $4::jsonb
			  WHERE out_trade_no = $1`,
			outTradeNo, next, closed, JSONOf(rawParams))
		return err
	})
}

// ApplyRefund 累加已退金额并推进状态（整数分运算）。
func (s *Store) ApplyRefund(ctx context.Context, outTradeNo, refundAmount string) (map[string]any, error) {
	add, ok := centsOf(refundAmount)
	if !ok {
		return nil, fmt.Errorf("refund_amount 非法")
	}
	var row map[string]any
	err := s.W.Submit(ctx, func(tx *sql.Tx) error {
		var total, refunded string
		if err := tx.QueryRow(
			`SELECT total_amount::text, refunded_amount::text FROM pay_orders WHERE out_trade_no = $1`,
			outTradeNo).Scan(&total, &refunded); err != nil {
			if err == sql.ErrNoRows {
				return nil
			}
			return err
		}
		totalC, ok1 := centsOf(total)
		refC, ok2 := centsOf(refunded)
		if !ok1 || !ok2 {
			return fmt.Errorf("订单金额损坏")
		}
		newRef := refC + add
		if newRef > totalC {
			return fmt.Errorf("退款金额超过订单剩余可退金额")
		}
		status := "PARTIAL_REFUNDED"
		if newRef >= totalC {
			status = "REFUNDED"
		}
		rows, err := tx.Query(
			`UPDATE pay_orders SET refunded_amount = $2::numeric, status = $3, updated_at = now()
			  WHERE out_trade_no = $1 RETURNING *`, outTradeNo, amountOf(newRef), status)
		if err != nil {
			return err
		}
		defer rows.Close()
		list, err := scanRows(rows)
		if err != nil {
			return err
		}
		if len(list) > 0 {
			row = list[0]
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if row != nil {
		fixOrder(row)
	}
	return row, nil
}

// FindReusableAgentOrder 复用窗口内同一请求的未支付订单。
func (s *Store) FindReusableAgentOrder(ctx context.Context, requestHash string, windowMinutes int) (map[string]any, error) {
	rows, err := queryMaps(ctx, s.DB.Read,
		`SELECT * FROM pay_orders
		  WHERE request_hash = $1 AND status = 'CREATED'
		    AND created_at > now() - ($2 * interval '1 minute')
		  ORDER BY created_at DESC LIMIT 1`,
		requestHash, windowMinutes)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	fixOrder(rows[0])
	return rows[0], nil
}

// FindOrderResult 取已交付结果（同一凭证重复调用回放）。
func (s *Store) FindOrderResult(ctx context.Context, outTradeNo string) (any, error) {
	row, err := s.FindOrder(ctx, outTradeNo)
	if err != nil || row == nil {
		return nil, err
	}
	return row["result_json"], nil
}

// SaveOrderResult 保存已交付结果。
func (s *Store) SaveOrderResult(ctx context.Context, outTradeNo string, result any) error {
	return s.W.Submit(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(
			`UPDATE pay_orders SET result_json = $2::jsonb, updated_at = now() WHERE out_trade_no = $1`,
			outTradeNo, JSONOf(result))
		return err
	})
}

// NewOutTradeNo 商户订单号：GM + UTC 时间戳 + 128 位随机（≤64 字符）。
func NewOutTradeNo(prefix string) string {
	if prefix == "" {
		prefix = "GM"
	}
	now := time.Now().UTC()
	stamp := now.Format("20060102150405")
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	random := strings.ToUpper(hex.EncodeToString(buf))
	return prefix + stamp + random
}
