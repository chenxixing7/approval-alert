# Clean metrics: DispatcherTimer drives banner-like updates, no PowerShell pump.
$ErrorActionPreference = 'Stop'
$spike = $PSScriptRoot
$out = Join-Path $spike 'out'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MetricsNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
'@
[MetricsNative]::SetProcessDPIAware() | Out-Null
Add-Type -TypeDefinition (Get-Content (Join-Path $spike 'GlassGpuBridge.cs') -Raw) -ReferencedAssemblies 'WindowsBase','PresentationCore','PresentationFramework' -ErrorAction Stop
$bytecode = [System.IO.File]::ReadAllBytes((Join-Path $out 'lens.ps'))

$width = 1140; $height = 177; $stride = $width * 4
$dipW = 760.0; $dipH = 118.0
$source = [System.Drawing.Image]::FromFile((Join-Path $out 'input-blurred.png'))
$ib = [System.Drawing.Bitmap]::new($source)
$bd = $ib.LockBits((New-Object System.Drawing.Rectangle(0,0,$width,$height)), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$srcBytes = New-Object byte[] ($stride * $height)
[System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $srcBytes, 0, $srcBytes.Length)
$ib.UnlockBits($bd); $ib.Dispose(); $source.Dispose()

function Run-Case([string]$name, [bool]$useEffect, [bool]$updatePixels, [int]$durationMs) {
  $script:frameCount = 0
  $window = New-Object System.Windows.Window
  $window.WindowStyle = 'None'
  $window.AllowsTransparency = $true
  $window.Background = [System.Windows.Media.Brushes]::Transparent
  $window.Topmost = $true
  $window.ShowInTaskbar = $false
  $window.ShowActivated = $false
  $window.WindowStartupLocation = 'Manual'
  $window.Width = $dipW
  $window.Height = $dipH
  $card = New-Object System.Windows.Controls.Border
  $card.CornerRadius = New-Object System.Windows.CornerRadius(30)
  $card.Clip = New-Object System.Windows.Media.RectangleGeometry((New-Object System.Windows.Rect(0, 0, $dipW, $dipH)), 30, 30)
  $wb = New-Object System.Windows.Media.Imaging.WriteableBitmap($width, $height, 96.0, 96.0, [System.Windows.Media.PixelFormats]::Bgra32, $null)
  $wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
  if ($useEffect) {
    $brush = New-Object System.Windows.Media.ImageBrush($wb)
    $brush.Stretch = [System.Windows.Media.Stretch]::Fill
    $effect = [GlassLensEffect]::new($bytecode)
    $effect.Input = $brush
    $el = New-Object System.Windows.Shapes.Rectangle
    $el.Fill = [System.Windows.Media.Brushes]::Transparent
    $el.Effect = $effect
    $card.Child = $el
  } else {
    $el = New-Object System.Windows.Controls.Image
    $el.Source = $wb
    $el.Stretch = [System.Windows.Media.Stretch]::Fill
    $card.Child = $el
  }
  $window.Content = $card
  
  $window.Show()
  $window.UpdateLayout()
  $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
  [MetricsNative]::SetWindowPos($hwnd, [IntPtr](-1), 200, 300, $width, $height, 0) | Out-Null

  $script:tickCount = 0
  $tick = New-Object System.Windows.Threading.DispatcherTimer
  $tick.Interval = [TimeSpan]::FromMilliseconds(300)
  $tick.Add_Tick({
    $script:tickCount++
    if ($updatePixels) {
      $script:wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $script:srcBytes, $stride, 0)
    }
  })
  $stopTimer = New-Object System.Windows.Threading.DispatcherTimer
  $stopTimer.Interval = [TimeSpan]::FromMilliseconds($durationMs)
  $stopTimer.Add_Tick({ $stopTimer.Stop(); $tick.Stop(); $window.Close(); $script:frame.Continue = $false })
  $script:wb = $wb; $script:srcBytes = $srcBytes

  $proc = [System.Diagnostics.Process]::GetCurrentProcess()
  $cpuBefore = $proc.TotalProcessorTime.TotalMilliseconds
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $script:frame = New-Object System.Windows.Threading.DispatcherFrame
  $tick.Start()
  $stopTimer.Start()
  [System.Windows.Threading.Dispatcher]::PushFrame($script:frame)
  $sw.Stop()
  $cpuAfter = $proc.TotalProcessorTime.TotalMilliseconds
  $frames = [Math]::Max(1, $script:tickCount)
  Write-Host ("{0,-38} ticks={1} wall={2:N0}ms cpuPerTick={3:N2}ms cpuTotal={4:N0}ms" -f $name, $script:tickCount, $sw.Elapsed.TotalMilliseconds, (($cpuAfter - $cpuBefore) / $frames), ($cpuAfter - $cpuBefore))
  return ($cpuAfter - $cpuBefore) / $frames
}

$theoretical = @()
$theoretical += Run-Case 'layered + effect (updates, banner cadence)' $true $true 6600
$theoretical += Run-Case 'layered + plain image (updates)' $false $true 6600
$theoretical += Run-Case 'layered + effect (idle, no updates)' $true $false 6600
Write-Host ("Publish-path (effect) per tick: {0:N2} ms; GPU lens marginal: {1:N2} ms" -f $theoretical[0], ($theoretical[0] - $theoretical[1]))
