[CmdletBinding()]
param(
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\build\native'),
    [string]$ToolchainScript,
    [switch]$TestWindowAccess
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$deps = Join-Path $root '.deps'
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)

function Get-Artifact([string]$Uri, [string]$Destination, [string]$Sha256) {
    if (!(Test-Path -LiteralPath $Destination -PathType Leaf)) {
        $partial = "$Destination.partial"
        Invoke-WebRequest -Uri $Uri -OutFile $partial
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $Sha256) {
            throw "SHA-256 verification failed for $Uri"
        }
        Move-Item -LiteralPath $partial -Destination $Destination -Force
    }
    if ((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash -ne $Sha256) {
        throw "SHA-256 verification failed for $Destination"
    }
}

if (!$ToolchainScript -and !(Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        $installation = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($installation) { $ToolchainScript = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat' }
    }
}

if ($ToolchainScript) {
    $ToolchainScript = (Resolve-Path -LiteralPath $ToolchainScript).Path
    $variables = & $env:ComSpec /d /c ('call "{0}" >nul && set' -f $ToolchainScript)
    if ($LASTEXITCODE) { throw "Could not initialize x64 MSVC with $ToolchainScript" }
    foreach ($entry in $variables) {
        if ($entry -match '^(PATH|INCLUDE|LIB|LIBPATH|VSCMD_ARG_TGT_ARCH)=(.*)$') {
            [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
        }
    }
}

$compiler = Get-Command cl.exe -CommandType Application -ErrorAction SilentlyContinue
if (!$compiler) { throw 'Install the x64 C++ tools and Windows 11 SDK from Visual Studio Build Tools, or pass -ToolchainScript.' }
if ($env:VSCMD_ARG_TGT_ARCH -and $env:VSCMD_ARG_TGT_ARCH -ne 'x64') { throw 'Open an x64 developer shell or pass a setup script targeting x64.' }

New-Item -ItemType Directory -Force -Path $deps, $OutputDirectory | Out-Null
$webrtcVersion = 'libwebrtc.m150.7871.06'
$webrtcArchive = Join-Path $deps 'libwebrtc-win-x64-release.zip'
Get-Artifact `
    "https://github.com/webrtc-sdk/libwebrtc-wrapper/releases/download/$webrtcVersion/libwebrtc-win-x64-release.zip" `
    $webrtcArchive '2A761095ADAAB51415D7C669E85DF8E71D9AEB0D8199475FB8A88444AF994179'
$jsonHeader = Join-Path $deps 'nlohmann-json-3.12.0.hpp'
Get-Artifact 'https://github.com/nlohmann/json/releases/download/v3.12.0/json.hpp' `
    $jsonHeader 'AAF127C04CB31C406E5B04A63F1AE89369FCCDE6D8FA7CDDA1ED4F32DFC5DE63'
$jsonLicense = Join-Path $deps 'nlohmann-json-LICENSE.txt'
Get-Artifact 'https://raw.githubusercontent.com/nlohmann/json/v3.12.0/LICENSE.MIT' `
    $jsonLicense '46A65CFFD1EA955132D95A8DD921640714A8D6B537D2E4E482D31145AE95B603'
$webrtcNotice = Join-Path $deps 'libwebrtc-NOTICE.txt'
Get-Artifact "https://raw.githubusercontent.com/webrtc-sdk/libwebrtc-wrapper/$webrtcVersion/NOTICE" `
    $webrtcNotice '424FB28C10652969FF75122DAABF4155B8A50E93133C02B1B1E705BFE146038A'
$upstreamLicense = Join-Path $deps 'upstream-webrtc-LICENSE.txt'
Get-Artifact 'https://raw.githubusercontent.com/webrtc-sdk/webrtc/7c1a802ab4e0d74f28ee997678346b3e753ef42a/LICENSE' `
    $upstreamLicense 'AB00A482B6A3902E40211B43C5D0441962EA99B6CC7C25C0F243FA270B78D482'
$jsonInclude = Join-Path $deps 'nlohmann-json-3.12.0\include'
New-Item -ItemType Directory -Force -Path (Join-Path $jsonInclude 'nlohmann') | Out-Null
Copy-Item -LiteralPath $jsonHeader -Destination (Join-Path $jsonInclude 'nlohmann\json.hpp') -Force

$objectDirectory = Join-Path $OutputDirectory 'obj'
New-Item -ItemType Directory -Force -Path $objectDirectory | Out-Null
$executable = Join-Path $OutputDirectory 'vibescreen-media.exe'
$sdkRoot = Join-Path $deps ("$webrtcVersion-" + [guid]::NewGuid().ToString('N'))
try {
    Expand-Archive -LiteralPath $webrtcArchive -DestinationPath $sdkRoot
    $sdk = Join-Path $sdkRoot 'libwebrtc-x64-release'
    $include = Join-Path $sdk 'include'
    $sourceFiles = @('main.cpp', 'windows.cpp', 'capture.cpp', 'rtc.cpp') | ForEach-Object { Join-Path $PSScriptRoot $_ }
    $compilerArgs = @('/nologo', '/std:c++20', '/Zc:__cplusplus', '/EHsc', '/O2', '/MT', '/MP', '/W4', '/utf-8', '/permissive-', `
        '/DWINRT_NO_SOURCE_LOCATION', '/DWIN32', '/DUNICODE', '/D_UNICODE', '/DNDEBUG', '/D_WIN32_WINNT=0x0A00', '/DLIB_WEBRTC_API_DLL', '/DRTC_DESKTOP_DEVICE', `
        "/I$include", "/I$jsonInclude", "/Fo$objectDirectory\")
    $linkerArgs = @('/link', '/MACHINE:X64', (Join-Path $sdk 'lib\libwebrtc.dll.lib'), 'user32.lib', 'advapi32.lib', 'shell32.lib', `
        'ole32.lib', 'oleaut32.lib', 'runtimeobject.lib', 'dwmapi.lib', 'd3d11.lib', 'dxgi.lib', 'ws2_32.lib', 'iphlpapi.lib', 'bcrypt.lib')
    $menuDll = Join-Path $OutputDirectory 'VibeScreenTray.dll'
    $menuLib = Join-Path $objectDirectory 'VibeScreenTray.lib'
    & $compiler.Source @compilerArgs /LD "/Fe$menuDll" (Join-Path $PSScriptRoot 'tray_menu.cpp') /link "/IMPLIB:$menuLib" user32.lib gdi32.lib comctl32.lib
    if ($LASTEXITCODE) { throw 'Windows tray menu build failed.' }
    & $compiler.Source @compilerArgs "/Fe$executable" @sourceFiles @linkerArgs
    if ($LASTEXITCODE) { throw "Media process build failed with exit code $LASTEXITCODE." }

    if ($TestWindowAccess) {
        $inputTest = Join-Path $objectDirectory 'input-state.exe'
        & $compiler.Source @compilerArgs /UNDEBUG "/Fe$inputTest" (Join-Path $PSScriptRoot 'tests/input-state.cpp')
        if ($LASTEXITCODE) { throw "Input state test build failed." }
        & $inputTest
        if ($LASTEXITCODE) { throw "Input state test failed." }

        $frameTest = Join-Path $objectDirectory 'frame-time.exe'
        & $compiler.Source @compilerArgs /UNDEBUG "/Fe$frameTest" (Join-Path $PSScriptRoot 'tests/frame-time.cpp')
        if ($LASTEXITCODE) { throw "Frame confirmation test build failed." }
        & $frameTest
        if ($LASTEXITCODE) { throw "Frame confirmation test failed." }

        $profileTest = Join-Path $objectDirectory 'relay-video.exe'
        & $compiler.Source @compilerArgs "/Fe$profileTest" (Join-Path $PSScriptRoot 'tests/relay-video.cpp')
        if ($LASTEXITCODE) { throw "Relay video profile test build failed." }
        & $profileTest
        if ($LASTEXITCODE) { throw "Relay video profile test failed with exit code $LASTEXITCODE." }

        $testExe = Join-Path $objectDirectory 'window-access.exe'
        & $compiler.Source @compilerArgs "/Fe$testExe" (Join-Path $PSScriptRoot 'tests/window-access.cpp') (Join-Path $objectDirectory 'windows.obj') /link user32.lib advapi32.lib dwmapi.lib bcrypt.lib
        if ($LASTEXITCODE) { throw "Window access test build failed with exit code $LASTEXITCODE." }
        & $testExe
        if ($LASTEXITCODE) { throw "Window access test failed with exit code $LASTEXITCODE." }
    }

    Copy-Item -LiteralPath (Join-Path $sdk 'lib\libwebrtc.dll') -Destination $OutputDirectory -Force
    Copy-Item -LiteralPath (Join-Path $sdk 'LICENSE') -Destination (Join-Path $OutputDirectory 'libwebrtc-LICENSE.txt') -Force
} finally {
    if ((Test-Path -LiteralPath $sdkRoot) -and ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($sdkRoot)) -eq [IO.Path]::GetFullPath($deps))) {
        Remove-Item -LiteralPath $sdkRoot -Recurse -Force
    }
}
Copy-Item -LiteralPath $webrtcNotice, $jsonLicense, $upstreamLicense -Destination $OutputDirectory -Force
Write-Output $executable
