#include "media.hpp"

#include <appmodel.h>
#include <bcrypt.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <winrt/base.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <stdexcept>

namespace vibescreen {
namespace {

// The Windows mouse input path can truncate dwExtraInfo to 32 bits.
constexpr ULONG_PTR kInputStamp = 0x5363726EUL;
constexpr wchar_t kCodexFamily[] = L"OpenAI.Codex_2p2nqsd0c76g0";
constexpr wchar_t kWindowMarker[] = L"VibeScreen.WindowIdentity.1.{E3DE5221-1A52-4C64-A468-21F2B922D935}";
std::uint64_t local_revision = 0;
ULONGLONG last_local_input = 0;

void note_local_input() {
    ++local_revision;
    last_local_input = GetTickCount64();
}

LRESULT CALLBACK keyboard_hook(int code, WPARAM message, LPARAM data) {
    if (code == HC_ACTION && (message == WM_KEYDOWN || message == WM_SYSKEYDOWN)) {
        const auto& event = *reinterpret_cast<const KBDLLHOOKSTRUCT*>(data);
        if (!(event.flags & LLKHF_INJECTED) || event.dwExtraInfo != kInputStamp) note_local_input();
    }
    return CallNextHookEx(nullptr, code, message, data);
}

LRESULT CALLBACK mouse_hook(int code, WPARAM message, LPARAM data) {
    if (code == HC_ACTION && message != WM_MOUSEMOVE) {
        const auto& event = *reinterpret_cast<const MSLLHOOKSTRUCT*>(data);
        if (!(event.flags & LLMHF_INJECTED) || event.dwExtraInfo != kInputStamp) note_local_input();
    }
    return CallNextHookEx(nullptr, code, message, data);
}

bool ordinary_window(HWND handle) {
    DWORD cloaked = 0;
    return IsWindowVisible(handle) &&
        SUCCEEDED(DwmGetWindowAttribute(handle, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && !cloaked;
}

bool root_window(HWND handle) {
    return ordinary_window(handle) && GetAncestor(handle, GA_ROOT) == handle && !GetWindow(handle, GW_OWNER) &&
        !(GetWindowLongPtrW(handle, GWL_EXSTYLE) & WS_EX_TOOLWINDOW);
}

bool has_focus(HWND window) {
    DWORD thread = GetWindowThreadProcessId(window, nullptr);
    GUITHREADINFO info{sizeof(info)};
    return GetForegroundWindow() == window && GetGUIThreadInfo(thread, &info) &&
        info.hwndActive == window && info.hwndFocus && GetAncestor(info.hwndFocus, GA_ROOT) == window;
}

bool focused_identity(HWND window) {
    return IsWindow(window) && ordinary_window(window) && !IsIconic(window) && has_focus(window);
}

void require_focus(HWND window) {
    if (!focused_identity(window)) throw std::runtime_error("目标窗口没有可用的键盘焦点。");
}

INPUT pointer_event(DWORD flags, LONG dx = 0, LONG dy = 0, DWORD data = 0) {
    INPUT result{};
    result.type = INPUT_MOUSE;
    result.mi = {dx, dy, data, flags, 0, kInputStamp};
    return result;
}

INPUT key_event(WORD key, bool up, WORD utf16_unit = 0) {
    INPUT result{};
    result.type = INPUT_KEYBOARD;
    DWORD flags = up ? KEYEVENTF_KEYUP : 0;
    if (utf16_unit) flags |= KEYEVENTF_UNICODE;
    if (key == VK_LEFT) flags |= KEYEVENTF_EXTENDEDKEY;
    result.ki = {key, utf16_unit, flags, 0, kInputStamp};
    return result;
}

struct ScopedClipboard {
    explicit ScopedClipboard(HWND owner) : open(OpenClipboard(owner) != 0) {}
    ~ScopedClipboard() { if (open) CloseClipboard(); }
    const bool open;
};

std::vector<std::wstring> browser_executables(const std::string& app) {
    if (app != "chrome" && app != "edge") throw std::runtime_error("手机只能启动已授权的 Codex、Chrome 或 Edge。");
    const wchar_t* executable = app == "chrome" ? L"chrome.exe" : L"msedge.exe";
    const auto subkey = std::wstring(L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\") + executable;
    std::vector<std::wstring> result;
    for (HKEY root : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) {
        std::array<wchar_t, 32768> path{};
        auto bytes = static_cast<DWORD>(path.size() * sizeof(wchar_t));
        if (RegGetValueW(root, subkey.c_str(), nullptr, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, nullptr, path.data(), &bytes) == ERROR_SUCCESS) {
            const std::filesystem::path candidate(path.data());
            if (candidate.is_absolute() && _wcsicmp(candidate.filename().c_str(), executable) == 0 &&
                GetFileAttributesW(candidate.c_str()) != INVALID_FILE_ATTRIBUTES) result.push_back(candidate.wstring());
        }
    }
    return result;
}

double number(const Json& command, const char* key, double minimum, double maximum) {
    const auto value = command.at(key).get<double>();
    if (!std::isfinite(value) || value < minimum || value > maximum) {
        throw std::runtime_error("输入坐标或滚动量超出范围。");
    }
    return value;
}

std::string encode_utf8(std::wstring_view text, DWORD flags) {
    if (text.empty()) return {};
    const auto length = static_cast<int>(text.size());
    const auto size = WideCharToMultiByte(CP_UTF8, flags, text.data(), length, nullptr, 0, nullptr, nullptr);
    if (!size) throw std::runtime_error("Windows 文本包含无效的 UTF-16。");
    std::string result(size, '\0');
    if (!WideCharToMultiByte(CP_UTF8, flags, text.data(), length, result.data(), size, nullptr, nullptr)) {
        throw std::runtime_error("不能将 Windows 文本转换为 UTF-8。");
    }
    return result;
}

}  // namespace

std::string utf8(std::wstring_view text) {
    return encode_utf8(text, WC_ERR_INVALID_CHARS);
}

std::wstring utf16(std::string_view text) {
    if (text.empty()) return {};
    if (text.find('\0') != std::string::npos) throw std::runtime_error("文本包含空字符。");
    const auto length = static_cast<int>(text.size());
    const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, nullptr, 0);
    if (!size) throw std::runtime_error("手机文本包含无效的 UTF-8。");
    std::wstring result(size, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, result.data(), size)) {
        throw std::runtime_error("不能将手机文本转换为 UTF-16。");
    }
    return result;
}

namespace {

bool user_app_window(HWND handle, HANDLE process, const std::wstring& executable) {
    const auto ex_style = GetWindowLongPtrW(handle, GWL_EXSTYLE);
    const auto style = GetWindowLongPtrW(handle, GWL_STYLE);
    if (handle == GetDesktopWindow() || handle == GetShellWindow() || (ex_style & WS_EX_NOACTIVATE) ||
        ((style & WS_CAPTION) != WS_CAPTION && !(style & WS_THICKFRAME) && !(ex_style & WS_EX_APPWINDOW))) return false;
    if (_wcsicmp(executable.c_str(), L"explorer.exe") == 0) {
        wchar_t name[64]{};
        if (!GetClassNameW(handle, name, 64) || (wcscmp(name, L"CabinetWClass") && wcscmp(name, L"ExploreWClass"))) return false;
    }

    HANDLE token = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return false;
    TOKEN_STATISTICS owner{}, host{};
    TOKEN_ELEVATION elevation{};
    DWORD bytes = 0;
    const bool allowed = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &bytes) && !elevation.TokenIsElevated &&
        GetTokenInformation(token, TokenStatistics, &owner, sizeof(owner), &bytes) &&
        GetTokenInformation(GetCurrentProcessToken(), TokenStatistics, &host, sizeof(host), &bytes) &&
        owner.AuthenticationId.HighPart == host.AuthenticationId.HighPart && owner.AuthenticationId.LowPart == host.AuthenticationId.LowPart;
    CloseHandle(token);
    return allowed;
}

std::optional<Window> identify(HWND handle, const std::set<std::string>& allowed) {
    DWORD pid = 0;
    if (!GetWindowThreadProcessId(handle, &pid)) return {};
    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return {};
    winrt::handle process_owner{process};
    std::array<wchar_t, 32768> image{};
    auto image_length = static_cast<DWORD>(image.size());
    FILETIME created{}, exited{}, kernel{}, user{};
    std::array<wchar_t, PACKAGE_FAMILY_NAME_MAX_LENGTH + 1> family{};
    auto family_length = static_cast<UINT32>(family.size());
    const auto package_status = GetPackageFamilyName(process, &family_length, family.data());
    if (package_status != ERROR_SUCCESS && package_status != APPMODEL_ERROR_NO_PACKAGE) return {};
    const bool inspected = QueryFullProcessImageNameW(process, 0, image.data(), &image_length) &&
        GetProcessTimes(process, &created, &exited, &kernel, &user);
    if (!inspected) return {};

    const auto executable = std::filesystem::path(image.data()).filename().wstring();
    std::string app;
    if (package_status == ERROR_SUCCESS && _wcsicmp(family.data(), kCodexFamily) == 0) app = "codex";
    else if (_wcsicmp(executable.c_str(), L"chrome.exe") == 0) app = "chrome";
    else if (_wcsicmp(executable.c_str(), L"msedge.exe") == 0) app = "edge";
    else if (allowed.contains("other") && user_app_window(handle, process, executable)) app = "other";
    else return {};
    if (!allowed.contains(app)) return {};
    if (app == "chrome" || app == "edge") {
        const auto registered = browser_executables(app);
        if (std::ranges::none_of(registered, [&](const std::wstring& path) { return _wcsicmp(image.data(), path.c_str()) == 0; })) return {};
    }

    std::array<wchar_t, 1024> title{};
    int length = GetWindowTextW(handle, title.data(), static_cast<int>(title.size()));
    if (length && title[length - 1] >= 0xd800 && title[length - 1] <= 0xdbff) --length;
    if (!length) return {};
    auto marker = reinterpret_cast<std::uintptr_t>(GetPropW(handle, kWindowMarker));
    if (!marker) {
        if (BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(&marker), sizeof(marker), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0 || !marker) {
            throw std::runtime_error("Windows 无法生成窗口身份标记。");
        }
        if (!SetPropW(handle, kWindowMarker, reinterpret_cast<HANDLE>(marker)) ||
            reinterpret_cast<std::uintptr_t>(GetPropW(handle, kWindowMarker)) != marker) return {};
    }
    DWORD current_process = 0;
    if (!marker || !GetWindowThreadProcessId(handle, &current_process) || current_process != pid) return {};
    const auto identifier = std::to_string(reinterpret_cast<std::uintptr_t>(handle)) + "-" + std::to_string(pid) + "-" +
        std::to_string((std::uint64_t{created.dwHighDateTime} << 32) | created.dwLowDateTime) + "-" + std::to_string(marker);
    // Window captions and executable labels are display text; neither is the selection ID.
    return Window{handle, pid, marker, identifier, encode_utf8(std::wstring_view(title.data(), length), 0), std::move(app), encode_utf8(executable, 0)};
}

}  // namespace

std::optional<Window> application_window(HWND handle, const std::set<std::string>& allowed) {
    if (!handle || !root_window(handle)) return {};
    return identify(handle, allowed);
}

std::vector<Window> windows(const std::set<std::string>& allowed) {
    if (allowed.empty()) return {};
    struct Context { const std::set<std::string>& allowed; std::vector<Window> choices; std::exception_ptr error; bool visited = false; };
    Context context{allowed, {}, {}};
    SetLastError(ERROR_SUCCESS);
    const BOOL complete = EnumWindows([](HWND handle, LPARAM data) -> BOOL {
        auto& context = *reinterpret_cast<Context*>(data);
        context.visited = true;
        try {
            if (auto info = application_window(handle, context.allowed)) context.choices.push_back(std::move(*info));
            return TRUE;
        } catch (...) {
            context.error = std::current_exception();
            return FALSE;
        }
    }, reinterpret_cast<LPARAM>(&context));
    if (context.error) std::rethrow_exception(context.error);
    if (!complete && (context.visited || GetLastError() != ERROR_SUCCESS)) throw std::runtime_error("Windows 未能列出可控制的窗口。");
    return std::move(context.choices);
}

bool matches(const Window& window) {
    DWORD process = 0;
    return GetWindowThreadProcessId(window.handle, &process) && process == window.process && ordinary_window(window.handle) &&
        reinterpret_cast<std::uintptr_t>(GetPropW(window.handle, kWindowMarker)) == window.marker;
}

std::optional<Geometry> geometry(HWND handle) {
    if (!ordinary_window(handle) || IsIconic(handle)) return {};
    Geometry result{};
    if (FAILED(DwmGetWindowAttribute(handle, DWMWA_EXTENDED_FRAME_BOUNDS, &result.bounds, sizeof(result.bounds)))) return {};
    result.dpi = GetDpiForWindow(handle);
    result.monitor = MonitorFromWindow(handle, MONITOR_DEFAULTTONULL);
    if (!result.dpi || !result.monitor || result.width() <= 0 || result.height() <= 0) return {};
    return result;
}

bool Geometry::operator==(const Geometry& other) const {
    return EqualRect(&bounds, &other.bounds) && dpi == other.dpi && monitor == other.monitor;
}

bool is_owned_dialog(HWND foreground, const Window& root) {
    if (!foreground || !ordinary_window(foreground) || foreground == root.handle) return false;
    DWORD pid = 0;
    GetWindowThreadProcessId(foreground, &pid);
    return pid == root.process && GetAncestor(foreground, GA_ROOTOWNER) == root.handle;
}

void launch(const std::string& app) {
    if (app == "codex") {
        UINT32 count = 0, bytes = 0;
        const auto result = GetPackagesByPackageFamily(kCodexFamily, &count, nullptr, &bytes, nullptr);
        if (result == ERROR_SUCCESS && !count) throw std::runtime_error("电脑未安装 OpenAI Codex 桌面应用。");
        if ((result != ERROR_SUCCESS && result != ERROR_INSUFFICIENT_BUFFER) || !count) {
            throw std::runtime_error("无法查询 OpenAI Codex 桌面应用的安装状态（Windows 错误 " + std::to_string(result) + "）。");
        }
        const auto action = ShellExecuteW(nullptr, L"open", L"shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App", nullptr, nullptr, SW_SHOWNORMAL);
        if (reinterpret_cast<INT_PTR>(action) <= 32) throw std::runtime_error("Windows 未能打开 Codex 桌面应用。");
        return;
    }
    const auto paths = browser_executables(app);
    if (paths.empty()) throw std::runtime_error("电脑未登记此浏览器的启动路径。请先在电脑端打开浏览器。");
    const auto action = ShellExecuteW(nullptr, L"open", paths.front().c_str(), L"--new-window", nullptr, SW_SHOWNORMAL);
    if (reinterpret_cast<INT_PTR>(action) <= 32) throw std::runtime_error("Windows 未能打开浏览器窗口。");
}

void restore(const Window& target, bool restore_minimized) {
    HWND window = target.handle;
    const HWND popup = GetLastActivePopup(window);
    if (is_owned_dialog(popup, target) && IsWindowEnabled(popup)) window = popup;
    if (IsIconic(window)) {
        if (!restore_minimized) return;
        ShowWindowAsync(window, SW_RESTORE);
    }
    SetForegroundWindow(window);
}

DesktopInput::DesktopInput() {
    clipboard_window_ = CreateWindowExW(0, L"STATIC", L"VibeScreen Clipboard", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, nullptr, nullptr);
    auto module = GetModuleHandleW(nullptr);
    keyboard_hook_ = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard_hook, module, 0);
    mouse_hook_ = SetWindowsHookExW(WH_MOUSE_LL, mouse_hook, module, 0);
    if (!keyboard_hook_ || !mouse_hook_ || !clipboard_window_) {
        if (keyboard_hook_) UnhookWindowsHookEx(keyboard_hook_);
        if (mouse_hook_) UnhookWindowsHookEx(mouse_hook_);
        if (clipboard_window_) DestroyWindow(clipboard_window_);
        throw std::runtime_error("无法启用 Windows 本地接管或剪贴板接口。");
    }
}

