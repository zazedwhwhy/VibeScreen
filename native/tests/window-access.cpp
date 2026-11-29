#include "../media.hpp"

#include <dwmapi.h>
#include <shellapi.h>

#include <algorithm>
#include <cstdio>
#include <filesystem>
#include <system_error>

namespace {

bool shell_execute_called = false;

HINSTANCE WINAPI reject_shell_execute(HWND, LPCWSTR, LPCWSTR, LPCWSTR, LPCWSTR, INT) {
    shell_execute_called = true;
    return nullptr;
}

}  // namespace

// The native tests target x64. Resolve the imported ShellExecuteW locally so a
// launch regression cannot start any real application.
extern "C" {
decltype(&ShellExecuteW) __imp_ShellExecuteW = reject_shell_execute;
}

namespace {

constexpr wchar_t kClass[] = L"VibeScreen Window Access Test";
constexpr wchar_t kTitle[] = L"VibeScreen 测试窗口";
const std::set<std::string> kLegacy{"codex", "chrome", "edge"};
const std::set<std::string> kOther{"other"};

void require_win32(bool condition, const char* operation) {
    if (!condition) throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
}

void require(bool condition, const char* description) {
    if (!condition) throw std::runtime_error(description);
}

class IsolatedDesktop {
public:
    IsolatedDesktop() : previous_(GetThreadDesktop(GetCurrentThreadId())) {
        require_win32(previous_ != nullptr, "GetThreadDesktop");
        const auto name = std::wstring(L"VibeScreenWindowTest-") + std::to_wstring(GetCurrentProcessId());
        desktop_ = CreateDesktopW(name.c_str(), nullptr, nullptr, 0,
            DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS, nullptr);
        require_win32(desktop_ != nullptr, "CreateDesktopW");
        if (!SetThreadDesktop(desktop_)) {
            const auto error = GetLastError();
            CloseDesktop(desktop_);
            SetLastError(error);
            require_win32(false, "SetThreadDesktop");
        }
    }

    ~IsolatedDesktop() {
        SetThreadDesktop(previous_);
        CloseDesktop(desktop_);
    }

private:
    HDESK previous_;
    HDESK desktop_ = nullptr;
};

class Fixture {
public:
    Fixture(const wchar_t* title, DWORD ex_style = 0, HWND owner = nullptr, DWORD style = WS_OVERLAPPEDWINDOW) {
        handle = CreateWindowExW(ex_style, kClass, title, style | WS_VISIBLE,
            10, 10, 240, 160, owner, nullptr, GetModuleHandleW(nullptr), nullptr);
        require_win32(handle != nullptr, "CreateWindowExW");
    }

    ~Fixture() { if (handle) DestroyWindow(handle); }

