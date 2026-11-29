package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type usageState struct {
	Month  string    `json:"month"`
	Bytes  uint64    `json:"bytes"`
	Last   uint64    `json:"lastCounter"`
	Sample time.Time `json:"sample"`
}

func (s *usageState) UnmarshalJSON(data []byte) error {
	var report struct {
		Month  string    `json:"month"`
		Bytes  *uint64   `json:"bytes"`
		Last   *uint64   `json:"lastCounter"`
		Sample time.Time `json:"sample"`
	}
	if err := json.Unmarshal(data, &report); err != nil {
		return fmt.Errorf("无法读取 TURN 用量记录：%w", err)
	}
	if report.Bytes == nil || report.Last == nil || report.Sample.IsZero() || report.Month != report.Sample.UTC().Format("2006-01") {
		return errors.New("TURN 用量记录缺少计数、采样时间或有效月份")
	}
	*s = usageState{Month: report.Month, Bytes: *report.Bytes, Last: *report.Last, Sample: report.Sample}
	return nil
}

type meter struct {
	mu      sync.Mutex
	file    string
	current usageState
	err     error
}

var statsClient = &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func turnCounter(ctx context.Context) (uint64, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:9641/metrics", nil)
	res, err := statsClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("coturn metrics: HTTP %d", res.StatusCode)
	}
	sc := bufio.NewScanner(io.LimitReader(res.Body, 4<<20))
	seen := map[string]uint64{}
	for sc.Scan() {
		row := strings.Fields(sc.Text())
		if len(row) < 2 {
			continue
		}
		k := strings.TrimSuffix(row[0], "_total")
		if k != "turn_total_traffic_peer_rcvb" && k != "turn_total_traffic_peer_sentb" {
			continue
		}
		v, e := strconv.ParseFloat(row[1], 64)
		if e != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v >= float64(^uint64(0)) {
			return 0, errors.New("invalid coturn byte counter")
		}
		seen[k] = uint64(v)
	}
	if err := sc.Err(); err != nil {
		return 0, err
	}
	if len(seen) != 2 {
		return 0, errors.New("coturn 尚未提供完整的 peer 字节计数")
	}
	return seen["turn_total_traffic_peer_rcvb"] + seen["turn_total_traffic_peer_sentb"], nil
}
func (m *meter) sample(ctx context.Context) error {
	total, err := turnCounter(ctx)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.current
	if s.Sample.IsZero() {
		b, e := os.ReadFile(m.file)
		switch {
		case e == nil:
			if err = json.Unmarshal(b, &s); err != nil {
				return err
			}
		case os.IsNotExist(e):
			s.Last = total
		default:
			return e
		}
	}
	now := time.Now().UTC()
	month := now.Format("2006-01")
	if month != s.Month {
		s.Bytes = 0
		s.Month = month
	}
	if total < s.Last {
		s.Bytes += total
	} else {
		s.Bytes += total - s.Last
	}
	s.Last = total
	s.Sample = now
	b, e := json.Marshal(s)
	if e != nil {
		return e
	}
	if e = os.WriteFile(m.file+".new", b, 0600); e != nil {
		return e
	}
	if e = os.Rename(m.file+".new", m.file); e != nil {
		return e
	}
	m.current = s
	return nil
}
func (m *meter) run(ctx context.Context) {
	for {
		err := m.sample(ctx)
		m.mu.Lock()
		m.err = err
		m.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-time.After(30 * time.Second):
		}
	}
}
func (m *meter) serve(w http.ResponseWriter, r *http.Request, token string) {
	if r.Method != "GET" || !match(r.Header.Get("Authorization"), "Bearer "+token) {
		http.Error(w, "unauthorized", 403)
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	if m.err != nil || m.current.Sample.IsZero() {
		http.Error(w, "服务器暂时无法读取 coturn 用量，请检查本机指标端口和账本目录", 503)
		return
	}
	respond(w, m.current)
}
func relayMeter() (*meter, error) {
	dir := os.Getenv("VIBESCREEN_USAGE_DIR")
	if dir == "" {
		return nil, errors.New("set VIBESCREEN_USAGE_DIR to a writable persistent directory")
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	return &meter{file: filepath.Join(dir, "turn-usage.json")}, nil
}
func (h *host) usage(ctx context.Context) (usageState, error) {
	h.mu.Lock()
	cfg := h.state.Config
	h.mu.Unlock()
	var s usageState
	if cfg.PublicSignal == "" || cfg.RelayToken == "" {
		return s, errors.New("请先填写公网信令和登记密钥")
	}
	u, err := url.Parse(cfg.PublicSignal)
	if err != nil {
		return s, err
	}
	u.Scheme = "https"
	u.Path = "/usage"
	req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
	if err != nil {
		return s, err
	}
	req.Header.Set("Authorization", "Bearer "+cfg.RelayToken)
	res, e := statsClient.Do(req)
	if e != nil {
		return s, e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return s, fmt.Errorf("公网用量查询失败（HTTP %d）", res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, 4097))
	if err != nil {
		return s, err
	}
	if len(b) > 4096 {
		return s, errors.New("公网用量记录超过 4 KiB")
	}
	err = json.Unmarshal(b, &s)
	return s, err
}
