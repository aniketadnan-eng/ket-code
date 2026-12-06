// KetCode V5.9 — SSD & PC maintenance. Scan is read-only (drive health, TRIM state,
// Storage Sense state, temp size). Maintain enables Storage Sense per-user (HKCU, no
// admin), attempts a TRIM retrim (may need admin on some setups — reported honestly),
// and runs the cleaner's safe categories. PowerShell runner injectable for tests.
const { execFile } = require("node:child_process");

function ps(command, timeoutMs = 60000) {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-Command", command], { windowsHide: true, timeout: timeoutMs, maxBuffer: 4_000_000, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? ""), err: err ? String(stderr ?? err.message).slice(0, 300) : "" });
    });
  });
}

async function scan({ run = ps } = {}) {
  const [disks, volumes, trim, sense] = await Promise.all([
    run("Get-PhysicalDisk | Select-Object FriendlyName, MediaType, HealthStatus, Size | ConvertTo-Json -Compress"),
    run("Get-Volume | Where-Object DriveLetter | Select-Object DriveLetter, FileSystem, HealthStatus, @{n='FreeGB';e={[math]::Round($_.SizeRemaining/1GB,1)}}, @{n='SizeGB';e={[math]::Round($_.Size/1GB,1)}} | ConvertTo-Json -Compress"),
    run("fsutil behavior query DisableDeleteNotify"),
    run("Write-Host (Get-ItemPropertyValue 'HKCU:/Software/Microsoft/Windows/CurrentVersion/StorageSense/Parameters/StoragePolicy' -Name '01' -ErrorAction SilentlyContinue)"),
  ]);
  const parseArr = (r) => { try { const j = JSON.parse(r.out); return Array.isArray(j) ? j : [j]; } catch { return []; } };
  return {
    ok: true,
    disks: parseArr(disks),
    volumes: parseArr(volumes),
    trim: { disabledNotify: /DisableDeleteNotify\s*=\s*1/.test(trim.out) ? "1 (TRIM off!)" : /0/.test(trim.out) ? "0 (TRIM on)" : "unknown", raw: trim.out.trim() },
    storageSense: sense.out.trim() === "1" ? "enabled" : "disabled or unset",
  };
}

async function run({ run = ps, cleaner = null, categories } = {}) {
  const steps = [];
  // 1. Storage Sense on (per-user; keeps Windows auto-trimming + temp cleanup weekly)
  const sense = await run("New-Item -Path 'HKCU:/Software/Microsoft/Windows/CurrentVersion/StorageSense/Parameters/StoragePolicy' -Force | Out-Null; Set-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/StorageSense/Parameters/StoragePolicy' -Name '01' -Value 1 -Type DWord; Set-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/StorageSense/Parameters/StoragePolicy' -Name '04' -Value 1 -Type DWord; Set-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/StorageSense/Parameters/StoragePolicy' -Name '2048' -Value 30 -Type DWord; (Get-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/StorageSense/Parameters/StoragePolicy').'01'");
  steps.push({ step: "Storage Sense enabled (auto temp cleanup, 30-day threshold)", ok: sense.out.trim() === "1", detail: sense.ok ? "" : sense.err });

  // 2. TRIM retrim ( SSD housekeeping; reported honestly if admin is required)
  const retrim = await run("Optimize-Volume -DriveLetter C -ReTrim -Verbose", 300000);
  const retrimOk = retrim.ok && /trimmed|retrim/i.test(retrim.out + retrim.err);
  steps.push({ step: "SSD TRIM retrim (Optimize-Volume C:)", ok: retrimOk, detail: retrimOk ? (retrim.out.match(/trimmed.*?%/i)?.[0] ?? "completed") : (retrim.err || retrim.out).slice(0, 200) });

  // 3. safe cleanup categories through the cleaner
  if (cleaner) {
    try {
      const report = await cleaner.clean(categories ?? ["userTemp", "winTemp", "crashDumps", "recycleBin"], {});
      steps.push({ step: "Cleaned temp/crash dumps/recycle bin", ok: true, detail: cleaner.summarize(report) });
    } catch (e) { steps.push({ step: "Cleaned temp/crash dumps/recycle bin", ok: false, detail: String(e.message ?? e) }); }
  }

  const after = await scan({ run });
  return { ok: steps.every((s) => s.ok || s.step.includes("TRIM")), steps, after };
}

function summarize(result) {
  const lines = result.steps.map((s) => `${s.ok ? "✓" : "⚠"} ${s.step}${s.detail ? ` — ${s.detail}` : ""}`);
  const v = (result.after?.volumes ?? []).find((x) => x.DriveLetter === "C");
  if (v) lines.push(`C: ${v.FreeGB} GB free of ${v.SizeGB} GB · health ${v.HealthStatus}`);
  return lines.join("\n");
}

module.exports = { scan, run, summarize };
