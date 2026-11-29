//go:build windows

package connectivity

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

func TestMediaConnection(t *testing.T) {
	address := os.Getenv("VIBESCREEN_TEST_LAN_IP")
	if net.ParseIP(address).To4() == nil {
		t.Fatal("set VIBESCREEN_TEST_LAN_IP to the IPv4 address of a physical LAN adapter")
	}
	media, err := filepath.Abs("../../../build/native/vibescreen-media.exe")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		tcp, lan bool
	}{
		{"public_requires_turn", false, false},
		{"lan_udp", false, true},
		{"lan_rejects_tcp_only_offer", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
			defer cancel()
			var settings webrtc.SettingEngine
			settings.SetIPFilter(func(ip net.IP) bool { return ip.Equal(net.ParseIP(address)) })
			settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
			protocol := webrtc.ICEProtocolUDP
			if tc.tcp {
				listener, err := net.Listen("tcp4", net.JoinHostPort(address, "0"))
				check(err)
				mux := ice.NewTCPMuxDefault(ice.TCPMuxParams{Listener: listener})
				defer mux.Close()
				settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeTCP4})
				settings.SetICETCPMux(mux)
				protocol = webrtc.ICEProtocolTCP
			}
			pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
			check(err)
			defer pc.Close()
			_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
			check(err)
			channel, err := pc.CreateDataChannel("control", nil)
			check(err)
			messages := make(chan []byte, 4)
			channel.OnMessage(func(m webrtc.DataChannelMessage) {
				select {
				case messages <- m.Data:
				case <-ctx.Done():
				}
			})
			gathered := webrtc.GatheringCompletePromise(pc)
			offer, err := pc.CreateOffer(nil)
			check(err)
			check(pc.SetLocalDescription(offer))
			select {
			case <-gathered:
			case <-ctx.Done():
				t.Fatal("test peer could not gather a local candidate")
			}
			sdp := pc.LocalDescription().SDP
			if !strings.Contains(sdp, "a=candidate:") {
				t.Fatal("empty test offer")
			}

			cmd := exec.CommandContext(ctx, media)
			input, err := cmd.StdinPipe()
			check(err)
			output, err := cmd.StdoutPipe()
			check(err)
			check(cmd.Start())
			defer func() { input.Close(); cancel(); cmd.Wait() }()
			check(json.NewEncoder(input).Encode(map[string]any{
				"type": "offer", "sdp": sdp, "iceServers": []any{}, "allowed": []string{}, "lanOnly": tc.lan,
			}))
			var answer struct{ Type, Code, SDP, Message string }
			decoder := json.NewDecoder(output)
			check(decoder.Decode(&answer))
			if !tc.lan {
				if answer.Type != "error" || answer.Code != "transport" || !strings.Contains(answer.Message, "TURN") {
					t.Fatalf("expected public TURN requirement, got %s %s %s", answer.Type, answer.Code, answer.Message)
				}
				return
			}
			if tc.tcp {
				if answer.Type != "error" || answer.Code != "transport" || !strings.Contains(answer.Message, "局域网") {
					t.Fatalf("expected a LAN transport refusal, received %s %s %s", answer.Type, answer.Code, answer.Message)
				}
				return
			}
			if answer.Type != "answer" {
				t.Fatal("media negotiation failed:", answer.Message)
			}
			check(pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}))
			expectWindows := func() {
				t.Helper()
				select {
				case raw := <-messages:
					var reply struct {
						Type    string
						Windows []json.RawMessage
					}
					check(json.Unmarshal(raw, &reply))
					if reply.Type != "windows" || reply.Windows == nil || len(reply.Windows) != 0 {
						t.Fatalf("expected an empty authorized window list, received message type %q", reply.Type)
					}
				case <-ctx.Done():
					t.Fatal("no window list on the control channel")
				}
			}
			expectWindows()
			check(channel.SendText(`{"type":"list"}`))
			expectWindows()
			pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
			check(err)
			if pair == nil || pair.Local.Protocol != protocol || pair.Remote.Protocol != protocol || pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
				t.Fatalf("expected a direct %s candidate pair", protocol)
			}
			check(channel.Close())
			for {
				var event struct{ Type, Code, Message string }
				check(decoder.Decode(&event))
				if event.Type == "route" {
					continue
				}
				if event.Type != "error" || event.Code != "transport" {
					t.Fatalf("expected a recoverable control-channel disconnect, got %q %q: %s", event.Type, event.Code, event.Message)
				}
				break
			}
		})
	}
}
