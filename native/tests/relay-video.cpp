#include "../relay_video.hpp"

int main() {
    using vibescreen::video_content_size;
    if (video_content_size(900, 730, 2560) != video_content_size(900, 730, 1440)) return 5;
    if (video_content_size(1920, 1080, 1440) != vibescreen::VideoContentSize{1440, 810}) return 6;
    if (video_content_size(1920, 1080, 2560) != vibescreen::VideoContentSize{1920, 1080}) return 7;
    if (video_content_size(1920, 1080, 960) != vibescreen::VideoContentSize{960, 540}) return 14;
    vibescreen::RelayVideoProfile profile;
    vibescreen::RelayVideoProfile public_profile;
    public_profile.start_relay();
    if (public_profile.max_edge() != 1440) return 15;
    public_profile.observe("relay", 540);
    if (!public_profile.constrained() || public_profile.static_refresh_ms() != 250) return 16;
    profile.observe("direct", 400);
    profile.observe("relay", 300);
    profile.observe("relay", 80);
    profile.observe("relay", 300);
    if (profile.compact()) return 1;
    profile.observe("unknown", {});
    profile.observe("relay", 320);
    if (!profile.compact()) return 2;
    profile.observe("relay", 60);
    profile.observe("relay", {});
    profile.observe("direct", 10);
    if (!profile.compact()) return 3;
    profile.observe("direct", 12);
    if (profile.compact()) return 4;
    profile.waiting_for_ack();
    if (profile.constrained()) return 8;
    profile.observe("relay", {});
    profile.observe("unknown", {});
    profile.waiting_for_ack();
    if (!profile.constrained() || profile.max_edge() != 1280) return 9;
    if (profile.bitrate(true) > profile.bitrate(false) || profile.bitrate(false) > 1000000) return 10;
    if (profile.fps(true) != 7 || profile.fps(false) > 15) return 11;
    profile.observe("relay", 70);
    profile.waiting_for_ack();
    profile.observe("direct", 25);
    if (!profile.constrained()) return 12;
    profile.observe("direct", 25);
    if (profile.constrained() || profile.compact()) return 13;
    return 0;
}
