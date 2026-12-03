<#
.SYNOPSIS
    Silently pulls remote Git updates for the Second Brain repository (pull-only).
    Never commits, pushes, or overwrites uncommitted local work.
#>

$ErrorActionPreference = 'Stop'
$vaultRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$logPath = Join-Path $HOME '.brain-sync.log'
$maxLogLines = 200

function Write-SyncLog {
    param([string]$Message)
    $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $logPath -Value "[$timestamp] $Message" -Encoding UTF8
    if (Test-Path $logPath) {
        $lines = Get-Content -Path $logPath -ErrorAction SilentlyContinue
        if ($lines.Count -gt $maxLogLines) {
            $lines | Select-Object -Last $maxLogLines | Set-Content -Path $logPath -Encoding UTF8
        }
    }
}

Push-Location $vaultRoot
try {
    $gitDir = Join-Path $vaultRoot '.git'
    if (-not (Test-Path $gitDir)) { exit 0 }
    if ((Test-Path (Join-Path $gitDir 'rebase-merge')) -or
        (Test-Path (Join-Path $gitDir 'rebase-apply')) -or
        (Test-Path (Join-Path $gitDir 'MERGE_HEAD')) -or
        (Test-Path (Join-Path $gitDir 'CHERRY_PICK_HEAD'))) {
        Write-SyncLog 'SKIP: Git operation in progress.'
        exit 0
    }

    $fetchOutput = git fetch origin --quiet 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-SyncLog "WARN: git fetch failed ($fetchOutput)"
        exit 0
    }

    $behindRaw = git rev-list 'HEAD..@{u}' --count 2>$null
    if ($LASTEXITCODE -ne 0) { exit 0 }

    $behind = [int]($behindRaw.Trim())
    if ($behind -eq 0) { exit 0 }

    if (git status --porcelain) {
        Write-SyncLog "PENDING: $behind remote update(s) detected, waiting for clean working tree."
        exit 0
    }

    $pullOutput = git pull --ff-only --quiet 2>&1
    if ($LASTEXITCODE -eq 0) {
        $head = git log -1 --pretty=format:'%h - %s'
        Write-SyncLog "SYNCED: +$behind commit(s) pulled. HEAD: $head"
    } else {
        Write-SyncLog "WARN: fast-forward pull skipped ($pullOutput)"
    }
} catch {
    Write-SyncLog "ERROR: $($_.Exception.Message)"
} finally {
    Pop-Location
}