DesktopInput::~DesktopInput() {
    input_.release(SendInput);
    UnhookWindowsHookEx(keyboard_hook_);
    UnhookWindowsHookEx(mouse_hook_);
    DestroyWindow(clipboard_window_);
}

std::uint64_t DesktopInput::local_revision() { return vibescreen::local_revision; }
ULONGLONG DesktopInput::last_local_input() { return vibescreen::last_local_input; }

void DesktopInput::release(DWORD timestamp) {
    if (!input_.release(SendInput, timestamp)) {
        throw InputReleaseError("Windows 未能释放远程按下的键或鼠标按钮。远控会话已结束，请在电脑端检查输入状态。");
    }
}

bool DesktopInput::pointer(const std::string& action, const Json& command, HWND window, const Geometry& layout, DWORD timestamp, bool paced_scroll) {
    const auto button = command.value("button", std::string{"left"});
    if (button != "left" && button != "right") throw std::runtime_error("远程鼠标按钮无效。");
    const auto held_button = input_.held_button();
    if (!held_button && (GetAsyncKeyState(VK_LBUTTON) < 0 || GetAsyncKeyState(VK_RBUTTON) < 0 || GetAsyncKeyState(VK_MBUTTON) < 0)) {
        throw std::runtime_error("电脑端有鼠标键处于按下状态。");
    }
    const auto x = number(command, "x", 0, 1);
    const auto y = number(command, "y", 0, 1);
    const POINT point{layout.bounds.left + std::lround(x * (layout.width() - 1)),
                      layout.bounds.top + std::lround(y * (layout.height() - 1))};
    const HWND hit = WindowFromPoint(point);
    if (GetForegroundWindow() != window || !hit || GetAncestor(hit, GA_ROOT) != window) {
        release();
        throw std::runtime_error("画面上的指针位置没有命中当前前台目标窗口。");
    }
    const int screen_width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    const int screen_height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    const int screen_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
    const int screen_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
    if (screen_width <= 0 || screen_height <= 0 || point.x < screen_x || point.y < screen_y ||
        point.x >= screen_x + screen_width || point.y >= screen_y + screen_height) {
        throw std::runtime_error("远端指针落点在 Windows 虚拟桌面之外。");
    }
    const auto absolute_x = static_cast<LONG>((2LL * (point.x - screen_x) + 1) * 65536 / (2LL * screen_width));
    const auto absolute_y = static_cast<LONG>((2LL * (point.y - screen_y) + 1) * 65536 / (2LL * screen_height));
    const bool right = action == "right" || button == "right";
    const bool middle = action == "middle";
    const DWORD down = middle ? MOUSEEVENTF_MIDDLEDOWN : right ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
    const DWORD up = middle ? MOUSEEVENTF_MIDDLEUP : right ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
    if (action == "up" && held_button != up) return false;
    const bool during_left_hold = held_button == MOUSEEVENTF_LEFTUP && command.contains("holdId") &&
                                  (action == "scroll" || action == "middle" || action == "right");
    if (held_button && action != "move" && action != "up" && !during_left_hold) {
        release();
        throw std::runtime_error("已有远端拖动，请重新开始此次操作。");
    }
    std::vector<INPUT> events{pointer_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, absolute_x, absolute_y)};
    if (action == "scroll") {
        const long limit = paced_scroll ? WHEEL_DELTA : 1200;
        const auto dx = std::clamp(std::lround(number(command, "dx", -1200, 1200)), -limit, limit);
        const auto dy = std::clamp(std::lround(number(command, "dy", -1200, 1200)), -limit, limit);
        if (dx) events.push_back(pointer_event(MOUSEEVENTF_HWHEEL, 0, 0, static_cast<DWORD>(dx)));
        if (dy) events.push_back(pointer_event(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(-dy)));
    }
    const bool click = action == "click" || action == "double" || action == "right" || middle;
    if (action == "down" || click) events.push_back(pointer_event(down));
    if (action == "up" || click) events.push_back(pointer_event(up));
    if (action == "double") {
        events.push_back(pointer_event(down));
        events.push_back(pointer_event(up));
    }
    if (timestamp) for (auto& event : events) event.mi.time = timestamp;
    if (input_.send(events, SendInput) != events.size()) {
        release();
        throw std::runtime_error("Windows 拒绝了指针输入。请检查目标窗口权限。");
    }
    return true;
}

