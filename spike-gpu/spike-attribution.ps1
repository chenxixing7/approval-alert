# Attribution: layered-vs-normal window and effect-vs-brush, same 3 Hz cadence.
$ErrorActionPreference = 'Stop'
$spike = $PSScriptRoot
$out = Join-Path $spike 'out'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AttrNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
'@
[AttrNative]::SetProcessDPIAware() | Out-Null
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

function Pump([int]$milliseconds) {
  $until = (Get-Date).AddMilliseconds($milliseconds)
  do {
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{}, [System.Windows.Threading.DispatcherPriority]::Background)
    Start-Sleep -Milliseconds 4
  } while ((Get-Date) -lt $until)
}

function Run-Case([string]$name, [bool]$layered, [bool]$useEffect, [int]$frames) {
  $window = New-Object System.Windows.Window
  $window.WindowStyle = 'None'
  $window.AllowsTransparency = $layered
  $window.Background = if ($layered) { [System.Windows.Media.Brushes]::Transparent } else { [System.Windows.Media.Brushes]::Black }
  $window.Topmost = $true
  $window.ShowInTaskbar = $false
  $window.ShowActivated = $false
  $window.WindowStartupLocation = 'Manual'
  $window.Width = $dipW
  $window.Height = $dipH
  $wb = New-Object System.Windows.Media.Imaging.WriteableBitmap($width, $height, 96.0, 96.0, [System.Windows.Media.PixelFormats]::Bgra32, $null)
  $wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
  $brush = New-Object System.Windows.Media.ImageBrush($wb)
  $brush.Stretch = [System.Windows.Media.Stretch]::Fill
  if ($useEffect) {
    $effect = [GlassLensEffect]::new($bytecode)
    $effect.Input = $brush
    $el = New-Object System.Windows.Shapes.Rectangle
    $el.Fill = [System.Windows.Media.Brushes]::Transparent
    $el.Effect = $effect
    $window.Content = $el
  } else {
    $el = New-Object System.Windows.Controls.Image
    $el.Source = $wb
    $el.Stretch = [System.Windows.Media.Stretch]::Fill
    $window.Content = $el
  }
  $window.Show()
  $window.UpdateLayout()
  $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
  [AttrNative]::SetWindowPos($hwnd, [IntPtr](-1), 200, 300, $width, $height, 0) | Out-Null
  Pump 500
  $proc = [System.Diagnostics.Process]::GetCurrentProcess()
  $cpuBefore = $proc.TotalProcessorTime.TotalMilliseconds
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  for ($i = 0; $i -lt $frames; $i++) {
    $wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
    Pump 300
  }
  $sw.Stop()
  $cpuAfter = $proc.TotalProcessorTime.TotalMilliseconds
  $per = ($cpuAfter - $cpuBefore) / $frames
  "{0,-34} frames={1} wall={2:N0}ms cpuPerFrame={3:N2}ms totalCpu={4:N0}ms" -f $name, $frames, $sw.Elapsed.TotalMilliseconds, $per, ($cpuAfter - $cpuBefore)
  $window.Close()
  Pump 150
}

Run-Case 'layered + effect (GPU)' $true $true 24
Run-Case 'layered + image brush' $true $false 24
Run-Case 'normal window + effect' $false $true 24
Run-Case 'normal window + image' $false $false 24
