# KetCode V5 — Aniket's build script (Windows 11, NORMAL PowerShell, never Administrator).
# Builds the app, then LAUNCHES the built exe with --selftest and --smoke
# (a build that was not launched is not a build). Prints FAILED loudly if anything dies.

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Write-Host "== KetCode build ==" -ForegroundColor Cyan

# 1. deps (first run only)
if (-not (Test-Path "node_modules")) {
  Write-Host "Installing dependencies (first run)..."
  npm install
  if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
}

# 2. renderer (app + overlay bundles)
Write-Host "Bundling renderer..."
node scripts/build-renderer.cjs
if ($LASTEXITCODE -ne 0) { throw "renderer build failed" }

# 3. unit tests (temp dirs only, never touch real data)
Write-Host "Running unit tests..."
npx vitest run --reporter=dot
if ($LASTEXITCODE -ne 0) { throw "unit tests failed" }

# 4. package (portable exe, whisper model + icon ride along)
Write-Host "Packaging exe (this takes a few minutes)..."
npx electron-builder --win portable --publish never
if ($LASTEXITCODE -ne 0) { throw "electron-builder failed" }

# 5. LAUNCH the built exe with --selftest (the real gate).
#    Output dir comes from electron-builder.yml ("release"); the exe is found by pattern
#    so a version bump can never break this step again (the old hardcoded release-5.3
#    path was why the build died with "built exe not found").
$out = "release"
$exe = Get-ChildItem -Path $out -Filter "KetCode-*-x64.exe" -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $exe) { throw "built exe not found under: $out" }
$exe = $exe.FullName
Write-Host "Built exe: $exe"
Write-Host "Launching selftest on the BUILT exe..." -ForegroundColor Cyan
$job = Start-Job -ScriptBlock { param($e) & $e --selftest 2>&1 } -ArgumentList (Resolve-Path $exe)
if (-not (Wait-Job $job -Timeout 180)) {
  Stop-Job $job; Remove-Job $job -Force
  Write-Host "FAILED: selftest timed out after 180s" -ForegroundColor Red
  exit 1
}
$out = Receive-Job $job; Remove-Job $job
$out | Write-Host
if ($out -notmatch "SELFTEST OK") {
  Write-Host "FAILED: selftest did not print SELFTEST OK" -ForegroundColor Red
  exit 1
}

# 6. UI smoke on the built exe
Write-Host "Launching smoke test on the BUILT exe..." -ForegroundColor Cyan
$job2 = Start-Job -ScriptBlock { param($e) & $e --smoke 2>&1 } -ArgumentList (Resolve-Path $exe)
if (-not (Wait-Job $job2 -Timeout 180)) {
  Stop-Job $job2; Remove-Job $job2 -Force
  Write-Host "FAILED: smoke timed out after 180s" -ForegroundColor Red
  exit 1
}
$out2 = Receive-Job $job2; Remove-Job $job2
$out2 | Write-Host
if ($out2 -notmatch "SMOKE OK") {
  Write-Host "FAILED: smoke did not print SMOKE OK" -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "BUILD OK. The app is at: $exe" -ForegroundColor Green
Write-Host "Double-click it whenever you want. Settings gear = everything (models, routine, voice, privacy)."
