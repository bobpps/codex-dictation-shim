# Launch the installed desktop app with default-mode network logging for this run only.
# No administrator rights, package changes, or persistent environment changes.
$ErrorActionPreference = 'Stop'

try {
    $desktopPackage = Get-AppxPackage -Name 'OpenAI.Codex' |
        Sort-Object Version -Descending |
        Select-Object -First 1
    if ($null -eq $desktopPackage) {
        throw 'The OpenAI.Codex desktop package is not installed for this Windows user.'
    }

    $desktopManifest = Get-AppxPackageManifest -Package $desktopPackage
    $desktopApplication = @($desktopManifest.Package.Applications.Application) |
        Where-Object { $_.Id -eq 'App' } |
        Select-Object -First 1
    if ($null -eq $desktopApplication -or [string]::IsNullOrWhiteSpace($desktopApplication.Executable)) {
        throw 'Cannot find the desktop application executable in its package manifest.'
    }

    $desktopRoot = [IO.Path]::GetFullPath($desktopPackage.InstallLocation).TrimEnd('\') + '\'
    $desktopExecutable = [IO.Path]::GetFullPath((Join-Path $desktopRoot $desktopApplication.Executable))
    if (-not $desktopExecutable.StartsWith($desktopRoot, [StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $desktopExecutable -PathType Leaf)) {
        throw 'The manifest executable is missing or outside the installed package.'
    }

    $networkReader = Join-Path $PSScriptRoot 'scripts/read-desktop-netlog.mjs'
    if (-not (Test-Path -LiteralPath $networkReader -PathType Leaf)) {
        throw 'Keep this launcher in the project root beside the scripts directory.'
    }
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction Stop
    $networkDirectory = Join-Path $PSScriptRoot 'logs'
    New-Item -ItemType Directory -Path $networkDirectory -Force | Out-Null
    $networkLog = Join-Path $networkDirectory ('desktop-net-' + [Guid]::NewGuid().ToString('N') + '.log')

    Write-Host 'Desktop network diagnostic launcher'
    Write-Host ('Installed version: ' + $desktopPackage.Version)
    Write-Host 'Network metadata may contain private URLs and custom headers. Use a short, non-personal test phrase.'
    Write-Host 'Do not share the complete logs. Restart normally after the diagnostic session.'

    while ($true) {
        $desktopProcesses = @(Get-Process | Where-Object {
            $processPath = $_.Path
            $processPath -and $processPath.StartsWith($desktopRoot, [StringComparison]::OrdinalIgnoreCase)
        })
        if ($desktopProcesses.Count -eq 0) { break }
        Write-Host ''
        Write-Host 'The desktop app is still running. Quit it completely, including its tray icon.'
        Write-Host 'This script will not stop your processes.'
        Read-Host 'Press Enter after closing the app (Ctrl+C cancels)' | Out-Null
    }

    $desktopLaunch = New-Object System.Diagnostics.ProcessStartInfo
    $desktopLaunch.FileName = $desktopExecutable
    $desktopLaunch.WorkingDirectory = Split-Path -Parent $desktopExecutable
    $desktopLaunch.UseShellExecute = $false
    $desktopLaunch.EnvironmentVariables['CODEX_MAX_LOG_LEVEL'] = 'info'
    # Only the default capture mode. Never enable IncludeSensitive or Everything.
    $desktopLaunch.Arguments = '--log-net-log="' + $networkLog + '" --net-log-capture-mode=Default'
    $desktopProcess = [Diagnostics.Process]::Start($desktopLaunch)
    if ($null -eq $desktopProcess) { throw 'Windows did not return a launched process.' }

    Write-Host ''
    Write-Host ('Launched process ' + $desktopProcess.Id + ' with default-mode network capture.')
    Write-Host ('Private capture: ' + $networkLog)
    Write-Host 'Dictate one short test phrase and wait for its text to appear.'
    Write-Host 'Then quit the desktop app completely so Chromium finishes the capture.'
    Read-Host 'Press Enter after quitting the app' | Out-Null
    $remainingProcesses = @(Get-Process | Where-Object {
        $processPath = $_.Path
        $processPath -and $processPath.StartsWith($desktopRoot, [StringComparison]::OrdinalIgnoreCase)
    })
    if ($remainingProcesses.Count -gt 0) {
        throw 'The desktop app is still running. Close it before reading the capture.'
    }
    if (-not (Test-Path -LiteralPath $networkLog -PathType Leaf)) {
        throw 'No network capture was created. The desktop launcher may not have forwarded the switches.'
    }
    & $nodeCommand.Source $networkReader $networkLog
    if ($LASTEXITCODE -ne 0) { throw 'The capture reader failed. Raw contents were not printed.' }
    Write-Host 'Capture remains private in logs/. A normal app launch does not enable capture.'
    Read-Host 'Press Enter to close this launcher' | Out-Null
} catch {
    Write-Host ''
    Write-Host ('Launch failed: ' + $_.Exception.Message) -ForegroundColor Red
    Read-Host 'Press Enter to close this launcher' | Out-Null
    exit 1
}