void DesktopInput::send_key_events(std::vector<INPUT> events) {
    if (input_.send(events, SendInput) == events.size()) return;
    release();
    throw std::runtime_error("Windows 拒绝了键盘输入。请在电脑端检查窗口权限和焦点。");
}

void DesktopInput::shortcut(WORD modifier, WORD key, HWND window) {
    require_focus(window);
    if (GetAsyncKeyState(VK_SHIFT) < 0 || GetAsyncKeyState(VK_CONTROL) < 0 ||
        GetAsyncKeyState(VK_MENU) < 0 || GetAsyncKeyState(VK_LWIN) < 0 || GetAsyncKeyState(VK_RWIN) < 0) {
        throw std::runtime_error("电脑端有修饰键处于按下状态。");
    }
    if (modifier) send_key_events({key_event(modifier, false), key_event(key, false), key_event(key, true), key_event(modifier, true)});
    else send_key_events({key_event(key, false), key_event(key, true)});
}

void DesktopInput::key(const std::string& key, HWND window) {
    if (key == "Enter") shortcut(0, VK_RETURN, window);
    else if (key == "Backspace") shortcut(0, VK_BACK, window);
    else if (key == "Escape") shortcut(0, VK_ESCAPE, window);
    else if (key == "Alt+ArrowLeft") shortcut(VK_MENU, VK_LEFT, window);
    else if (key == "Control+r") shortcut(VK_CONTROL, 'R', window);
    else if (key == "Control+c") shortcut(VK_CONTROL, 'C', window);
    else throw std::runtime_error("该快捷键不在远程输入范围内。");
}

