# EverythingConnect Native Windows UIAutomation + WinRT OCR Probe
# Zero-install native bridge for Windows 10 / Windows 11 (PowerShell 5.1+ / 7+)
# Implements the identical JSON protocol as ec-ax-probe & ec-vision-ocr, including strict password-field blocking.

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

function Write-EcOk($Data) {
  $payload = @{ ok = $true; data = $Data }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Depth 16 -Compress))
  exit 0
}

function Write-EcError([string]$Message, [int]$ExitCode = 1) {
  $payload = @{ ok = $false; error = $Message }
  [Console]::Error.WriteLine($Message)
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Depth 8 -Compress))
  exit $ExitCode
}

if ($args.Count -eq 0 -or $args[0] -in @("help", "--help", "-h")) {
  Write-EcOk @{
    name = "ec-win-probe"
    platform = "win32"
    commands = @("check-permission", "list-apps", "dump", "dump-menus", "perform", "click-point", "type-point", "ocr-image", "ocr-window", "find-text")
  }
}

$Command = $args[0]
$Opts = @{}
for ($i = 1; $i -lt $args.Count; $i++) {
  $tok = [string]$args[$i]
  if ($tok.StartsWith("--")) {
    $k = $tok.Substring(2)
    if ($i + 1 -lt $args.Count -and -not ([string]$args[$i + 1]).StartsWith("--")) {
      $Opts[$k] = [string]$args[++$i]
    } else {
      $Opts[$k] = "true"
    }
  }
}

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
} catch {
  Write-EcError ("Windows UIAutomation assemblies unavailable: " + $_.Exception.Message)
}

if (-not ("EcWin32Native" -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class EcWin32Native {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
}
"@
}
try { [void][EcWin32Native]::SetProcessDPIAware() } catch {}

function Find-TargetProcess([string]$BundleId) {
  if ([string]::IsNullOrWhiteSpace($BundleId)) { throw "Missing --bundle-id" }
  $needle = $BundleId.Trim().ToLowerInvariant()
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  foreach ($p in $procs) {
    $exePath = $null
    try { $exePath = $p.MainModule.FileName } catch {}
    $stem = $p.ProcessName.ToLowerInvariant()
    if ($stem -eq $needle -or ($stem + ".exe") -eq $needle -or ($exePath -and $exePath.ToLowerInvariant() -eq $needle)) {
      return $p
    }
  }
  foreach ($p in $procs) {
    if ($p.ProcessName.ToLowerInvariant().Contains($needle) -or $p.MainWindowTitle.ToLowerInvariant().Contains($needle)) {
      return $p
    }
  }
  return $null
}

function Map-AxRole($El) {
  $ct = $El.Current.ControlType
  $isPwd = [bool]$El.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsPasswordProperty)
  if ($isPwd) { return "AXSecureTextField" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Window) { return "AXWindow" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Button) { return "AXButton" }
  if ($ct -eq [System.Windows.Automation.ControlType]::MenuItem) { return "AXMenuItem" }
  if ($ct -eq [System.Windows.Automation.ControlType]::MenuBar) { return "AXMenuBar" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Menu) { return "AXMenu" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Edit) { return "AXTextField" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Document) { return "AXTextArea" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Text) { return "AXStaticText" }
  if ($ct -eq [System.Windows.Automation.ControlType]::CheckBox) { return "AXCheckBox" }
  if ($ct -eq [System.Windows.Automation.ControlType]::RadioButton) { return "AXRadioButton" }
  if ($ct -eq [System.Windows.Automation.ControlType]::ComboBox) { return "AXComboBox" }
  if ($ct -eq [System.Windows.Automation.ControlType]::TabItem) { return "AXTab" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Hyperlink) { return "AXLink" }
  if ($ct -eq [System.Windows.Automation.ControlType]::Slider) { return "AXSlider" }
  return "AXGroup"
}

function Test-SecureElement($El) {
  if ($null -eq $El) { return $false }
  try {
    if ([bool]$El.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsPasswordProperty)) { return $true }
    $meta = (($El.Current.Name + " " + $El.Current.AutomationId + " " + $El.Current.HelpText).ToLowerInvariant())
    return ($meta.Contains("password") -or $meta.Contains("passcode") -or $meta.Contains("securetext"))
  } catch { return $false }
}

