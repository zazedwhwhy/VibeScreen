package main

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type obj = map[string]any
type packet struct {
	Type          string `json:"type"`
	Challenge     string `json:"challenge"`
	Key           string `json:"key"`
	Name          string `json:"name"`
	Invite        string `json:"invite"`
	NotifyPending bool   `json:"notifyPending"`
	Signature     string `json:"signature"`
	SDP           string `json:"sdp"`
	Message       string `json:"message"`
	Route         string `json:"route"`
	RTTMs         *int   `json:"rttMs,omitempty"`
	TurnTransport string `json:"turnTransport,omitempty"`
	Code          string `json:"code"`
	Stage         string `json:"stage,omitempty"`
	AckState      string `json:"ackState,omitempty"`
	ResponseMs    int    `json:"responseMs,omitempty"`
}
type transportFailure string

var errInviteUnavailable = errors.New("邀请已失效。请在电脑上重新生成配对链接。")

func (e transportFailure) Error() string { return string(e) }

type peer struct {
	ctx        context.Context
	cancel     context.CancelFunc
	in         chan []byte
	finished   chan struct{}
	send       func(any) error
	closeWire  func()
	once       sync.Once
	stopReason atomic.Pointer[string]
	route, key string
}

func newPeer(parent context.Context, route string, send func(any) error, closeWire func()) *peer {
	ctx, cancel := context.WithCancel(parent)
	return &peer{ctx: ctx, cancel: cancel, in: make(chan []byte, 8), finished: make(chan struct{}), send: send, closeWire: closeWire, route: route}
}
func (p *peer) stop(reason string) {
	p.stopReason.Store(&reason)
	p.cancel()
	go p.close()
}
func (p *peer) close() {
	p.once.Do(func() {
		p.cancel()
		if reason := p.stopReason.Load(); reason != nil {
			_ = p.send(obj{"type": "error", "message": *reason})
		}
		p.closeWire()
	})
}
func (p *peer) deliver(b []byte) {
	select {
	case <-p.ctx.Done():
	case p.in <- b:
	default:
		p.close()
	}
}
func (p *peer) error(e error) {
	if p.ctx.Err() == nil {
		reply := obj{"type": "error", "message": e.Error()}
		var transport transportFailure
		if errors.As(e, &transport) {
			reply["code"] = "transport"
		}
		if errors.Is(e, errInviteUnavailable) {
			reply["code"] = "invite_unavailable"
		}
		_ = p.send(reply)
	}
}
func (h *host) allowed(p *peer) bool {
	return h.state.Mode == "open" || (h.state.Mode == "lan" && p.route == "lan")
}
func (h *host) servePeer(p *peer) {
	h.mu.Lock()
	if !h.allowed(p) || len(h.peers) >= 24 {
		h.mu.Unlock()
		p.error(errors.New("电脑暂不接受连接"))
		p.close()
		return
	}
	h.peers[p] = true
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.peers, p)
		if h.active == p {
			h.active = nil
		}
		h.mu.Unlock()
		close(p.finished)
		p.close()
	}()
	nonce := random(32)
	if p.send(obj{"type": "hello", "version": 2, "nonce": nonce, "host": h.pub, "route": p.route, "pairPending": true, "relayOnly": p.route == "public"}) != nil {
		return
	}
	identified := false
	timer := time.NewTimer(90 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-timer.C:
			return
		case b := <-p.in:
			var m packet
			if json.Unmarshal(b, &m) != nil {
				return
			}
			if !identified {
				challenge, err := raw.Strict().DecodeString(m.Challenge)
				if m.Type != "identify" || len(m.Challenge) != 43 || err != nil || len(challenge) != 32 {
					p.error(errors.New("主机身份握手无效，请更新手机页面后重试"))
					return
				}
				sig, err := h.sign("identity", m.Challenge, nonce, h.pub, p.route)
				if err != nil || p.send(obj{"type": "identity", "signature": sig}) != nil {
					return
				}
				identified = true
				continue
			}
			switch m.Type {
			case "pair":
				if err := h.pair(p, nonce, m); err != nil {
					p.error(err)
				}
				return
			case "ice", "offer":
				h.mu.Lock()
				_, known := h.state.Devices[m.Key]
				ok := known && h.allowed(p)
				cfg := h.state.Config
				h.mu.Unlock()
				fields := []string{m.Type, nonce, h.pub, m.Key}
				if m.Type == "offer" {
					fields = append(fields, m.SDP)
				}
				if m.TurnTransport != "" {
					if m.Type != "offer" || p.route != "public" || m.TurnTransport != "tcp" {
						p.error(errors.New("本次会话不支持指定的中继传输"))
						return
					}
					fields = append(fields, m.TurnTransport)
				}
				if !ok || !verify(m.Key, m.Signature, fields...) {
					p.error(errors.New("配对已失效或身份校验失败"))
					return
				}
				h.mu.Lock()
				// A reconnect may overlap the previous media process releasing its buttons.
				if prev := h.active; m.Type == "offer" && prev != nil && prev.key == m.Key {
					h.mu.Unlock()
					select {
					case <-prev.finished:
					case <-time.After(1500 * time.Millisecond):
					case <-p.ctx.Done():
						return
					}
					h.mu.Lock()
				}
				_, stillKnown := h.state.Devices[m.Key]
				if !stillKnown || !h.allowed(p) || p.ctx.Err() != nil {
					h.mu.Unlock()
					return
				}
				p.key = m.Key
				if m.Type == "offer" && h.active != nil {
					sameDevice := h.active.key == m.Key
					h.mu.Unlock()
					if sameDevice {
						p.error(transportFailure("这台手机的上一次控制会话仍在占用连接"))
					} else {
						p.error(errors.New("另一台手机正在控制"))
					}
					return
				}
				if m.Type == "offer" {
					h.active = p
				}
				h.mu.Unlock()
				ice := iceConfig(cfg, p.route, m.Key)
				if m.Type == "ice" {
					configJSON, err := json.Marshal(ice)
					if err != nil {
						p.error(err)
						return
					}
					config := string(configJSON)
					signature, err := h.sign("ice-config", nonce, h.pub, m.Key, config)
					if err != nil {
						p.error(err)
						return
					}
					if p.send(obj{"type": "ice", "config": config, "signature": signature}) != nil {
						return
					}
					continue
				}
				if m.TurnTransport == "tcp" {
					ice = preferTCPRelay(ice)
					h.note(p.route, "控制协商开始 · 对照 TURN/TCP")
				} else {
					h.note(p.route, "控制协商开始")
				}
				if err := h.media(p, nonce, m, cfg, ice); err != nil {
					p.error(err)
					reason := disconnectReason(err)
					if stopped := p.stopReason.Load(); stopped != nil {
						reason = *stopped
					}
					h.note(p.route, reason)
				}
				return
			default:
				p.error(errors.New("不支持的协议消息"))
				return
			}
		}
	}
}
func (h *host) pair(p *peer, nonce string, m packet) (pairErr error) {
	if !verify(m.Key, m.Signature, "pair", nonce, m.Invite, m.Key, h.pub) {
		return errors.New("新设备签名无效")
	}
	h.mu.Lock()
	if h.invitation.token == "" || h.invitation.token != m.Invite || !time.Now().Before(h.invitation.expires) || !h.allowed(p) {
		h.mu.Unlock()
		return errInviteUnavailable
	}
	h.invitation = invite{}
	r := &pending{ID: random(16), Key: m.Key, Name: strings.TrimSpace(m.Name), Code: code(h.pub, m.Key, m.Invite), expires: time.Now().Add(90 * time.Second), result: make(chan bool, 1), completed: make(chan error, 1)}
	var enrolled bool
	defer func() {
		if !enrolled {
			r.completed <- pairErr
		}
	}()
	if len(r.Name) > 160 || r.Name == "" {
		r.Name = "手机"
	}
	p.key = m.Key
	h.requests[r.ID] = r
	h.mu.Unlock()
	defer func() { h.mu.Lock(); delete(h.requests, r.ID); h.mu.Unlock() }()
	if m.NotifyPending {
		signature, err := h.sign("pair-pending", nonce, h.pub, m.Key, m.Invite)
		if err != nil {
			return err
		}
		if err := p.send(obj{"type": "pair-pending", "signature": signature}); err != nil {
			return err
		}
	}
	select {
	case <-p.ctx.Done():
		return p.ctx.Err()
	case <-time.After(time.Until(r.expires)):
		return errors.New("电脑确认超时")
	case yes := <-r.result:
		if !yes {
			return errors.New("配对未获批准")
		}
		sig, err := h.sign("paired", nonce, h.pub, m.Key, m.Invite)
		if err != nil {
			return err
		}
		h.mu.Lock()
		if !h.allowed(p) || p.ctx.Err() != nil || time.Now().After(r.expires) {
			h.mu.Unlock()
			return errors.New("连接已关闭")
		}
		old, was := h.state.Devices[m.Key]
		h.state.Devices[m.Key] = device{r.Name, time.Now()}
		err = h.save()
		if err == nil {
			err = h.clearRestriction(revocationRecord(m.Key))
		}
		if err != nil {
			if was {
				h.state.Devices[m.Key] = old
			} else {
				delete(h.state.Devices, m.Key)
			}
		}
		h.mu.Unlock()
		if err != nil {
			return err
		}
		enrolled = true
		r.completed <- nil
		return p.send(obj{"type": "paired", "signature": sig})
	}
}
func iceConfig(cfg config, route, key string) []obj {
	list := []obj{}
	if route == "lan" {
		return list
	}
	for _, u := range cfg.TurnURLs {
		if !strings.HasPrefix(u, "turn:") && !strings.HasPrefix(u, "turns:") {
			continue
		}
		id := digest(key)
		user := fmt.Sprintf("%d:%x", time.Now().Add(time.Hour).Unix(), id[:6])
		mac := hmac.New(sha1.New, []byte(cfg.TurnSecret))
		mac.Write([]byte(user))
		list = append(list, obj{"urls": u, "username": user, "credential": base64.StdEncoding.EncodeToString(mac.Sum(nil))})
	}
	return list
}

