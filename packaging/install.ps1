$ErrorActionPreference = 'Stop'
# Keep identity and settings in their separate per-user data directory.
$appRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs/VibeScreen'))
$bin = Join-Path $appRoot 'app'
New-Item -ItemType Directory -Force -Path $appRoot | Out-Null
$lock = [IO.File]::Open((Join-Path $appRoot 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $exe = Join-Path $bin 'VibeScreen.exe'
    foreach ($process in (Get-Process -ErrorAction Stop | Where-Object ProcessName -eq 'VibeScreen')) {
        $path = $process.Path
        if (!$path -and $process.HasExited) { continue }
        if (!$path) { throw "Could not verify VibeScreen process $($process.Id). Exit it before updating." }
        if ($path -eq $exe) { throw 'Exit VibeScreen from the system tray before updating.' }
    }
    $stage = Join-Path $appRoot ('stage-' + [guid]::NewGuid().ToString('N'))
    $prior = Join-Path $appRoot ('previous-' + [guid]::NewGuid().ToString('N'))
    $shortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'VibeScreen.lnk'
    $shortcutBackup = "$stage.lnk"
    $shortcutTouched = $false
    $swapped = $false
    $registrations = [Collections.Generic.List[object]]::new()

    function Set-RegistrationValue($Path, $Name, $Value) {
        if (!(Test-Path -LiteralPath $Path)) {
            New-Item -Path $Path | Out-Null
            $registrations.Add(@{ Path = $Path; Name = $null })
        }
        $key = Get-Item -LiteralPath $Path
        try {
            $change = @{ Path = $Path; Name = $Name; Present = $key.GetValueNames() -contains $Name }
            if ($change.Present) {
                $change.Value = $key.GetValue($Name, $null, 'DoNotExpandEnvironmentNames')
                $change.Kind = $key.GetValueKind($Name)
            }
            $registrations.Add($change)
        } finally { $key.Close() }
        New-ItemProperty $Path -Name $Name -Value $Value -PropertyType String -Force | Out-Null
    }

    try {
        New-Item -ItemType Directory -Path $stage | Out-Null
        Get-ChildItem -LiteralPath $PSScriptRoot | Where-Object Name -ne 'install.ps1' | Copy-Item -Destination $stage -Recurse
        if (Test-Path -LiteralPath $bin) { Move-Item -LiteralPath $bin -Destination $prior }
        Move-Item -LiteralPath $stage -Destination $bin
        $swapped = $true
        $run = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Run'
        $shell = New-Object -ComObject WScript.Shell
        if (Test-Path -LiteralPath $shortcutPath -PathType Leaf) { Copy-Item -LiteralPath $shortcutPath -Destination $shortcutBackup }
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = $exe
        $shortcut.WorkingDirectory = $bin
        $shortcutTouched = $true
        $shortcut.Save()
        $uninstall = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/VibeScreen'
        Set-RegistrationValue $uninstall DisplayName VibeScreen
        Set-RegistrationValue $uninstall DisplayVersion '0.1.3'
        Set-RegistrationValue $uninstall DisplayIcon $exe
        Set-RegistrationValue $uninstall UninstallString ('powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "' + (Join-Path $bin 'uninstall.ps1') + '"')
        Set-RegistrationValue $run VibeScreen ('"' + $exe + '" -background')
    } catch {
        $failure = $_.Exception
        $rollbackErrors = [Collections.Generic.List[Exception]]::new()
        try {
            if ($swapped -and (Test-Path -LiteralPath $bin)) { Move-Item -LiteralPath $bin -Destination $stage }
            if (Test-Path -LiteralPath $prior) { Move-Item -LiteralPath $prior -Destination $bin }
        } catch { $rollbackErrors.Add($_.Exception) }
        if ($shortcutTouched) {
            try {
                if (Test-Path -LiteralPath $shortcutBackup) { Move-Item -LiteralPath $shortcutBackup -Destination $shortcutPath -Force }
                elseif (Test-Path -LiteralPath $shortcutPath) { Remove-Item -LiteralPath $shortcutPath }
            } catch { $rollbackErrors.Add($_.Exception) }
        }
        for ($i = $registrations.Count - 1; $i -ge 0; --$i) {
            $change = $registrations[$i]
            try {
                if (!(Test-Path -LiteralPath $change.Path)) { continue }
                if ($change.Present) {
                    New-ItemProperty $change.Path -Name $change.Name -Value $change.Value -PropertyType $change.Kind -Force | Out-Null
                    continue
                }
                $key = Get-Item -LiteralPath $change.Path
                try {
                    $names = $key.GetValueNames()
                    $empty = !$names.Count -and !$key.SubKeyCount
                } finally { $key.Close() }
                if ($null -eq $change.Name) {
                    if ($empty) { Remove-Item -LiteralPath $change.Path }
                } elseif ($names -contains $change.Name) {
                    Remove-ItemProperty -LiteralPath $change.Path -Name $change.Name
                }
            } catch { $rollbackErrors.Add($_.Exception) }
        }
        if ($rollbackErrors.Count) {
            $rollbackErrors.Insert(0, $failure)
            throw [AggregateException]::new('VibeScreen installation failed and could not be fully rolled back.', $rollbackErrors.ToArray())
        }
        throw
    } finally {
        if ((Test-Path -LiteralPath $stage) -and ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($stage)) -eq $appRoot)) {
            try { Remove-Item -LiteralPath $stage -Recurse -Force } catch { Write-Warning $_.Exception.Message }
        }
    }
    if (Test-Path -LiteralPath $shortcutBackup) { Remove-Item -LiteralPath $shortcutBackup }
    if ((Test-Path -LiteralPath $prior) -and ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($prior)) -eq $appRoot)) { Remove-Item -LiteralPath $prior -Recurse -Force }
    Start-Process -FilePath $exe -WorkingDirectory $bin -WindowStyle Hidden
} finally { $lock.Dispose() }
