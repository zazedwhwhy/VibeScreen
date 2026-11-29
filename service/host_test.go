package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func identifyHost(t *testing.T, p *peer, replies <-chan obj, hostKey string) string {
	t.Helper()
	hello := <-replies
	nonce := hello["nonce"].(string)
	if hello["version"] != 2 {
		t.Fatalf("expected authenticated signaling version 2, got %v", hello["version"])
	}
	challenge := random(32)
	identify, _ := json.Marshal(obj{"type": "identify", "challenge": challenge})
	p.deliver(identify)
	proof := <-replies
	if proof["type"] != "identity" || !verify(hostKey, proof["signature"].(string), "identity", challenge, nonce, hostKey, p.route) {
		t.Fatal("host did not prove its identity and route for this connection")
	}
	return nonce
}

func TestPairApprovePersistRevoke(t *testing.T) {
	dir := t.TempDir()
	h, err := openHost(dir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	phone, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, revocationRecord(phone.pub)), nil, 0600); err != nil {
		t.Fatal(err)
	}
	// Exercise the real signaling dispatcher and local admin HTTP boundary without capture or input.
	link, closeAdmin, err := h.adminServer()
	if err != nil {
		t.Fatal(err)
	}
	defer closeAdmin()
	u, _ := url.Parse(link)
	origin := u.Scheme + "://" + u.Host
	post := func(path, payload string, auth bool) int {
		t.Helper()
		req, _ := http.NewRequest("POST", origin+"/api/"+path, strings.NewReader(payload))
		req.Header.Set("Origin", origin)
		if auth {
			req.Header.Set("Authorization", "Bearer "+h.adminToken)
		}
		res, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer res.Body.Close()
		return res.StatusCode
	}
	if got := post("config", "{}", false); got != 403 {
		t.Fatal(got)
	}
	if got := post("config", `{"listen":":443","apps":["codex"]}`, true); got != 200 {
		t.Fatal(got)
	}
	if got := post("config", `{"listen":":443","apps":["codex","other"]}`, true); got != 200 {
		t.Fatalf("enable other application windows: HTTP %d", got)
	}
	if h.state.Mode != "paused" {
		t.Fatal("expected paused")
	}
	h.mu.Lock()
	h.state.Mode = "lan"
	h.invitation = invite{"test", time.Now().Add(time.Minute)}
	h.mu.Unlock()
	replies := make(chan obj, 4)
	p := newPeer(context.Background(), "lan", func(v any) error { replies <- v.(obj); return nil }, func() {})
	go h.servePeer(p)
	defer p.close()
	nonce := identifyHost(t, p, replies, h.pub)
	sig, err := phone.sign("pair", nonce, "test", phone.pub, h.pub)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(obj{"type": "pair", "key": phone.pub, "invite": "test", "name": "iPhone", "signature": sig})
	p.deliver(b)
	var request string
	until := time.Now().Add(2 * time.Second)
	for request == "" && time.Now().Before(until) {
		h.mu.Lock()
		for k, r := range h.requests {
			request = k
			if r.Code != code(h.pub, phone.pub, "test") {
				t.Fatal("incorrect code")
			}
		}
		h.mu.Unlock()
		if request == "" {
			time.Sleep(5 * time.Millisecond)
		}
	}
	if request == "" {
		t.Fatal("pair approval missing")
	}
	if got := post("decision", `{"id":"`+request+`","allow":true}`, true); got != 200 {
		t.Fatal(got)
	}
	select {
	case msg := <-replies:
		if msg["type"] != "paired" {
			t.Fatal(msg)
		}
		receipt, _ := msg["signature"].(string)
		if !verify(h.pub, receipt, "paired", nonce, h.pub, phone.pub, "test") {
			t.Fatal("pair approval missing host signature")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no pair reply")
	}
	restored, err := openHost(dir, "")
	if err != nil || restored.pub != h.pub || restored.state.Devices[phone.pub].Name != "iPhone" {
		t.Fatal("stored pairing", err)
	}
	iceReplies := make(chan obj, 4)
	icePeer := newPeer(context.Background(), "lan", func(v any) error { iceReplies <- v.(obj); return nil }, func() {})
	go h.servePeer(icePeer)
	defer icePeer.close()
	iceNonce := identifyHost(t, icePeer, iceReplies, h.pub)
	iceSig, err := phone.sign("ice", iceNonce, h.pub, phone.pub)
	if err != nil {
		t.Fatal(err)
	}
	requestICE, _ := json.Marshal(obj{"type": "ice", "key": phone.pub, "signature": iceSig})
	icePeer.deliver(requestICE)
	iceReply := <-iceReplies
	cfg, _ := iceReply["config"].(string)
	proof, _ := iceReply["signature"].(string)
	if cfg != "[]" || !verify(h.pub, proof, "ice-config", iceNonce, h.pub, phone.pub, cfg) {
		t.Fatal("LAN ICE response lacks a signed local-only configuration")
	}
	blockedWrite := filepath.Join(dir, "host.dat.new")
	if err := os.Mkdir(blockedWrite, 0700); err != nil {
		t.Fatal(err)
	}
	if got := post("revoke", `{"key":"`+phone.pub+`"}`, true); got != 400 {
		t.Fatal(got)
	}
	if got := post("mode", `{"mode":"paused"}`, true); got != 400 {
		t.Fatal(got)
	}
	if h.state.Mode != "paused" || len(h.state.Devices) != 0 || h.storageWarning == "" {
		t.Fatal("failed save reopened access")
	}
	restored, err = openHost(dir, "")
	if err != nil || restored.state.Mode != "paused" || len(restored.state.Devices) != 0 {
		t.Fatalf("restart before storage repair restored a revoked permission: %v", err)
	}
	if err := os.Remove(blockedWrite); err != nil {
		t.Fatal(err)
	}
	if got := post("retry-save", "{}", true); got != 200 {
		t.Fatal("save retry", got)
	}
	restored, err = openHost(dir, "")
	if err != nil || restored.state.Mode != "paused" || len(restored.state.Devices) != 0 {
		t.Fatal("stored revocation/pause", err)
	}
}