function Get-ElementActions($El) {
  $acts = New-Object System.Collections.Generic.List[string]
  $p = $null
  if ($El.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $acts.Add("AXPress") }
  if ($El.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { if (-not $acts.Contains("AXPress")) { $acts.Add("AXPress") } }
  if ($El.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { if (-not $acts.Contains("AXPress")) { $acts.Add("AXPress") } }
  if ($El.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { if (-not $acts.Contains("AXPress")) { $acts.Add("AXPress") } }
  return ,$acts.ToArray()
}

function Sanitize-SelectorText([string]$Val) {
  if ([string]::IsNullOrEmpty($Val)) { return $null }
  if ($Val.IndexOfAny([char[]]@('/', "'", "`r", "`n", [char]0)) -ge 0) { return $null }
  if ($Val.Length -gt 80) { return $null }
  return $Val
}

function Build-AxTree($El, [string]$SelectorPath, [int]$Depth, [int]$MaxDepth, [ref]$Counter, [int]$MaxNodes) {
  $Counter.Value++
  $role = Map-AxRole $El
  $secure = Test-SecureElement $El
  $valPreview = $null
  if (-not $secure) {
    $vp = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      try {
        $v = [string]$vp.Current.Value
        if ($v.Length -gt 160) { $v = $v.Substring(0, 160) }
        if ($v.Length -gt 0) { $valPreview = $v }
      } catch {}
    }
  }
  $childrenOut = New-Object System.Collections.Generic.List[object]
  if ($Depth -lt $MaxDepth -and $Counter.Value -lt $MaxNodes) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $child = $null
    try { $child = $walker.GetFirstChild($El) } catch {}
    $roleCounts = @{}
    while ($null -ne $child -and $Counter.Value -lt $MaxNodes) {
      $cRole = Map-AxRole $child
      $idx = if ($roleCounts.ContainsKey($cRole)) { $roleCounts[$cRole] + 1 } else { 0 }
      $roleCounts[$cRole] = $idx
      $aid = Sanitize-SelectorText $child.Current.AutomationId
      $nm = Sanitize-SelectorText $child.Current.Name
      $seg = if ($aid) { "${cRole}[@id='${aid}']" } elseif ($nm) { "${cRole}[@title='${nm}']" } else { "${cRole}[${idx}]" }
      $childrenOut.Add((Build-AxTree $child "${SelectorPath}/${seg}" ($Depth + 1) $MaxDepth $Counter $MaxNodes))
      try { $child = $walker.GetNextSibling($child) } catch { $child = $null }
    }
  }
  return @{
    role = $role
    subrole = if ($secure) { "AXSecureTextField" } else { $null }
    title = if ($El.Current.Name) { $El.Current.Name } else { $null }
    descriptionText = if ($El.Current.HelpText) { $El.Current.HelpText } else { $null }
    identifier = if ($El.Current.AutomationId) { $El.Current.AutomationId } else { $null }
    valuePreview = $valPreview
    actions = (Get-ElementActions $El)
    selectorPath = $SelectorPath
    children = $childrenOut.ToArray()
  }
}

function Invoke-ClickScreenPoint([int]$X, [int]$Y) {
  try {
    $pt = New-Object System.Windows.Point($X, $Y)
    $hit = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
    if (Test-SecureElement $hit) {
      Write-EcError "AX_SECURE_FIELD_BLOCKED: Refusing to interact with password or secure field"
    }
  } catch {}
  [void][EcWin32Native]::SetCursorPos($X, $Y)
  Start-Sleep -Milliseconds 30
  [EcWin32Native]::mouse_event([EcWin32Native]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 25
  [EcWin32Native]::mouse_event([EcWin32Native]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
}

function Escape-SendKeys([string]$Text) {
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $Text.ToCharArray()) {
    if ($ch -in @('+', '^', '%', '~', '(', ')', '{', '}', '[', ']')) {
      [void]$sb.Append('{').Append($ch).Append('}')
    } elseif ($ch -eq "`n") {
      [void]$sb.Append("{ENTER}")
    } elseif ($ch -ne "`r") {
      [void]$sb.Append($ch)
    }
  }
  return $sb.ToString()
}

function Convert-ComboToSendKeys([string]$Combo) {
  $parts = $Combo.ToLowerInvariant().Split('+')
  $mods = ""
  $key = $parts[-1]
  for ($i = 0; $i -lt $parts.Length - 1; $i++) {
    switch ($parts[$i]) {
      { $_ -in @("cmd", "command", "ctrl", "control", "meta") } { $mods += "^" }
      { $_ -in @("alt", "opt", "option") } { $mods += "%" }
      "shift" { $mods += "+" }
    }
  }
  $mapped = switch ($key) {
    "return" { "{ENTER}" }
    "enter"  { "{ENTER}" }
    "escape" { "{ESC}" }
    "esc"    { "{ESC}" }
    "tab"    { "{TAB}" }
    "space"  { " " }
    "up"     { "{UP}" }
    "down"   { "{DOWN}" }
    "left"   { "{LEFT}" }
    "right"  { "{RIGHT}" }
    "delete" { "{DEL}" }
    "backspace" { "{BS}" }
    default  { $key }
  }
  return "${mods}${mapped}"
}

function Run-WinRtOcr([string]$ImagePath, [string]$LangHint, [int]$OffsetX = 0, [int]$OffsetY = 0) {
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
  Add-Type -AssemblyName System.Runtime.WindowsRuntime

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  function Await-WinRt($WinRtTask, [Type]$ResultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(15000) | Out-Null
    return $netTask.Result
  }

  $storageFile = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRt ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -eq $engine) {
      $lang = New-Object Windows.Globalization.Language("en-US")
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
    }
    if ($null -eq $engine) { throw "Windows.Media.Ocr.OcrEngine has no installed OCR language pack" }
    $ocrRes = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $blocks = New-Object System.Collections.Generic.List[object]
    foreach ($line in $ocrRes.Lines) {
      if ($line.Words.Count -eq 0) { continue }
      $minX = [double]::MaxValue; $minY = [double]::MaxValue; $maxX = 0.0; $maxY = 0.0
      foreach ($w in $line.Words) {
        $r = $w.BoundingRect
        if ($r.X -lt $minX) { $minX = $r.X }
        if ($r.Y -lt $minY) { $minY = $r.Y }
        if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
        if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      }
      $bx = [math]::Round($OffsetX + $minX, 1)
      $by = [math]::Round($OffsetY + $minY, 1)
      $bw = [math]::Round($maxX - $minX, 1)
      $bh = [math]::Round($maxY - $minY, 1)
      $blocks.Add(@{
        text = $line.Text
        confidence = 0.92
        x = $bx; y = $by; width = $bw; height = $bh
        cx = [math]::Round($bx + ($bw / 2.0), 1)
        cy = [math]::Round($by + ($bh / 2.0), 1)
      })
    }
    return @{
      width = [int]$bitmap.PixelWidth
      height = [int]$bitmap.PixelHeight
      windowX = $OffsetX
      windowY = $OffsetY
      pixelWidth = [int]$bitmap.PixelWidth
      pixelHeight = [int]$bitmap.PixelHeight
      count = $blocks.Count
      text = $ocrRes.Text
      blocks = $blocks.ToArray()
    }
  } finally {
    $stream.Dispose()
  }
}

