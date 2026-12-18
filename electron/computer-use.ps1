param([Parameter(Mandatory=$true)][string]$RequestFile)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
try { $OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KetWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int X, int Y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static bool IsForeground(IntPtr hWnd) {
    return hWnd != IntPtr.Zero && GetForegroundWindow() == hWnd;
  }
  public static void Activate(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || GetForegroundWindow() == hWnd) return;
    // Minimize and restore the target: Windows then lets this background
    // process take the foreground. Attach to the current foreground thread
    // and raise the target window so it becomes the active window.
    ShowWindow(hWnd, 6);
    System.Threading.Thread.Sleep(120);
    ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint otherPid;
    uint fgThread = GetWindowThreadProcessId(fg, out otherPid);
    uint targetPid;
    uint targetThread = GetWindowThreadProcessId(hWnd, out targetPid);
    uint cur = GetCurrentThreadId();
    if (fgThread != cur) AttachThreadInput(cur, fgThread, true);
    if (targetThread != cur) AttachThreadInput(cur, targetThread, true);
    BringWindowToTop(hWnd);
    SetForegroundWindow(hWnd);
    if (targetThread != cur) AttachThreadInput(cur, targetThread, false);
    if (fgThread != cur) AttachThreadInput(cur, fgThread, false);
  }
}
"@
try { [void][KetWin]::SetProcessDPIAware() } catch {}

function Get-KetWindows {
  $list = @()
  foreach ($p in Get-Process) {
    try {
      $h = $p.MainWindowHandle
      if ($h -eq 0 -or -not $p.MainWindowTitle) { continue }
      $r = New-Object KetWin+RECT
      [void][KetWin]::GetWindowRect($h, [ref]$r)
      $list += [pscustomobject]@{
        pid = [int]$p.Id
        process = [string]$p.ProcessName
        title = [string]$p.MainWindowTitle
        hwnd = $h.ToInt64()
        x = [int]$r.Left
        y = [int]$r.Top
        width = [int]($r.Right - $r.Left)
        height = [int]($r.Bottom - $r.Top)
      }
    } catch {}
  }
  return $list
}

function Find-KetWindow($req) {
  $wins = @(Get-KetWindows)
  if ($req.pid) {
    $want = 0
    try { $want = [int]$req.pid } catch {}
    $w = $wins | Where-Object { $_.pid -eq $want } | Select-Object -First 1
    if ($w) { return $w }
  }
  if ($req.window) {
    $needle = [string]$req.window
    $w = $wins | Where-Object { $_.title -like "*$needle*" -or $_.process -like "*$needle*" } | Select-Object -First 1
    if ($w) { return $w }
  }
  $active = [KetWin]::GetForegroundWindow().ToInt64()
  return ($wins | Where-Object { $_.hwnd -eq $active } | Select-Object -First 1)
}

function Activate-RequestWindow($req) {
  $w = Find-KetWindow $req
  if ($w) {
    $h = [IntPtr]$w.hwnd
    if (-not [KetWin]::IsForeground($h)) {
      try {
        $wshell = New-Object -ComObject WScript.Shell
        [void]$wshell.AppActivate([int]$w.pid)
      } catch {}
      Start-Sleep -Milliseconds 150
      if (-not [KetWin]::IsForeground($h)) {
        [KetWin]::Activate($h)
        Start-Sleep -Milliseconds 250
      }
    }
  }
  return $w
}

