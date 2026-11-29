package main

import (
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"github.com/skip2/go-qrcode"
)

//go:embed admin/*
var adminFS embed.FS

func respond(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(v)
}
func decode(w http.ResponseWriter, r *http.Request, v any) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 96<<10))
	d.DisallowUnknownFields()
	return d.Decode(v)
}

func (h *host) pauseOnFailureLocked(cause error) error {
	h.stopLocked()
	h.state.Mode = "paused"
	h.status = "远控已暂停：" + cause.Error()
	return errors.Join(fmt.Errorf("远控已暂停：%w", cause), h.preserveRestriction(pauseRecord, h.save()))
}

func (h *host) change(mode string, c *config) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c != nil {
		mode = h.state.Mode
	}
	if mode != "open" && mode != "lan" && mode != "paused" {
		return errors.New("请选择有效的远控模式")
	}
	prev := h.state
	if c != nil {
		if err := c.validate(); err != nil {
			return err
		}
		h.state.Config = *c
	}
	h.state.Mode = mode
	if mode == "open" {
		if err := h.state.Config.validatePublic(); err != nil {
			h.state = prev
			return err
		}
	}
	before, after := prev.Config, h.state.Config
	before.KeepAwake = after.KeepAwake
	if mode == prev.Mode && (mode == "paused" || h.runtimeStop != nil) && !h.registrationBlocked && reflect.DeepEqual(before, after) {
		if err := h.save(); err != nil {
			h.state = prev
			if mode == "paused" {
				return h.preserveRestriction(pauseRecord, err)
			}
			return err
		}
		return nil
	}
	if e := h.restartLocked(); e != nil {
		return h.pauseOnFailureLocked(e)
	}
	if e := h.save(); e != nil {
		h.stopLocked()
		h.state.Mode = "paused"
		return fmt.Errorf("远控已暂停：%w", h.preserveRestriction(pauseRecord, e))
	}
	if mode != "paused" {
		if err := h.clearRestriction(pauseRecord); err != nil {
			return h.pauseOnFailureLocked(fmt.Errorf("无法解除磁盘上的暂停记录：%w", err))
		}
	}
	return nil
}
func (h *host) adminServer() (string, func(), error) {
	ln, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		return "", nil, e
	}
	addr := ln.Addr().String()
	origin := "http://" + addr
	assets, _ := fs.Sub(adminFS, "admin")
	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.FS(assets)))
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		if !match(r.Header.Get("Authorization"), "Bearer "+h.adminToken) {
			http.Error(w, "请从系统托盘重新打开控制台", 403)
			return
		}
		fail := func(e error) { http.Error(w, e.Error(), 400) }
		if r.URL.Path == "/api/state" && r.Method == "GET" {
			h.mu.Lock()
			defer h.mu.Unlock()
			reqs := []*pending{}
			for _, p := range h.requests {
				if time.Now().Before(p.expires) {
					reqs = append(reqs, p)
				}
			}
			active := ""
			if h.active != nil {
				active = h.state.Devices[h.active.key].Name
			}
			respond(w, obj{"config": h.state.Config, "mode": h.state.Mode, "status": h.status, "relay": h.relayStatus, "devices": h.state.Devices, "requests": reqs, "active": active, "version": version, "storageWarning": h.storageWarning, "logWarning": h.logWarning})
			return
		}
		if r.Method != "POST" || r.Header.Get("Origin") != origin {
			http.Error(w, "仅允许本机设置页操作", 403)
			return
		}
		switch r.URL.Path {
		case "/api/config":
			var c config
			if e := decode(w, r, &c); e != nil {
				fail(e)
				return
			}
			if e := h.change("", &c); e != nil {
				fail(e)
				return
			}
		case "/api/mode":
			var m struct{ Mode string }
			if e := decode(w, r, &m); e != nil {
				fail(e)
				return
			}
			if e := h.change(m.Mode, nil); e != nil {
				fail(e)
				return
			}
		case "/api/invite":
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.state.Mode == "paused" || h.status != "局域网入口正在监听" {
				fail(errors.New("请先配置并开放远控"))
				return
			}
			h.invitation = invite{random(24), time.Now().Add(3 * time.Minute)}
			link := h.state.Config.Origin + "/#" + url.Values{"host": {h.pub}, "invite": {h.invitation.token}}.Encode()
			png, e := qrcode.Encode(link, qrcode.Medium, 320)
			if e != nil {
				fail(e)
				return
			}
			respond(w, obj{"link": link, "image": "data:image/png;base64," + base64.StdEncoding.EncodeToString(png), "expires": h.invitation.expires})
			return
		case "/api/decision":
			var d struct {
				ID    string
				Allow bool
			}
			if e := decode(w, r, &d); e != nil {
				fail(e)
				return
			}
			h.mu.Lock()
			p := h.requests[d.ID]
			if p != nil {
				delete(h.requests, d.ID)
				p.result <- d.Allow
			}
			h.mu.Unlock()
			if p == nil {
				fail(errors.New("配对请求已失效"))
				return
			}
			if d.Allow {
				select {
				case err := <-p.completed:
					if err != nil {
						fail(err)
						return
					}
				case <-r.Context().Done():
					return
				}
			}
		case "/api/revoke":
			var d struct{ Key string }
			if e := decode(w, r, &d); e != nil {
				fail(e)
				return
			}
			h.mu.Lock()
			_, ok := h.state.Devices[d.Key]
			if !ok {
				h.mu.Unlock()
				fail(errors.New("未找到已配对设备"))
				return
			}
			delete(h.state.Devices, d.Key)
			for p := range h.peers {
				if p.key == d.Key {
					p.stop("电脑已移除此手机，请重新配对")
				}
			}
			err := h.preserveRestriction(revocationRecord(d.Key), h.save())
			h.mu.Unlock()
			if err != nil {
				fail(fmt.Errorf("本次授权已撤销，持久化失败：%w", err))
				return
			}
		case "/api/retry-save":
			h.mu.Lock()
			err := h.save()
			h.mu.Unlock()
			if err != nil {
				fail(err)
				return
			}
		case "/api/logs":
			logs, err := h.readLog()
			if err != nil {
				fail(err)
				return
			}
			respond(w, obj{"text": logs})
			return
		case "/api/usage":
			s, e := h.usage(r.Context())
			if e != nil {
				fail(e)
				return
			}
			respond(w, s)
			return
		default:
			http.NotFound(w, r)
			return
		}
		respond(w, obj{"ok": true})
	})
	srv := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != addr {
			http.Error(w, "invalid host", 403)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
		mux.ServeHTTP(w, r)
	})}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			h.mu.Lock()
			cause := h.pauseOnFailureLocked(fmt.Errorf("本机控制台停止监听：%w", err))
			h.mu.Unlock()
			reportError(cause)
		}
	}()
	return origin + "/#" + h.adminToken, func() { srv.Close() }, nil
}
func (h *host) note(route, event string) {
	if err := h.writeEvent(route, event); err != nil {
		h.mu.Lock()
		h.logWarning = "连接日志可能不完整：" + err.Error()
		h.mu.Unlock()
	}
}