// Only omit the UDP variant of a relay which also offers TCP. Direct ICE,
// STUN and other configured relays remain available.
func preferTCPRelay(servers []obj) []obj {
	urls := make(map[string]bool, len(servers))
	for _, server := range servers {
		url, _ := server["urls"].(string)
		urls[url] = true
	}
	keep := make([]obj, 0, len(servers))
	for _, server := range servers {
		url, _ := server["urls"].(string)
		base, udp := strings.CutSuffix(url, "?transport=udp")
		if udp && strings.HasPrefix(base, "turn:") && urls[base+"?transport=tcp"] {
			continue
		}
		keep = append(keep, server)
	}
	return keep
}

func disconnectReason(e error) string {
	var transport transportFailure
	switch {
	case errors.As(e, &transport):
		return "媒体网络不可达或超时"
	case errors.Is(e, context.Canceled):
		return "信令关闭或授权结束"
	case errors.Is(e, io.ErrUnexpectedEOF):
		return "媒体进程已结束，具体原因未知"
	default:
		return "媒体协商或控制结束，具体原因未知"
	}
}
func (h *host) media(p *peer, nonce string, m packet, c config, ice []obj) (mediaErr error) {
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	ctx, cancel := context.WithCancel(p.ctx)
	defer cancel()
	cmd := exec.Command(filepath.Join(filepath.Dir(exe), "vibescreen-media.exe"))
	hideWindow(cmd)
	stdin, e := cmd.StdinPipe()
	if e != nil {
		return e
	}
	out, e := cmd.StdoutPipe()
	if e != nil {
		return e
	}
	if e = cmd.Start(); e != nil {
		return fmt.Errorf("启动媒体组件失败：%w", e)
	}
	// EOF stops native input and releases held buttons before forced termination.
	stopped := make(chan struct{})
	defer close(stopped)
	go func() {
		<-ctx.Done()
		stdin.Close()
		select {
		case <-stopped:
		case <-time.After(time.Second):
			cmd.Process.Kill()
		}
	}()
	defer func() {
		cancel()
		stdin.Close()
		if waitErr := cmd.Wait(); waitErr != nil && errors.Is(mediaErr, io.ErrUnexpectedEOF) {
			mediaErr = fmt.Errorf("媒体进程退出：%w", waitErr)
		}
	}()
	if e = json.NewEncoder(stdin).Encode(obj{"type": "offer", "sdp": m.SDP, "iceServers": ice, "allowed": c.Apps, "route": p.route, "lanOnly": p.route == "lan"}); e != nil {
		return e
	}
	lines := make(chan packet, 1)
	readErr := make(chan error, 1)
	go func() {
		defer close(lines)
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 4096), 2<<20)
		for sc.Scan() {
			var v packet
			if err := json.Unmarshal(sc.Bytes(), &v); err != nil {
				readErr <- fmt.Errorf("媒体组件返回的 JSON 无效：%w", err)
				return
			}
			select {
			case lines <- v:
			case <-ctx.Done():
				return
			}
		}
		if err := sc.Err(); err != nil {
			readErr <- fmt.Errorf("读取媒体组件响应失败：%w", err)
		}
	}()
	timeout := time.NewTimer(35 * time.Second)
	defer timeout.Stop()
	sent := false
	mediaRoute := "unknown"
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timeout.C:
			return transportFailure("媒体协商超时")
		case v, ok := <-lines:
			if !ok {
				select {
				case err := <-readErr:
					return err
				default:
				}
				return io.ErrUnexpectedEOF
			}
			if v.Type == "presentation" {
				if v.Code == "scroll-response" && v.ResponseMs > 0 && v.ResponseMs <= 8000 {
					h.note(mediaRoute, fmt.Sprintf("手机实测：滚动到电脑指针附近画面变化约 %d ms", v.ResponseMs))
				} else if v.Code == "phone-refresh" {
					switch v.Stage {
					case "no-presentation":
						h.note(mediaRoute, "手机近期没有呈现视频帧，已请求新画面")
					case "marker-unreadable":
						h.note(mediaRoute, "手机呈现了视频，但无法读出当前窗口标记，已请求新画面")
					case "frame-repeated":
						h.note(mediaRoute, "手机尚未确认递增的画面编号，已请求新画面")
					}
				} else if v.Code == "confirmed" {
					h.note(mediaRoute, "已重新确认手机上的新画面")
				} else if v.Code == "awaiting-ack" && v.Stage == "waiting" {
					reason := "正在等待手机确认"
					switch v.AckState {
					case "none":
						reason = "尚无当前窗口的新画面回执到达校验步骤"
					case "untracked":
						reason = "回执帧号已不在近期发送记录中"
					case "expired":
						reason = "回执到达时对应画面已过期"
					}
					h.note(mediaRoute, "电脑继续发送同一窗口的画面，"+reason)
				} else if v.Stage == "retry" || v.Stage == "paused" {
					action := "重新采集"
					if v.Stage == "paused" {
						action = "暂停输入"
					}
					if v.Code == "awaiting-ack" {
						h.note(mediaRoute, action+"：近期已提交视频帧，未收到有效画面回执")
					} else if v.Code == "no-recent-frame" {
						h.note(mediaRoute, action+"：近期没有提交新的视频帧")
					}
				}
				continue
			}
			if v.Type == "route" {
				if v.Route == "direct" || v.Route == "relay" || v.Route == "unknown" {
					mediaRoute = v.Route
					note := "媒体路径"
					if v.RTTMs != nil && *v.RTTMs >= 0 && *v.RTTMs <= 60000 {
						note = fmt.Sprintf("媒体路径 RTT=%d ms", *v.RTTMs)
					}
					h.note(v.Route, note)
				}
				continue
			}
			if v.Type == "error" {
				if v.Code == "transport" {
					return transportFailure(v.Message)
				}
				return errors.New(v.Message)
			}
			if v.Type != "answer" || sent {
				return errors.New("媒体组件返回了未预期的协议消息，请检查主机和媒体组件版本")
			}
			sig, e := h.sign("answer", nonce, h.pub, m.Key, v.SDP)
			if e != nil {
				return e
			}
			if e = p.send(obj{"type": "answer", "sdp": v.SDP, "signature": sig}); e != nil {
				return e
			}
			sent = true
			timeout.Stop()
		}
	}
}
