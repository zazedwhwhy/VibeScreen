package main

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type socket struct {
	*websocket.Conn
	mu sync.Mutex
}

func (s *socket) send(v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.SetWriteDeadline(time.Now().Add(8 * time.Second))
	return s.WriteJSON(v)
}
func (s *socket) startHeartbeat(ctx context.Context) {
	s.SetReadLimit(2 << 20)
	s.SetReadDeadline(time.Now().Add(70 * time.Second))
	s.SetPongHandler(func(string) error { return s.SetReadDeadline(time.Now().Add(70 * time.Second)) })
	go func() {
		t := time.NewTicker(25 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if s.WriteControl(websocket.PingMessage, nil, time.Now().Add(3*time.Second)) != nil {
					s.Close()
					return
				}
			}
		}
	}()
}
func upgrade(w http.ResponseWriter, r *http.Request, origin string) (*socket, error) {
	u := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return origin != "" && r.Header.Get("Origin") == origin }}
	c, e := u.Upgrade(w, r, nil)
	if e != nil {
		return nil, e
	}
	return &socket{Conn: c}, nil
}
func (h *host) lanWS(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	addr, _, _ := net.SplitHostPort(r.RemoteAddr)
	ip := net.ParseIP(addr)
	if ip == nil || !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast()) {
		http.Error(w, "仅限局域网", 403)
		return
	}
	h.mu.Lock()
	origin := h.state.Config.Origin
	h.mu.Unlock()
	s, e := upgrade(w, r, origin)
	if e != nil {
		return
	}
	p := newPeer(ctx, "lan", s.send, func() { s.Close() })
	s.startHeartbeat(p.ctx)
	go h.servePeer(p)
	defer p.close()
	for {
		_, b, e := s.ReadMessage()
		if e != nil {
			return
		}
		p.deliver(b)
	}
}

type frame struct {
	Op   string          `json:"op"`
	ID   string          `json:"id"`
	Data json.RawMessage `json:"data,omitempty"`
}
type relay struct {
	mu            sync.Mutex
	host          *socket
	hostID        string
	guests        map[string]*socket
	token, origin string
}

