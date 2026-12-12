# Banner-shaped GPU probe: layered transparent WPF window + rounded clip + ps_3_0
# lens effect, measured like the real banner (3 Hz backdrop updates).
$ErrorActionPreference = 'Stop'
$spike = $PSScriptRoot
$out = Join-Path $spike 'out'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LayeredNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
}
'@
[LayeredNative]::SetProcessDPIAware() | Out-Null
Add-Type -TypeDefinition (Get-Content (Join-Path $spike 'GlassGpuBridge.cs') -Raw) -ReferencedAssemblies 'WindowsBase','PresentationCore','PresentationFramework' -ErrorAction Stop

$width = 1140; $height = 177; $stride = $width * 4
$cardX = 1350; $cardY = 78
$dipW = 760.0; $dipH = 118.0; $margin = 64.0
$radiusPx = 45.0; $bevelPx = 39.0
$lens = 0.7; $dome = 0.09; $dispersion = 0.07; $saturation = 0.85; $lift = 0.012

# Capture + blur the backdrop exactly like the plugin does.
$capture = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($capture)
$g.CopyFromScreen($cardX, $cardY, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$g.Dispose()
$small = New-Object System.Drawing.Bitmap($capture, 570, [Math]::Max(1, [int]($height / 2)))
$blurred = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$bg = [System.Drawing.Graphics]::FromImage($blurred)
$bg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$bg.DrawImage($small, 0, 0, $width, $height)
$bg.Dispose(); $small.Dispose(); $capture.Dispose()
$srcBytes = New-Object byte[] ($stride * $height)
$bd = $blurred.LockBits((New-Object System.Drawing.Rectangle(0,0,$width,$height)), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
[System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $srcBytes, 0, $srcBytes.Length)
$blurred.UnlockBits($bd)

# Compile the baked HLSL and time it.
$hlsl = Get-Content (Join-Path $spike 'lens.hlsl') -Raw
$fmt = [System.Globalization.CultureInfo]::InvariantCulture
$hlsl = $hlsl.Replace('__W__', [string]::Format($fmt, '{0:F1}', $width))
$hlsl = $hlsl.Replace('__H__', [string]::Format($fmt, '{0:F1}', $height))
$hlsl = $hlsl.Replace('__RADIUS__', [string]::Format($fmt, '{0:F2}', $radiusPx))
$hlsl = $hlsl.Replace('__BEVEL__', [string]::Format($fmt, '{0:F2}', $bevelPx))
$hlsl = $hlsl.Replace('__LENS__', [string]::Format($fmt, '{0:F3}', $lens))
$hlsl = $hlsl.Replace('__DOME__', [string]::Format($fmt, '{0:F3}', $dome))
$hlsl = $hlsl.Replace('__DISPERSION__', [string]::Format($fmt, '{0:F3}', $dispersion))
$hlsl = $hlsl.Replace('__SATURATION__', [string]::Format($fmt, '{0:F3}', $saturation))
$hlsl = $hlsl.Replace('__LIFT__', [string]::Format($fmt, '{0:F4}', $lift))
$swCompile = [System.Diagnostics.Stopwatch]::StartNew()
$bytecode = [ShaderCompiler]::Compile($hlsl, 'main', 'ps_3_0')
$swCompile.Stop()
[System.IO.File]::WriteAllBytes((Join-Path $out 'lens.ps'), $bytecode)
$asm = [ShaderCompiler]::Disassemble($bytecode)
$ops = 0
if ($asm -ne $null) {
  [System.IO.File]::WriteAllText((Join-Path $out 'lens.asm'), $asm, (New-Object System.Text.UTF8Encoding($false)))
  $ops = @(($asm -split "`r?`n") | Where-Object { $_ -match '^\s{4,}[a-z][a-z0-9_]*\s' }).Count
}
"compile: {0:N1} ms, {1} bytes, ~{2} shader ops (ps_3_0)" -f $swCompile.Elapsed.TotalMilliseconds, $bytecode.Length, $ops

# Layered transparent topmost window shaped like the banner card (760x118 DIP + 64 margin).
$window = New-Object System.Windows.Window
$window.WindowStyle = 'None'
$window.AllowsTransparency = $true
$window.Background = [System.Windows.Media.Brushes]::Transparent
$window.Topmost = $true
$window.ShowInTaskbar = $false
$window.ShowActivated = $false
$window.ResizeMode = 'NoResize'
$window.WindowStartupLocation = 'Manual'
$window.Width = $dipW + 2 * $margin
$window.Height = $dipH + 2 * $margin
$card = New-Object System.Windows.Controls.Border
$card.Margin = New-Object System.Windows.Thickness($margin)
$card.CornerRadius = New-Object System.Windows.CornerRadius(30)
$card.Clip = New-Object System.Windows.Media.RectangleGeometry((New-Object System.Windows.Rect(0, 0, $dipW, $dipH)), 30, 30)
$wb = New-Object System.Windows.Media.Imaging.WriteableBitmap($width, $height, 96.0, 96.0, [System.Windows.Media.PixelFormats]::Bgra32, $null)
$wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
$brush = New-Object System.Windows.Media.ImageBrush($wb)
$brush.Stretch = [System.Windows.Media.Stretch]::Fill
$effect = [GlassLensEffect]::new($bytecode)
$effect.Input = $brush
$glass = New-Object System.Windows.Shapes.Rectangle
$glass.Fill = [System.Windows.Media.Brushes]::Transparent
$glass.Effect = $effect
$card.Child = $glass
$window.Content = $card
$window.Show()
$window.UpdateLayout()
$hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
[LayeredNative]::SetWindowPos($hwnd, [IntPtr](-1), ($cardX - [int]($margin * 1.5)), ($cardY - [int]($margin * 1.5)), [int](($dipW + 2 * $margin) * 1.5), [int](($dipH + 2 * $margin) * 1.5), 0) | Out-Null

function Pump([int]$milliseconds) {
  $until = (Get-Date).AddMilliseconds($milliseconds)
  do {
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{}, [System.Windows.Threading.DispatcherPriority]::Background)
    Start-Sleep -Milliseconds 4
  } while ((Get-Date) -lt $until)
}
Pump 700

# Screenshot the card region while the layered window shows the GPU glass.
$shot = New-Object System.Drawing.Bitmap($width, $height)
$g = [System.Drawing.Graphics]::FromImage($shot)
$g.CopyFromScreen($cardX, $cardY, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$g.Dispose()
$shot.Save((Join-Path $out 'layered-window.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$c = $shot.GetPixel(570, 88)
$corner = $shot.GetPixel(6, 6)
"layered window: center=({0},{1},{2}) corner=({3},{4},{5})" -f $c.R, $c.G, $c.B, $corner.R, $corner.G, $corner.B
$shot.Dispose()

# Banner-like cadence: 3 Hz backdrop updates for 8 s, measure CPU.
$proc = [System.Diagnostics.Process]::GetCurrentProcess()
$cpuBefore = $proc.TotalProcessorTime.TotalMilliseconds
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$frames = 26
for ($i = 0; $i -lt $frames; $i++) {
  $wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
  Pump 300
}
$sw.Stop()
$cpuAfter = $proc.TotalProcessorTime.TotalMilliseconds
"layered GPU @3Hz: frames={0} wall={1:N0}ms cpuPerFrame={2:N2}ms cpuTotal={3:N0}ms ({4:N1}% of one core)" -f $frames, $sw.Elapsed.TotalMilliseconds, (($cpuAfter - $cpuBefore) / $frames), ($cpuAfter - $cpuBefore), (100.0 * ($cpuAfter - $cpuBefore) / $sw.Elapsed.TotalMilliseconds)

$window.Close()
Pump 100