func (h *host) writeEvent(route, event string) error {
	now := time.Now()
	file := filepath.Join(h.dir, "events-"+now.Format("2006-01-02")+".log")
	f, e := os.OpenFile(file, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	_, e = fmt.Fprintf(f, "%s\t%s\t%s\n", now.Format(time.RFC3339), route, event)
	if err := errors.Join(e, f.Close()); err != nil {
		return err
	}
	files, e := os.ReadDir(h.dir)
	if e != nil {
		return e
	}
	cut := "events-" + now.AddDate(0, 0, -6).Format("2006-01-02") + ".log"
	for _, entry := range files {
		name := entry.Name()
		if !entry.IsDir() && strings.HasPrefix(name, "events-") && strings.HasSuffix(name, ".log") && name < cut {
			if err := os.Remove(filepath.Join(h.dir, name)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}
func (h *host) readLog() (string, error) {
	var b strings.Builder
	for i := 6; i >= 0; i-- {
		f := filepath.Join(h.dir, "events-"+time.Now().AddDate(0, 0, -i).Format("2006-01-02")+".log")
		data, e := os.ReadFile(f)
		if e == nil {
			b.Write(data)
		} else if !os.IsNotExist(e) {
			return "", fmt.Errorf("读取连接日志失败：%w", e)
		}
	}
	return b.String(), nil
}
