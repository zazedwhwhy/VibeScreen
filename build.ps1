# Build on Windows x64 with PowerShell 7, Go 1.24+, Node and the native prerequisites.
[CmdletBinding()]
param([switch]$UseBuiltMobile, [switch]$UseBuiltNative, [string]$ToolchainScript)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$env:GOCACHE = Join-Path $root '.deps/go-build'
$env:GOMODCACHE = Join-Path $root '.deps/go-mod'
$env:CGO_ENABLED = '0'
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed (exit $LASTEXITCODE)" }
}
if (!$UseBuiltMobile) {
    Push-Location (Join-Path $root 'mobile')
    try {
        Invoke-Checked 'npm.cmd' @('ci')
        Invoke-Checked 'npm.cmd' @('run','build')
    } finally { Pop-Location }
}
if (!$UseBuiltNative) {
    $nativeArgs = @('-NoProfile','-File',(Join-Path $root 'native/build.ps1'))
    if ($ToolchainScript) { $nativeArgs += @('-ToolchainScript',$ToolchainScript) }
    Invoke-Checked 'pwsh' $nativeArgs
}
$brand = Join-Path $root 'service/internal/winbrand'
& go run github.com/akavel/rsrc@v0.10.2 -arch amd64 -ico (Join-Path $brand 'vibescreen.ico') -o (Join-Path $brand 'icon_windows_amd64.syso')
if ($LASTEXITCODE) { throw 'Windows icon resource generation failed.' }
$out = Join-Path $root 'out'
$stage = Join-Path $root ('build/package-' + [guid]::NewGuid().ToString('N'))
$win = Join-Path $stage 'windows'
$server = Join-Path $stage 'selfhost'
New-Item -ItemType Directory -Force -Path $out,$win,$server | Out-Null
Push-Location (Join-Path $root 'service')
try {
    $env:GOOS='windows'
    $env:GOARCH='amd64'
    Invoke-Checked 'go' @('build','-buildvcs=false','-trimpath','-ldflags','-s -w -H=windowsgui','-o',(Join-Path $win 'VibeScreen.exe'),'.')
    Invoke-Checked 'go' @('build','-buildvcs=false','-trimpath','-ldflags','-s -w -H=windowsgui','-o',(Join-Path $stage 'setup-stub.exe'),'./cmd/setup')
    $env:GOOS='linux'
    Invoke-Checked 'go' @('build','-buildvcs=false','-trimpath','-ldflags','-s -w','-o',(Join-Path $server 'vibescreen-relay'),'.')
} finally { Pop-Location; Remove-Item Env:GOOS; Remove-Item Env:GOARCH }
$native = Join-Path $root 'build/native'
foreach ($required in 'vibescreen-media.exe','VibeScreenTray.dll','libwebrtc.dll','libwebrtc-LICENSE.txt','libwebrtc-NOTICE.txt','upstream-webrtc-LICENSE.txt','nlohmann-json-LICENSE.txt') {
    Copy-Item -LiteralPath (Join-Path $native $required) -Destination $win
}
foreach ($scriptName in 'install.ps1','uninstall.ps1') {
    Copy-Item -LiteralPath (Join-Path $root "packaging/$scriptName") -Destination $win
}
Copy-Item -LiteralPath (Join-Path $root 'mobile/dist') -Destination (Join-Path $win 'web') -Recurse
Copy-Item -LiteralPath (Join-Path $root 'mobile/dist') -Destination (Join-Path $server 'web') -Recurse
foreach ($name in '.env.example','compose.yaml','Dockerfile','Caddyfile.example','README.md') {
    Copy-Item -LiteralPath (Join-Path $root "deploy/$name") -Destination $server
}
foreach ($name in 'LICENSE','README.md','README.zh-CN.md') {
    Copy-Item -LiteralPath (Join-Path $root $name) -Destination $win
}
Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination $server
New-Item -ItemType Directory -Force -Path (Join-Path $win 'native'),(Join-Path $win 'deploy') | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'deploy/README.md') -Destination (Join-Path $win 'deploy')
Copy-Item -LiteralPath (Join-Path $root 'native/README.md') -Destination (Join-Path $win 'native')
# Include license texts from linked Go modules, keeping each attribution with its module.
Push-Location (Join-Path $root 'service')
try {
    $modules = & go list -deps -f '{{with .Module}}{{if not .Main}}{{.Dir}}{{end}}{{end}}' . | Sort-Object -Unique
    if ($LASTEXITCODE -ne 0) { throw 'Go license inventory failed' }
    $notices = Join-Path $win 'notices'
    New-Item -ItemType Directory -Path $notices | Out-Null
    foreach ($module in $modules) {
        if (!$module) { continue }
        if (!(Test-Path -LiteralPath $module -PathType Container)) { throw "Missing dependency directory for license inventory: $module" }
        $safeName = [IO.Path]::GetRelativePath($env:GOMODCACHE,$module) -replace '[^a-zA-Z0-9.-]','_'
        $texts = @(Get-ChildItem -LiteralPath $module -File | Where-Object Name -match '^(LICENSE|COPYING|NOTICE)(\.|$)')
        if (!$texts.Count) { throw "Missing license or notice in $module" }
        foreach ($file in $texts) { Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $notices ($safeName+'-'+$file.Name+'.txt')) }
    }
    Copy-Item -LiteralPath (Join-Path $root 'service/admin/design/Geist-LICENSE.txt'),(Join-Path $root 'service/admin/design/Reicon-LICENSE.txt') -Destination $notices
    Copy-Item -LiteralPath $notices -Destination (Join-Path $server 'notices') -Recurse
} finally { Pop-Location }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$payload = Join-Path $stage 'payload.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($win,$payload)
$release = New-Item -ItemType Directory -Path (Join-Path $stage 'release')
$installer = Join-Path $release 'VibeScreen-0.1.3-win-x64.exe'
$dest = [IO.File]::Create($installer)
try {
    foreach ($part in (Join-Path $stage 'setup-stub.exe'),$payload) {
        $source = [IO.File]::OpenRead($part)
        try { $source.CopyTo($dest) } finally { $source.Dispose() }
    }
} finally { $dest.Dispose() }
$serverZip = Join-Path $release 'VibeScreen-0.1.3-selfhost-linux-amd64.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($server,$serverZip)
Push-Location (Join-Path $root 'service')
try {
    $env:GOOS='linux'
    $env:GOARCH='arm64'
    Invoke-Checked 'go' @('build','-buildvcs=false','-trimpath','-ldflags','-s -w','-o',(Join-Path $server 'vibescreen-relay'),'.')
} finally { Pop-Location; Remove-Item Env:GOOS; Remove-Item Env:GOARCH }
$armZip = Join-Path $release 'VibeScreen-0.1.3-selfhost-linux-arm64.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($server,$armZip)
$checksums = foreach ($file in $installer,$serverZip,$armZip) {
    (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() + '  ' + [IO.Path]::GetFileName($file)
}
[IO.File]::WriteAllLines((Join-Path $release 'SHA256SUMS.txt'),[string[]]$checksums)
$destination = Join-Path $out ('0.1.3-' + [guid]::NewGuid().ToString('N').Substring(0,8))
[IO.Directory]::Move($release.FullName, $destination)
Write-Output $destination
