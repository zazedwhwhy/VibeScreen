package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const version = "0.1.3"

var raw = base64.RawURLEncoding

func random(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return raw.EncodeToString(b)
}

type config struct {
	Origin       string   `json:"origin"`
	Listen       string   `json:"listen"`
	Cert         string   `json:"cert"`
	KeyFile      string   `json:"keyFile"`
	PublicSignal string   `json:"publicSignal"`
	RelayToken   string   `json:"relayToken"`
	TurnURLs     []string `json:"turnURLs"`
	TurnSecret   string   `json:"turnSecret"`
	Apps         []string `json:"apps"`
	KeepAwake    bool     `json:"keepAwake"`
}

func normalizedHost(u *url.URL) string {
	host := strings.ToLower(u.Hostname())
	if port := u.Port(); port != "" && port != "443" {
		return net.JoinHostPort(host, port)
	}
	if strings.Contains(host, ":") {
		return "[" + host + "]"
	}
	return host
}
func (c *config) validate() error {
	if c.Origin != "" {
		u, e := url.Parse(c.Origin)
		if e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.EscapedPath() != "" && u.EscapedPath() != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
			return errors.New("手机入口须为 HTTPS 来源，例如 https://remote.example.com，不带路径")
		}
		c.Origin = "https://" + normalizedHost(u)
	}
	if c.Listen != "" {
		if _, p, e := net.SplitHostPort(c.Listen); e != nil || p == "" {
			return errors.New("本地监听应为 地址:端口，例如 :443")
		}
	}
	if c.PublicSignal != "" {
		u, e := url.Parse(c.PublicSignal)
		if e != nil || u.Scheme != "wss" || u.Hostname() == "" || u.User != nil || u.EscapedPath() != "/ws" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
			return errors.New("公网信令须为 wss://域名/ws")
		}
		c.PublicSignal = "wss://" + normalizedHost(u) + "/ws"
	}
	for _, v := range c.TurnURLs {
		if !strings.HasPrefix(v, "turn:") && !strings.HasPrefix(v, "turns:") && !strings.HasPrefix(v, "stun:") {
			return fmt.Errorf("无效 ICE 地址：%s", v)
		}
	}
	for _, a := range c.Apps {
		if a != "codex" && a != "chrome" && a != "edge" && a != "other" {
			return errors.New("未知应用")
		}
	}
	return nil
}

func (c config) validatePublic() error {
	if c.PublicSignal == "" || len(strings.TrimSpace(c.RelayToken)) < 24 {
		return errors.New("公网模式需要 WSS 信令和至少 24 字符的主机登记密钥")
	}
	for _, u := range c.TurnURLs {
		if strings.HasPrefix(u, "turn") && strings.TrimSpace(c.TurnSecret) == "" {
			return errors.New("启用 TURN 地址前请填写服务器的 TURN 共享密钥")
		}
	}
	return nil
}

type device struct {
	Name  string    `json:"name"`
	Added time.Time `json:"added"`
}
type diskState struct {
	Config  config
	Mode    string
	Private string
	Devices map[string]device
}
type invite struct {
	token   string
	expires time.Time
}
type pending struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Code      string `json:"code"`
	Key       string `json:"-"`
	expires   time.Time
	result    chan bool
	completed chan error
}
type host struct {
	mu                           sync.Mutex
	state                        diskState
	priv                         *ecdsa.PrivateKey
	pub, dir, assets, adminToken string
	invitation                   invite
	requests                     map[string]*pending
	peers                        map[*peer]bool
	active                       *peer
	runtimeStop                  func()
	status                       string
	relayStatus                  string
	storageWarning               string
	logWarning                   string
	registrationBlocked          bool
}

