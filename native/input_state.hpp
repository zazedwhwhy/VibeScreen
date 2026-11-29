#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <span>
#include <vector>

namespace vibescreen {

class PressedInputs {
public:
    UINT send(std::span<INPUT> events, const auto& write) {
        releases_.reserve(releases_.size() + events.size());
        const auto sent = write(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT));
        for (const auto& event : events.first(sent)) record(event);
        return sent;
    }

    bool release(const auto& write, DWORD pointer_time = 0) {
        if (releases_.empty()) return true;
        if (pointer_time) {
            for (auto& event : releases_) if (event.type == INPUT_MOUSE) event.mi.time = pointer_time;
        }
        const auto sent = write(static_cast<UINT>(releases_.size()), releases_.data(), sizeof(INPUT));
        releases_.erase(releases_.begin(), releases_.begin() + sent);
        if (pointer_time) {
            for (auto& event : releases_) if (event.type == INPUT_MOUSE) event.mi.time = 0;
        }
        return releases_.empty();
    }

    DWORD held_button() const {
        for (const auto& event : releases_) if (event.type == INPUT_MOUSE) return event.mi.dwFlags;
        return 0;
    }

private:
    std::vector<INPUT> releases_;

    void record(const INPUT& event) {
        INPUT up = event;
        bool pressed;
        if (event.type == INPUT_KEYBOARD) {
            pressed = !(event.ki.dwFlags & KEYEVENTF_KEYUP);
            up.ki.dwFlags |= KEYEVENTF_KEYUP;
        } else if (event.type == INPUT_MOUSE) {
            switch (event.mi.dwFlags) {
            case MOUSEEVENTF_LEFTDOWN: up.mi.dwFlags = MOUSEEVENTF_LEFTUP; break;
            case MOUSEEVENTF_RIGHTDOWN: up.mi.dwFlags = MOUSEEVENTF_RIGHTUP; break;
            case MOUSEEVENTF_MIDDLEDOWN: up.mi.dwFlags = MOUSEEVENTF_MIDDLEUP; break;
            case MOUSEEVENTF_LEFTUP:
            case MOUSEEVENTF_RIGHTUP:
            case MOUSEEVENTF_MIDDLEUP: break;
            default: return;
            }
            pressed = up.mi.dwFlags != event.mi.dwFlags;
            up.mi.time = 0;
        } else return;

        const auto pending = std::ranges::find_if(releases_, [&](const INPUT& candidate) {
            if (candidate.type != up.type) return false;
            if (up.type == INPUT_MOUSE) return candidate.mi.dwFlags == up.mi.dwFlags;
            return candidate.ki.wVk == up.ki.wVk && candidate.ki.wScan == up.ki.wScan && candidate.ki.dwFlags == up.ki.dwFlags;
        });
        if (pressed && pending == releases_.end()) releases_.insert(releases_.begin(), up);
        if (!pressed && pending != releases_.end()) releases_.erase(pending);
    }
};

}  // namespace vibescreen
