#include "../frame_time.hpp"

#include <cassert>
#include <cstdio>

using namespace std::chrono_literals;

int main() {
    using vibescreen::wait_for_receiver;
    assert(!wait_for_receiver(2, 20, 1s, 0s));
    assert(wait_for_receiver(3, 249, 1s, 0s));
    assert(!wait_for_receiver(10, 250, 1s, 0s));
    assert(!wait_for_receiver(10, 20, 1s, 1001ms));
    using vibescreen::FrameTimeout;
    vibescreen::FrameConfirmation relay;
    relay.confirmed(1000);
    const auto first = relay.timeout(5001, true);
    const auto second = relay.timeout(9002, true);
    if (second == FrameTimeout::pause_capture) {
        std::fputs("FAIL: continuing video with delayed acknowledgements requires manual resume\n", stderr);
        return 1;
    }
    assert(first == FrameTimeout::wait_for_ack && second == FrameTimeout::wait_for_ack);
    relay.confirmed(9100);
    assert(!relay.recovering() && !relay.expired(13100));

    vibescreen::FrameConfirmation frames;
    frames.refresh_unless_recovering(1000);
    assert(!frames.expired(5000));
    assert(frames.expired(5001));
    assert(frames.timeout(5001, false) == FrameTimeout::restart_capture);
    frames.refresh_unless_recovering(7500); // Announcing the replacement target must not extend its retry.
    assert(!frames.expired(9001));
    assert(frames.expired(9002));
    assert(frames.timeout(9002, false) == FrameTimeout::pause_capture);
    frames.confirmed(10000);
    assert(!frames.recovering());
    assert(frames.timeout(14001, false) == FrameTimeout::restart_capture);
    assert(relay.timeout(13101, true) == FrameTimeout::wait_for_ack);
    assert(relay.timeout(17102, false) == FrameTimeout::restart_capture);
    assert(relay.timeout(21103, true) == FrameTimeout::wait_for_ack);
    assert(vibescreen::recent_capture(100s, 100s));
    assert(vibescreen::recent_capture(100s, 101999ms));
    assert(!vibescreen::recent_capture(100s, 102s));
    assert(!vibescreen::recent_capture(100s, 103s));
    assert(!vibescreen::recent_capture(101s, 100s));
    assert(!vibescreen::recent_capture(0s, 1s));
}
