#include <winsock2.h>
#include <ws2tcpip.h>

#include "media.hpp"
#include "relay_video.hpp"

#include <iphlpapi.h>
#include <rtc_logging.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <deque>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace vibescreen {
namespace {

using namespace libwebrtc;

constexpr ULONGLONG kRelayGatheringGraceMs = 3500;

struct Address {
    int family{};
    std::array<std::uint8_t, 16> bytes{};
    bool operator==(const Address&) const = default;
};

std::optional<Address> address(const std::string& value) {
    Address result;
    for (int family : {AF_INET, AF_INET6}) {
        if (InetPtonA(family, value.c_str(), result.bytes.data()) == 1) {
            result.family = family;
            return result;
        }
    }
    return {};
}

bool private_address(const Address& value) {
    const auto& ip = value.bytes;
    if (value.family == AF_INET) return ip[0] == 10 || (ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31) ||
        (ip[0] == 192 && ip[1] == 168) || (ip[0] == 169 && ip[1] == 254);
    return value.family == AF_INET6 && ((ip[0] & 0xfe) == 0xfc || (ip[0] == 0xfe && (ip[1] & 0xc0) == 0x80));
}

struct Interface {
    Address ip;
    unsigned prefix;
};

std::vector<Interface> lan_interfaces() {
    ULONG length = 16384;
    std::vector<std::uint8_t> storage(length);
    constexpr ULONG flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    auto* adapters = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(storage.data());
    auto status = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, adapters, &length);
    if (status == ERROR_BUFFER_OVERFLOW) {
        storage.resize(length);
        adapters = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(storage.data());
        status = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, adapters, &length);
    }
    if (status != NO_ERROR) throw TransportError("Windows 无法查询局域网网卡。");
    std::vector<Interface> result;
    for (auto* adapter = adapters; adapter; adapter = adapter->Next) {
        if (adapter->OperStatus != IfOperStatusUp ||
            (adapter->IfType != IF_TYPE_ETHERNET_CSMACD && adapter->IfType != IF_TYPE_IEEE80211)) continue;
        MIB_IF_ROW2 row{};
        row.InterfaceLuid = adapter->Luid;
        if (GetIfEntry2(&row) != NO_ERROR || !row.InterfaceAndOperStatusFlags.HardwareInterface) continue;
        for (auto* unicast = adapter->FirstUnicastAddress; unicast; unicast = unicast->Next) {
            const auto* raw = unicast->Address.lpSockaddr;
            if (!raw || !unicast->OnLinkPrefixLength || unicast->DadState != IpDadStatePreferred) continue;
            Address ip{raw->sa_family, {}};
            if (raw->sa_family == AF_INET) {
                std::memcpy(ip.bytes.data(), &reinterpret_cast<const sockaddr_in*>(raw)->sin_addr, 4);
            } else if (raw->sa_family == AF_INET6) {
                std::memcpy(ip.bytes.data(), &reinterpret_cast<const sockaddr_in6*>(raw)->sin6_addr, 16);
            } else continue;
            if (private_address(ip) && unicast->OnLinkPrefixLength <= (ip.family == AF_INET ? 32 : 128)) {
                result.push_back({ip, unicast->OnLinkPrefixLength});
            }
        }
    }
    if (result.empty()) throw TransportError("Windows 找不到符合当前直连条件的以太网或 Wi-Fi 地址。");
    return result;
}

bool same_subnet(const Interface& local, const Address& remote) {
    if (remote.family != local.ip.family) return false;
    const auto bytes = local.prefix / 8;
    const auto remainder = local.prefix % 8;
    if (!std::equal(local.ip.bytes.begin(), local.ip.bytes.begin() + bytes, remote.bytes.begin())) return false;
    if (!remainder) return true;
    const auto mask = 0xffu << (8 - remainder);
    return (local.ip.bytes[bytes] & mask) == (remote.bytes[bytes] & mask);
}

bool candidate_allowed(const std::string& line, const std::vector<Interface>& interfaces, bool local) {
    std::istringstream fields(line);
    std::string foundation, component, protocol, priority, ip, port, type_field, type;
    if (!(fields >> foundation >> component >> protocol >> priority >> ip >> port >> type_field >> type)) return false;
    if (component != "1" || type_field != "typ") return false;
    if ((protocol != "udp" && protocol != "UDP") || type != "host") return false;
    if (!local && ip.ends_with(".local")) return true;
    const auto parsed = address(ip);
    return parsed && private_address(*parsed) && std::ranges::any_of(interfaces, [&](const Interface& candidate) {
        return local ? *parsed == candidate.ip : same_subnet(candidate, *parsed);
    });
}