void DesktopInput::text(const std::string& text, HWND window) {
    require_focus(window);
    if (text.empty() || text.size() > kInputTextLimit) throw std::runtime_error("短文字须为 1 到 16384 字节的 UTF-8。");
    const auto wide = utf16(text);
    std::vector<INPUT> inputs;
    inputs.reserve(wide.size() * 2);
    for (const auto unit : wide) {
        if (unit < 32 || unit == 127) throw std::runtime_error("键盘文字不能包含换行或控制字符。可使用纯文本粘贴。");
        inputs.push_back(key_event(0, false, unit));
        inputs.push_back(key_event(0, true, unit));
    }
    send_key_events(std::move(inputs));
}

void DesktopInput::paste(const std::string& text, HWND window) {
    require_focus(window);
    if (text.empty() || text.size() > kClipboardLimit) throw std::runtime_error("粘贴文本须为 1 到 61440 字节的 UTF-8。");
    const auto wide = utf16(text);
    {
        ScopedClipboard clipboard(clipboard_window_);
        if (!clipboard.open) throw std::runtime_error("Windows 剪贴板正被占用，请重试粘贴。");
        const auto bytes = (wide.size() + 1) * sizeof(wchar_t);
        HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if (!memory) throw std::runtime_error("无法为 Windows 剪贴板分配内存。");
        auto* destination = GlobalLock(memory);
        if (destination) {
            std::memcpy(destination, wide.c_str(), bytes);
            GlobalUnlock(memory);
        }
        if (!destination || !EmptyClipboard() || !SetClipboardData(CF_UNICODETEXT, memory)) {
            GlobalFree(memory);
            throw std::runtime_error("写入 Windows 纯文本剪贴板失败。");
        }
    }
    shortcut(VK_CONTROL, 'V', window);
}

