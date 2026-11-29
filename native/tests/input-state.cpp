#include "../input_state.hpp"
#include "../mouse_press.hpp"

#include <array>
#include <cassert>

int main() {
    vibescreen::PressedInputs inputs;
    std::array<INPUT, 4> gesture{};
    gesture[0].type = INPUT_MOUSE;
    gesture[0].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    gesture[1].type = INPUT_KEYBOARD;
    gesture[1].ki.wVk = VK_CONTROL;
    gesture[2] = gesture[1];
    gesture[2].ki.wVk = 'C';
    gesture[3] = gesture[2];
    gesture[3].ki.dwFlags = KEYEVENTF_KEYUP;
    auto all = [](UINT count, INPUT*, int) { return count; };
    auto none = [](UINT, INPUT*, int) -> UINT { return 0; };

    assert(inputs.send(gesture, all) == 4);
    assert(inputs.held_button() == MOUSEEVENTF_LEFTUP);
    assert(!inputs.release(none));
    assert(inputs.held_button() == MOUSEEVENTF_LEFTUP);
    assert(!inputs.release([](UINT count, INPUT* remaining, int) -> UINT {
        assert(count == 2);
        assert(remaining[0].ki.wVk == VK_CONTROL);
        assert(remaining[0].ki.dwFlags == KEYEVENTF_KEYUP);
        assert(remaining[1].mi.dwFlags == MOUSEEVENTF_LEFTUP);
        return 1;
    }));
    assert(inputs.release([](UINT count, INPUT* remaining, int) {
        assert(count == 1 && remaining[0].mi.dwFlags == MOUSEEVENTF_LEFTUP);
        return count;
    }));
    assert(!inputs.held_button());
    assert(inputs.release(none));

    INPUT middle{};
    middle.type = INPUT_MOUSE;
    middle.mi.dwFlags = MOUSEEVENTF_MIDDLEDOWN;
    middle.mi.time = 120;
    assert(inputs.send(std::span{&middle, 1}, all) == 1);
    assert(!inputs.release([](UINT count, INPUT* remaining, int) -> UINT {
        assert(count == 1 && remaining[0].mi.dwFlags == MOUSEEVENTF_MIDDLEUP);
        assert(remaining[0].mi.time == 500);
        return 0;
    }, 500));
    assert(inputs.release([](UINT count, INPUT* remaining, int) {
        assert(count == 1 && remaining[0].mi.dwFlags == MOUSEEVENTF_MIDDLEUP);
        assert(remaining[0].mi.time == 0);
        return count;
    }));

    auto middle_up = middle;
    middle_up.mi.dwFlags = MOUSEEVENTF_MIDDLEUP;
    auto right = middle;
    right.mi.dwFlags = MOUSEEVENTF_RIGHTDOWN;
    auto right_up = right;
    right_up.mi.dwFlags = MOUSEEVENTF_RIGHTUP;
    std::array simultaneous{gesture[0], middle, middle_up, right, right_up};
    assert(inputs.send(simultaneous, all) == 5);
    assert(inputs.held_button() == MOUSEEVENTF_LEFTUP);
    assert(inputs.release([](UINT count, INPUT* remaining, int) {
        assert(count == 1 && remaining[0].mi.dwFlags == MOUSEEVENTF_LEFTUP);
        return count;
    }));

    vibescreen::MousePress press{1500};
    assert(press.claim(1));
    press.press(1, .25, .5, 1000, false);
    press.renew(2, 2400);
    assert(press.expired(2501));
    press.renew(1, 2501);
    assert(press.expired(2501));
    assert(press.release(std::nullopt) == 1);
    assert(!press.claim(1));
    assert(press.claim(2));
    press.press(2, .25, .5, 3000, false);
    press.renew(2, 4400);
    assert(!press.expired(4501));
    assert(press.release(std::nullopt) == 2);
    assert(!press.matches(2));

    assert(press.claim(3));
    press.press(3, .25, .5, 5000, false);
    assert(press.release_at(5510, 200, 500) == 5200);
    assert(press.release_at(5090, 200, 500) == 5090);
    assert(press.release_at(5510, 501, 500) == 5510);
    assert(press.release(5200) == 3);
    assert(press.repeat_at(.25, .5, 5600, 280, 500) == 5280);
    assert(press.repeat_at(.25, .5, 5600, 150, 500) == 5200);
    assert(!press.repeat_at(.5, .5, 5600, 280, 500));
    assert(!press.repeat_at(.25, .5, 5600, 280, 250));
    assert(!press.repeat_at(.25, .5, 6501, 280, 500));
    assert(press.claim(4));
    press.press(4, .25, .5, 5600, true);
    assert(press.release(5700) == 4);
    assert(!press.repeat_at(.25, .5, 5900, 280, 500));
    assert(press.claim(5));
    press.press(5, .25, .5, 6000, false);
    press.break_click();
    assert(press.release(6100) == 5);
    assert(!press.repeat_at(.25, .5, 6500, 280, 500));
}