func match(a, b string) bool {
	return a != "" && b != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
func (rel *relay) register(w http.ResponseWriter, r *http.Request) {
	if !match(r.Header.Get("Authorization"), "Bearer "+rel.token) || rel.token == "" || r.Header.Get("Origin") != "" {
		http.Error(w, "unauthorized", 403)
		return
	}
	rel.mu.Lock()
	hostID := r.Header.Get("X-VibeScreen-Host-ID")
	if rel.host != nil {
		sameHost := len(hostID) == 64 && hostID == rel.hostID
		rel.mu.Unlock()
		if sameHost {
			w.Header().Set("Retry-After", "8")
			http.Error(w, "previous registration still active", http.StatusServiceUnavailable)
			return
		}
		http.Error(w, "another host is registered", http.StatusConflict)
		return
	}
	u := websocket.Upgrader{HandshakeTimeout: 4 * time.Second}
	c, e := u.Upgrade(w, r, nil)
	if e != nil {
		rel.mu.Unlock()
		return
	}
	s := &socket{Conn: c}
	rel.host = s
	rel.hostID = hostID
	rel.mu.Unlock()
	ctx, cancel := context.WithCancel(r.Context())
	s.startHeartbeat(ctx)
	defer func() {
		cancel()
		rel.mu.Lock()
		rel.host = nil
		rel.hostID = ""
		for _, g := range rel.guests {
			g.Close()
		}
		rel.guests = map[string]*socket{}
		rel.mu.Unlock()
		s.Close()
	}()
	for {
		var f frame
		if e = s.ReadJSON(&f); e != nil {
			return
		}
		rel.mu.Lock()
		g := rel.guests[f.ID]
		rel.mu.Unlock()
		if g == nil {
			continue
		}
		switch f.Op {
		case "data":
			if g.send(f.Data) != nil {
				g.Close()
			}
		case "close":
			g.Close()
		}
	}
}
func (rel *relay) guest(w http.ResponseWriter, r *http.Request) {
	g, e := upgrade(w, r, rel.origin)
	if e != nil {
		return
	}
	defer g.Close()
	id := random(16)
	rel.mu.Lock()
	s := rel.host
	if s == nil {
		rel.mu.Unlock()
		g.send(obj{"type": "error", "code": "transport", "message": "公网信令暂时联系不到电脑"})
		return
	}
	if len(rel.guests) >= 24 {
		rel.mu.Unlock()
		g.send(obj{"type": "error", "message": "主机繁忙"})
		return
	}
	rel.guests[id] = g
	rel.mu.Unlock()
	defer func() { rel.mu.Lock(); delete(rel.guests, id); rel.mu.Unlock(); s.send(frame{Op: "close", ID: id}) }()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	g.startHeartbeat(ctx)
	if s.send(frame{Op: "open", ID: id}) != nil {
		return
	}
	for {
		_, b, e := g.ReadMessage()
		if e != nil || !json.Valid(b) {
			return
		}
		if s.send(frame{Op: "data", ID: id, Data: b}) != nil {
			return
		}
	}
}

type registrationRefused string

func (e registrationRefused) Error() string { return string(e) }
func (h *host) uplink(ctx context.Context, c config) error {
	u, e := url.Parse(c.PublicSignal)
	if e != nil {
		return e
	}
	u.Path = "/host"
	headers := http.Header{"Authorization": []string{"Bearer " + c.RelayToken}}
	headers.Set("X-VibeScreen-Host-ID", fmt.Sprintf("%x", digest("registration", h.pub)))
	conn, res, e := websocket.DefaultDialer.DialContext(ctx, u.String(), headers)
	if e != nil {
		var certError *tls.CertificateVerificationError
		if errors.As(e, &certError) {
			return registrationRefused("公网 TLS 证书验证失败，请检查证书、域名和系统时间后重新开放远控：" + certError.Error())
		}
		if res != nil {
			res.Body.Close()
			switch res.StatusCode {
			case 401, 403:
				return registrationRefused("公网登记被拒绝，请核对登记密钥后重新开放远控")
			case 409:
				return registrationRefused("已有另一台主机登记，请在确认后重新开放远控")
			case http.StatusServiceUnavailable:
				return errors.New("公网登记暂不可用，稍后自动重试")
			case 301, 302, 303, 307, 308, 400, 404, 405, 426:
				return registrationRefused("公网登记入口未接受 WebSocket，请检查信令域名及代理的 /host 路由后重新开放远控：" + res.Status)
			}
		}
		return e
	}
	s := &socket{Conn: conn}
	life, done := context.WithCancel(ctx)
	go func() { <-life.Done(); s.Close() }()
	s.startHeartbeat(life)
	h.mu.Lock()
	if ctx.Err() != nil {
		h.mu.Unlock()
		done()
		return ctx.Err()
	}
	h.relayStatus = "已连接"
	h.mu.Unlock()
	peers := map[string]*peer{}
	defer func() {
		done()
		s.Close()
		for _, p := range peers {
			p.close()
		}
	}()
	for {
		var f frame
		if e = s.ReadJSON(&f); e != nil {
			return e
		}
		switch f.Op {
		case "open":
			if len(peers) >= 24 || peers[f.ID] != nil {
				return errors.New("公网会话数量异常")
			}
			id := f.ID
			p := newPeer(life, "public", func(v any) error {
				b, e := json.Marshal(v)
				if e != nil {
					return e
				}
				return s.send(frame{Op: "data", ID: id, Data: b})
			}, func() { s.send(frame{Op: "close", ID: id}) })
			peers[id] = p
			go h.servePeer(p)
		case "data":
			if p := peers[f.ID]; p != nil {
				p.deliver(f.Data)
			}
		case "close":
			if p := peers[f.ID]; p != nil {
				delete(peers, f.ID)
				p.close()
			}
		}
	}
}
func (h *host) stopLocked() {
	if h.runtimeStop != nil {
		h.runtimeStop()
		h.runtimeStop = nil
	}
	for p := range h.peers {
		p.stop("电脑已关闭或重新配置远控，请重新连接")
	}
	h.invitation = invite{}
	h.registrationBlocked = false
	h.status = "已暂停"
	h.relayStatus = "未连接"
}
func (h *host) restartLocked() error {
	h.stopLocked()
	if h.state.Mode == "paused" {
		return nil
	}
	c := h.state.Config
	if h.state.Mode == "open" {
		if err := c.validatePublic(); err != nil {
			return err
		}
	}
	if c.Origin == "" || c.Cert == "" || c.KeyFile == "" || c.Listen == "" {
		return errors.New("请填写手机 HTTPS 入口、监听地址、证书和私钥文件")
	}
	cert, e := tls.LoadX509KeyPair(c.Cert, c.KeyFile)
	if e != nil {
		return e
	}
	leaf, e := x509.ParseCertificate(cert.Certificate[0])
	if e != nil {
		return e
	}
	origin, e := url.Parse(c.Origin)
	if e != nil {
		return e
	}
	if e = leaf.VerifyHostname(origin.Hostname()); e != nil {
		return e
	}
	if now := time.Now(); now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
		return errors.New("手机入口的证书未生效或已过期")
	}
	ln, e := net.Listen("tcp", c.Listen)
	if e != nil {
		return e
	}
	ctx, cancel := context.WithCancel(context.Background())
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) { h.lanWS(ctx, w, r) })
	mux.HandleFunc("/client-config.json", func(w http.ResponseWriter, r *http.Request) {
		v := ""
		h.mu.Lock()
		if h.state.Mode == "open" {
			v = c.PublicSignal
		}
		h.mu.Unlock()
		w.Header().Set("Cache-Control", "no-store")
		respond(w, obj{"publicSignal": v})
	})
	mux.Handle("/", mobileSite(h.assets))
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 8 * time.Second, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{cert}}}
	h.runtimeStop = func() { cancel(); ln.Close(); go srv.Close() }
	h.status = "局域网入口正在监听"
	go func() {
		err := srv.Serve(tls.NewListener(ln, srv.TLSConfig))
		h.mu.Lock()
		defer h.mu.Unlock()
		if err != nil && ctx.Err() == nil {
			h.pauseOnFailureLocked(fmt.Errorf("局域网入口停止监听：%w", err))
		}
	}()
	if h.state.Mode == "open" {
		go func() {
			for ctx.Err() == nil {
				e := h.uplink(ctx, c)
				if ctx.Err() != nil {
					return
				}
				h.mu.Lock()
				if ctx.Err() != nil {
					h.mu.Unlock()
					return
				}
				var refused registrationRefused
				if errors.As(e, &refused) {
					h.registrationBlocked = true
					h.relayStatus = refused.Error()
					h.mu.Unlock()
					return
				}
				h.relayStatus = "正在重连"
				if e != nil {
					h.relayStatus += "：" + strings.Split(e.Error(), "\n")[0]
				}
				h.mu.Unlock()
				select {
				case <-ctx.Done():
					return
				case <-time.After(8 * time.Second):
				}
			}
		}()
	}
	return nil
}
