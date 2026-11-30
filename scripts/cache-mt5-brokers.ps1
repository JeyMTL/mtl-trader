# Populates MT5's broker/server cache by searching each broker in the terminal's
# Open an Account dialog. MT5 downloads the broker's company record and servers
# when the search runs; the encrypted servers.dat is what the supervisor later
# shares with every fleet slot.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/cache-mt5-brokers.ps1 -StartAt 51 -Count 50
#   powershell -ExecutionPolicy Bypass -File scripts/cache-mt5-brokers.ps1 -StartAt 1 -Count 50 -RetryAliases
#   powershell -ExecutionPolicy Bypass -File scripts/cache-mt5-brokers.ps1 -Names FTMO
#
# The MT5 terminal must be running. The script opens the "Open an Account"
# dialog itself if it is not already open, because that dialog is what performs
# the lookup, then records the cache size, row count and timing for every name.
# -RetryAliases re-searches a broker under the aliases from the broker file when
# the primary name produced no change, which is what fixes "XM" (listed as
# "XM Global") and similar legal-name mismatches.
param(
  [string]$BrokerFile = 'shared/mt5-brokers.json',
  [string]$InputFile,
  [string[]]$Names,
  [string[]]$RetryFailuresFrom,
  [string]$Only,
  [int]$Count = 50,
  [int]$StartAt = 1,
  [int]$WaitSeconds = 7,
  [string]$Slot = 'C:\MT5-Fleet\slot-02',
  [string]$ReportPath,
  [switch]$RetryAliases
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class BrokerSearch {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", EntryPoint="SendMessageW")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<IntPtr> Top = new List<IntPtr>();
  public static List<IntPtr> Children = new List<IntPtr>();
  public static void GetTop() { Top.Clear(); EnumWindows(delegate(IntPtr h, IntPtr p) { Top.Add(h); return true; }, IntPtr.Zero); }
  public static void GetChildren(IntPtr h) { Children.Clear(); EnumChildWindows(h, delegate(IntPtr c, IntPtr p) { Children.Add(c); return true; }, IntPtr.Zero); }
  public static string TitleOf(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
}
"@

function Get-WindowByPrefix([string]$prefix) {
  [BrokerSearch]::GetTop()
  foreach ($h in [BrokerSearch]::Top) {
    if ([BrokerSearch]::TitleOf($h).StartsWith($prefix)) { return $h }
  }
  return [IntPtr]::Zero
}

function Get-Dialog {
  [BrokerSearch]::GetTop()
  foreach ($h in [BrokerSearch]::Top) {
    if ([BrokerSearch]::TitleOf($h) -eq 'Open an Account') {
      [BrokerSearch]::GetChildren($h)
      $edit = [IntPtr]::Zero
      $button = [IntPtr]::Zero
      $list = [IntPtr]::Zero
      foreach ($child in [BrokerSearch]::Children) {
        $class = New-Object Text.StringBuilder 128
        $text = New-Object Text.StringBuilder 256
        [void][BrokerSearch]::GetClassName($child, $class, 128)
        [void][BrokerSearch]::GetWindowText($child, $text, 256)
        if ($class.ToString() -eq 'Edit') { $edit = $child }
        if ($text.ToString() -eq 'Find your company') { $button = $child }
        if ($class.ToString() -eq 'SysListView32') { $list = $child }
      }
      return [pscustomobject]@{ Handle = $h; Edit = $edit; Button = $button; List = $list }
    }
  }
  return $null
}

function Click-Control($control) {
  $rect = New-Object BrokerSearch+RECT
  [void][BrokerSearch]::GetWindowRect($control, [ref]$rect)
  $x = [int](($rect.Left + $rect.Right) / 2)
  $y = [int](($rect.Top + $rect.Bottom) / 2)
  [void][BrokerSearch]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 120
  [BrokerSearch]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [BrokerSearch]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
}

function Ensure-Wizard {
  $dialog = Get-Dialog
  if ($dialog) { return $dialog }
  $main = Get-WindowByPrefix 'MetaTrader 5'
  if ($main -eq [IntPtr]::Zero) { throw 'MT5 is not running; start the terminal first' }
  [void][BrokerSearch]::SetForegroundWindow($main)
  [void][BrokerSearch]::BringWindowToTop($main)
  Start-Sleep -Milliseconds 400
  [System.Windows.Forms.SendKeys]::SendWait('%f')
  Start-Sleep -Milliseconds 900
  $rect = New-Object BrokerSearch+RECT
  [void][BrokerSearch]::GetWindowRect($main, [ref]$rect)
  # "Open an Account" sits 82 px in and 211 px down from the window's top-left.
  [void][BrokerSearch]::SetCursorPos($rect.Left + 82, $rect.Top + 211)
  Start-Sleep -Milliseconds 150
  [BrokerSearch]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [BrokerSearch]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    Start-Sleep -Milliseconds 500
    $dialog = Get-Dialog
    if ($dialog) { return $dialog }
  }
  throw 'Could not open the "Open an Account" dialog'
}

function Escape-SendKeys([string]$text) {
  $escaped = $text
  foreach ($pair in @(@('+','{+}'), @('^','{^}'), @('%','{%}'), @('~','{~}'), @('(','{(}'), @(')','{)}'), @('[','{[}'), @(']','{]}'), @('{','{{}'), @('}','{}}'))) {
    $escaped = $escaped.Replace($pair[0], $pair[1])
  }
  return $escaped
}

function Get-RowCount($list) {
  if ($list -eq [IntPtr]::Zero) { return -1 }
  return ([BrokerSearch]::SendMessage($list, 0x1004, [IntPtr]::Zero, [IntPtr]::Zero)).ToInt64()
}

function Get-CacheState {
  $paths = @((Join-Path (Join-Path $Slot 'config') 'servers.dat'))
  $root = Join-Path $env:APPDATA 'MetaQuotes\Terminal'
  if (Test-Path $root) {
    foreach ($dir in Get-ChildItem $root -Directory) {
      $paths += Join-Path $dir.FullName 'config\servers.dat'
    }
  }
  $state = [ordered]@{}
  foreach ($path in ($paths | Select-Object -Unique)) {
    if (Test-Path -LiteralPath $path) {
      $item = Get-Item -LiteralPath $path
      $state[$path] = "$($item.Length)|$($item.LastWriteTimeUtc.Ticks)"
    } else {
      $state[$path] = 'missing'
    }
  }
  return $state
}

function Get-TotalBytes($state) {
  $total = 0
  foreach ($value in $state.Values) {
    if ($value -ne 'missing') { $total += [int64]($value.Split('|')[0]) }
  }
  return $total
}

function Invoke-Search([string]$query, [int]$rowsBefore, [int64]$bytesBefore) {
  $dialog = Get-Dialog
  if (-not $dialog) { $dialog = Ensure-Wizard }
  [void][BrokerSearch]::SetForegroundWindow($dialog.Handle)
  [void][BrokerSearch]::BringWindowToTop($dialog.Handle)
  Start-Sleep -Milliseconds 250
  Click-Control $dialog.Edit
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys $query))
  Start-Sleep -Milliseconds 350
  Click-Control $dialog.Button
  Start-Sleep -Seconds $WaitSeconds
  $dialog = Get-Dialog
  $bytes = Get-TotalBytes (Get-CacheState)
  $rows = if ($dialog) { Get-RowCount $dialog.List } else { -1 }
  $rowsAdded = if ($rowsBefore -ge 0 -and $rows -ge 0) { $rows - $rowsBefore } else { 0 }
  $changed = $bytes -ne $bytesBefore
  return [pscustomobject]@{
    Query = $query
    Rows = $rows
    RowsAdded = $rowsAdded
    Bytes = $bytes
    Changed = $changed
    Ok = ($rowsAdded -gt 0 -or $changed)
  }
}

