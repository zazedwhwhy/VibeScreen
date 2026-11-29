#include "media.hpp"
#include "relay_video.hpp"

#include <d3d11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <algorithm>
#include <array>
#include <stdexcept>

namespace vibescreen {
namespace {

using winrt::Windows::Graphics::Capture::Direct3D11CaptureFrame;
using winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool;
using winrt::Windows::Graphics::Capture::GraphicsCaptureItem;
using winrt::Windows::Graphics::Capture::GraphicsCaptureSession;
using winrt::Windows::Graphics::DirectX::DirectXPixelFormat;
using winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
using winrt::Windows::Graphics::SizeInt32;

constexpr auto kFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
constexpr int kMarkerTiles = 72;

std::array<bool, kMarkerTiles> marker_tiles(std::uint32_t value) {
    std::array<bool, kMarkerTiles> bits{};
    for (int i = 0; i < 4; ++i) {
        bits[i] = i % 2 == 1;
        bits[68 + i] = i % 2 == 0;
    }
    for (int i = 0; i < 32; ++i) {
        bits[4 + i] = (value >> (31 - i)) & 1;
        bits[36 + i] = !bits[4 + i];
    }
    return bits;
}

struct Rgb {
    int red;
    int green;
    int blue;
};

// Studio-range BT.601 matches the default WebRTC pixel format and the marker
// remains decodable after lossy video compression and spatial rescaling.
std::uint8_t luma(Rgb rgb) { return static_cast<std::uint8_t>(((66 * rgb.red + 129 * rgb.green + 25 * rgb.blue + 128) >> 8) + 16); }
std::uint8_t chroma_u(Rgb rgb) { return static_cast<std::uint8_t>(((-38 * rgb.red - 74 * rgb.green + 112 * rgb.blue + 128) >> 8) + 128); }
std::uint8_t chroma_v(Rgb rgb) { return static_cast<std::uint8_t>(((112 * rgb.red - 94 * rgb.green - 18 * rgb.blue + 128) >> 8) + 128); }

CapturedFrame encode_pixels(
    const D3D11_MAPPED_SUBRESOURCE& mapped, int original_width, int original_height,
    std::uint32_t epoch, std::uint32_t frame_number, CaptureTime captured, int max_edge) {
    const auto [width, content_height] = video_content_size(original_width, original_height, max_edge);
    const int band_rows = std::max(12, (content_height / 96 + 1) & ~1);
    const int marker_rows = band_rows * 2;
    const int height = content_height + marker_rows;
    std::vector<std::uint8_t> luminance(static_cast<std::size_t>(width) * height);
    std::vector<std::uint8_t> u(static_cast<std::size_t>(width) * height / 4, 128);
    std::vector<std::uint8_t> v(u.size(), 128);
    const auto* data = static_cast<const std::uint8_t*>(mapped.pData);
    const auto rgb = [](const std::uint8_t* pixels) -> Rgb {
        return {pixels[2], pixels[1], pixels[0]};
    };
    std::vector<int> columns(width);
    for (int x = 0; x < width; ++x) columns[x] = 4 * (x * original_width / width);
    for (int y = 0; y < content_height; y += 2) {
        const auto* upper = data + mapped.RowPitch * (y * original_height / content_height);
        const auto* lower = data + mapped.RowPitch * ((y + 1) * original_height / content_height);
        for (int x = 0; x < width; x += 2) {
            const int left = columns[x];
            const int right = columns[x + 1];
            const auto upper_left = rgb(upper + left);
            const auto upper_right = rgb(upper + right);
            const auto lower_left = rgb(lower + left);
            const auto lower_right = rgb(lower + right);
            luminance[y * width + x] = luma(upper_left);
            luminance[y * width + x + 1] = luma(upper_right);
            luminance[(y + 1) * width + x] = luma(lower_left);
            luminance[(y + 1) * width + x + 1] = luma(lower_right);
            const Rgb color{
                (upper_left.red + upper_right.red + lower_left.red + lower_right.red) / 4,
                (upper_left.green + upper_right.green + lower_left.green + lower_right.green) / 4,
                (upper_left.blue + upper_right.blue + lower_left.blue + lower_right.blue) / 4,
            };
            const int offset = y / 2 * (width / 2) + x / 2;
            u[offset] = chroma_u(color);
            v[offset] = chroma_v(color);
        }
    }
    const auto write_band = [&](std::uint32_t value, int first_row) {
        const auto bits = marker_tiles(value);
        auto row = luminance.begin() + static_cast<std::ptrdiff_t>(first_row) * width;
        for (int x = 0; x < width; ++x) row[x] = bits[x * kMarkerTiles / width] ? 235 : 16;
        for (int y = first_row + 1; y < first_row + band_rows; ++y) {
            std::copy_n(row, width, luminance.begin() + y * width);
        }
    };
    write_band(epoch, content_height);
    write_band(frame_number, content_height + band_rows);

    auto frame = libwebrtc::RTCVideoFrame::Create(width, height, luminance.data(), width, u.data(), width / 2, v.data(), width / 2);
    if (!frame) throw std::runtime_error("WebRTC 无法分配窗口视频帧。");
    return {frame, {width, height, marker_rows}, captured};
}

}  // namespace

CaptureTime capture_clock() {
    static const auto frequency = [] {
        LARGE_INTEGER value{};
        if (!QueryPerformanceFrequency(&value) || value.QuadPart <= 0) {
            throw std::runtime_error("无法读取 Windows 画面采集时钟频率。");
        }
        return value.QuadPart;
    }();
    LARGE_INTEGER counter{};
    if (!QueryPerformanceCounter(&counter)) throw std::runtime_error("无法读取 Windows 画面采集时钟。");
    const auto whole_seconds = std::chrono::seconds(counter.QuadPart / frequency);
    const auto ticks_per_second = CaptureTime::period::den;
    const auto partial_second = CaptureTime((counter.QuadPart % frequency) * ticks_per_second / frequency);
    return std::chrono::duration_cast<CaptureTime>(whole_seconds) + partial_second;
}

struct Capture::Impl {
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    IDirect3DDevice direct_device{nullptr};
    GraphicsCaptureItem item{nullptr};
    Direct3D11CaptureFramePool pool{nullptr};
    GraphicsCaptureSession session{nullptr};
    winrt::com_ptr<ID3D11Texture2D> staging;
    SizeInt32 staging_size{};
    SizeInt32 pool_size{};

