#include "media.hpp"
#include "mouse_press.hpp"
#include "relay_video.hpp"

#include <winrt/base.h>

#include <algorithm>
#include <atomic>
#include <deque>
#include <iostream>
#include <iterator>
#include <limits>
#include <stdexcept>
#include <thread>

namespace vibescreen {
namespace {

constexpr ULONGLONG kTakeoverMs = 1500;
constexpr ULONGLONG kLeaseIntervalMs = 500;
constexpr ULONGLONG kLeaseLifetimeMs = 1500;

void output(const Json& message) {
    std::cout << message.dump() << '\n' << std::flush;
    if (!std::cout) throw std::runtime_error("无法写入本次控制会话的主机通道。");
}

struct PipeClosed {};

DWORD read_host_pipe(HANDLE pipe, void* buffer, DWORD capacity, DWORD& received) {
    do {
        if (!ReadFile(pipe, buffer, capacity, &received, nullptr)) {
            const auto error = GetLastError();
            if (error != ERROR_HANDLE_EOF && error != ERROR_BROKEN_PIPE && error != ERROR_PIPE_NOT_CONNECTED) return error;
            received = 0;
            return ERROR_SUCCESS;
        }
    } while (!received && GetFileType(pipe) == FILE_TYPE_PIPE);
    return ERROR_SUCCESS;
}

void require_host_read(DWORD error) {
    if (error != ERROR_SUCCESS) {
        throw std::runtime_error("读取主机媒体通道失败（Windows 错误 " + std::to_string(error) + "）。");
    }
}

Json read_offer(HANDLE pipe) {
    std::string line;
    constexpr unsigned limit = 512 * 1024;
    while (line.size() < limit) {
        char byte;
        DWORD received = 0;
        require_host_read(read_host_pipe(pipe, &byte, 1, received));
        if (!received) {
            if (line.empty()) throw PipeClosed{};
            throw std::runtime_error("主机关闭了尚未传完的 WebRTC 请求。");
        }
        if (byte == '\n') {
            auto message = Json::parse(line);
            if (message.at("type") != "offer") throw std::runtime_error("原生媒体进程需要 WebRTC offer 消息。");
            return message;
        }
        line.push_back(byte);
    }
    throw std::runtime_error("WebRTC 请求超过 512 KiB 限制。");
}

class PipeMonitor {
public:
    explicit PipeMonitor(HANDLE pipe) {
        if (!event_) throw std::runtime_error("无法监视主机进程通道。");
        try {
            thread_ = std::thread([this, pipe] {
                char ignored[256];
                DWORD received;
                DWORD error;
                do { error = read_host_pipe(pipe, ignored, sizeof(ignored), received); } while (!error && received);
                read_error_.store(error);
                SetEvent(event_);
            });
        } catch (...) {
            CloseHandle(event_);
            throw;
        }
    }
    ~PipeMonitor() {
        while (WaitForSingleObject(thread_.native_handle(), 0) == WAIT_TIMEOUT) {
            CancelSynchronousIo(thread_.native_handle());
            if (WaitForSingleObject(thread_.native_handle(), 20) != WAIT_TIMEOUT) break;
        }
        thread_.join();
        CloseHandle(event_);
    }
    HANDLE event() const { return event_; }
    void check_read() const { require_host_read(read_error_.load()); }
private:
    HANDLE event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::atomic<DWORD> read_error_{ERROR_SUCCESS};
    std::thread thread_;
};

std::set<std::string> allowed_apps(const Json& offer) {
    std::set<std::string> result;
    const auto& allowed = offer.at("allowed");
    if (!allowed.is_array()) throw std::runtime_error("允许控制的应用须为列表。");
    for (const auto& item : allowed) {
        auto app = item.get<std::string>();
        if (app != "codex" && app != "chrome" && app != "edge" && app != "other") throw std::runtime_error("主机授权列表包含不支持的应用。");
        result.insert(std::move(app));
    }
    return result;
}

class Session {
public:
    explicit Session(const Json& offer) :
        allowed_(allowed_apps(offer)),
        relay_session_(!offer.at("lanOnly").get<bool>()),
        peer_(output, [this](Json command) { receive(command); }) {
        peer_.start(offer);
    }

