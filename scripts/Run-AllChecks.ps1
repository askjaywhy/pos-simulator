<#
.SYNOPSIS
  Runs every test suite of the POS simulator and the QA lab, and prints one summary table.

.DESCRIPTION
  Each suite's full output goes to a log file under test-results\checks\<timestamp>\ (git-ignored),
  not to the screen. At the end you get one row per suite: what was expected, what the log says,
  PASS / FAIL, and the log file to open when something failed.

  Needs: the backend running on :3001 (restart it after a code change), and Docker Desktop with the
  lab up (lab\Start-Lab.ps1) for the lab rows. Use -SkipLab to run only test:ready, Newman and the
  producer unit tests.

.EXAMPLE
  .\scripts\Run-AllChecks.ps1
  .\scripts\Run-AllChecks.ps1 -SkipLab
  .\scripts\Run-AllChecks.ps1 -Expect @{ Ready = 341; NewmanRequests = 138; NewmanAssertions = 682 }
#>
param(
  [switch]$SkipLab,
  [switch]$NoRebuild,          # skip 'docker compose up -d --build tx-producer tx-sinks' and verify's --build
  [hashtable]$Expect = @{}
)

$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logDir = Join-Path $repo "test-results\checks\$stamp"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

# Expected results (current as of the incremental-auth change). Override any with -Expect.
$exp = @{
  Ready = 341; NewmanRequests = 138; NewmanAssertions = 682; ProducerUnit = 18
  Java = 110; Fraud = 44; Verify = 54
}
foreach ($k in $Expect.Keys) { $exp[$k] = $Expect[$k] }

$rows = New-Object System.Collections.Generic.List[object]

function Add-Row($suite, $expected, $actual, $ok, $log) {
  $rows.Add([pscustomobject]@{
    Suite    = $suite
    Expected = $expected
    Actual   = $actual
    Result   = $(if ($ok) { 'PASS' } else { 'FAIL' })
    Log      = $(if ($log) { Split-Path -Leaf $log } else { '' })
  })
}

# Runs a command in a folder, writes all its output (stdout + stderr) to a log, returns the text.
function Invoke-Step($name, $folder, [scriptblock]$cmd) {
  $log = Join-Path $logDir "$name.log"
  Write-Host ("  running {0,-18} ... " -f $name) -NoNewline
  $t = Get-Date
  Push-Location $folder
  try { & $cmd *>&1 | Out-File -FilePath $log -Encoding utf8 } finally { Pop-Location }
  $code = $LASTEXITCODE
  Write-Host ("done in {0:n0}s (exit {1})" -f ((Get-Date) - $t).TotalSeconds, $code)
  return @{ Text = (Get-Content $log -Raw); Log = $log; Exit = $code }
}

function Last-Match($text, $pattern) {
  $m = [regex]::Matches($text, $pattern)
  if ($m.Count -gt 0) { return $m[$m.Count - 1] } else { return $null }
}

Write-Host "`nPOS simulator: all checks  (logs: $logDir)`n"

# 0. Backend up?
try {
  $h = Invoke-RestMethod 'http://localhost:3001/api/health' -TimeoutSec 5
  Write-Host "  backend: $($h.status), test-card expiry $($h.test_card_exp)"
} catch {
  Write-Host "  backend is not answering on :3001. Start it (node server.js in backend) and run this again." -ForegroundColor Red
  exit 2
}

# 1. Playwright ready suite
$r = Invoke-Step 'test-ready' (Join-Path $repo 'tests') { npm run test:ready }
$p = Last-Match $r.Text '(\d+) passed'
$f = Last-Match $r.Text '(\d+) failed'
$fl = Last-Match $r.Text '(\d+) flaky'
$passed = if ($p) { [int]$p.Groups[1].Value } else { 0 }
$failed = if ($f) { [int]$f.Groups[1].Value } else { 0 }
$actual = "$passed passed" + $(if ($failed) { ", $failed failed" } else { '' }) + $(if ($fl) { ", $($fl.Groups[1].Value) flaky" } else { '' })
Add-Row 'Playwright test:ready' "$($exp.Ready) passed" $actual ($passed -eq $exp.Ready -and $failed -eq 0 -and -not $fl) $r.Log

# 2. Newman (data-driven, as CI runs it)
$r = Invoke-Step 'newman' (Join-Path $repo 'tests') { npm run test:newman }
$req = Last-Match $r.Text 'requests\D+(\d+)\D+(\d+)'
$asr = Last-Match $r.Text 'assertions\D+(\d+)\D+(\d+)'
if ($req -and $asr) {
  $rq = [int]$req.Groups[1].Value; $rqf = [int]$req.Groups[2].Value
  $as = [int]$asr.Groups[1].Value; $asf = [int]$asr.Groups[2].Value
  $ok = $rq -eq $exp.NewmanRequests -and $as -eq $exp.NewmanAssertions -and $rqf -eq 0 -and $asf -eq 0
  Add-Row 'Newman (cards.csv)' "$($exp.NewmanRequests) req / $($exp.NewmanAssertions) asr, 0 failed" "$rq req / $as asr, $($rqf + $asf) failed" $ok $r.Log
} else {
  Add-Row 'Newman (cards.csv)' "$($exp.NewmanRequests) req / $($exp.NewmanAssertions) asr" 'no summary table found' $false $r.Log
}

