$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot ('.sdk-test-' + [guid]::NewGuid().ToString('N'))
$native = Join-Path $root 'native'
$deps = Join-Path $root '.deps'
$output = Join-Path $root 'output'
$cache = Join-Path $deps 'libwebrtc.m150.7871.06/libwebrtc-x64-release'
$archiveContent = Join-Path $root 'archive/libwebrtc-x64-release'
$fixturePreviousTargetArch = $env:VSCMD_ARG_TGT_ARCH
try {
    $env:VSCMD_ARG_TGT_ARCH = $null
    New-Item -ItemType Directory -Path $native, (Join-Path $cache 'lib'), (Join-Path $archiveContent 'lib') -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../build.ps1') -Destination $native
    Set-Content -LiteralPath (Join-Path $cache 'lib/libwebrtc.dll.lib') -Value 'stale import library'
    Set-Content -LiteralPath (Join-Path $cache 'lib/libwebrtc.dll') -Value 'stale runtime'
    Set-Content -LiteralPath (Join-Path $cache 'LICENSE') -Value 'stale license'
    Set-Content -LiteralPath (Join-Path $archiveContent 'lib/libwebrtc.dll.lib') -Value 'verified import library'
    Set-Content -LiteralPath (Join-Path $archiveContent 'lib/libwebrtc.dll') -Value 'verified runtime'
    Set-Content -LiteralPath (Join-Path $archiveContent 'LICENSE') -Value 'verified license'
    Compress-Archive -LiteralPath $archiveContent -DestinationPath (Join-Path $deps 'libwebrtc-win-x64-release.zip')
    $knownHashes = @{
        'libwebrtc-win-x64-release.zip' = '2A761095ADAAB51415D7C669E85DF8E71D9AEB0D8199475FB8A88444AF994179'
        'nlohmann-json-3.12.0.hpp' = 'AAF127C04CB31C406E5B04A63F1AE89369FCCDE6D8FA7CDDA1ED4F32DFC5DE63'
        'nlohmann-json-LICENSE.txt' = '46A65CFFD1EA955132D95A8DD921640714A8D6B537D2E4E482D31145AE95B603'
        'libwebrtc-NOTICE.txt' = '424FB28C10652969FF75122DAABF4155B8A50E93133C02B1B1E705BFE146038A'
        'upstream-webrtc-LICENSE.txt' = 'AB00A482B6A3902E40211B43C5D0441962EA99B6CC7C25C0F243FA270B78D482'
    }
    foreach ($name in $knownHashes.Keys) {
        $file = Join-Path $deps $name
        if (!(Test-Path -LiteralPath $file)) { Set-Content -LiteralPath $file -Value 'fixture' }
    }
    function Get-FileHash($LiteralPath, $Algorithm) {
        [pscustomobject]@{ Hash = $knownHashes[[IO.Path]::GetFileName($LiteralPath)] }
    }
    $fixtureCompilerAvailable = $true
    function Get-Command($Name, $CommandType) {
        if ($Name -ne 'cl.exe') { throw "Unexpected tool lookup $Name" }
        if ($fixtureCompilerAvailable -or $env:VSCMD_ARG_TGT_ARCH -eq 'x64') {
            [pscustomobject]@{ Source = { $global:LASTEXITCODE = 0 } }
        }
    }
    function Test-Path($LiteralPath, $PathType = 'Any') {
        if ([IO.Path]::GetFileName($LiteralPath) -eq 'vswhere.exe') { return $false }
        Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath -PathType $PathType
    }
    function Invoke-WebRequest { throw 'The local SDK fixture does not permit downloads' }

    & (Join-Path $native 'build.ps1') -OutputDirectory $output | Out-Null
    if ((Get-Content -LiteralPath (Join-Path $output 'libwebrtc.dll') -Raw).Trim() -ne 'verified runtime') {
        throw 'Native build copied a cached runtime instead of the verified archive runtime'
    }
    'SDK cache behavior passed'

    $fixtureCompilerAvailable = $false
    $portableDirectory = Join-Path $deps 'msvc'
    New-Item -Path $portableDirectory -ItemType Directory | Out-Null
    $portable = Join-Path $portableDirectory 'setup_x64.bat'
    Set-Content -LiteralPath $portable -Value '@set VSCMD_ARG_TGT_ARCH=x64'
    $implicitError = try { & (Join-Path $native 'build.ps1') -OutputDirectory $output } catch { $_ }
    if ($implicitError.Exception.Message -notlike 'Install the x64 C++ tools*') { throw 'Native build used the implicit portable toolchain' }
    & (Join-Path $native 'build.ps1') -OutputDirectory $output -ToolchainScript $portable | Out-Null
    if ($env:VSCMD_ARG_TGT_ARCH -ne 'x64') { throw 'Native build did not initialize the explicitly selected toolchain' }
    'Portable toolchain selection behavior passed'
} finally {
    $env:VSCMD_ARG_TGT_ARCH = $fixturePreviousTargetArch
    if (Test-Path -LiteralPath $root) {
        $resolved = (Resolve-Path -LiteralPath $root).Path
        if ([IO.Path]::GetDirectoryName($resolved) -ne $PSScriptRoot) { throw 'Unexpected test directory' }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