    void run(HANDLE shutdown) {
        try {
            run_until_shutdown(shutdown);
        } catch (...) {
            desktop_.release();
            throw;
        }
        desktop_.release();
        if (capture_) capture_->stop();
    }

private:
    void run_until_shutdown(HANDLE shutdown) {
        shutdown_ = shutdown;
        HANDLE signals[]{shutdown, peer_.event()};
        while (WaitForSingleObject(shutdown, 0) != WAIT_OBJECT_0) {
            MSG message;
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
                if (message.message == WM_QUIT) return;
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            peer_.process_events();
            if (WaitForSingleObject(shutdown, 0) == WAIT_OBJECT_0) break;
            tick(GetTickCount64());
            const auto now = GetTickCount64();
            DWORD wait_ms = 16;
            if (selected_ && !paused_ && next_frame_ > now)
                wait_ms = static_cast<DWORD>(std::min<ULONGLONG>(wait_ms, next_frame_ - now));
            if (MsgWaitForMultipleObjects(2, signals, FALSE, wait_ms, QS_ALLINPUT) == WAIT_FAILED) {
                throw std::runtime_error("等待 Windows 窗口事件失败。");
            }
        }
    }

    struct ClipboardRequest {
        DWORD sequence;
        ULONGLONG deadline;
    };
    struct InputLease {
        std::uint64_t id;
        ULONGLONG issued;
    };
    struct SentFrame {
        std::uint32_t number;
        CaptureTime captured;
    };

    std::set<std::string> allowed_;
    const bool relay_session_;
    DesktopInput desktop_;
    std::unique_ptr<Capture> capture_;
    std::optional<Window> selected_;
    HWND active_ = nullptr;
    bool follow_foreground_ = false;
    ULONGLONG next_foreground_probe_ = 0;
    Json suggested_window_ = nullptr;
    std::optional<Geometry> layout_;
    std::optional<ClipboardRequest> clipboard_request_;
    std::uint64_t local_revision_ = DesktopInput::local_revision();
    std::uint32_t epoch_ = 0;
    std::uint32_t announced_epoch_ = 0;
    std::uint32_t frame_number_ = 0;
    std::uint64_t lease_counter_ = 0;
    std::deque<InputLease> leases_;
    std::deque<SentFrame> sent_frames_;
    ULONGLONG last_frame_sent_ = 0;
    CaptureTime confirmed_capture_{};
    CaptureTime submitted_capture_{};
    std::uint32_t scroll_probe_ = 0;
    CaptureTime scroll_accepted_{};
    std::uint32_t reported_scroll_probe_ = 0;
    ULONGLONG next_scroll_log_ = 0;
    bool refresh_after_scroll_ = false;
    ULONGLONG last_remote_input_ = 0;
    ULONGLONG last_scroll_input_ = 0;
    MousePress mouse_press_{kLeaseLifetimeMs};
    ULONGLONG activation_deadline_ = 0;
    FrameConfirmation frame_confirmation_;
    ULONGLONG next_video_recovery_ = 0;
    const char* last_ack_status_ = "none";
    ULONGLONG next_frame_ = 0;
    ULONGLONG launch_deadline_ = 0;
    ULONGLONG next_launch_list_ = 0;
    bool target_sent_ = false;
    bool snapshot_requested_ = false;
    bool paused_ = false;
    bool bandwidth_saving_ = false;
    int layout_max_edge_ = 2560;
    bool current_peer_open_ = false;
    HANDLE shutdown_ = nullptr;
    Peer peer_;

    void send_status(const char* type, const std::string& message) {
        peer_.send({{"type", type}, {"message", message}});
    }

    static Json window_item(const Window& window) {
        Json item{{"id", window.id}, {"title", window.title}, {"app", window.app}};
        if (window.app == "other") item["executable"] = window.executable;
        return item;
    }

    void send_paused(const std::string& reason) {
        peer_.send({{"type", "paused"}, {"message", reason}, {"id", selected_ ? Json(selected_->id) : Json(nullptr)},
                    {"epoch", announced_epoch_}});
    }