# 3. Producer unit tests (lab\services)
$r = Invoke-Step 'producer-unit' (Join-Path $repo 'lab\services') { npm test }
# node --test prints '# pass 18' (TAP) or 'i pass 18' (spec reporter, Node 22+): match either
$p = Last-Match $r.Text '(?m)^\S*\s*pass (\d+)\s*$'
$f = Last-Match $r.Text '(?m)^\S*\s*fail (\d+)\s*$'
$pp = if ($p) { [int]$p.Groups[1].Value } else { 0 }
$ff = if ($f) { [int]$f.Groups[1].Value } else { -1 }
Add-Row 'Producer unit tests' "$($exp.ProducerUnit) pass, 0 fail" "$pp pass, $ff fail" ($pp -eq $exp.ProducerUnit -and $ff -eq 0) $r.Log

if (-not $SkipLab) {
  $lab = Join-Path $repo 'lab'

  # 4. Rebuild the pipeline services so they run the current code
  if (-not $NoRebuild) {
    $r = Invoke-Step 'lab-rebuild' $lab { docker compose up -d --build tx-producer tx-sinks }
    Add-Row 'Lab rebuild (producer, sinks)' 'exit 0' "exit $($r.Exit)" ($r.Exit -eq 0) $r.Log
  }

  # 5. Java suite (REST Assured, Cucumber, Selenium, SOAP)
  $r = Invoke-Step 'java-tests' $lab { docker compose run --rm java-tests }
  # The last 'Tests run' line is Maven's Results total (the per-class lines come before it)
  $j = Last-Match $r.Text 'Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)'
  if ($j) {
    $run = [int]$j.Groups[1].Value; $bad = [int]$j.Groups[2].Value + [int]$j.Groups[3].Value
    Add-Row 'Java suite' "$($exp.Java) run, 0 failed" "$run run, $bad failed/errors, $($j.Groups[4].Value) skipped" ($run -eq $exp.Java -and $bad -eq 0) $r.Log
  } else {
    Add-Row 'Java suite' "$($exp.Java) run" 'no Results line found' $false $r.Log
  }

  # 6. Fraud scenarios and 7. pipeline verify: both end with ALL n CHECKS PASSED or n of m FAILED
  foreach ($s in @(
      @{ Name = 'fraud-scenarios'; Label = 'Fraud scenarios'; Exp = $exp.Fraud; Cmd = { docker compose run --rm fraud-scenarios } },
      @{ Name = 'verify'; Label = 'Lab verify'; Exp = $exp.Verify; Cmd = $(if ($NoRebuild) { { docker compose run --rm verify } } else { { docker compose run --rm --build verify } }) })) {
    $r = Invoke-Step $s.Name $lab $s.Cmd
    $all = Last-Match $r.Text 'ALL (\d+) CHECKS PASSED'
    $some = Last-Match $r.Text '(\d+) of (\d+) CHECKS FAILED'
    if ($all) {
      $n = [int]$all.Groups[1].Value
      Add-Row $s.Label "$($s.Exp)/$($s.Exp)" "$n/$n" ($n -eq $s.Exp) $r.Log
    } elseif ($some) {
      Add-Row $s.Label "$($s.Exp)/$($s.Exp)" "$($some.Groups[1].Value) of $($some.Groups[2].Value) FAILED" $false $r.Log
    } else {
      $err = Last-Match $r.Text '(?:VERIFY ERROR|ERROR|Error): ([^\r\n]+)'
      $why = if ($err) { $err.Value.Trim() } else { "no result line (exit $($r.Exit))" }
      Add-Row $s.Label "$($s.Exp)/$($s.Exp)" $why $false $r.Log
    }
  }
}

# Summary
Write-Host ''
$rows | Format-Table -AutoSize | Out-String -Width 200 | Write-Host
$failedRows = @($rows | Where-Object Result -eq 'FAIL')
$summary = Join-Path $logDir 'SUMMARY.txt'
$rows | Format-Table -AutoSize | Out-String -Width 200 | Out-File $summary -Encoding utf8
if ($failedRows.Count -eq 0) {
  Write-Host "ALL $($rows.Count) SUITES MATCH. Paste this table into the chat." -ForegroundColor Green
  exit 0
} else {
  Write-Host "$($failedRows.Count) of $($rows.Count) SUITES DO NOT MATCH. Open the logs named above (in $logDir)." -ForegroundColor Red
  exit 1
}