    HWND handle = nullptr;
};

void verify_launch_denied() {
    try {
        vibescreen::launch("other");
    } catch (const std::runtime_error& error) {
        require(!shell_execute_called, "launch(other) attempted to invoke the shell");
        require(std::string_view(error.what()) == "手机只能启动已授权的 Codex、Chrome 或 Edge。",
            "launch(other) did not report its policy rejection");
        return;
    }
    throw std::runtime_error("launch(other) did not throw");
}

void verify_window_access() {
    IsolatedDesktop desktop;
    require(vibescreen::windows(kOther).empty(), "An empty desktop should have no application windows");
    WNDCLASSW window_class{};
    window_class.lpfnWndProc = DefWindowProcW;
    window_class.hInstance = GetModuleHandleW(nullptr);
    window_class.lpszClassName = kClass;
    require_win32(RegisterClassW(&window_class) != 0, "RegisterClassW");
    Fixture ordinary(kTitle);
    Fixture owned(L"Owned fixture", 0, ordinary.handle);
    Fixture tool(L"Tool fixture", WS_EX_TOOLWINDOW);
    Fixture noactivate(L"No-activate fixture", WS_EX_NOACTIVATE);
    Fixture undecorated(L"Undecorated fixture", 0, nullptr, WS_POPUP);
    Fixture border_only(L"Border fixture", 0, nullptr, WS_POPUP | WS_BORDER);
    Fixture appwindow(L"App-window fixture", WS_EX_APPWINDOW, nullptr, WS_POPUP);

    DWORD cloaked = 0;
    const auto dwm_status = DwmGetWindowAttribute(ordinary.handle, DWMWA_CLOAKED, &cloaked, sizeof(cloaked));
    if (FAILED(dwm_status)) throw std::system_error(static_cast<int>(dwm_status), std::system_category(),
        "DwmGetWindowAttribute on the isolated desktop");
    if (cloaked) throw std::system_error(ERROR_NOT_SUPPORTED, std::system_category(),
        "DWM cloaked the fixture on the isolated desktop");
    TOKEN_ELEVATION elevation{};
    DWORD returned = 0;
    require_win32(GetTokenInformation(GetCurrentProcessToken(), TokenElevation, &elevation, sizeof(elevation), &returned) != 0,
        "GetTokenInformation");
    if (elevation.TokenIsElevated) throw std::system_error(ERROR_ACCESS_DENIED, std::system_category(),
        "Run the fixture under a standard Windows token");

    require(vibescreen::windows({}).empty(), "Empty permissions enumerated a window");
    require(vibescreen::windows(kLegacy).empty(), "Legacy permissions enumerated an ordinary window");
    require(!vibescreen::application_window(ordinary.handle, kLegacy), "Legacy permissions accepted a foreground ordinary window");
    require(!vibescreen::application_window(nullptr, kOther), "Invalid handle was accepted");

    const auto identity = vibescreen::application_window(ordinary.handle, kOther);
    require(identity.has_value(), "Other permission did not accept an ordinary window");
    require(identity->app == "other" && identity->title == "VibeScreen 测试窗口", "Application kind or UTF-8 title was incorrect");
    wchar_t image[MAX_PATH]{};
    const auto image_length = GetModuleFileNameW(nullptr, image, MAX_PATH);
    require_win32(image_length > 0 && image_length < MAX_PATH, "GetModuleFileNameW");
    const auto expected_executable = vibescreen::utf8(std::filesystem::path(image).filename().wstring());
    require(identity->executable == expected_executable, "Application executable basename was incorrect");
    require(!identity->id.empty() && vibescreen::matches(*identity), "Live window identity did not match");

    const auto choices = vibescreen::windows(kOther);
    const auto selected = std::ranges::find(choices, ordinary.handle, &vibescreen::Window::handle);
    require(choices.size() == 2 && selected != choices.end() && selected->id == identity->id,
        "Enumeration did not return exactly the two eligible fixtures with consistent identities");
    require(std::ranges::find(choices, appwindow.handle, &vibescreen::Window::handle) != choices.end(),
        "WS_EX_APPWINDOW fixture was excluded");
    require(!vibescreen::application_window(owned.handle, kOther), "Owned window was accepted");
    require(!vibescreen::application_window(tool.handle, kOther), "Tool window was accepted");
    require(!vibescreen::application_window(noactivate.handle, kOther), "No-activate window was accepted");
    require(!vibescreen::application_window(undecorated.handle, kOther), "Undecorated window was accepted");
    require(!vibescreen::application_window(border_only.handle, kOther), "Border-only popup was accepted");
    {
        Fixture child(L"Child fixture", 0, ordinary.handle, WS_CHILD | WS_CAPTION);
        require(GetAncestor(child.handle, GA_ROOT) == ordinary.handle, "Child fixture was not attached to its expected root");
        require(!vibescreen::application_window(child.handle, kOther), "Child window was accepted as an application root");
    }
    {
        Fixture odd_title(L"Preview \xd800 X");
        const auto entries = vibescreen::windows(kOther);
        const auto entry = std::ranges::find(entries, odd_title.handle, &vibescreen::Window::handle);
        require(entry != entries.end() && entry->title == "Preview \uFFFD X",
            "Malformed display text broke window enumeration");
    }

    require_win32(DestroyWindow(ordinary.handle) != 0, "DestroyWindow");
    ordinary.handle = nullptr;
    require(!vibescreen::matches(*identity), "Destroyed window still matched its old identity");
    require(!vibescreen::application_window(identity->handle, kOther), "Destroyed window was accepted");
    require(vibescreen::windows(kOther).size() == 1, "Destroyed window remained in the list");
}

}  // namespace

int main() {
    try {
        verify_launch_denied();
        std::puts("Launch policy passed. No shell invocation.");
        verify_window_access();
        std::puts("Window access passed on an isolated, inactive Windows desktop.");
        return 0;
    } catch (const std::system_error& error) {
        std::fprintf(stderr, "Test environment error: %s\n", error.what());
        return 2;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "Window access failed: %s\n", error.what());
        return 1;
    }
}