std::string lan_sdp(const std::string& sdp, const std::vector<Interface>& interfaces, bool is_answer) {
    std::istringstream input(sdp);
    std::string line, result;
    unsigned allowed = 0;
    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.starts_with("a=candidate:")) {
            if (!candidate_allowed(line, interfaces, is_answer)) continue;
            ++allowed;
        }
        result += line + "\r\n";
    }
    if (!allowed) throw TransportError(is_answer ? "电脑没有符合局域网规则的 WebRTC 直连地址。" :
        "手机没有提供与电脑处于同一局域网的 WebRTC 直连地址。");
    return result;
}

void verify_media_offer(const std::string& sdp) {
    std::istringstream input(sdp);
    std::string line;
    bool video = false, recvonly = false, data = false, in_video = false;
    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.starts_with("m=")) {
            in_video = line.starts_with("m=video ");
            if (in_video && !video) video = true;
            else if (line.starts_with("m=application ") && line.ends_with(" UDP/DTLS/SCTP webrtc-datachannel") && !data) data = true;
            else throw std::runtime_error("本次 WebRTC 协商只允许一条接收窗口画面的媒体流和一条数据通道。");
        } else if (in_video && line == "a=recvonly") recvonly = true;
        else if (in_video && (line == "a=sendonly" || line == "a=sendrecv" || line == "a=inactive")) {
            throw std::runtime_error("手机视频流必须为接收模式。");
        }
    }
    if (!video || !recvonly || !data) throw std::runtime_error("WebRTC 请求缺少接收视频或控制数据通道。");
}

RTCConfiguration media_configuration(const Json& offer, bool local_only) {
    RTCConfiguration config;
    config.offer_to_receive_audio = false;
    config.offer_to_receive_video = false;
    config.local_video_bandwidth = 6500;
    config.bundle_policy = kBundlePolicyMaxBundle;
    if (local_only) config.tcp_candidate_policy = TcpCandidatePolicy::kTcpCandidatePolicyDisabled;
    Json servers = offer.value("iceServers", Json::array());
    if (servers.is_null()) servers = Json::array();
    if (!servers.is_array()) throw std::runtime_error("ICE 服务器配置必须为列表。");
    if (local_only && !servers.empty()) throw std::runtime_error("局域网模式不允许配置 STUN 或 TURN 服务器。");
    if (!local_only) config.type = IceTransportsType::kRelay;
    int index = 0;
    for (const auto& server : servers) {
        Json urls = server.at("urls");
        if (urls.is_string()) urls = Json::array({urls});
        if (!urls.is_array() || urls.empty()) throw std::runtime_error("ICE 服务器缺少地址。");
        const auto user = server.value("username", std::string{});
        const auto password = server.value("credential", std::string{});
        for (const auto& url : urls) {
            if (index >= kMaxIceServerSize) throw std::runtime_error("ICE 服务器数量超出 WebRTC 支持范围。");
            const auto uri = url.get<std::string>();
            const bool turn = uri.starts_with("turn:") || uri.starts_with("turns:");
            if (!turn && !uri.starts_with("stun:") && !uri.starts_with("stuns:")) {
                throw std::runtime_error("ICE 服务器地址缺少有效的 STUN 或 TURN 协议。");
            }
            if (turn && (user.empty() || password.empty())) throw std::runtime_error("TURN 服务器缺少本次连接的凭据。");
            if (!turn) continue;
            config.ice_servers[index++] = {uri, user, password};
        }
    }
    if (!local_only && !index) throw TransportError("公网控制需要已配置的 TURN 中继。");
    return config;
}

enum class LanPath { waiting, allowed, denied };