    void revoke_input() {
        refresh_after_scroll_ = false;
        clipboard_request_.reset();
        leases_.clear();
        last_remote_input_ = 0;
        release_input();
    }

    void send_hold_ended(std::uint32_t epoch, std::uint32_t id) {
        peer_.send({{"type", "hold-ended"}, {"epoch", epoch}, {"holdId", id}});
    }

    void release_input(std::optional<ULONGLONG> normal_release = std::nullopt, DWORD timestamp = 0) {
        desktop_.release(timestamp);
        const auto hold = mouse_press_.release(normal_release);
        if (hold && !normal_release) send_hold_ended(epoch_, hold);
    }

    void expire_input(ULONGLONG now) {
        if (mouse_press_.expired(now)) release_input();
        if (!mouse_press_.active() && last_remote_input_ && now - last_remote_input_ > kLeaseLifetimeMs) {
            desktop_.release();
            last_remote_input_ = 0;
        }
    }

    bool fresh_presentation() const {
        return confirmed_capture_.count() && recent_capture(confirmed_capture_, capture_clock());
    }

    void invalidate_layout() {
        revoke_input();
        layout_.reset();
        target_sent_ = false;
        snapshot_requested_ = false;
        last_frame_sent_ = 0;
        last_scroll_input_ = 0;
        scroll_accepted_ = {};
        submitted_capture_ = {};
        scroll_probe_ = 0;
        confirmed_capture_ = {};
        reported_scroll_probe_ = 0;
        sent_frames_.clear();
        last_ack_status_ = "none";
        if (epoch_ == std::numeric_limits<std::uint32_t>::max()) throw std::runtime_error("窗口版本达到本次会话的上限，请重新连接。");
        ++epoch_;
    }

    void stop_capture() {
        invalidate_layout();
        follow_foreground_ = false;
        suggested_window_ = nullptr;
        next_foreground_probe_ = 0;
        active_ = nullptr;
        if (capture_) capture_->stop();
    }

    void pause(const std::string& reason) {
        paused_ = true;
        activation_deadline_ = 0;
        stop_capture();
        send_paused(reason);
    }

    bool is_selected_window(HWND handle) const {
        return selected_ && (handle == selected_->handle || is_owned_dialog(handle, *selected_));
    }

    void pause_for_window_change() {
        pause("目标窗口已失去前台。点「窗口」可选择刚打开的程序，或点「恢复窗口」返回。");
        follow_foreground_ = true;
    }

    void update_foreground(ULONGLONG now) {
        if (!follow_foreground_ || !selected_ || now < next_foreground_probe_) return;
        next_foreground_probe_ = now + 500;
        const HWND foreground = GetForegroundWindow();
        Json item = nullptr;
        if (!is_selected_window(foreground)) {
            try {
                if (const auto window = application_window(foreground, allowed_)) item = window_item(*window);
            } catch (const std::runtime_error& error) {
                follow_foreground_ = false;
                send_status("error", std::string("无法预览前台窗口。") + error.what());
            }
        }
        if (suggested_window_ == item) return;
        suggested_window_ = std::move(item);
        peer_.send({{"type", "foreground"}, {"id", selected_->id}, {"epoch", announced_epoch_}, {"window", suggested_window_}});
    }

    bool recent_local_activity(ULONGLONG now) const {
        const auto last = DesktopInput::last_local_input();
        return last && now - last < kTakeoverMs;
    }

    void observe_local_activity() {
        const auto revision = DesktopInput::local_revision();
        if (revision == local_revision_) return;
        local_revision_ = revision;
        if (selected_ && (!paused_ || follow_foreground_)) pause("电脑正在操作。停止电脑端操作后，可在手机上恢复。");
    }

    void send_windows() {
        auto list = Json::array();
        for (const auto& window : windows(allowed_)) {
            list.push_back(window_item(window));
        }
        peer_.send({{"type", "windows"}, {"windows", std::move(list)}});
    }

