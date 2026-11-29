$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot ('.install-test-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $root 'source'
$registry = @{}
$run = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Run'
$uninstall = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/VibeScreen'
$fixtureShortcut = Join-Path $root 'VibeScreen.lnk'
$priorLocalData = $env:LOCALAPPDATA
$priorTemp = $env:TEMP

function Get-Process {
    if ($fixtureUnknownProcess) { [pscustomobject]@{ ProcessName = 'VibeScreen'; Id = 42; Path = $null; HasExited = $false } }
}
function Start-Process { throw 'The test must not start VibeScreen' }
function Test-Path($LiteralPath, $PathType) {
    if ($LiteralPath -eq $run -or $LiteralPath -eq $uninstall) { return $registry.ContainsKey($LiteralPath) }
    if ([IO.Path]::GetFileName($LiteralPath) -eq 'VibeScreen.lnk') { $LiteralPath = $fixtureShortcut }
    Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath
}
function New-Item($ItemType, $Path, [switch]$Force) {
    if ($Path -eq $run -or $Path -eq $uninstall) { $registry[$Path] = @{}; return }
    Microsoft.PowerShell.Management\New-Item -ItemType $ItemType -Path $Path -Force:$Force
}
function Get-Item($LiteralPath) {
    if ($LiteralPath -ne $run -and $LiteralPath -ne $uninstall) { throw 'Unexpected registry read in fixture' }
    $key = [pscustomobject]@{ Values = $registry[$LiteralPath]; SubKeyCount = 0 }
    $key | Add-Member -MemberType ScriptMethod -Name GetValueNames -Value { @($this.Values.Keys) }
    $key | Add-Member -MemberType ScriptMethod -Name GetValue -Value { param($name) $this.Values[$name] }
    $key | Add-Member -MemberType ScriptMethod -Name GetValueKind -Value { 'String' }
    $key | Add-Member -MemberType ScriptMethod -Name Close -Value {}
    $key
}
function New-ItemProperty($Path, $Name, $Value, $PropertyType, [switch]$Force) {
    if ($Path -ne $run -and $Path -ne $uninstall) { throw 'Unexpected registry write in fixture' }
    if ($Name -eq 'UninstallString' -and $Value -like 'powershell.exe*') { throw [UnauthorizedAccessException]::new('synthetic registry write failure') }
    $registry[$Path][$Name] = $Value
}
function Set-ItemProperty($Path, $Name, $Value) { New-ItemProperty $Path $Name $Value }
function Remove-ItemProperty($LiteralPath, $Name, $ErrorAction) {
    if ($LiteralPath -ne $run -and $LiteralPath -ne $uninstall) { throw 'Unexpected registry removal in fixture' }
    if ($testUninstall) {
        if ($ErrorAction -ne 'SilentlyContinue') { throw [UnauthorizedAccessException]::new('synthetic startup removal failure') }
        return
    }
    $registry[$LiteralPath].Remove($Name)
}
function New-Object($ComObject) {
    if ($ComObject -ne 'WScript.Shell') { throw 'Unexpected COM object in fixture' }
    $shell = [pscustomobject]@{}
    $shell | Add-Member -MemberType ScriptMethod -Name CreateShortcut -Value {
        $link = [pscustomobject]@{ TargetPath = ''; WorkingDirectory = ''; Path = $fixtureShortcut }
        $link | Add-Member -MemberType ScriptMethod -Name Save -Value { Set-Content -LiteralPath $this.Path -Value 'new shortcut' }
        $link
    }
    $shell
}
function Copy-Item {
    [CmdletBinding()]
    param([Parameter(ValueFromPipeline=$true)]$InputObject, [string[]]$LiteralPath, [string]$Destination, [switch]$Recurse)
    process {
        if ($InputObject) { $LiteralPath = @($InputObject.FullName) }
        foreach ($path in $LiteralPath) {
            if ([IO.Path]::GetFileName($path) -eq 'VibeScreen.lnk') { $path = $fixtureShortcut }
            Microsoft.PowerShell.Management\Copy-Item -LiteralPath $path -Destination $Destination -Recurse:$Recurse
        }
    }
}
function Move-Item($LiteralPath, $Destination, [switch]$Force) {
    if ([IO.Path]::GetFileName($Destination) -eq 'VibeScreen.lnk') { $Destination = $fixtureShortcut }
    foreach ($path in $LiteralPath, $Destination) {
        if (![IO.Path]::GetFullPath($path).StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected move in fixture' }
    }
    Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination -Force:$Force
}
function Remove-Item($LiteralPath, [switch]$Recurse, [switch]$Force) {
    if ($LiteralPath -eq $run -or $LiteralPath -eq $uninstall) { $registry.Remove($LiteralPath); return }
    if ([IO.Path]::GetFileName($LiteralPath) -eq 'VibeScreen.lnk') { $LiteralPath = $fixtureShortcut }
    $absolute = [IO.Path]::GetFullPath($LiteralPath)
    if (!$absolute.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected deletion in fixture' }
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath $absolute -Recurse:$Recurse -Force:$Force
}

try {
    $env:LOCALAPPDATA = $root
    $env:TEMP = $root
    New-Item -Path $source -ItemType Directory -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../install.ps1'), (Join-Path $PSScriptRoot '../uninstall.ps1') -Destination $source
    Set-Content -LiteralPath (Join-Path $source 'VibeScreen.exe') -Value 'synthetic package'
    $testUninstall = $false
    $installError = try { & (Join-Path $source 'install.ps1') } catch { $_ }
    if ($installError.Exception.Message -notlike '*synthetic registry write failure*') { throw 'The installer did not return the registration error' }
    if ($registry.ContainsKey($run) -and $registry[$run].ContainsKey('VibeScreen')) { throw 'Failed first install left automatic startup registered' }
    if ($registry.ContainsKey($uninstall)) { throw 'Failed first install left uninstall registration' }
    if (Test-Path -LiteralPath $fixtureShortcut) { throw 'Failed first install left a Start menu shortcut' }
    $app = Join-Path $root 'Programs/VibeScreen/app'
    if (Test-Path -LiteralPath $app) { throw 'Failed first install left installed binaries' }
    'First-install rollback passed'

    New-Item -Path $app -ItemType Directory -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $source 'uninstall.ps1') -Destination $app
    Set-Content -LiteralPath (Join-Path $app 'VibeScreen.exe') -Value 'old executable'
    Set-Content -LiteralPath $fixtureShortcut -Value 'old shortcut'
    $registry[$run] = @{ VibeScreen = 'old-run' }
    $registry[$uninstall] = @{ DisplayName = 'old-name'; UninstallString = 'old-uninstall'; LocalValue = 'keep' }
    $installError = try { & (Join-Path $source 'install.ps1') } catch { $_ }
    if ($installError.Exception.Message -notlike '*synthetic registry write failure*') { throw 'The update did not return the registration error' }
    if ((Get-Content -LiteralPath (Join-Path $app 'VibeScreen.exe')) -ne 'old executable' -or
        (Get-Content -LiteralPath $fixtureShortcut) -ne 'old shortcut' -or $registry[$run].VibeScreen -ne 'old-run' -or
        $registry[$uninstall].DisplayName -ne 'old-name' -or $registry[$uninstall].UninstallString -ne 'old-uninstall' -or
        $registry[$uninstall].LocalValue -ne 'keep' -or $registry[$uninstall].ContainsKey('DisplayVersion')) {
        throw 'A failed update did not restore the prior executable, shortcut and registration'
    }
    'Update rollback passed'

    $testUninstall = $true
    $uninstallError = try { & (Join-Path $app 'uninstall.ps1') } catch { $_ }
    if (!$uninstallError -or $uninstallError.Exception.Message -notlike '*synthetic startup removal failure*') { throw 'Uninstall suppressed a startup registry deletion error' }
    if (!(Test-Path -LiteralPath $app) -or !$registry.ContainsKey($uninstall)) { throw 'Uninstall removed the recovery path after a startup registry deletion error' }
    'Uninstall startup error behavior passed'

    $fixtureUnknownProcess = $true
    foreach ($script in (Join-Path $source 'install.ps1'), (Join-Path $app 'uninstall.ps1')) {
        $processError = try { & $script } catch { $_ }
        if ($processError.Exception.Message -notlike '*Could not verify*process 42*') { throw 'Setup ignored an unverifiable VibeScreen process' }
    }
    if ((Get-Content -LiteralPath (Join-Path $app 'VibeScreen.exe')) -ne 'old executable' -or $registry[$run].VibeScreen -ne 'old-run') {
        throw 'Setup changed the installation before verifying that VibeScreen was closed'
    }
    'Process verification failure behavior passed'
} finally {
    $env:LOCALAPPDATA = $priorLocalData
    $env:TEMP = $priorTemp
    if ((Get-Location).Path -eq $root) { Set-Location -LiteralPath $PSScriptRoot }
    if (Microsoft.PowerShell.Management\Test-Path -LiteralPath $root) {
        $resolved = (Resolve-Path -LiteralPath $root).Path
        if ([IO.Path]::GetDirectoryName($resolved) -ne $PSScriptRoot) { throw 'Unexpected test directory' }
        Microsoft.PowerShell.Management\Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