    Impl() {
        if (!GraphicsCaptureSession::IsSupported()) throw std::runtime_error("当前 Windows 桌面不支持窗口采集。");
        winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
        auto dxgi = device.as<IDXGIDevice>();
        winrt::com_ptr<::IInspectable> inspectable;
        winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(), inspectable.put()));
        direct_device = inspectable.as<IDirect3DDevice>();
    }

    void set_staging(SizeInt32 size) {
        if (staging && staging_size.Width == size.Width && staging_size.Height == size.Height) return;
        D3D11_TEXTURE2D_DESC descriptor{};
        descriptor.Width = size.Width;
        descriptor.Height = size.Height;
        descriptor.MipLevels = 1;
        descriptor.ArraySize = 1;
        descriptor.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        descriptor.SampleDesc.Count = 1;
        descriptor.Usage = D3D11_USAGE_STAGING;
        descriptor.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        staging = nullptr;
        winrt::check_hresult(device->CreateTexture2D(&descriptor, nullptr, staging.put()));
        staging_size = size;
    }
};

Capture::Capture() : impl_(std::make_unique<Impl>()) {}
Capture::~Capture() = default;

void Capture::start(HWND hwnd) {
    stop();
    auto& c = *impl_;
    auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    winrt::check_hresult(interop->CreateForWindow(hwnd, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(c.item)));
    c.pool_size = c.item.Size();
    if (c.pool_size.Width <= 0 || c.pool_size.Height <= 0) throw std::runtime_error("选定窗口没有可采集的画面尺寸。");
    c.pool = Direct3D11CaptureFramePool::CreateFreeThreaded(c.direct_device, kFormat, 2, c.pool_size);
    c.session = c.pool.CreateCaptureSession(c.item);
    c.session.IsCursorCaptureEnabled(false);
    c.session.StartCapture();
}

void Capture::stop() {
    auto& c = *impl_;
    if (c.session) { auto session = std::exchange(c.session, nullptr); session.Close(); }
    if (c.pool) { auto pool = std::exchange(c.pool, nullptr); pool.Close(); }
    c.item = nullptr;
    c.staging = nullptr;
}

std::optional<CapturedFrame> Capture::next(const Geometry& geometry, std::uint32_t epoch, std::uint32_t frame_number, int max_edge) {
    auto& c = *impl_;
    if (!c.pool) return {};
    auto frame = c.pool.TryGetNextFrame();
    if (!frame) return {};
    while (auto newer = c.pool.TryGetNextFrame()) {
        frame.Close();
        frame = std::move(newer);
    }
    const auto size = frame.ContentSize();
    if (size.Width <= 0 || size.Height <= 0) return {};
    if (size.Width != c.pool_size.Width || size.Height != c.pool_size.Height) {
        frame.Close();
        c.pool.Recreate(c.direct_device, kFormat, 2, size);
        c.pool_size = size;
        return {};
    }
    if (size.Width != geometry.width() || size.Height != geometry.height()) return {};
    const CaptureTime captured{frame.SystemRelativeTime().count()};
    if (!recent_capture(captured, capture_clock())) return {};

    auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
    winrt::com_ptr<ID3D11Texture2D> texture;
    winrt::check_hresult(access->GetInterface(__uuidof(ID3D11Texture2D), texture.put_void()));
    c.set_staging(size);
    const D3D11_BOX region{0, 0, 0, static_cast<UINT>(size.Width), static_cast<UINT>(size.Height), 1};
    c.context->CopySubresourceRegion(c.staging.get(), 0, 0, 0, 0, texture.get(), 0, &region);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    winrt::check_hresult(c.context->Map(c.staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
    struct Unmap { Impl& c; ~Unmap() { c.context->Unmap(c.staging.get(), 0); } } unmap{c};
    return encode_pixels(mapped, size.Width, size.Height, epoch, frame_number, captured, max_edge);
}

}  // namespace vibescreen