    void begin(ULONGLONG now, bool restore_minimized, bool activate = true) {
        if (!selected_ || !matches(*selected_)) throw std::runtime_error("原窗口已关闭，请在窗口列表中另选。");
        if (!restore_minimized && IsIconic(selected_->handle)) {
            pause("目标窗口已最小化。请在手机上点恢复窗口。");
            return;
        }
        if (recent_local_activity(now)) {
            pause("电脑正在操作。停止电脑端操作后，可在手机上恢复。");
            return;
        }
        stop_capture();
        paused_ = false;
        frame_confirmation_ = {};
        activation_deadline_ = activate ? now + 900 : 0;
        if (activate) restore(*selected_, restore_minimized);
    }

    void select(const std::string& id, ULONGLONG now, bool foreground_only) {
        if (foreground_only) {
            auto candidate = application_window(GetForegroundWindow(), allowed_);
            if (!follow_foreground_ || !candidate || candidate->id != id || candidate->handle != GetForegroundWindow()) {
                send_status("error", "前台窗口已变化，请重新选择预览。");
                if (paused_) send_paused("前台窗口已变化。请查看当前候选，或从窗口列表选择。");
                suggested_window_ = nullptr;
                next_foreground_probe_ = 0;
                return;
            }
            selected_ = std::move(candidate);
        } else {
            auto candidates = windows(allowed_);
            const auto candidate = std::ranges::find(candidates, id, &Window::id);
            if (candidate == candidates.end()) throw std::runtime_error("窗口已关闭或不在本次授权的应用列表中，请刷新窗口列表。");
            selected_ = std::move(*candidate);
        }
        announced_epoch_ = 0;
        begin(now, false, !foreground_only);
    }

    void receive(const Json& command) {
        if (!shutdown_ || WaitForSingleObject(shutdown_, 0) != WAIT_TIMEOUT) return;
        struct RequestedPress { std::uint32_t epoch, id; };
        std::optional<RequestedPress> press;
        try {
            MSG pending;
            // Deliver queued low-level input hook notifications before each command.
            PeekMessageW(&pending, nullptr, 0, 0, PM_NOREMOVE);
            observe_local_activity();
            const auto type = command.at("type").get<std::string>();
            const auto now = GetTickCount64();
            expire_input(now);
            if (type == "list") send_windows();
            else if (type == "select") select(command.at("id").get<std::string>(), now, command.value("foregroundOnly", false));
            else if (type == "launch") {
                const auto app = command.at("app").get<std::string>();
                if (!allowed_.contains(app)) throw std::runtime_error("电脑尚未允许启动此应用。");
                if (recent_local_activity(now)) throw std::runtime_error("电脑正在操作，应用未启动。");
                launch(app);
                launch_deadline_ = now + 8000;
                next_launch_list_ = now;
            } else if (type == "input") {
                const auto action = command.at("action").get<std::string>();
                const auto hold = positive_uint32(command, "holdId");
                if (command.contains("holdId") && !hold) throw std::runtime_error("远程鼠标按住编号无效。");
                if (action == "down" && hold) {
                    const auto epoch = positive_uint32(command, "epoch");
                    if (!epoch || mouse_press_.matches(hold)) return;
                    press = RequestedPress{epoch, hold};
                    if (epoch == epoch_ && mouse_press_.claim(hold)) apply_input(command, action, hold, now);
                } else apply_input(command, action, hold, now);
            } else throw std::runtime_error("未知的手机控制消息。");
        } catch (const Json::exception&) {
            send_status("error", "手机控制消息缺少必要字段或字段类型不正确。");
        } catch (const winrt::hresult_error& error) {
            pause("Windows 窗口操作失败。" + winrt::to_string(error.message()));
        } catch (const InputReleaseError&) {
            throw;
        } catch (const std::runtime_error& error) {
            if (mouse_press_.active() && !desktop_.held_button()) release_input();
            send_status("error", error.what());
        }
        if (press && !mouse_press_.matches(press->id)) send_hold_ended(press->epoch, press->id);
    }

    static std::uint32_t positive_uint32(const Json& command, const char* field) {
        const auto value = command.find(field);
        if (value == command.end() || !value->is_number_unsigned()) return 0;
        const auto number = value->get<std::uint64_t>();
        return number <= UINT32_MAX ? static_cast<std::uint32_t>(number) : 0;
    }

