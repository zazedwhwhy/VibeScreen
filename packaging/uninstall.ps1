$ErrorActionPreference = 'Stop'
$expected = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs/VibeScreen/app'))
if ([IO.Path]::GetFullPath($PSScriptRoot) -ne $expected) { throw 'Unexpected installation directory.' }
$lock = [IO.File]::Open((Join-Path ([IO.Path]::GetDirectoryName($expected)) 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $exe = Join-Path $expected 'VibeScreen.exe'
    foreach ($process in (Get-Process -ErrorAction Stop | Where-Object ProcessName -eq 'VibeScreen')) {
        $path = $process.Path
        if (!$path -and $process.HasExited) { continue }
        if (!$path) { throw "Could not verify VibeScreen process $($process.Id). Exit it before uninstalling." }
        if ($path -ne $exe) { continue }
        Add-Type -AssemblyName PresentationFramework
        [System.Windows.MessageBox]::Show('Exit VibeScreen from the system tray, then run uninstall again.', 'VibeScreen') | Out-Null
        exit 1
    }
    $run = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Run'
    if (Test-Path -LiteralPath $run) {
        $key = Get-Item -LiteralPath $run
        try { $registered = $key.GetValueNames() -contains 'VibeScreen' } finally { $key.Close() }
        if ($registered) { Remove-ItemProperty -LiteralPath $run -Name VibeScreen -ErrorAction Stop }
    }
    $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'VibeScreen.lnk'
    if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
    Remove-Item -LiteralPath 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/VibeScreen' -Force
    Set-Location -LiteralPath $env:TEMP
    Remove-Item -LiteralPath $expected -Recurse -Force
} finally { $lock.Dispose() }
