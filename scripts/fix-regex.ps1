$ErrorActionPreference = "Stop"
$file = "C:\Users\Aniket\.zcode\workspace\draft-08945519-822e-4784-b6b3-b9872ded728d\ket-zed\tree\src\app.jsx"
$c = [System.IO.File]::ReadAllText($file)
$bad = "file.name.replace(/\.[^$.]+$(), '')"
$good = "file.name.replace(/\.[^$.]+$/, '')"
if (-not $c.Contains($bad)) { throw "bad pattern not found" }
$c = $c.Replace($bad, $good)
[System.IO.File]::WriteAllText($file, $c, (New-Object System.Text.UTF8Encoding($false)))
Write-Output "regex fixed"