func openHost(dir, assets string) (*host, error) {
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	h := &host{dir: dir, assets: assets, adminToken: random(32), requests: map[string]*pending{}, peers: map[*peer]bool{}}
	file := filepath.Join(dir, "host.dat")
	b, e := os.ReadFile(file)
	if os.IsNotExist(e) {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, err
		}
		der, err := x509.MarshalECPrivateKey(k)
		if err != nil {
			return nil, err
		}
		h.state = diskState{Mode: "paused", Private: raw.EncodeToString(der), Devices: map[string]device{}, Config: config{Listen: ":443", Apps: []string{"codex", "chrome", "edge"}}}
		if e = h.save(); e != nil {
			return nil, e
		}
	} else if e != nil {
		return nil, e
	} else {
		if b, e = unprotect(b); e != nil {
			return nil, fmt.Errorf("无法读取当前用户的主机身份：%w", e)
		}
		if e = json.Unmarshal(b, &h.state); e != nil {
			return nil, e
		}
	}
	der, e := raw.DecodeString(h.state.Private)
	if e != nil {
		return nil, e
	}
	h.priv, e = x509.ParseECPrivateKey(der)
	if e != nil {
		return nil, e
	}
	spki, e := x509.MarshalPKIXPublicKey(&h.priv.PublicKey)
	if e != nil {
		return nil, e
	}
	h.pub = raw.EncodeToString(spki)
	if h.state.Devices == nil {
		h.state.Devices = map[string]device{}
	}
	if h.state.Mode != "open" && h.state.Mode != "lan" && h.state.Mode != "paused" {
		return nil, errors.New("主机状态文件中的访问模式无效")
	}
	if e = h.state.Config.validate(); e != nil {
		return nil, e
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("无法检查主机拒绝记录：%w", err)
	}
	denied := make(map[string]bool)
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".deny") {
			denied[entry.Name()] = true
		}
	}
	if denied[pauseRecord] && h.state.Mode != "paused" {
		h.state.Mode = "paused"
		h.storageWarning = "已从独立记录恢复暂停或撤权，请重试保存主配置。"
	}
	for key := range h.state.Devices {
		if denied[revocationRecord(key)] {
			delete(h.state.Devices, key)
			h.storageWarning = "已从独立记录恢复暂停或撤权，请重试保存主配置。"
		}
	}
	return h, nil
}

const pauseRecord = "paused.deny"

func revocationRecord(key string) string { return fmt.Sprintf("device-%x.deny", digest(key)) }

func (h *host) preserveRestriction(name string, saveErr error) error {
	if saveErr == nil {
		return nil
	}
	f, err := os.OpenFile(filepath.Join(h.dir, name), os.O_CREATE|os.O_WRONLY, 0600)
	if err == nil {
		err = errors.Join(f.Sync(), f.Close())
	}
	if err != nil {
		return errors.Join(saveErr, fmt.Errorf("独立拒绝记录也未写入，重启可能恢复旧授权：%w", err))
	}
	h.storageWarning = "主配置写入失败。已单独记录此次限制，重启仍有效。请重试保存。"
	return saveErr
}

func (h *host) clearRestriction(name string) error {
	err := os.Remove(filepath.Join(h.dir, name))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func (h *host) save() (err error) {
	defer func() {
		h.storageWarning = ""
		if err != nil {
			h.storageWarning = "当前设置未写入磁盘，重启可能恢复上次的授权。请检查用户目录后重试保存。"
		}
	}()
	b, e := json.Marshal(h.state)
	if e != nil {
		return e
	}
	b, e = protect(b)
	if e != nil {
		return e
	}
	f := filepath.Join(h.dir, "host.dat")
	if e = os.WriteFile(f+".new", b, 0600); e != nil {
		return e
	}
	return os.Rename(f+".new", f)
}
func digest(parts ...string) [32]byte { return sha256.Sum256([]byte(strings.Join(parts, "\n"))) }
func verify(key, sig string, parts ...string) bool {
	b, e := raw.DecodeString(key)
	if e != nil {
		return false
	}
	obj, e := x509.ParsePKIXPublicKey(b)
	if e != nil {
		return false
	}
	k, ok := obj.(*ecdsa.PublicKey)
	if !ok || k.Curve != elliptic.P256() {
		return false
	}
	v, e := raw.DecodeString(sig)
	if e != nil || len(v) != 64 {
		return false
	}
	d := digest(parts...)
	return ecdsa.Verify(k, d[:], new(big.Int).SetBytes(v[:32]), new(big.Int).SetBytes(v[32:]))
}
func (h *host) sign(parts ...string) (string, error) {
	d := digest(parts...)
	r, s, e := ecdsa.Sign(rand.Reader, h.priv, d[:])
	if e != nil {
		return "", e
	}
	b := make([]byte, 64)
	r.FillBytes(b[:32])
	s.FillBytes(b[32:])
	return raw.EncodeToString(b), nil
}
func code(host, key, inv string) string {
	d := digest(host, key, inv)
	return hex.EncodeToString(d[:3])
}
