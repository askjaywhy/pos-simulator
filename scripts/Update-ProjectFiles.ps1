<#
.SYNOPSIS
  Regenerates POS_Simulator_Code.md (the Claude Project code dump) and gathers the files to upload.

.DESCRIPTION
  From the repo root:   .\scripts\Update-ProjectFiles.ps1
  Optional:             .\scripts\Update-ProjectFiles.ps1 -OutDir D:\somewhere -Yes

  1. Shows the current HEAD, whether there is uncommitted work, and the HEAD of the existing dump.
  2. Asks before creating the new dump (and before dumping uncommitted work).
  3. Keeps the previous dump as POS_Simulator_Code.prev.md.
  4. Runs scripts/make-code-dump.js.
  5. Copies README.md and ARCHITECTURE.txt next to it (the Project keeps them as separate docs).
  6. Opens the folder and prints the upload steps.

  Writes only outside the repo (default %USERPROFILE%\pos-handoff), so nothing here gets committed.
#>
param(
  [string]$OutDir = (Join-Path $env:USERPROFILE 'pos-handoff'),
  [switch]$Yes
)

$ErrorActionPreference = 'Stop'

function Ask([string]$Question) {
  if ($Yes) { return $true }
  $a = Read-Host "$Question [y/N]"
  return $a -match '^(y|yes)$'
}

# Repo root and state
$root = (git rev-parse --show-toplevel 2>$null)
if (-not $root) { throw 'Run this from inside the pos-simulator repo.' }
$root = $root.Trim()
Set-Location $root

$head   = (git rev-parse --short HEAD).Trim()
$subject = (git log -1 --format=%s).Trim()
$dirty  = @(git status --porcelain | Where-Object { $_ -and ($_ -notmatch 'POS_Simulator_Status\.md') })
$unpushed = @(git log --oneline '@{u}..HEAD' 2>$null)

$dump = Join-Path $OutDir 'POS_Simulator_Code.md'
$prev = Join-Path $OutDir 'POS_Simulator_Code.prev.md'

Write-Host ''
Write-Host '=== POS Simulator: update Project files ===' -ForegroundColor Cyan
Write-Host "Repo:      $root"
Write-Host "HEAD:      $head  $subject"
if ($unpushed.Count -gt 0) { Write-Host "Unpushed:  $($unpushed.Count) commit(s) not on origin yet" -ForegroundColor Yellow }

if (Test-Path $dump) {
  $line = Select-String -Path $dump -Pattern '\(HEAD ([0-9a-f]+)' -List | Select-Object -First 1
  $oldHead = if ($line) { $line.Matches[0].Groups[1].Value } else { 'unknown' }
  $oldDate = (Get-Item $dump).LastWriteTime.ToString('yyyy-MM-dd HH:mm')
  Write-Host "Last dump: HEAD $oldHead, written $oldDate"
  if ($oldHead -eq $head -and $dirty.Count -eq 0) {
    Write-Host 'The existing dump is already at this HEAD.' -ForegroundColor Green
  }
} else {
  Write-Host 'Last dump: none in this folder'
}

if ($dirty.Count -gt 0) {
  Write-Host ''
  Write-Host "Uncommitted changes ($($dirty.Count)):" -ForegroundColor Yellow
  $dirty | Select-Object -First 15 | ForEach-Object { Write-Host "  $_" }
  if ($dirty.Count -gt 15) { Write-Host "  ... and $($dirty.Count - 15) more" }
  if (-not (Ask 'The dump will include this uncommitted work. Continue anyway?')) {
    Write-Host 'Stopped. Commit first, then run this again.'; exit 1
  }
}

Write-Host ''
if (-not (Ask "Create a new POS_Simulator_Code.md at $head in $OutDir?")) {
  Write-Host 'Nothing written.'; exit 0
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if (Test-Path $dump) {
  Copy-Item $dump $prev -Force
  Write-Host "Previous dump kept as $prev"
}

node scripts/make-code-dump.js $dump
if ($LASTEXITCODE -ne 0) { throw 'make-code-dump.js failed' }

# The Project keeps these as separate docs (the dump excludes them)
foreach ($f in 'README.md', 'ARCHITECTURE.txt') {
  Copy-Item (Join-Path $root $f) (Join-Path $OutDir $f) -Force
}

# Quick check of what was written
$size    = [math]::Round((Get-Item $dump).Length / 1KB)
$check   = Select-String -Path $dump -Pattern "HEAD $head" -List
$files   = (Select-String -Path $dump -Pattern '^## ' | Measure-Object).Count - 1
Write-Host ''
Write-Host "Wrote $dump ($size KB, about $files files)" -ForegroundColor Green
if (-not $check) { Write-Host "Warning: the header doesn't show HEAD $head" -ForegroundColor Yellow }

Write-Host ''
Write-Host 'Upload to the Claude Project "POS Simulator":' -ForegroundColor Cyan
Write-Host '  1. claude.ai -> Projects -> POS Simulator -> Files.'
Write-Host '  2. Delete the old POS_Simulator_Code.md, then upload the new one from the folder that just opened.'
Write-Host '  3. Tell Claude "uploaded". Claude checks the HEAD line and syncs the project copies of'
Write-Host '     README.md and ARCHITECTURE.txt from this folder (no need to upload those two).'

Invoke-Item $OutDir
