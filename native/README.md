# Windows media and tray components

Build from an x64 Visual Studio developer shell with MSVC v143 and Windows SDK 10.0.26100 or later:

```powershell
pwsh -File native/build.ps1 -TestWindowAccess
```

The script also detects Visual Studio Build Tools or accepts a trusted initialization script through `-ToolchainScript`. It verifies the pinned WebRTC SDK and nlohmann/json downloads by SHA-256. Outputs go to `build/native` by default. The release builder packages the media process, WebRTC runtime, tray menu library and license notices with the Windows host.

The media process reads an authorized offer on standard input and writes its answer, path information and errors on standard output. Closing input ends the session. The host captures the selected window using Windows Graphics Capture and D3D11. Each frame carries a window epoch and frame number. Input requires confirmation of a recent capture and the selected foreground window.

The connectivity tests use an empty window allowlist. Set `VIBESCREEN_TEST_LAN_IP` to the private IPv4 address of a physical adapter and run `go -C native/tests/connectivity test -v -count=1`. The tests cover public TURN policy, LAN UDP and rejection of TCP-only LAN offers.
