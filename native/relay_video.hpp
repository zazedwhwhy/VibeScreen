#pragma once

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string_view>

namespace vibescreen {

struct VideoContentSize {
    int width;
    int height;
    bool operator==(const VideoContentSize&) const = default;
};

inline VideoContentSize video_content_size(int width, int height, int max_edge) {
    const int longest = (std::max)(width, height);
    const int scale = (std::max)(1, (longest + 2559) / 2560);
    const auto dimension = [&](int source) {
        if (longest / scale <= max_edge) return source / scale;
        return static_cast<int>(static_cast<std::int64_t>(source) * max_edge / longest);
    };
    return {(std::max)(144, (dimension(width) + 1) & ~1), (std::max)(2, (dimension(height) + 1) & ~1)};
}

class RelayVideoProfile {
public:
    void start_relay() {
        last_route_relay_ = true;
        compact_ = true;
    }

    void observe(std::string_view route, std::optional<int> rtt_ms) {
        if (route == "unknown") return;
        last_route_relay_ = route == "relay";
        if (last_route_relay_ && rtt_ms && *rtt_ms >= 400) {
            waiting_for_ack();
            return;
        }
        // Keep compact video on this relay even if reduced load brings RTT down.
        const bool switch_profile = compact_ ? route == "direct" :
            route == "relay" && rtt_ms && *rtt_ms >= 180;
        if (!switch_profile) {
            samples_ = 0;
        } else if (++samples_ >= 2) {
            compact_ = !compact_;
            if (!compact_) constrained_ = false;
            samples_ = 0;
        }
    }

    void waiting_for_ack() {
        if (!last_route_relay_) return;
        compact_ = true;
        constrained_ = true;
        samples_ = 0;
    }

    bool constrained() const { return constrained_; }
    // On a slow path, one lost static snapshot should not exhaust the two-second
    // frame freshness window before the receiver can confirm the next one.
    int static_refresh_ms() const { return constrained_ ? 250 : 700; }
    int max_edge() const { return constrained_ ? 1280 : compact_ ? 1440 : 2560; }
    int bitrate(bool saving) const {
        if (constrained_) return 900000;
        return saving ? 1400000 : compact_ ? 2800000 : 6500000;
    }
    int fps(bool saving) const { return saving ? 7 : constrained_ ? 10 : 30; }
    bool compact() const { return compact_; }

private:
    bool last_route_relay_ = false;
    bool constrained_ = false;
    bool compact_ = false;
    unsigned samples_ = 0;
};

} // namespace vibescreen
