# Second Brain Starter: Windows update & remove Obsidian. Review before running.
# Updates an existing vault from Vercel (preserving personal notes) and uninstalls Obsidian.
[CmdletBinding()]
param(
  [string]$Vault = ''
)
$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host '=== Second Brain Starter v1.3.0 - Windows Update ===' -ForegroundColor Cyan
Write-Host 'Personal Markdown notes will NOT be modified or deleted.' -ForegroundColor Gray
Write-Host ''

# 1. Optional vault update
if (-not $Vault -and (Test-Path (Join-Path (Get-Location) 'brain.config.json'))) {
  $Vault = (Get-Location).Path
}
if (-not $Vault) {
  $inputPath = Read-Host 'Path to your Second Brain folder to update (press Enter to skip vault update)'
  if ($inputPath) { $Vault = $inputPath.Trim('"').Trim() }
}

if ($Vault) {
  if (Test-Path (Join-Path $Vault 'brain.config.json')) {
    Write-Host "Updating Second Brain system files in: $Vault" -ForegroundColor Green
    Push-Location $Vault
    try {
      if (Get-Command npm.cmd -ErrorAction SilentlyContinue) {
        & npm.cmd run update
      } elseif (Get-Command node -ErrorAction SilentlyContinue) {
        & node _system/scripts/brain.mjs update
      } else {
        Write-Warning 'Node.js/npm not found in PATH. Skipping vault update.'
      }
    } finally {
      Pop-Location
    }
  } else {
    Write-Warning "brain.config.json not found in '$Vault'. Skipping vault update."
  }
}

# 2. Uninstall Obsidian
Write-Host ''
Write-Host 'Checking for Obsidian installation...' -ForegroundColor Cyan
$uninstalled = $false

if (Get-Command winget -ErrorAction SilentlyContinue) {
  & winget list --id Obsidian.Obsidian --exact --accept-source-agreements 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) {
    Write-Host 'Uninstalling Obsidian via WinGet...' -ForegroundColor Yellow
    & winget uninstall --id Obsidian.Obsidian --exact --accept-source-agreements
    if ($LASTEXITCODE -eq 0) { $uninstalled = $true }
  }
}

if (-not $uninstalled) {
  $uninstallers = @(
    (Join-Path $env:LOCALAPPDATA 'Obsidian\Uninstall Obsidian.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Obsidian\Uninstall Obsidian.exe'),
    (Join-Path $env:ProgramFiles 'Obsidian\Uninstall Obsidian.exe')
  )
  foreach ($exe in $uninstallers) {
    if (Test-Path $exe) {
      Write-Host "Running Obsidian uninstaller: $exe" -ForegroundColor Yellow
      Start-Process -FilePath $exe -Wait
      $uninstalled = $true
      break
    }
  }
}

if ($uninstalled) {
  Write-Host 'Obsidian uninstalled successfully. Your Markdown notes remain intact.' -ForegroundColor Green
} else {
  Write-Host 'Obsidian was not found on this machine (or already uninstalled).' -ForegroundColor Gray
}

Write-Host ''
Write-Host 'Done!' -ForegroundColor Cyan