LanPath lan_path(const Json& stats, const std::vector<Interface>& interfaces) {
    bool selected = false;
    for (const auto& transport : stats) {
        if (transport.value("type", std::string{}) != "transport" || !transport.contains("selectedCandidatePairId")) continue;
        const auto pair_id = transport.at("selectedCandidatePairId").get<std::string>();
        const auto pair = stats.find(pair_id);
        if (pair == stats.end() || pair->value("state", std::string{}) != "succeeded") return LanPath::waiting;
        const auto local = stats.find(pair->at("localCandidateId").get<std::string>());
        const auto remote = stats.find(pair->at("remoteCandidateId").get<std::string>());
        if (local == stats.end() || remote == stats.end()) return LanPath::waiting;
        const auto remote_type = remote->value("candidateType", std::string{});
        if (local->value("candidateType", std::string{}) != "host" || (remote_type != "host" && remote_type != "prflx") ||
            local->value("protocol", std::string{}) != "udp" || remote->value("protocol", std::string{}) != "udp") return LanPath::denied;
        const auto local_ip = address(local->value("address", local->value("ip", std::string{})));
        const auto remote_ip = address(remote->value("address", remote->value("ip", std::string{})));
        if (!local_ip || !remote_ip) return LanPath::waiting;
        if (!private_address(*remote_ip) || !std::ranges::any_of(interfaces, [&](const Interface& candidate) {
            return candidate.ip == *local_ip && same_subnet(candidate, *remote_ip);
        })) return LanPath::denied;
        selected = true;
    }
    return selected ? LanPath::allowed : LanPath::waiting;
}

struct PathSample {
    std::string route = "unknown";
    std::optional<int> rtt_ms;
};

PathSample selected_route(const Json& stats) {
    for (const auto& transport : stats) {
        if (transport.value("type", std::string{}) != "transport" || !transport.contains("selectedCandidatePairId")) continue;
        const auto pair = stats.find(transport.at("selectedCandidatePairId").get<std::string>());
        if (pair == stats.end() || pair->value("state", std::string{}) != "succeeded") continue;
        const auto local = stats.find(pair->at("localCandidateId").get<std::string>());
        const auto remote = stats.find(pair->at("remoteCandidateId").get<std::string>());
        if (local == stats.end() || remote == stats.end()) continue;
        const auto local_type = local->value("candidateType", std::string{});
        const auto remote_type = remote->value("candidateType", std::string{});
        if (local_type.empty() || remote_type.empty()) continue;
        PathSample sample;
        sample.route = local_type == "relay" || remote_type == "relay" ? "relay" : "direct";
        const auto rtt = pair->find("currentRoundTripTime");
        if (rtt != pair->end() && rtt->is_number()) {
            const double seconds = rtt->get<double>();
            if (seconds >= 0 && seconds <= 60) sample.rtt_ms = static_cast<int>(std::lround(seconds * 1000));
        }
        return sample;
    }
    return {};
}

void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

}  // namespace

struct Peer::Impl : RTCPeerConnectionObserver, RTCDataChannelObserver {
    Deliver output;
    Deliver command;
    HANDLE wake = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::mutex mutex;
    std::deque<std::function<void()>> queue;
    bool closing = false;
    bool overflow = false;
    bool winsock_initialized = false;
    bool initialized = false;
    bool factory_initialized = false;
    bool answer_sent = false;
    bool local_set = false;
    bool gathered = false;
    bool relay_candidate = false;
    bool reading_answer = false;
    bool lan_only = false;
    bool channel_open = false;
    bool confirmed_path = false;
    bool update_pending = false;
    bool pending_list = true;
    ULONGLONG answer_deadline = 0;
    ULONGLONG relay_answer_after = 0;
    ULONGLONG connect_deadline = 0;
    ULONGLONG next_probe = 0;
    ULONGLONG last_verified = 0;
    std::string reported_route;
    RelayVideoProfile video_profile;
    ULONGLONG next_rtt_report = 0;
    std::vector<Interface> interfaces;
    scoped_refptr<RTCPeerConnectionFactory> factory;
    scoped_refptr<RTCPeerConnection> peer;
    scoped_refptr<RTCMediaConstraints> constraints;
    scoped_refptr<RTCVideoSource> source;
    scoped_refptr<RTCVideoTrack> track;
    scoped_refptr<RTCRtpSender> sender;
    scoped_refptr<RTCDataChannel> channel;

    Impl(Deliver output, Deliver command)
        : output(std::move(output)), command(std::move(command)) {
        require(wake != nullptr, "无法创建 WebRTC 进程事件。");
    }

