#include "../media.hpp"

#include <cstdio>

namespace {
unsigned clicks = 0;
unsigned keys = 0;

LRESULT CALLBACK test_window(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    if (message == WM_LBUTTONDOWN) ++clicks;
    if (message == WM_KEYDOWN && wparam == VK_RETURN) ++keys;
    return DefWindowProcW(window, message, wparam, lparam);
}

void pump() {
    const auto end = GetTickCount64() + 170;
    while (GetTickCount64() < end) {
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        MsgWaitForMultipleObjects(0, nullptr, FALSE, 15, QS_ALLINPUT);
    }
}
}

int main() {
    const auto module = GetModuleHandleW(nullptr);
    WNDCLASSW wc{};
    wc.hInstance = module;
    wc.lpfnWndProc = test_window;
    wc.lpszClassName = L"VibeScreen input regression";
    wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
    if (!RegisterClassW(&wc)) return 2;
    POINT previous{};
    GetCursorPos(&previous);
    const auto window = CreateWindowW(wc.lpszClassName, wc.lpszClassName, WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT, CW_USEDEFAULT, 420, 260, nullptr, nullptr, module, nullptr);
    if (!window) return 2;
    ShowWindow(window, SW_SHOWNORMAL);
    SetForegroundWindow(window);
    SetFocus(window);
    pump();
    if (GetForegroundWindow() != window || GetFocus() != window) {
        DestroyWindow(window);
        std::fprintf(stderr, "Test window did not receive foreground focus\n");
        return 2;
    }
    try {
        vibescreen::DesktopInput desktop;
        const auto geometry = vibescreen::geometry(window);
        if (!geometry) return 2;
        const auto before_mouse = desktop.local_revision();
        desktop.pointer("click", {{"x", 0.50}, {"y", 0.50}}, window, *geometry);
        pump();
        const auto after_mouse = desktop.local_revision();
        if (GetForegroundWindow() != window) return 2;
        desktop.key("Enter", window);
        pump();
        const auto after_key = desktop.local_revision();
        if (GetForegroundWindow() != window) return 2;
        INPUT external[2]{};
        external[0].type = external[1].type = INPUT_MOUSE;
        external[0].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
        external[1].mi.dwFlags = MOUSEEVENTF_LEFTUP;
        if (SendInput(2, external, sizeof(INPUT)) != 2) return 2;
        pump();
        const auto after_external = desktop.local_revision();
        DestroyWindow(window);
        SetCursorPos(previous.x, previous.y);
        std::printf("scratch window clicks=%u, Enter=%u; local revisions: app mouse=%llu, app keyboard=%llu, unmarked mouse=%llu\n",
            clicks, keys, after_mouse-before_mouse, after_key-after_mouse, after_external-after_key);
        if (clicks != 2 || keys != 1 || after_external == after_key) return 2;
        if (after_mouse != before_mouse || after_key != after_mouse) {
            std::fprintf(stderr, "FAIL: an app-generated event was counted as local takeover\n");
            return 1;
        }
        return 0;
    } catch (const std::exception&) {
        DestroyWindow(window);
        SetCursorPos(previous.x, previous.y);
        return 2;
    }
}
