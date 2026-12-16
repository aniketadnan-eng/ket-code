$ErrorActionPreference = "Stop"
$root = "C:\Users\Aniket\.zcode\workspace\draft-08945519-822e-4784-b6b3-b9872ded728d\ket-zed\tree"
$file = Join-Path $root "src\app.jsx"
$backupDir = "C:\Users\Aniket\Desktop\ket-patch-backups\modelsel-20261214-" + (Get-Date -Format "HHmmss")
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
Copy-Item $file (Join-Path $backupDir "app.jsx")
Write-Output ("baseline SHA-256: " + (Get-FileHash $file -Algorithm SHA256).Hash)

$c = [System.IO.File]::ReadAllText($file)
$nl = "`r`n"
$c = $c -replace "`r`n", "`n"   # normalize to LF

$old1 = '  useEffect(() => {' + "`n" + '    window.ketcode.settings.get().then((s) => { if (ROUTES.some(([v]) => v === s?.routing?.mode)) setRouteMode(s.routing.mode); });' + "`n" + '  }, []);'
$new1 = $old1 + "`n" + '  // model pick persists (models.pick in settings) so the chosen model survives restarts' + "`n" + '  useEffect(() => {' + "`n" + '    window.ketcode.settings.get().then((s) => { if (typeof s?.models?.pick === "string") setModelPick(s.models.pick); });' + "`n" + '  }, []);'
if (-not $c.Contains($old1)) { throw "pattern 1 not found" }
$c = $c.Replace($old1, $new1)

$old2 = '<select id="modelSel" value={modelPick} onChange={(e) => setModelPick(e.target.value)}>'
$new2 = '<select id="modelSel" value={modelPick} onChange={(e) => { setModelPick(e.target.value); window.ketcode.settings.set({ models: { pick: e.target.value } }); }>'
if (-not $c.Contains($old2)) { throw "pattern 2 not found" }
$c = $c.Replace($old2, $new2)

# preserve original CRLF endings
$out = $c -replace "`n", "`r`n"
[System.IO.File]::WriteAllText($file, $out, (New-Object System.Text.UTF8Encoding($false)))
Write-Output "patched OK"