    ~Impl() override {
        std::deque<std::function<void()>> discarded;
        {
            const std::lock_guard guard(mutex);
            closing = true;
            discarded.swap(queue);
        }
        discarded.clear();
        if (channel) { channel->UnregisterObserver(); channel->Close(); channel = nullptr; }
        if (peer) {
            peer->DeRegisterRTCPeerConnectionObserver();
            peer->Close();
            factory->Delete(peer);
            peer = nullptr;
        }
        sender = nullptr;
        track = nullptr;
        source = nullptr;
        constraints = nullptr;
        if (factory_initialized) factory->Terminate();
        factory = nullptr;
        if (initialized) LibWebRTC::Terminate();
        if (winsock_initialized) WSACleanup();
        CloseHandle(wake);
    }

    void post(std::function<void()> task) {
        const std::lock_guard guard(mutex);
        if (closing) return;
        if (queue.size() < 128) queue.push_back(std::move(task));
        else overflow = true;
        SetEvent(wake);
    }

    void fail(const char* message, bool transport = false) {
        post([this, message, transport] {
            if (transport) throw TransportError(message);
            throw std::runtime_error(message);
        });
    }

    void process() {
        std::deque<std::function<void()>> tasks;
        bool exceeded;
        {
            const std::lock_guard guard(mutex);
            tasks.swap(queue);
            exceeded = std::exchange(overflow, false);
            ResetEvent(wake);
        }
        if (exceeded) throw std::runtime_error("手机控制消息过多，已停止当前会话。");
        for (auto& task : tasks) task();
        if (!peer) return;
        const auto now = GetTickCount64();
        if (!answer_sent) read_answer();
        if (!answer_sent && now > answer_deadline) {
            if (local_set && !gathered) throw TransportError(lan_only
                ? "WebRTC 未能在期限内完成局域网 ICE 地址收集。"
                : "Windows 未能在期限内收集足够的公网 ICE 地址，请检查 TURN 连通性。");
            throw std::runtime_error("WebRTC 未能在期限内完成媒体协商。");
        }
        if (answer_sent && !open() && now > connect_deadline) {
            if (lan_only) throw TransportError("WebRTC 局域网控制通道连接或路径验证超时。");
            throw TransportError("WebRTC 控制通道连接超时。");
        }
        if (lan_only && last_verified && now > last_verified + 3000) throw TransportError("无法继续验证当前直连路径。");
        if (open() && std::exchange(pending_list, false)) command({{"type", "list"}});
        if (channel_open && !update_pending && now >= next_probe) probe();
    }

    bool open() const { return channel_open && (!lan_only || confirmed_path); }

    void start(const Json& offer) {
        auto sdp = offer.at("sdp").get<std::string>();
        verify_media_offer(sdp);
        if (!offer.contains("lanOnly") || !offer.at("lanOnly").is_boolean()) {
            throw std::runtime_error("主机未声明媒体会话的网络模式，请检查主机与媒体组件版本。");
        }
        lan_only = offer.at("lanOnly").get<bool>();
        if (!lan_only) video_profile.start_relay();
        WSADATA winsock{};
        winsock_initialized = WSAStartup(MAKEWORD(2, 2), &winsock) == 0;
        require(winsock_initialized, "无法初始化 Windows 网络套接字。");
        if (lan_only) {
            interfaces = lan_interfaces();
            sdp = lan_sdp(sdp, interfaces, false);
        }
        const auto config = media_configuration(offer, lan_only);
        initialized = LibWebRTC::Initialize();
        require(initialized, "初始化 WebRTC 运行库失败。");
        LibWebRTCLogging::setMinDebugLogLevel(RTCLoggingSeverity::None);
        factory = LibWebRTC::CreateRTCPeerConnectionFactory();
        factory_initialized = factory && factory->Initialize();
        require(factory_initialized, "初始化 WebRTC 连接工厂失败。");
        constraints = RTCMediaConstraints::Create();
        peer = factory->Create(config, constraints);
        require(peer && peer->peer_connection_state() == RTCPeerConnectionStateNew, "新建 WebRTC 连接失败。");
        peer->RegisterRTCPeerConnectionObserver(this);
        source = factory->CreateCustomVideoSource("VibeScreen Window", constraints);
        require(static_cast<bool>(source), "无法创建 WebRTC 窗口视频源。");
        track = factory->CreateVideoTrack(source, "vibescreen-window");
        require(static_cast<bool>(track), "无法创建 WebRTC 窗口视频轨道。");
        answer_deadline = GetTickCount64() + 15000;
        peer->SetRemoteDescription(sdp, "offer", [this] { post([this] { offer_set(); }); },
            [this](const char*) { fail("手机 WebRTC 描述无效。"); });
    }

