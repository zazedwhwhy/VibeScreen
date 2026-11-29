#pragma once

#include "input_state.hpp"
#include "frame_time.hpp"

#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>
#include <libwebrtc.h>
#include <rtc_peerconnection.h>

namespace vibescreen {

using Json = nlohmann::json;
using VideoFrame = libwebrtc::scoped_refptr<libwebrtc::RTCVideoFrame>;

inline constexpr unsigned kClipboardLimit = 60 * 1024;
inline constexpr unsigned kInputTextLimit = 16 * 1024;
inline constexpr unsigned kDataMessageLimit = 64 * 1024 - 1;

struct TransportError : std::runtime_error { using std::runtime_error::runtime_error; };
struct InputReleaseError : std::runtime_error { using std::runtime_error::runtime_error; };

std::string utf8(std::wstring_view text);
std::wstring utf16(std::string_view text);

struct Window {
    HWND handle;
    DWORD process;
    std::uintptr_t marker;
    std::string id;
    std::string title;
    std::string app;
    std::string executable;
};

struct Geometry {
    RECT bounds;
    UINT dpi;
    HMONITOR monitor;
    bool operator==(const Geometry&) const;
    int width() const { return bounds.right - bounds.left; }
    int height() const { return bounds.bottom - bounds.top; }
};

std::vector<Window> windows(const std::set<std::string>& allowed);
std::optional<Window> application_window(HWND handle, const std::set<std::string>& allowed);
std::optional<Geometry> geometry(HWND handle);
bool matches(const Window& window);
bool is_owned_dialog(HWND foreground, const Window& root);
void launch(const std::string& app);
void restore(const Window& window, bool restore_minimized);

class DesktopInput {
public:
    DesktopInput();
    ~DesktopInput();
    DesktopInput(const DesktopInput&) = delete;
    DesktopInput& operator=(const DesktopInput&) = delete;

    static std::uint64_t local_revision();
    static ULONGLONG last_local_input();

    void release(DWORD timestamp = 0);
    DWORD held_button() const { return input_.held_button(); }
    bool pointer(const std::string& action, const Json& command, HWND window, const Geometry& layout, DWORD timestamp = 0, bool paced_scroll = false);
    void key(const std::string& key, HWND window);
    void text(const std::string& text, HWND window);
    void paste(const std::string& text, HWND window);
    std::optional<std::string> clipboard(DWORD process, DWORD previous_sequence);

private:
    HWND clipboard_window_ = nullptr;
    HHOOK keyboard_hook_ = nullptr;
    HHOOK mouse_hook_ = nullptr;
    PressedInputs input_;
    void send_key_events(std::vector<INPUT> events);
    void shortcut(WORD modifier, WORD key, HWND window);
};

struct FrameLayout {
    int width;
    int height;
    int marker_rows;
};

struct CapturedFrame {
    VideoFrame pixels;
    FrameLayout layout;
    CaptureTime captured;
};

class Capture {
public:
    Capture();
    ~Capture();
    void start(HWND hwnd);
    void stop();
    std::optional<CapturedFrame> next(const Geometry& geometry, std::uint32_t epoch, std::uint32_t frame_number, int max_edge);
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class Peer {
public:
    using Deliver = std::function<void(Json)>;

    Peer(Deliver output, Deliver command);
    ~Peer();
    void start(const Json& offer);
    void process_events();
    HANDLE event() const;
    bool open() const;
    void send(const Json& message);
    void frame(const VideoFrame& frame);
    int video_max_edge() const;
    int static_refresh_ms() const;
    int video_fps(bool saving) const;
    void waiting_for_ack();
    void save_quality(bool enabled);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace vibescreen