    void apply_input(const Json& command, const std::string& action, std::uint32_t hold, ULONGLONG now) {
        if (action == "quality") {
            const auto enabled = command.at("enabled").get<bool>();
            peer_.save_quality(enabled);
            bandwidth_saving_ = enabled;
            return;
        }
        if (action == "resume") {
            const auto& supplied = command.at("epoch");
            if (!paused_ || !selected_ || command.at("id") != selected_->id ||
                !supplied.is_number_unsigned() || supplied.get<std::uint64_t>() != announced_epoch_) return;
            begin(now, true);
            return;
        }
        const auto& input_epoch = command.at("epoch");
        if (!input_epoch.is_number_unsigned() || input_epoch.get<std::uint64_t>() != epoch_) return;
        DWORD release_sequence = 0;
        if (action == "release") {
            // Release only the button owned by this press, even if the input lease has expired.
            if (!mouse_press_.matches(hold)) return;
            if (command.contains("lease")) release_sequence = GetClipboardSequenceNumber();
            const auto at = mouse_press_.release_at(now, positive_uint32(command, "heldForMs"), GetDoubleClickTime());
            const auto timestamp = at != now ? static_cast<DWORD>(at) : 0;
            release_input(timestamp ? at : now, timestamp);
            if (!release_sequence) return;
        }
        if (paused_ || !target_sent_ || !layout_ || !active_ || !selected_ || !matches(*selected_)) return;
        if (recent_local_activity(now)) {
            pause("电脑正在操作。停止电脑端操作后，可在手机上恢复。");
            return;
        }
        const auto foreground = GetForegroundWindow();
        if (!is_selected_window(foreground)) {
            pause_for_window_change();
            return;
        }
        if (foreground != active_) return;
        const auto current = geometry(active_);
        if (!current || *current != *layout_) {
            invalidate_layout();
            return;
        }
        if (action == "scroll-result") {
            const auto probe = positive_uint32(command, "probe");
            if (!probe || probe != reported_scroll_probe_) return;
            reported_scroll_probe_ = 0;
            const auto ms = positive_uint32(command, "responseMs");
            if (ms && ms <= 8000 && now >= next_scroll_log_) {
                next_scroll_log_ = now + 10000;
                output({{"type", "presentation"}, {"code", "scroll-response"}, {"responseMs", ms}});
            }
            return;
        }
        if (action == "refresh-video") {
            if (now < next_video_recovery_) return;
            next_video_recovery_ = now + 4000;
            const auto reason = command.find("reason");
            if (reason != command.end() && (*reason == "no-presentation" || *reason == "marker-unreadable" || *reason == "frame-repeated")) {
                output({{"type", "presentation"}, {"code", "phone-refresh"}, {"stage", *reason}});
            }
            peer_.waiting_for_ack();
            capture_->start(active_);
            snapshot_requested_ = false;
            next_frame_ = now;
            return;
        }
        if (action == "frame") {
            confirm_frame(command.at("frame"), now);
            return;
        }
        if (!fresh_presentation()) {
            revoke_input();
            return;
        }
        const auto token = command.find("lease");
        if (token == command.end() || !token->is_number_unsigned()) return;
        const auto lease = std::ranges::find(leases_, token->get<std::uint64_t>(), &InputLease::id);
        if (lease == leases_.end() || now - lease->issued > kLeaseLifetimeMs) return;

        if (action == "release") {
            note_input(now, release_sequence);
            return;
        }
        if (action == "hold") {
            mouse_press_.renew(hold, now);
            return;
        }
        const bool press = action == "down" && hold;
        if (press && command.value("button", std::string{"left"}) != "left") return;
        const bool during_hold = action == "move" || action == "scroll" || action == "middle" || action == "right";
        if (!press && (hold || mouse_press_.active()) &&
            (!mouse_press_.matches(hold) || !during_hold)) return;

        const auto sequence = GetClipboardSequenceNumber();
        bool may_copy = false;
        if (action == "click" || action == "double" || action == "right" || action == "middle" || action == "down" ||
            action == "up" || action == "move" || action == "scroll") {
            double x = 0, y = 0;
            std::uint64_t repeated_at = 0;
            if (press) {
                x = command.at("x").get<double>();
                y = command.at("y").get<double>();
                repeated_at = mouse_press_.repeat_at(x, y, now, positive_uint32(command, "repeatAfterMs"), GetDoubleClickTime());
            } else mouse_press_.break_click();
            if (action == "scroll" && relay_session_ && confirmed_capture_ < scroll_accepted_) return;
            if (!desktop_.pointer(action, command, active_, *layout_, static_cast<DWORD>(repeated_at), relay_session_)) return;
            if (action == "scroll") scroll_accepted_ = capture_clock();
            if (press) mouse_press_.press(hold, x, y, now, repeated_at != 0);
            if (action == "scroll" && !bandwidth_saving_) {
                refresh_after_scroll_ = true;
                if (!last_scroll_input_ || now - last_scroll_input_ >= 150) next_frame_ = now;
                last_scroll_input_ = now;
            }
            if (action == "scroll" && command.contains("probe") && command["probe"].is_number_unsigned()) {
                const auto id = command["probe"].get<std::uint64_t>();
                if (id > 0 && id <= UINT32_MAX) {
                    scroll_probe_ = static_cast<std::uint32_t>(id);
                }
            }
            may_copy = action == "click" || action == "double" || action == "up";
        } else if (action == "key") {
            mouse_press_.break_click();
            const auto key = command.at("key").get<std::string>();
            desktop_.key(key, active_);
            may_copy = key == "Control+c" || key == "Enter";
        } else if (action == "text") {
            mouse_press_.break_click();
            desktop_.text(command.at("text").get<std::string>(), active_);
        } else if (action == "paste") {
            mouse_press_.break_click();
            clipboard_request_.reset();
            desktop_.paste(command.at("text").get<std::string>(), active_);
        } else if (action == "copy") {
            mouse_press_.break_click();
            desktop_.key("Control+c", active_);
            may_copy = true;
        } else throw std::runtime_error("此远端输入动作未受支持。");
        note_input(now, may_copy ? sequence : 0);
    }