try {
  switch ($Command) {
    "check-permission" {
      Write-EcOk @{ trusted = $true; platform = "win32"; engine = "UIAutomationClient" }
    }
    "list-apps" {
      $apps = New-Object System.Collections.Generic.List[object]
      foreach ($p in (Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })) {
        $exe = $null
        try { $exe = $p.MainModule.FileName } catch {}
        $apps.Add(@{
          bundleId = $p.ProcessName
          name = if ($p.MainWindowTitle) { $p.MainWindowTitle } else { $p.ProcessName }
          pid = $p.Id
          bundlePath = $exe
        })
      }
      Write-EcOk $apps.ToArray()
    }
    "dump" {
      $proc = Find-TargetProcess $Opts["bundle-id"]
      if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING: Target application is not running" }
      $winEl = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
      $maxDepth = if ($Opts["max-depth"]) { [int]$Opts["max-depth"] } else { 8 }
      $maxNodes = if ($Opts["max-nodes"]) { [int]$Opts["max-nodes"] } else { 600 }
      $counter = 0
      $winTree = Build-AxTree $winEl "AXApplication/AXWindow[0]" 1 $maxDepth ([ref]$counter) $maxNodes
      Write-EcOk @{
        role = "AXApplication"
        title = $proc.ProcessName
        identifier = $proc.ProcessName
        actions = @()
        selectorPath = "AXApplication"
        children = @($winTree)
      }
    }
    "dump-menus" {
      $proc = Find-TargetProcess $Opts["bundle-id"]
      if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING: Target application is not running" }
      $winEl = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
      $maxItems = if ($Opts["max-items"]) { [int]$Opts["max-items"] } else { 120 }
      $cond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::MenuItem
      )
      $items = New-Object System.Collections.Generic.List[object]
      $found = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      for ($i = 0; $i -lt [math]::Min($found.Count, $maxItems); $i++) {
        $mi = $found.Item($i)
        $nm = $mi.Current.Name
        if ([string]::IsNullOrWhiteSpace($nm)) { continue }
        $items.Add(@{
          path = "Menu > $nm"
          title = $nm
          enabled = [bool]$mi.Current.IsEnabled
          shortcut = if ($mi.Current.AcceleratorKey) { $mi.Current.AcceleratorKey } else { $null }
        })
      }
      Write-EcOk @{ bundleId = $Opts["bundle-id"]; count = $items.Count; items = $items.ToArray() }
    }
    "click-point" {
      $proc = Find-TargetProcess $Opts["bundle-id"]
      if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING" }
      [void][EcWin32Native]::SetForegroundWindow($proc.MainWindowHandle)
      Start-Sleep -Milliseconds 60
      $x = [int][math]::Round([double]$Opts["x"])
      $y = [int][math]::Round([double]$Opts["y"])
      Invoke-ClickScreenPoint $x $y
      Write-EcOk @{ clicked = $true; x = $x; y = $y }
    }
    "type-point" {
      $proc = Find-TargetProcess $Opts["bundle-id"]
      if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING" }
      [void][EcWin32Native]::SetForegroundWindow($proc.MainWindowHandle)
      Start-Sleep -Milliseconds 60
      $x = [int][math]::Round([double]$Opts["x"])
      $y = [int][math]::Round([double]$Opts["y"])
      Invoke-ClickScreenPoint $x $y
      Start-Sleep -Milliseconds 60
      $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
      if (Test-SecureElement $focused) {
        Write-EcError "AX_SECURE_FIELD_BLOCKED: Refusing to type into password or secure field"
      }
      [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys ([string]$Opts["value"])))
      Write-EcOk @{ typed = $true; x = $x; y = $y }
    }
    "perform" {
      $proc = Find-TargetProcess $Opts["bundle-id"]
      if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING: Target application is not running" }
      $hwnd = $proc.MainWindowHandle
      $winEl = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
      $act = $Opts["action"]
      $query = $Opts["query"]
      $val = $Opts["value"]

      switch ($act) {
        "AXWindowAction" {
          $op = if ($val) { $val.ToLowerInvariant() } else { "list" }
          $rect = New-Object EcWin32Native+RECT
          [void][EcWin32Native]::GetWindowRect($hwnd, [ref]$rect)
          if ($op -eq "list") {
            Write-EcOk @{
              count = 1
              windows = @(@{
                index = 0
                title = $proc.MainWindowTitle
                minimized = [bool][EcWin32Native]::IsIconic($hwnd)
                main = $true
                x = $rect.Left; y = $rect.Top
                width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top)
              })
            }
          }
          if ($op -in @("focus", "raise")) {
            if ([EcWin32Native]::IsIconic($hwnd)) { [void][EcWin32Native]::ShowWindow($hwnd, 9) }
            [void][EcWin32Native]::SetForegroundWindow($hwnd)
            Write-EcOk @{ operation = $op; ok = $true }
          }
          if ($op -eq "minimize") { [void][EcWin32Native]::ShowWindow($hwnd, 6); Write-EcOk @{ operation = $op; ok = $true } }
          if ($op -eq "close") { [void]$proc.CloseMainWindow(); Write-EcOk @{ operation = $op; ok = $true } }
          Write-EcError "Unsupported window operation: $op"
        }
        "AXSnapshot" {
          $counter = 0
          $tree = Build-AxTree $winEl "AXApplication/AXWindow[0]" 1 6 ([ref]$counter) 250
          Write-EcOk @{ bundleId = $proc.ProcessName; nodeCount = $counter; tree = $tree }
        }
        "AXReadWindowText" {
          $all = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
          $lines = New-Object System.Collections.Generic.List[string]
          for ($i = 0; $i -lt [math]::Min($all.Count, 400); $i++) {
            $e = $all.Item($i)
            if (Test-SecureElement $e) { continue }
            if (-not [string]::IsNullOrWhiteSpace($e.Current.Name)) { $lines.Add($e.Current.Name.Trim()) }
          }
          Write-EcOk @{ bundleId = $proc.ProcessName; count = $lines.Count; text = ($lines -join "`n") }
        }
        "AXFind" {
          $needle = ([string]$val).ToLowerInvariant()
          $all = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
          $hits = New-Object System.Collections.Generic.List[object]
          for ($i = 0; $i -lt [math]::Min($all.Count, 500); $i++) {
            $e = $all.Item($i)
            if (Test-SecureElement $e) { continue }
            $hay = (($e.Current.Name + " " + $e.Current.AutomationId + " " + $e.Current.HelpText).ToLowerInvariant())
            if ($hay.Contains($needle)) {
              $hits.Add(@{ role = (Map-AxRole $e); title = $e.Current.Name; identifier = $e.Current.AutomationId })
              if ($hits.Count -ge 40) { break }
            }
          }
          Write-EcOk @{ query = $val; count = $hits.Count; matches = $hits.ToArray() }
        }
        "AXKeyCombo" {
          [void][EcWin32Native]::SetForegroundWindow($hwnd)
          Start-Sleep -Milliseconds 50
          $keys = Convert-ComboToSendKeys ([string]$val)
          [System.Windows.Forms.SendKeys]::SendWait($keys)
          Write-EcOk @{ sent = $val; sendKeys = $keys }
        }
        { $_ -in @("AXClickText", "AXMenuClick") } {
          $needle = (if ($query) { $query } else { ([string]$val).Split('>')[-1].Trim() }).ToLowerInvariant()
          $all = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
          if ($all.Count -le 1) { Write-EcError "AX_CLICK_TEXT_EMPTY_TREE: Window exposes no UIA child elements" }
          for ($i = 0; $i -lt [math]::Min($all.Count, 600); $i++) {
            $e = $all.Item($i)
            if (Test-SecureElement $e) { continue }
            $nm = ([string]$e.Current.Name).ToLowerInvariant()
            $id = ([string]$e.Current.AutomationId).ToLowerInvariant()
            if ($nm -eq $needle -or $id -eq $needle -or ($nm.Length -gt 0 -and $nm.Contains($needle))) {
              $inv = $null
              if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
                $inv.Invoke()
                Write-EcOk @{ clicked = $e.Current.Name; method = "UIAInvokePattern" }
              }
              $b = $e.Current.BoundingRectangle
              if (-not $b.IsEmpty -and $b.Width -gt 0) {
                [void][EcWin32Native]::SetForegroundWindow($hwnd)
                Invoke-ClickScreenPoint ([int]($b.Left + $b.Width / 2)) ([int]($b.Top + $b.Height / 2))
                Write-EcOk @{ clicked = $e.Current.Name; method = "UIABoundingRectClick" }
              }
            }
          }
          Write-EcError "AX_TEXT_NOT_FOUND: '$needle' not found in UIA tree"
        }
        { $_ -in @("AXFillField", "AXSetValue", "AXTypeText") } {
          $needle = if ($query) { $query.ToLowerInvariant() } else { "" }
          $all = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
          for ($i = 0; $i -lt [math]::Min($all.Count, 600); $i++) {
            $e = $all.Item($i)
            $nm = ([string]$e.Current.Name).ToLowerInvariant()
            $id = ([string]$e.Current.AutomationId).ToLowerInvariant()
            if ($needle -eq "" -or $nm.Contains($needle) -or $id.Contains($needle)) {
              if (Test-SecureElement $e) {
                Write-EcError "AX_SECURE_FIELD_BLOCKED: Refusing to modify secure password field"
              }
              $vp = $null
              if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                $vp.SetValue([string]$val)
                Write-EcOk @{ filled = $e.Current.Name; method = "UIAValuePattern" }
              }
            }
          }
          Write-EcError "Editable UIA field not found for '$query'"
        }
        "AXWaitFor" {
          $timeoutMs = if ($Opts["timeout-ms"]) { [int]$Opts["timeout-ms"] } else { 5000 }
          $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
          $needle = ([string]$query).ToLowerInvariant()
          while ([DateTime]::UtcNow -lt $deadline) {
            $all = $winEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            for ($i = 0; $i -lt [math]::Min($all.Count, 400); $i++) {
              $e = $all.Item($i)
              if (-not (Test-SecureElement $e) -and ([string]$e.Current.Name).ToLowerInvariant().Contains($needle)) {
                Write-EcOk @{ matched = $e.Current.Name }
              }
            }
            Start-Sleep -Milliseconds 150
          }
          Write-EcError "Timed out waiting for '$query'"
        }
        default {
          Write-EcError "Unsupported UIA action: $act"
        }
      }
    }
    "ocr-image" {
      $file = [System.IO.Path]::GetFullPath($Opts["file"])
      if (-not (Test-Path -LiteralPath $file)) { Write-EcError "Image file not found: $file" }
      $res = Run-WinRtOcr $file $Opts["lang"] 0 0
      $res["source"] = $file
      Write-EcOk $res
    }
    "ocr-window" {
      $proc = Find-TargetProcess $Opts["bundle-id"]
      if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING" }
      $hwnd = $proc.MainWindowHandle
      $rect = New-Object EcWin32Native+RECT
      [void][EcWin32Native]::GetWindowRect($hwnd, [ref]$rect)
      $w = [math]::Max(1, $rect.Right - $rect.Left)
      $h = [math]::Max(1, $rect.Bottom - $rect.Top)
      $tmpPng = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "ec-win-ocr-" + [Guid]::NewGuid().ToString("N") + ".png")
      try {
        $bmp = New-Object System.Drawing.Bitmap($w, $h)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
        $gfx.Dispose()
        $bmp.Save($tmpPng, [System.Drawing.Imaging.ImageFormat]::Png)
        $bmp.Dispose()
        $res = Run-WinRtOcr $tmpPng $Opts["lang"] $rect.Left $rect.Top
        $res["source"] = "window:" + $proc.ProcessName
        Write-EcOk $res
      } finally {
        if (Test-Path -LiteralPath $tmpPng) { Remove-Item -LiteralPath $tmpPng -Force -ErrorAction SilentlyContinue }
      }
    }
    "find-text" {
      $q = ([string]$Opts["query"]).Trim().ToLowerInvariant()
      if ([string]::IsNullOrEmpty($q)) { Write-EcError "Missing --query" }
      $ocrData = $null
      $src = ""
      if ($Opts["file"]) {
        $file = [System.IO.Path]::GetFullPath($Opts["file"])
        $ocrData = Run-WinRtOcr $file $Opts["lang"] 0 0
        $src = $file
      } else {
        $proc = Find-TargetProcess $Opts["bundle-id"]
        if ($null -eq $proc) { Write-EcError "APP_NOT_RUNNING" }
        $hwnd = $proc.MainWindowHandle
        $rect = New-Object EcWin32Native+RECT
        [void][EcWin32Native]::GetWindowRect($hwnd, [ref]$rect)
        $w = [math]::Max(1, $rect.Right - $rect.Left)
        $h = [math]::Max(1, $rect.Bottom - $rect.Top)
        $tmpPng = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "ec-win-ocr-" + [Guid]::NewGuid().ToString("N") + ".png")
        try {
          $bmp = New-Object System.Drawing.Bitmap($w, $h)
          $gfx = [System.Drawing.Graphics]::FromImage($bmp)
          $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
          $gfx.Dispose()
          $bmp.Save($tmpPng, [System.Drawing.Imaging.ImageFormat]::Png)
          $bmp.Dispose()
          $ocrData = Run-WinRtOcr $tmpPng $Opts["lang"] $rect.Left $rect.Top
          $src = "window:" + $proc.ProcessName
        } finally {
          if (Test-Path -LiteralPath $tmpPng) { Remove-Item -LiteralPath $tmpPng -Force -ErrorAction SilentlyContinue }
        }
      }
      $matches = @($ocrData.blocks | Where-Object { ([string]$_.text).ToLowerInvariant().Contains($q) })
      Write-EcOk @{ source = $src; query = $Opts["query"]; count = $matches.Count; matches = $matches }
    }
    default {
      Write-EcError "Unknown command: $Command"
    }
  }
} catch {
  Write-EcError $_.Exception.Message
}
