# VibeScreen

[简体中文](README.zh-CN.md) · [Download a release](https://github.com/zazedwhwhy/VibeScreen/releases/latest)

VibeScreen lets you check a running Codex task, approve a prompt, or use a browser on your Windows PC from your phone. You choose which application window to share. The PC keeps working when you close the phone page. The current host console and phone controls use Simplified Chinese.

## Install on Windows

Download `VibeScreen-0.1.3-win-x64.exe` for Windows 11 x64 and run it from the account you use on the PC. The installer opens the local console. Later, use the pink monitor in the notification area or the VibeScreen shortcut in Start. A new installation starts with remote access paused. Keep the PC signed in, unlocked and awake while using it remotely.

For public access, download the self-hosted archive for your Linux server (`amd64` or `arm64`) and follow the [server setup guide](deploy/README.md). Public sessions send media through your TURN server. Enter the public WebSocket URL, registration secret, TURN shared secret and TURN URLs in the Windows console, then enable remote access.

For LAN-only access, configure a trusted HTTPS hostname, a listen address and a PEM certificate chain and private key on Windows. The default port is 443. The phone must trust the certificate and be able to reach the PC over the LAN, including media over UDP. If you use both modes, keep the same HTTPS hostname and port. Use local DNS to resolve that name to the PC at home and public DNS to resolve it to the server elsewhere.

## Pair a phone

1. Open the tray menu and choose the console. Select LAN-only or public access, then display the pairing code.
2. Scan the QR code or paste its link into the phone page. Send the request within three minutes and compare the six characters on both screens before approving it on the PC. If you use an iPhone Home Screen shortcut, pair from that shortcut.
3. Select a window on the phone. To share a project window outside Codex, Chrome or Edge, enable other ordinary applications in the host preferences. Elevated applications are outside that option.

After a brief network outage, the phone retries while its page is in the foreground. To end access for one phone, remove it in the console. To suspend all access, choose Pause in the tray menu.

## Use the mouse controls

Lift one finger over a target to position the pointer. Use the bottom buttons for left and right clicks. Tap the left button twice for a double-click. Move the wheel down or sideways to scroll in that direction, or tap it for a middle-click. Hold the left button while dragging with another finger. The latch holds it down for one-handed dragging and scrolling. Pinch and pan with two fingers to inspect small targets. Trackpad mode is available in Settings.

When another window takes focus, preview it before taking control. Input pauses if the phone cannot confirm a recent frame of the selected window. Network RTT measures the media path. The scroll response reading measures time until pixels near the pointer change after a wheel gesture. At the edge of a document there may be no change to measure.

## Upgrade and keep your pairing

Exit VibeScreen from the tray and install the new Windows package. Update the self-hosted service and phone files together, then reopen the original phone entry. Keep your HTTPS origin, device identities and server configuration. Windows stores pairing records and credentials under the current account in `%LOCALAPPDATA%\VibeScreen` using DPAPI. The installer and uninstaller preserve that directory.

## Build from source

On Windows x64, install PowerShell 7, Go 1.24 or later, Node.js 22.12 or later, MSVC v143 x64 and the Windows 11 SDK. From the repository root run:

```powershell
pwsh -File .\build.ps1
```

The build writes the Windows installer, two Linux archives and `SHA256SUMS.txt` to a new folder under `out`. Compare a local file with the corresponding checksum using `Get-FileHash -Algorithm SHA256`. See the [native build notes](native/README.md) for toolchain selection and tests.

## License

VibeScreen is distributed under the [MIT License](LICENSE). Bundled libraries, fonts and icons retain their own licenses. The release packages include their notices.