// The relay forwards signaling only. This loopback check has no media process.
func TestRelayForward(t *testing.T) {
	const origin = "https://phone.example"
	rel := &relay{token: "test-registration", origin: origin, guests: map[string]*socket{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/host", rel.register)
	mux.HandleFunc("/ws", rel.guest)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	root := "ws" + strings.TrimPrefix(srv.URL, "http")
	head, _, err := websocket.DefaultDialer.Dial(root+"/host", http.Header{"Authorization": []string{"Bearer " + rel.token}})
	if err != nil {
		t.Fatal(err)
	}
	defer head.Close()
	head.SetReadDeadline(time.Now().Add(3 * time.Second))
	phone, _, err := websocket.DefaultDialer.Dial(root+"/ws", http.Header{"Origin": []string{origin}})
	if err != nil {
		t.Fatal(err)
	}
	defer phone.Close()
	phone.SetReadDeadline(time.Now().Add(3 * time.Second))
	var f frame
	if err = head.ReadJSON(&f); err != nil || f.Op != "open" {
		t.Fatalf("host registration: %v %v", f, err)
	}
	id := f.ID
	if err = head.WriteJSON(frame{Op: "data", ID: id, Data: json.RawMessage(`{"type":"hello"}`)}); err != nil {
		t.Fatal(err)
	}
	var m packet
	if err = phone.ReadJSON(&m); err != nil || m.Type != "hello" {
		t.Fatal("host to phone", err)
	}
	if err = phone.WriteJSON(obj{"type": "ice"}); err != nil {
		t.Fatal(err)
	}
	if err = head.ReadJSON(&f); err != nil || f.ID != id || f.Op != "data" || json.Unmarshal(f.Data, &m) != nil || m.Type != "ice" {
		t.Fatal("phone to host", err)
	}
}
func TestRouteAndTrust(t *testing.T) {
	h, e := openHost(t.TempDir(), "")
	if e != nil {
		t.Fatal(e)
	}
	sig, e := h.sign("offer", "a", h.pub, h.pub, "sdp")
	if e != nil || !verify(h.pub, sig, "offer", "a", h.pub, h.pub, "sdp") || verify(h.pub, sig, "offer", "b", h.pub, h.pub, "sdp") {
		t.Fatal("challenge binding", e)
	}
	cfg := config{TurnURLs: []string{"stun:relay.example:3478", "turn:relay.example:3478"}, TurnSecret: "secret"}
	if len(iceConfig(cfg, "lan", h.pub)) != 0 || len(iceConfig(cfg, "public", h.pub)) != 1 {
		t.Fatal("ICE route")
	}
	h.state.Mode = "lan"
	if h.allowed(&peer{route: "public"}) {
		t.Fatal("public in LAN mode")
	}
	rel := &relay{token: "test"}
	w := httptest.NewRecorder()
	rel.register(w, httptest.NewRequest("GET", "/host", nil))
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
	if _, e = h.usage(context.Background()); e == nil {
		t.Fatal("usage should require configuration")
	}
}

func TestRestoreRejectsIncompleteOpenConfigurationBeforeListening(t *testing.T) {
	h, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	h.state.Mode = "open"
	h.state.Config.PublicSignal = "wss://signal.example/ws"
	h.state.Config.TurnURLs = []string{"turn:turn.example"}
	if err := h.restartLocked(); err == nil || !strings.Contains(err.Error(), "登记密钥") {
		t.Fatalf("restoring public mode should identify the missing registration credential, got %v", err)
	}
	h.state.Config.RelayToken = strings.Repeat("a", 32)
	if err := h.restartLocked(); err == nil || !strings.Contains(err.Error(), "TURN 共享密钥") {
		t.Fatalf("restoring public mode should identify missing TURN credentials, got %v", err)
	}
}

func TestUsageRequiresAnActualSample(t *testing.T) {
	replies := make(chan string, 1)
	replies <- "{}"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(<-replies))
	}))
	defer srv.Close()
	previous := statsClient
	statsClient = srv.Client()
	t.Cleanup(func() { statsClient = previous })
	h := host{state: diskState{Config: config{PublicSignal: "wss" + strings.TrimPrefix(srv.URL, "https") + "/ws", RelayToken: "test"}}}
	if _, err := h.usage(context.Background()); err == nil {
		t.Fatal("empty report displayed as measured zero usage")
	}
	replies <- `{"month":"2026-01","bytes":0,"lastCounter":42,"sample":"2026-01-04T09:30:00Z"}`
	if s, err := h.usage(context.Background()); err != nil || s.Bytes != 0 || s.Last != 42 {
		t.Fatalf("genuine zero usage: %+v, %v", s, err)
	}
}

