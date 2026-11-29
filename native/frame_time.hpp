#pragma once

#include <chrono>
#include <cstddef>
#include <cstdint>

namespace vibescreen {

using CaptureTime = std::chrono::duration<std::int64_t, std::ratio<1, 10000000>>;

constexpr bool recent_capture(CaptureTime captured, CaptureTime now) {
    return captured.count() > 0 && captured <= now && now - captured < std::chrono::seconds(2);
}

// Leave room for the first post-scroll capture and for occasional recovery
// frames when the decoder has not confirmed the previous submissions.
constexpr bool wait_for_receiver(std::size_t outstanding, std::uint64_t since_send_ms,
                                 CaptureTime last_submitted, CaptureTime last_scroll) {
    return outstanding >= 3 && since_send_ms < 250 && last_submitted >= last_scroll;
}

CaptureTime capture_clock();

enum class FrameTimeout { wait_for_ack, restart_capture, pause_capture };

class FrameConfirmation {
public:
    FrameTimeout timeout(std::uint64_t now, bool sending) {
        deadline_ = now + kTimeoutMs;
        if (sending) {
            phase_ = Phase::awaiting_ack;
            return FrameTimeout::wait_for_ack;
        }
        if (phase_ == Phase::restarting) return FrameTimeout::pause_capture;
        phase_ = Phase::restarting;
        return FrameTimeout::restart_capture;
    }

    void confirmed(std::uint64_t now) {
        phase_ = Phase::confirmed;
        refresh_unless_recovering(now);
    }

    void refresh_unless_recovering(std::uint64_t now) {
        if (!recovering()) deadline_ = now + kTimeoutMs;
    }

    bool expired(std::uint64_t now) const { return now > deadline_; }
    bool recovering() const { return phase_ != Phase::confirmed; }
    bool awaiting_ack() const { return phase_ == Phase::awaiting_ack; }

private:
    static constexpr std::uint64_t kTimeoutMs = 4000;
    std::uint64_t deadline_ = 0;
    enum class Phase { confirmed, awaiting_ack, restarting };
    Phase phase_ = Phase::confirmed;
};

}  // namespace vibescreen