if (-not (Test-Path $BrokerFile)) { throw "Broker list not found: $BrokerFile" }
$all = Get-Content $BrokerFile -Raw | ConvertFrom-Json
if ($InputFile) {
  if (-not (Test-Path $InputFile)) { throw "Batch input file not found: $InputFile" }
  $inputEntries = ConvertFrom-Json (Get-Content -LiteralPath $InputFile -Raw)
  $entryList = New-Object System.Collections.Generic.List[object]
  foreach ($item in $inputEntries) {
    $entryList.Add([pscustomobject]@{ Name = [string]$item.name; Aliases = @($item.aliases | Where-Object { $_ }) })
  }
  $entries = $entryList.ToArray()
  if ($entries.Count -eq 0) { throw 'Batch input file contains no broker names' }
  if ($entries.Count -gt 50) { throw "Batch input has $($entries.Count) brokers; the maximum batch size is 50" }
} elseif ($Only) {
  $entries = @($Only.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ } | ForEach-Object {
    [pscustomobject]@{ Name = $_; Aliases = @() }
  })
} elseif ($RetryFailuresFrom) {
  $failedNames = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($path in $RetryFailuresFrom) {
    if (-not (Test-Path $path)) { throw "Previous batch report not found: $path" }
    $previous = Get-Content $path -Raw | ConvertFrom-Json
    foreach ($failure in @($previous.results | Where-Object { -not $_.ok })) {
      [void]$failedNames.Add([string]$failure.broker)
    }
  }
  $entries = @($all | Where-Object { $failedNames.Contains([string]$_.name) } | ForEach-Object {
    [pscustomobject]@{ Name = $_.name; Aliases = @($_.aliases | Where-Object { $_ }) }
  })
} elseif (-not $Names) {
  $entries = @($all | Select-Object -Skip ($StartAt - 1) -First $Count | ForEach-Object {
    [pscustomobject]@{ Name = $_.name; Aliases = @($_.aliases | Where-Object { $_ }) }
  })
} else {
  $entries = @($Names | ForEach-Object {
    $name = $_
    $match = $all | Where-Object { $_.name -eq $name } | Select-Object -First 1
    if ($match) {
      [pscustomobject]@{ Name = $match.name; Aliases = @($match.aliases | Where-Object { $_ }) }
    } else {
      [pscustomobject]@{ Name = $name; Aliases = @() }
    }
  })
}
if (-not $ReportPath) {
  $ReportPath = Join-Path $Slot '_broker-cache-report.json'
}