    void offer_set() {
        sender = peer->AddTrack(track, vector<string>(std::vector<string>{"vibescreen"}));
        require(static_cast<bool>(sender), "无法绑定浏览器请求的窗口视频轨道。");
        const auto transceivers = peer->transceivers();
        require(transceivers.size() == 1 && transceivers[0]->media_type() == RTCMediaType::VIDEO &&
            transceivers[0]->sender()->id().std_string() == sender->id().std_string(), "WebRTC 提供了不符合约定的媒体轨道。");
        require(transceivers[0]->SetDirectionWithError(RTCRtpTransceiverDirection::kSendOnly).std_string().empty(),
            "无法将窗口视频轨道设为仅发送模式。");
        peer->CreateAnswer([this](const string sdp, const string) {
            post([this, sdp = sdp.std_string()] {
                peer->SetLocalDescription(sdp, "answer", [this] { post([this] {
                    local_set = true;
                    relay_answer_after = GetTickCount64() + kRelayGatheringGraceMs;
                    read_answer();
                }); },
                    [this](const char*) { fail("应用 WebRTC 应答失败。"); });
            });
        }, [this](const char*) { fail("生成 WebRTC 应答失败。"); }, constraints);
    }

    void read_answer() {
        if (!local_set || reading_answer) return;
        // An already allocated TURN candidate can carry the public session even
        // when libwebrtc has not reported completion for the other candidates.
        if (!gathered && (lan_only || !relay_candidate || GetTickCount64() < relay_answer_after)) return;
        reading_answer = true;
        peer->GetLocalDescription([this](const char* sdp, const char*) {
            post([this, description = std::string(sdp)] {
                auto reply = lan_only ? lan_sdp(description, interfaces, true) : description;
                connect_deadline = GetTickCount64() + 20000;
                answer_sent = true;
                output({{"type", "answer"}, {"sdp", std::move(reply)}});
            });
        }, [this](const char*) { fail("无法读取带连接地址的 WebRTC 应答。"); });
    }

    void probe() {
        update_pending = true;
        next_probe = GetTickCount64() + (lan_only ? 500 : 2000);
        peer->GetStats([this](const vector<scoped_refptr<MediaRTCStats>> reports) {
            auto stats = Json::object();
            for (std::size_t index = 0; index < reports.size(); ++index) {
                const auto& entry = reports[index];
                const auto type = entry->type().std_string();
                if (type != "transport" && type != "candidate-pair" && type != "local-candidate" && type != "remote-candidate") continue;
                auto item = Json::parse(entry->ToJson().std_string(), nullptr, false);
                if (item.is_object()) stats[entry->id().std_string()] = std::move(item);
            }
            post([this, stats = std::move(stats)] {
                update_pending = false;
                if (lan_only) {
                    const auto decision = lan_path(stats, interfaces);
                    if (decision == LanPath::denied) throw TransportError("WebRTC 选中的路径不符合当前直连条件。");
                    confirmed_path = decision == LanPath::allowed;
                    if (confirmed_path) last_verified = GetTickCount64();
                }
                if (answer_sent) report_route(selected_route(stats));
            });
        }, [this](const char*) { post([this] {
            update_pending = false;
            if (lan_only) throw TransportError("读取 WebRTC 直连路径信息失败。");
            report_route({});
        }); });
    }

    void report_route(const PathSample& sample) {
        video_profile.observe(sample.route, sample.rtt_ms);
        const auto now = GetTickCount64();
        if (sample.route == reported_route && (!sample.rtt_ms || now < next_rtt_report)) return;
        reported_route = sample.route;
        Json message{{"type", "route"}, {"route", sample.route}};
        if (sample.rtt_ms) {
            message["rttMs"] = *sample.rtt_ms;
            next_rtt_report = now + 10000;
        }
        output(message);
    }