std::optional<std::string> DesktopInput::clipboard(DWORD process, DWORD previous_sequence) {
    if (!previous_sequence || GetClipboardSequenceNumber() == previous_sequence) return {};
    ScopedClipboard clipboard(clipboard_window_);
    if (!clipboard.open) return {};
    DWORD owner_process = 0;
    GetWindowThreadProcessId(GetClipboardOwner(), &owner_process);
    if (owner_process != process || !IsClipboardFormatAvailable(CF_UNICODETEXT)) return {};
    const auto memory = GetClipboardData(CF_UNICODETEXT);
    if (!memory) return {};
    const auto capacity = GlobalSize(memory) / sizeof(wchar_t);
    if (!capacity) return {};
    const auto* data = static_cast<const wchar_t*>(GlobalLock(memory));
    if (!data) return {};
    std::wstring text;
    const auto length = wcsnlen_s(data, std::min<std::size_t>(capacity, kClipboardLimit + 1));
    if (length <= kClipboardLimit && length < capacity) text.assign(data, length);
    GlobalUnlock(memory);
    if (length > kClipboardLimit || length == capacity) throw std::runtime_error("电脑剪贴板文本超出远端传输限制。");
    auto bytes = utf8(text);
    if (bytes.size() > kClipboardLimit) throw std::runtime_error("电脑剪贴板文本超出远端传输限制。");
    return bytes;
}

}  // namespace vibescreen