$dialog = Ensure-Wizard
if ($dialog.Edit -eq [IntPtr]::Zero -or $dialog.Button -eq [IntPtr]::Zero) {
  throw 'Could not find the broker search field or the Find your company button'
}

$rows = Get-RowCount $dialog.List
$bytes = Get-TotalBytes (Get-CacheState)
"Searches: $($entries.Count), starting rows=$rows cacheBytes=$bytes aliases=$RetryAliases"

$results = New-Object System.Collections.Generic.List[object]
$index = 0
foreach ($entry in $entries) {
  $index++
  $started = Get-Date
  $attempts = New-Object System.Collections.Generic.List[object]
  $queries = @($entry.Name)
  if ($RetryAliases -and $entry.Aliases.Count -gt 0) { $queries += @($entry.Aliases) }
  $ok = $false
  $usedQuery = $entry.Name
  foreach ($query in $queries) {
    $result = Invoke-Search $query $rows $bytes
    $attempts.Add($result)
    if ($result.Ok) { $ok = $true; $usedQuery = $query }
    $rows = $result.Rows
    $bytes = $result.Bytes
    if ($ok) { break }
  }
  $elapsed = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
  $results.Add([pscustomobject]@{
    index = $index
    broker = $entry.Name
    matchedQuery = if ($ok) { $usedQuery } else { $null }
    ok = $ok
    attempts = $attempts
    seconds = $elapsed
  })
  $status = if ($ok) { "cached via '$usedQuery'" } else { 'no change' }
  "[$index/$($entries.Count)] $($entry.Name) -> $status (rows=$rows bytes=$bytes ${elapsed}s)"
}

$report = [pscustomobject]@{
  startedAt = (Get-Date).ToString('s')
  slot = $Slot
  searched = $results.Count
  cached = @($results | Where-Object { $_.ok }).Count
  unchanged = @($results | Where-Object { -not $_.ok }).Count
  results = $results
}
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ReportPath -Encoding UTF8
"Report: $ReportPath"
"cached=$($report.cached) unchanged=$($report.unchanged)"
