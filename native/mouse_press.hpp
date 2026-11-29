#pragma once

#include <algorithm>
#include <cstdint>
#include <optional>

namespace vibescreen {

class MousePress {
public:
    explicit MousePress(std::uint64_t grace_ms) : grace_ms_(grace_ms) {}

    bool claim(std::uint32_t id) {
        if (id <= last_id_) return false;
        last_id_ = id;
        return !active_;
    }
    bool matches(std::uint32_t id) const { return active_ && id == active_->id; }
    bool active() const { return active_.has_value(); }
    bool expired(std::uint64_t now) const { return active_ && now - active_->renewed > grace_ms_; }

    std::uint64_t repeat_at(double x, double y, std::uint64_t now, std::uint64_t interval,
                            std::uint64_t double_click_time) const {
        if (!previous_ || previous_->x != x || previous_->y != y || !interval ||
            interval > double_click_time || now - previous_->at > grace_ms_) return 0;

        // Preserve event order even if the first release also arrived late.
        const auto at = std::max(previous_->released, std::min(now, previous_->at + interval));
        return at - previous_->at <= double_click_time ? at : 0;
    }

    std::uint64_t release_at(std::uint64_t now, std::uint64_t elapsed, std::uint64_t double_click_time) const {
        if (!active_ || !active_->click || !elapsed || elapsed > double_click_time) return now;
        return std::min(now, active_->click->at + elapsed);
    }

    void press(std::uint32_t id, double x, double y, std::uint64_t now, bool repeated) {
        previous_.reset();
        active_ = Active{id, now, repeated ? std::nullopt : std::optional<Click>{Click{x, y, now, 0}}};
    }

    void renew(std::uint32_t id, std::uint64_t now) {
        if (matches(id) && !expired(now)) active_->renewed = now;
    }

    void break_click() {
        previous_.reset();
        if (active_) active_->click.reset();
    }

    std::uint32_t release(std::optional<std::uint64_t> now) {
        previous_.reset();
        if (!active_) return 0;
        const auto id = active_->id;
        if (now && active_->click) {
            previous_ = active_->click;
            previous_->released = *now;
        }
        active_.reset();
        return id;
    }

private:
    struct Click {
        double x, y;
        std::uint64_t at;
        std::uint64_t released;
    };
    struct Active {
        std::uint32_t id;
        std::uint64_t renewed;
        std::optional<Click> click;
    };
    std::uint64_t grace_ms_;
    std::uint32_t last_id_ = 0;
    std::optional<Active> active_;
    std::optional<Click> previous_;
};

}
