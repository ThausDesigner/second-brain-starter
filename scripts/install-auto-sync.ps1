<#
.SYNOPSIS
    Installs, inspects, or removes the silent 5-minute Windows Task Scheduler job (BrainAutoSync).
.EXAMPLE
    .\_system\scripts\install-auto-sync.ps1
    .\_system\scripts\install-auto-sync.ps1 -Status
    .\_system\scripts\install-auto-sync.ps1 -Uninstall
#>

param(
    [switch]$Uninstall,
    [switch]$Status,
    [int]$IntervalMinutes = 5
)

$ErrorActionPreference = 'Stop'
$taskName = 'BrainAutoSync'
$syncScript = Join-Path $PSScriptRoot 'auto-sync-brain.ps1'
$vbsLauncher = Join-Path $PSScriptRoot 'auto-sync-brain.vbs'
$logPath = Join-Path $HOME '.brain-sync.log'

if ($Status) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -eq $task) {
        Write-Host "[INFO] Task '$taskName' is not installed." -ForegroundColor Yellow
    } else {
        $info = Get-ScheduledTaskInfo -TaskName $taskName
        Write-Host "[OK] Task '$taskName' installed. State: $($task.State)" -ForegroundColor Green
        Write-Host "     Last run : $($info.LastRunTime)"
        Write-Host "     Next run : $($info.NextRunTime)"
        Write-Host "     Exit code: $($info.LastTaskResult)"
    }
    if (Test-Path $logPath) {
        Write-Host "`nRecent log ($logPath):" -ForegroundColor Cyan
        Get-Content -Path $logPath -Tail 10
    }
    exit 0
}

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "[OK] Task '$taskName' removed." -ForegroundColor Green
    } else {
        Write-Host "[INFO] Task '$taskName' was not installed." -ForegroundColor Yellow
    }
    exit 0
}

if (-not (Test-Path $syncScript) -or -not (Test-Path $vbsLauncher)) {
    Write-Error "Required auto-sync scripts not found in $PSScriptRoot"
    exit 1
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($null -ne $existing) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$action = New-ScheduledTaskAction `
    -Execute 'wscript.exe' `
    -Argument "//B //Nologo `"$vbsLauncher`""

$trigger = New-ScheduledTaskTrigger `
    -Once `
    -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description "Silently pulls remote Second Brain updates every $IntervalMinutes minutes." | Out-Null

Write-Host "[OK] Task '$taskName' installed (every $IntervalMinutes min, 100% hidden via wscript.exe)." -ForegroundColor Green