func TestMobileEntryCannotBeFramed(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>VibeScreen</html>"), 0600); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	mobileSite(dir).ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	if w.Code != 200 || !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") || w.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("mobile entry lacks frame protection: HTTP %d, headers %v", w.Code, w.Header())
	}
}

func TestMobilePairingLoopback(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required for the mobile interoperability test")
	}
	h, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.lanWS(ctx, w, r)
	}))
	defer srv.Close()
	h.mu.Lock()
	h.state.Mode = "lan"
	h.state.Config.Origin = srv.URL
	h.invitation = invite{random(24), time.Now().Add(time.Minute)}
	token := h.invitation.token
	h.mu.Unlock()
	consoleURL, closeAdmin, err := h.adminServer()
	if err != nil {
		t.Fatal(err)
	}
	defer closeAdmin()
	params, err := json.Marshal(obj{"origin": srv.URL, "admin": consoleURL, "host": h.pub, "invite": token})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, node, "--experimental-transform-types", "../mobile/tests/fixtures/pair-loopback.mjs")
	cert := filepath.Join(t.TempDir(), "loopback.pem")
	if err := os.WriteFile(cert, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	cmd.Env = append(os.Environ(), "NODE_EXTRA_CA_CERTS="+cert)
	cmd.Stdin = bytes.NewReader(params)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mobile pairing failed: %v\n%s", err, output)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.state.Devices) != 1 {
		t.Fatal("the phone completed pairing without an enrolled device")
	}
}