    void note_input(ULONGLONG now, DWORD copy_sequence) {
        last_remote_input_ = now;
        if (!bandwidth_saving_) next_frame_ = std::min(next_frame_, last_frame_sent_ + 1000 / peer_.video_fps(false));
        if (copy_sequence && !clipboard_request_) clipboard_request_ = ClipboardRequest{copy_sequence, now + 750};
    }

    void confirm_frame(const Json& number, ULONGLONG now) {
        if (!number.is_number_unsigned()) return;
        const auto frame = std::ranges::find(sent_frames_, number.get<std::uint64_t>(), &SentFrame::number);
        if (frame == sent_frames_.end()) {
            last_ack_status_ = "untracked";
            return;
        }
        const auto current = capture_clock();
        if (!recent_capture(frame->captured, current)) {
            last_ack_status_ = "expired";
            return;
        }
        if (!recent_capture(confirmed_capture_, current)) revoke_input();
        confirmed_capture_ = frame->captured;
        if (frame_confirmation_.recovering()) output({{"type", "presentation"}, {"code", "confirmed"}});
        frame_confirmation_.confirmed(now);
        last_ack_status_ = "none";
        sent_frames_.erase(sent_frames_.begin(), std::next(frame));
        if (relay_session_ && sent_frames_.size() < 3) next_frame_ = std::min(next_frame_, last_frame_sent_ + 66);
        renew_lease(now);
    }

    void renew_lease(ULONGLONG now) {
        if (!fresh_presentation()) {
            if (!leases_.empty()) revoke_input();
            return;
        }
        while (!leases_.empty() && now - leases_.front().issued > kLeaseLifetimeMs) leases_.pop_front();
        if (!leases_.empty() && now - leases_.back().issued < kLeaseIntervalMs) return;
        const auto token = ++lease_counter_;
        leases_.push_back({token, now});
        peer_.send({{"type", "lease"}, {"epoch", epoch_}, {"lease", token}});
    }