try {
  $raw = Get-Content -Raw -Encoding UTF8 -Path $RequestFile
  $req = $raw | ConvertFrom-Json
  $action = [string]$req.action
  $out = $null

  switch ($action) {
    "list_windows" {
      $wins = @(Get-KetWindows)
      $lines = @()
      foreach ($w in $wins) { $lines += ("{0} (pid {1}) - {2}x{3} at {4},{5}" -f $w.title, $w.pid, $w.width, $w.height, $w.x, $w.y) }
      $out = @{ ok = $true; windows = $wins; count = $wins.Count; text = ($lines -join "`n") }
    }
    "open_app" {
      $app = [string]$req.app
      if (-not $app) { throw "app is required" }
      $started = $null
      $argList = @()
      if ($req.args) {
        if ($req.args -is [System.Array]) { $argList = @($req.args | ForEach-Object { [string]$_ }) } else { $argList = @([string]$req.args) }
      }
      if ($app -match '^https?://') {
        try { Start-Process $app } catch { [void][System.Diagnostics.Process]::Start($app) }
      } elseif ($argList.Count -gt 0) {
        try {
          $started = Start-Process -FilePath $app -ArgumentList $argList -PassThru
        } catch {
          $psi = New-Object System.Diagnostics.ProcessStartInfo
          $psi.FileName = $app
          $psi.UseShellExecute = $true
          $psi.Arguments = ($argList -join ' ')
          $started = [System.Diagnostics.Process]::Start($psi)
        }
      } else {
        try {
          $started = Start-Process -FilePath $app -PassThru
        } catch {
          $started = [System.Diagnostics.Process]::Start($app)
        }
      }
      $startPid = 0
      if ($started) { try { $startPid = [int]$started.Id } catch {} }
      $waitMs = 5000
      try { if ([int]$req.wait_ms -gt 0) { $waitMs = [int]$req.wait_ms } } catch {}
      $deadline = (Get-Date).AddMilliseconds($waitMs)
      $win = $null
      $base = ""
      try { $base = [System.IO.Path]::GetFileNameWithoutExtension($app) } catch {}
      while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 250
        $wins = @(Get-KetWindows)
        if ($startPid -gt 0) { $win = $wins | Where-Object { $_.pid -eq $startPid } | Select-Object -First 1 }
        if (-not $win -and $base -and $base -notmatch '^(cmd|powershell|pwsh|explorer)$') {
          $win = $wins | Where-Object { $_.process -like "*$base*" -or $_.title -like "*$base*" } | Select-Object -First 1
        }
        if (-not $win -and $app -notmatch '^https?://') {
          $win = $wins | Where-Object { $_.title -like "*$app*" } | Select-Object -First 1
        }
        if ($win) { break }
      }
      if ($win) {
        [void](Activate-RequestWindow @{ pid = $win.pid; window = $win.title })
      }
      $msg = "Opened $app"
      if ($win) { $msg += " (window: $($win.title), pid $($win.pid))" }
      $out = @{ ok = $true; app = $app; pid = $(if ($win) { $win.pid } else { $startPid }); window = $win; text = $msg }
    }
    "focus_window" {
      $w = Find-KetWindow $req
      if (-not $w) { $out = @{ ok = $false; error = "Window not found. Call computer_use action=list_windows to see open windows." } }
      else {
        [KetWin]::Activate([IntPtr]$w.hwnd)
        Start-Sleep -Milliseconds 200
        $out = @{ ok = $true; window = $w; text = "Focused $($w.title) (pid $($w.pid))" }
      }
    }
    "type_text" {
      $w = Activate-RequestWindow $req
      $text = [string]$req.text
      $old = ""
      try { $old = [System.Windows.Forms.Clipboard]::GetText() } catch {}
      [System.Windows.Forms.Clipboard]::SetText($text)
      Start-Sleep -Milliseconds 80
      [System.Windows.Forms.SendKeys]::SendWait("^v")
      Start-Sleep -Milliseconds 350
      try { if ($old) { [System.Windows.Forms.Clipboard]::SetText($old) } else { [System.Windows.Forms.Clipboard]::Clear() } } catch {}
      $t = ""
      if ($w) { $t = "Typed $($text.Length) characters into $($w.title)" } else { $t = "Typed $($text.Length) characters into the active window" }
      $out = @{ ok = $true; chars = $text.Length; window = $w; text = $t }
    }
    "press_key" {
      $w = Activate-RequestWindow $req
      $seq = [string]$req.sendkeys
      if (-not $seq) { throw "key is required" }
      [System.Windows.Forms.SendKeys]::SendWait($seq)
      Start-Sleep -Milliseconds 150
      $t = ""
      if ($w) { $t = "Pressed $($req.key) in $($w.title)" } else { $t = "Pressed $($req.key)" }
      $out = @{ ok = $true; key = [string]$req.key; window = $w; text = $t }
    }
    "click" {
      $x = [int]$req.x
      $y = [int]$req.y
      $right = $false
      if ($req.button -and ([string]$req.button).ToLower() -eq "right") { $right = $true }
      $count = 1
      try { if ([int]$req.clicks -gt 0) { $count = [Math]::Min(3, [int]$req.clicks) } } catch {}
      [void][KetWin]::SetCursorPos($x, $y)
      Start-Sleep -Milliseconds 80
      for ($i = 0; $i -lt $count; $i++) {
        if ($right) {
          [KetWin]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
          [KetWin]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
        } else {
          [KetWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
          [KetWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        }
        Start-Sleep -Milliseconds 90
      }
      $out = @{ ok = $true; x = $x; y = $y; button = $(if ($right) { "right" } else { "left" }); clicks = $count; text = "Clicked $x,$y" }
    }
    "screenshot" {
      $target = $null
      if ($req.window -or $req.pid) { try { $target = Activate-RequestWindow $req } catch {} }
      $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
      $path = [string]$req.path
      if (-not $path) {
        $dir = Join-Path $env:TEMP "ketcode-screens"
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $path = Join-Path $dir ("screen-" + (Get-Date -Format "yyyyMMdd-HHmmss-fff") + ".png")
      }
      $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose()
      $bmp.Dispose()
      $active = Find-KetWindow @{}
      $out = @{ ok = $true; path = $path; width = [int]$bounds.Width; height = [int]$bounds.Height; active_window = $active; text = "Saved screenshot to $path" }
    }
    "read_text" {
      $w = Activate-RequestWindow $req
      $old = ""
      try { $old = [System.Windows.Forms.Clipboard]::GetText() } catch {}
      try { [System.Windows.Forms.Clipboard]::Clear() } catch {}
      $doSelectAll = $true
      if ($null -ne $req.select_all) { $doSelectAll = [bool]$req.select_all }
      if ($doSelectAll) {
        [System.Windows.Forms.SendKeys]::SendWait("^a")
        Start-Sleep -Milliseconds 150
      }
      [System.Windows.Forms.SendKeys]::SendWait("^c")
      Start-Sleep -Milliseconds 350
      $clip = ""
      try { $clip = [System.Windows.Forms.Clipboard]::GetText() } catch {}
      try { if ($old) { [System.Windows.Forms.Clipboard]::SetText($old) } else { [System.Windows.Forms.Clipboard]::Clear() } } catch {}
      $method = "clipboard"
      $text = $clip
      if ((-not $text) -and $w) {
        $method = "uia"
        try {
          $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$w.hwnd)
          if ($root) {
            $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            $parts = New-Object System.Collections.ArrayList
            $vp = [System.Windows.Automation.ValuePattern]::Pattern
            for ($i = 0; $i -lt $all.Count -and $parts.Count -lt 200; $i++) {
              $el = $all.Item($i)
              $name = ""
              try { $name = [string]$el.Current.Name } catch {}
              $val = ""
              try {
                $obj = $null
                if ($el.TryGetCurrentPattern($vp, [ref]$obj) -and $obj) { $val = [string]$obj.Current.Value }
              } catch {}
              if ($val -and $val.Trim()) { [void]$parts.Add($val.Trim()) }
              elseif ($name -and $name.Trim()) { [void]$parts.Add($name.Trim()) }
            }
            $text = ($parts -join "`n")
          }
        } catch {}
      }
      if (-not $text) { $text = "" }
      if ($text.Length -gt 20000) { $text = $text.Substring(0, 20000) + "`n...[truncated]" }
      $t = ""
      if ($w) { $t = "Read $($text.Length) characters from $($w.title) ($method)" } else { $t = "Read $($text.Length) characters ($method)" }
      $out = @{ ok = $true; text = $text; length = $text.Length; method = $method; window = $w; message = $t }
    }
    "wait" {
      $ms = 1000
      try { if ([int]$req.ms -gt 0) { $ms = [Math]::Min(60000, [int]$req.ms) } } catch {}
      Start-Sleep -Milliseconds $ms
      $out = @{ ok = $true; waited_ms = $ms; text = "Waited $ms ms" }
    }
    default {
      $out = @{ ok = $false; error = "Unknown computer action: $action" }
    }
  }
  if ($out -ne $null) { $out | ConvertTo-Json -Compress -Depth 7 }
} catch {
  @{ ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress
}