    void OnSignalingState(RTCSignalingState) override {}
    void OnPeerConnectionState(RTCPeerConnectionState state) override {
        if (state == RTCPeerConnectionStateDisconnected || state == RTCPeerConnectionStateFailed) fail("WebRTC 连接已断开，请重新连接。", true);
        if (state == RTCPeerConnectionStateClosed) fail("WebRTC 连接已结束。", true);
    }
    void OnIceGatheringState(RTCIceGatheringState state) override {
        if (state == RTCIceGatheringStateComplete) post([this] { gathered = true; read_answer(); });
    }
    void OnIceConnectionState(RTCIceConnectionState) override {}
    void OnIceCandidate(scoped_refptr<RTCIceCandidate> candidate) override {
        const auto sdp = candidate->candidate().std_string();
        if (sdp.find(" typ relay ") != std::string::npos || sdp.ends_with(" typ relay")) {
            post([this] { relay_candidate = true; });
        }
    }
    void OnAddStream(scoped_refptr<RTCMediaStream>) override {}
    void OnRemoveStream(scoped_refptr<RTCMediaStream>) override {}
    void OnDataChannel(scoped_refptr<RTCDataChannel> incoming) override {
        post([this, incoming] {
            if (channel || incoming->label().std_string() != "control") { incoming->Close(); return; }
            channel = incoming;
            channel->RegisterObserver(this);
            if (channel->state() == RTCDataChannelOpen) channel_open = true;
        });
    }
    void OnRenegotiationNeeded() override {}
    void OnTrack(scoped_refptr<RTCRtpTransceiver>) override {}
    void OnAddTrack(vector<scoped_refptr<RTCMediaStream>>, scoped_refptr<RTCRtpReceiver>) override {}
    void OnRemoveTrack(scoped_refptr<RTCRtpReceiver>) override {}
    void OnStateChange(RTCDataChannelState state) override {
        if (state == RTCDataChannelOpen) post([this] { channel_open = true; });
        if (state == RTCDataChannelClosed || state == RTCDataChannelClosing) fail("手机控制数据通道已关闭。", true);
    }
    void OnMessage(const char* buffer, int length, bool binary) override {
        if (binary || length <= 0 || length > kDataMessageLimit) {
            fail("数据通道收到无效的消息格式或长度。");
            return;
        }
        post([this, packet = std::string(buffer, length)] {
            try {
                auto json = Json::parse(packet);
                if (json.at("type") == "list") pending_list = !open();
                if (open()) command(std::move(json));
            } catch (const Json::exception&) {
                if (open()) send({{"type", "error"}, {"message", "手机控制消息格式无效。"}});
            }
        });
    }

    void send(const Json& message) {
        if (!open()) return;
        std::string data = message.dump();
        if (data.size() > kDataMessageLimit) data = Json{{"type", "error"}, {"message", "返回内容超出 WebRTC 消息大小限制。"}}.dump();
        if (channel->buffered_amount() > 256 * 1024) throw std::runtime_error("手机控制数据通道积压，当前会话已结束。");
        channel->Send(reinterpret_cast<const std::uint8_t*>(data.data()), static_cast<std::uint32_t>(data.size()), false);
    }
};

Peer::Peer(Deliver output, Deliver command)
    : impl_(std::make_unique<Impl>(std::move(output), std::move(command))) {}
Peer::~Peer() = default;
void Peer::start(const Json& offer) { impl_->start(offer); }
void Peer::process_events() { impl_->process(); }
HANDLE Peer::event() const { return impl_->wake; }
bool Peer::open() const { return impl_->open(); }
void Peer::send(const Json& message) { impl_->send(message); }
void Peer::frame(const VideoFrame& frame) { if (open()) impl_->source->OnCapturedFrame(frame); }

int Peer::video_max_edge() const { return impl_->video_profile.max_edge(); }
int Peer::static_refresh_ms() const { return impl_->video_profile.static_refresh_ms(); }
int Peer::video_fps(bool saving) const { return impl_->video_profile.fps(saving); }
void Peer::waiting_for_ack() { impl_->video_profile.waiting_for_ack(); }

void Peer::save_quality(bool enabled) {
    if (!impl_->sender) return;
    auto parameters = impl_->sender->parameters();
    if (!parameters) throw std::runtime_error("无法读取 WebRTC 视频编码参数。");
    parameters->SetDegradationPreference(RTCDegradationPreference::MAINTAIN_RESOLUTION);
    const auto encodings = parameters->encodings();
    for (std::size_t index = 0; index < encodings.size(); ++index) {
        const auto& encoding = encodings[index];
        encoding->set_max_framerate(video_fps(enabled));
        encoding->set_max_bitrate_bps(impl_->video_profile.bitrate(enabled));
    }
    if (!impl_->sender->set_parameters(parameters)) throw std::runtime_error("无法更新 WebRTC 视频质量设置。");
}

}  // namespace vibescreen