    void collect_clipboard(ULONGLONG now) {
        if (!clipboard_request_) return;
        if (now > clipboard_request_->deadline || !fresh_presentation() || !selected_ || GetForegroundWindow() != active_) {
            clipboard_request_.reset();
            return;
        }
        try {
            auto text = desktop_.clipboard(selected_->process, clipboard_request_->sequence);
            if (text) {
                clipboard_request_.reset();
                peer_.send({{"type", "clipboard"}, {"text", std::move(*text)}});
            }
        } catch (const std::runtime_error& error) {
            clipboard_request_.reset();
            send_status("error", error.what());
        }
    }

    void stream(ULONGLONG now) {
        if (!selected_ || paused_) return;
        if (!matches(*selected_)) { pause("当前窗口已关闭。请选择另一个窗口。"); return; }
        const HWND foreground = GetForegroundWindow();
        if (!is_selected_window(foreground)) {
            if (!activation_deadline_) pause_for_window_change();
            else if (now > activation_deadline_) pause("Windows 未将目标窗口置于前台。请在电脑端激活窗口，再从手机恢复。");
            return;
        }
        activation_deadline_ = 0;
        if (foreground != active_) {
            stop_capture();
            if (!capture_) capture_ = std::make_unique<Capture>();
            capture_->start(foreground);
            active_ = foreground;
            frame_confirmation_.refresh_unless_recovering(now);
        }
        const auto current = geometry(active_);
        if (!current) {
            if (frame_confirmation_.expired(now) || target_sent_) pause("目标窗口当前没有可核验的可见画面。");
            return;
        }
        const int max_edge = peer_.video_max_edge();
        bool video_resized = false;
        if (max_edge != layout_max_edge_) {
            peer_.save_quality(bandwidth_saving_);
            video_resized = video_content_size(current->width(), current->height(), max_edge) !=
                            video_content_size(current->width(), current->height(), layout_max_edge_);
            layout_max_edge_ = max_edge;
            if (target_sent_ && video_resized) capture_->start(active_);
        }
        if (!layout_ || *current != *layout_ || video_resized) {
            invalidate_layout();
            layout_ = current;
            frame_confirmation_.refresh_unless_recovering(now);
        }
        if (frame_confirmation_.expired(now)) {
            const bool sending = last_frame_sent_ && now - last_frame_sent_ < 2000;
            const bool already_waiting = frame_confirmation_.awaiting_ack();
            const auto action = frame_confirmation_.timeout(now, sending);
            if (action == FrameTimeout::wait_for_ack) {
                peer_.waiting_for_ack();
                if (!already_waiting) output({{"type", "presentation"}, {"code", "awaiting-ack"}, {"stage", "waiting"}, {"ackState", last_ack_status_}});
            } else if (action == FrameTimeout::pause_capture) {
                output({{"type", "presentation"}, {"code", "no-recent-frame"}, {"stage", "paused"}});
                pause("重新采集后，电脑仍未取得近期可发送的新画面。请恢复或重新选择窗口。");
                return;
            } else {
                output({{"type", "presentation"}, {"code", "no-recent-frame"}, {"stage", "retry"}});
                invalidate_layout();
                layout_ = current;
                capture_->start(active_);
            }
        }
        if (now < next_frame_) return;
        if (relay_session_ && wait_for_receiver(sent_frames_.size(), now - last_frame_sent_, submitted_capture_, scroll_accepted_)) {
            next_frame_ = last_frame_sent_ + 250;
            return;
        }
        const bool interactive = last_remote_input_ && now - last_remote_input_ < 300;
        if (!interactive || bandwidth_saving_) refresh_after_scroll_ = false;
        next_frame_ = now + (bandwidth_saving_ ? 143 : interactive ? 1000 / peer_.video_fps(false) : 66);
        if (frame_number_ == std::numeric_limits<std::uint32_t>::max()) throw std::runtime_error("画面编号达到本次会话上限，请重新连接。");
        auto frame = capture_->next(*layout_, epoch_, frame_number_ + 1, max_edge);
        const auto captured_now = capture_clock();
        if (!frame || !recent_capture(frame->captured, captured_now)) {
            // An input can arrive just before Windows publishes the changed pixels.
            if (interactive && !bandwidth_saving_) next_frame_ = now + 8;
            // WGC can stop emitting frames when the window is static. A new session
            // on the same target asks Windows for a fresh snapshot of its current pixels.
            // Scrolling can end on a single changed frame. Supply a fresh trailing
            // capture to receivers waiting for the next video timestamp.
            const bool trailing = refresh_after_scroll_ && interactive && now - last_remote_input_ >= 65 &&
                last_frame_sent_ && now - last_frame_sent_ >= 65;
            if (last_frame_sent_ && !snapshot_requested_ && (trailing || now - last_frame_sent_ >= static_cast<ULONGLONG>(peer_.static_refresh_ms()))) {
                refresh_after_scroll_ = false;
                snapshot_requested_ = true;
                capture_->start(active_);
            }
            return;
        }
        snapshot_requested_ = false;
        last_frame_sent_ = now;
        if (!target_sent_) {
            peer_.send({{"type", "target"}, {"id", selected_->id}, {"epoch", epoch_}, {"mouseControls", true}, {"videoRecovery", true}, {"pacedScroll", relay_session_},
                        {"width", layout_->width()}, {"height", layout_->height()},
                        {"frameWidth", frame->layout.width}, {"frameHeight", frame->layout.height}, {"markerRows", frame->layout.marker_rows}});
            target_sent_ = true;
            announced_epoch_ = epoch_;
            frame_confirmation_.refresh_unless_recovering(now);
        }
        peer_.frame(frame->pixels);
        submitted_capture_ = frame->captured;
        while (!sent_frames_.empty() && !recent_capture(sent_frames_.front().captured, captured_now)) sent_frames_.pop_front();
        sent_frames_.push_back({++frame_number_, frame->captured});
        if (scroll_probe_ && frame->captured >= scroll_accepted_) {
            peer_.send({{"type", "scroll-frame"}, {"epoch", epoch_}, {"probe", scroll_probe_}, {"frame", frame_number_}});
            reported_scroll_probe_ = scroll_probe_;
            scroll_probe_ = 0;
        }
    }