func TestRegistrationStopsOnBadEndpointButRetriesTemporaryOutage(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusServiceUnavailable} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
		}))
		h := &host{}
		cfg := config{PublicSignal: "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws", RelayToken: "local-test"}
		err := h.uplink(context.Background(), cfg)
		srv.Close()
		var blocked registrationRefused
		if err == nil || errors.As(err, &blocked) != (status == http.StatusNotFound) {
			t.Errorf("unexpected registration policy for HTTP %d: %v", status, err)
		}
	}
}

func TestSameHostRegistrationWaitsForItsOldSocket(t *testing.T) {
	h, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	rel := &relay{token: "test-registration", guests: map[string]*socket{}}
	server := httptest.NewServer(http.HandlerFunc(rel.register))
	defer server.Close()
	cfg := config{PublicSignal: "ws" + strings.TrimPrefix(server.URL, "http") + "/ws", RelayToken: rel.token}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- h.uplink(ctx, cfg) }()
	defer func() { cancel(); <-done }()
	for {
		h.mu.Lock()
		connected := h.relayStatus == "已连接"
		h.mu.Unlock()
		if connected {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("first registration did not connect")
		}
		time.Sleep(time.Millisecond)
	}
	var refused registrationRefused
	if err := h.uplink(ctx, cfg); err == nil || errors.As(err, &refused) {
		t.Fatalf("same computer stopped retrying during registration overlap: %v", err)
	}
	other, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	if err := other.uplink(ctx, cfg); !errors.As(err, &refused) {
		t.Fatalf("expected a different computer to be refused, got %v", err)
	}
	select {
	case <-ctx.Done():
		t.Fatal("overlapping registrations did not return promptly")
	default:
	}
}

func TestTurnTrialKeepsStunAndUnrelatedRelays(t *testing.T) {
	servers := []obj{{"urls": "stun:a"}, {"urls": "turn:a?transport=udp"}, {"urls": "turn:a?transport=tcp", "credential": "test"}, {"urls": "turn:b?transport=udp"}}
	got := preferTCPRelay(servers)
	if len(got) != 3 || got[0]["urls"] != "stun:a" || got[1]["credential"] != "test" || got[2]["urls"] != "turn:b?transport=udp" {
		t.Fatalf("unexpected TURN trial config %v", got)
	}
}

func TestPairedPhoneCanRetryWhileItsOldMediaSessionIsStillActive(t *testing.T) {
	h, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	phone, err := openHost(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	h.state.Mode = "open"
	h.state.Devices[phone.pub] = device{Name: "test phone"}
	for _, tc := range []struct {
		name, oldRoute, oldKey string
		retry                  bool
		requestTCP, signTCP    bool
	}{
		{"same route", "public", phone.pub, true, false, false},
		{"route changed", "lan", phone.pub, true, false, false},
		{"different device", "public", "other device key", false, false, false},
		{"signed transport", "public", phone.pub, true, true, true},
		{"transport changed in transit", "public", phone.pub, false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := newPeer(context.Background(), tc.oldRoute, nil, func() {})
			defer old.cancel()
			old.key = tc.oldKey
			h.active = old
			replies := make(chan obj, 4)
			p := newPeer(context.Background(), "public", func(v any) error { replies <- v.(obj); return nil }, func() {})
			go h.servePeer(p)
			defer func() { p.close(); <-p.finished }()
			nonce := identifyHost(t, p, replies, h.pub)
			const sdp = "test offer"
			fields := []string{"offer", nonce, h.pub, phone.pub, sdp}
			if tc.signTCP {
				fields = append(fields, "tcp")
			}
			sig, err := phone.sign(fields...)
			if err != nil {
				t.Fatal(err)
			}
			offer := obj{"type": "offer", "key": phone.pub, "sdp": sdp, "signature": sig}
			if tc.requestTCP {
				offer["turnTransport"] = "tcp"
			}
			b, err := json.Marshal(offer)
			if err != nil {
				t.Fatal(err)
			}
			p.deliver(b)
			reply := <-replies
			h.mu.Lock()
			retained := h.active == old && old.ctx.Err() == nil
			h.mu.Unlock()
			if reply["type"] != "error" || (reply["code"] == "transport") != tc.retry || !retained {
				t.Fatalf("unexpected conflict response or replaced active session: %v, retained=%v", reply, retained)
			}
		})
	}
}