    void tick(ULONGLONG now) {
        if (!peer_.open()) {
            if (std::exchange(current_peer_open_, false)) {
                paused_ = true;
                stop_capture();
            }
            return;
        }
        if (!std::exchange(current_peer_open_, true)) {
            peer_.save_quality(bandwidth_saving_);
            if (paused_) send_paused("媒体链路已重新确认，请恢复窗口控制。");
        }
        observe_local_activity();
        expire_input(now);
        if (launch_deadline_ && now >= next_launch_list_ && now < launch_deadline_) {
            send_windows();
            next_launch_list_ = now + 1000;
        }
        try {
            stream(now);
            update_foreground(now);
            const auto current = GetTickCount64();
            renew_lease(current);
            collect_clipboard(current);
        } catch (const winrt::hresult_error& error) {
            pause("Windows 窗口采集失败。" + winrt::to_string(error.message()));
        } catch (const InputReleaseError&) {
            throw;
        } catch (const std::runtime_error& error) {
            pause(error.what());
        }
    }
};

}  // namespace
}  // namespace vibescreen

int main() {
    using namespace vibescreen;
    try {
        const HANDLE pipe = GetStdHandle(STD_INPUT_HANDLE);
        if (!pipe || pipe == INVALID_HANDLE_VALUE) throw std::runtime_error("缺少媒体进程标准输入。");
        const auto offer = read_offer(pipe);
        if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) &&
            !AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
            throw std::runtime_error("不能启用按显示器 DPI 坐标映射。");
        }
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        struct Apartment { ~Apartment() { winrt::uninit_apartment(); } } apartment;
        PipeMonitor lifetime(pipe);
        Session session(offer);
        session.run(lifetime.event());
        lifetime.check_read();
        return 0;
    } catch (const PipeClosed&) {
        return 0;
    } catch (const TransportError& error) {
        output({{"type", "error"}, {"code", "transport"}, {"message", error.what()}});
    } catch (const Json::exception&) {
        output({{"type", "error"}, {"message", "主机发送的媒体进程消息格式无效。"}});
    } catch (const winrt::hresult_error& error) {
        output({{"type", "error"}, {"message", "Windows 媒体初始化失败。" + winrt::to_string(error.message())}});
    } catch (const std::exception& error) {
        output({{"type", "error"}, {"message", error.what()}});
    }
    return 1;
}
