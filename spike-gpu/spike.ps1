# GPU spike driver: compares the CPU GlassLens pass with a ps_3_0 WPF ShaderEffect
# on the very same captured backdrop. Isolated from the plugin; writes PNG + metrics.
$ErrorActionPreference = 'Stop'
$spike = $PSScriptRoot
$pluginRoot = Split-Path $spike -Parent
$out = Join-Path $spike 'out'
New-Item -ItemType Directory -Force -Path $out | Out-Null

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SpikeNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
'@
[SpikeNative]::SetProcessDPIAware() | Out-Null
Start-Sleep -Milliseconds 120

Add-Type -TypeDefinition (Get-Content (Join-Path $spike 'GlassGpuBridge.cs') -Raw) -ReferencedAssemblies 'WindowsBase','PresentationCore','PresentationFramework' -ErrorAction Stop

# CPU reference: compile the production lens C# straight out of the plugin source.
$pluginSrc = Get-Content (Join-Path $pluginRoot 'index.js') -Raw
$m = [regex]::Match($pluginSrc, 'const GLASS_LENS_CSHARP = String\.raw`([\s\S]*?)`\r?\n/\*\* Content hash')
if (-not $m.Success) { throw 'CPU lens C# not found in plugin source' }
Add-Type -TypeDefinition $m.Groups[1].Value -ReferencedAssemblies System.Drawing -ErrorAction Stop

$width = 1140; $height = 177; $stride = $width * 4
$cardX = 1350; $cardY = 78
$radiusPx = 45.0; $bevelPx = 39.0
$saturation = 0.85; $lens = 0.7; $dome = 0.09; $dispersion = 0.07; $lift = 0.012
$rect = New-Object System.Drawing.Rectangle(0, 0, $width, $height)

# 1. Capture the real card-sized backdrop and apply the same 2x down/up blur.
$capture = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($capture)
$g.CopyFromScreen($cardX, $cardY, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$g.Dispose()
$capture.Save((Join-Path $out 'backdrop-capture.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$small = New-Object System.Drawing.Bitmap($capture, [Math]::Max(1, [int]($width / 2)), [Math]::Max(1, [int]($height / 2)))
$blurred = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$bg = [System.Drawing.Graphics]::FromImage($blurred)
$bg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$bg.DrawImage($small, 0, 0, $width, $height)
$bg.Dispose(); $small.Dispose(); $capture.Dispose()
$blurred.Save((Join-Path $out 'input-blurred.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$srcBytes = New-Object byte[] ($stride * $height)
$bd = $blurred.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
[System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $srcBytes, 0, $srcBytes.Length)
$blurred.UnlockBits($bd)

# 2. CPU lens reference output.
$dstBytes = New-Object byte[] ($stride * $height)
[GlassLens]::RenderTo($srcBytes, $stride, $width, $height, $saturation, $lift, $lens, $dome, $bevelPx, $radiusPx, $dispersion, $dstBytes)
function Save-Bgra([byte[]]$bytes, [string]$path) {
  $bmp = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $d = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::WriteOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $d.Scan0, $bytes.Length)
  $bmp.UnlockBits($d)
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
Save-Bgra $dstBytes (Join-Path $out 'cpu.png')

# 3. Bake the per-banner constants into the HLSL, compile it to ps_3_0 bytecode.
$hlsl = Get-Content (Join-Path $spike 'lens.hlsl') -Raw
$hlsl = $hlsl.Replace('__W__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F1}', $width))
$hlsl = $hlsl.Replace('__H__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F1}', $height))
$hlsl = $hlsl.Replace('__RADIUS__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F2}', $radiusPx))
$hlsl = $hlsl.Replace('__BEVEL__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F2}', $bevelPx))
$hlsl = $hlsl.Replace('__LENS__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F3}', $lens))
$hlsl = $hlsl.Replace('__DOME__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F3}', $dome))
$hlsl = $hlsl.Replace('__DISPERSION__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F3}', $dispersion))
$hlsl = $hlsl.Replace('__SATURATION__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F3}', $saturation))
$hlsl = $hlsl.Replace('__LIFT__', [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:F4}', $lift))
[System.IO.File]::WriteAllText((Join-Path $out 'lens-baked.hlsl'), $hlsl, (New-Object System.Text.UTF8Encoding($false)))
$bytecode = [ShaderCompiler]::Compile($hlsl, 'main', 'ps_3_0')
[System.IO.File]::WriteAllBytes((Join-Path $out 'lens.ps'), $bytecode)
$asm = [ShaderCompiler]::Disassemble($bytecode)
if ($asm -ne $null) {
  [System.IO.File]::WriteAllText((Join-Path $out 'lens.asm'), $asm, (New-Object System.Text.UTF8Encoding($false)))
  $opcodes = @(($asm -split "`r?`n") | Where-Object { $_ -match '^\s{4,}[a-z][a-z0-9_]*(\s+|\s*$)' -and $_ -notmatch '^\s+(dcl|def|ps_|phase|endif|end)' })
  Write-Host ("shader: {0} bytes, {1} arithmetic/texture ops in disassembly" -f $bytecode.Length, $opcodes.Count)
} else {
  Write-Host ("shader: {0} bytes (disassembly unavailable)" -f $bytecode.Length)
}

function New-LensWindow {
  $window = New-Object System.Windows.Window
  $window.WindowStyle = 'None'
  $window.ResizeMode = 'NoResize'
  $window.AllowsTransparency = $false
  $window.Topmost = $true
  $window.ShowInTaskbar = $false
  $window.ShowActivated = $false
  $window.WindowStartupLocation = 'Manual'
  $window.Background = [System.Windows.Media.Brushes]::Black
  $window.Width = $width / 1.5
  $window.Height = $height / 1.5
  $wb = New-Object System.Windows.Media.Imaging.WriteableBitmap($width, $height, 96.0, 96.0, [System.Windows.Media.PixelFormats]::Bgra32, $null)
  $wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
  $brush = New-Object System.Windows.Media.ImageBrush($wb)
  $brush.Stretch = [System.Windows.Media.Stretch]::Fill
  $effect = [GlassLensEffect]::new($bytecode)
  $effect.Input = $brush
  $element = New-Object System.Windows.Shapes.Rectangle
  $element.Width = $width / 1.5
  $element.Height = $height / 1.5
  $element.Fill = [System.Windows.Media.Brushes]::Transparent
  $element.Effect = $effect
  $window.Content = $element
  return @{ window = $window; wb = $wb; brush = $brush; effect = $effect }
}

function Pump([int]$milliseconds) {
  $until = (Get-Date).AddMilliseconds($milliseconds)
  do {
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{}, [System.Windows.Threading.DispatcherPriority]::Background)
    Start-Sleep -Milliseconds 4
  } while ((Get-Date) -lt $until)
}

function Get-GpuEnginePercent([int]$targetPid) {
  try {
    $samples = (Get-Counter -Counter '\GPU Engine(*)\Utilization Percentage' -MaxSamples 1 -ErrorAction Stop).CounterSamples
    $sum = 0.0
    foreach ($s in $samples) {
      if ($s.InstanceName -like "*pid_$targetPid*") { $sum += $s.CookedValue }
    }
    return [Math]::Round($sum, 2)
  } catch { return -1 }
}

# 4. GPU window: measure first frame latency, screenshot it.
$part = New-LensWindow
$renderTimes = New-Object System.Collections.ArrayList
$handler = [System.EventHandler]{
  [void]$script:renderTimes.Add((Get-Date))
}
[System.Windows.Media.CompositionTarget]::add_Rendering($handler)
$t0 = Get-Date
$part.window.Show()
$part.window.UpdateLayout()
$hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($part.window)).Handle
[SpikeNative]::SetWindowPos($hwnd, [IntPtr](-1), 250, 250, $width, $height, 0) | Out-Null
Pump 800
$script:renderTimes.Clear() | Out-Null
Pump 1000
$framesRendered = $script:renderTimes.Count
if ($framesRendered -gt 1) {
  $deltas = for ($i = 1; $i -lt $framesRendered; $i++) { ($script:renderTimes[$i] - $script:renderTimes[$i - 1]).TotalMilliseconds }
  $avgFrame = ($deltas | Measure-Object -Average).Average
} else { $avgFrame = -1 }
if ($firstDummy -eq $null) { $firstDummy = $null }
Pump 100
$shot = New-Object System.Drawing.Bitmap($width, $height)
$g = [System.Drawing.Graphics]::FromImage($shot)
$g.CopyFromScreen(250, 250, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$g.Dispose()
$shot.Save((Join-Path $out 'gpu.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$shot.Dispose()
"compositor: {0} frames in 1s, avg {1:N2} ms/frame; effect rejected by driver: {2}" -f $framesRendered, $avgFrame, [GlassLensEffect]::HardwareRejected

# 5. Compare CPU vs GPU output (interior only: corners are AA/edge territory).
$cpuImage = [System.Drawing.Bitmap]::new((Join-Path $out 'cpu.png'))
$gpuImage = [System.Drawing.Bitmap]::new((Join-Path $out 'gpu.png'))
$insetX = 80; $insetY = 55
$sse = 0.0; $sumAbs = 0.0; $count = 0; $maxDiff = 0; $sumCpu = 0.0; $sumGpu = 0.0
for ($yy = $insetY; $yy -lt ($height - $insetY); $yy += 2) {
  for ($xx = $insetX; $xx -lt ($width - $insetX); $xx += 2) {
    $c = $cpuImage.GetPixel($xx, $yy); $p = $gpuImage.GetPixel($xx, $yy)
    $dr = [double]$c.R - $p.R; $dg = [double]$c.G - $p.G; $db = [double]$c.B - $p.B
    $sse += ($dr * $dr + $dg * $dg + $db * $db) / 3.0
    $sumAbs += ([Math]::Abs($dr) + [Math]::Abs($dg) + [Math]::Abs($db)) / 3.0
    $sumCpu += ($c.R + $c.G + $c.B) / 3.0
    $sumGpu += ($p.R + $p.G + $p.B) / 3.0
    $maxDiff = [Math]::Max($maxDiff, [Math]::Max([Math]::Abs($dr), [Math]::Max([Math]::Abs($dg), [Math]::Abs($db))))
    $count++
  }
}
$mse = $sse / [Math]::Max(1, $count)
$psnr = if ($mse -le 0.000001) { 99.0 } else { 10.0 * [Math]::Log10(255.0 * 255.0 / $mse) }
$mae = $sumAbs / [Math]::Max(1, $count)
$bias = ($sumGpu - $sumCpu) / [Math]::Max(1, $count)
$compare = New-Object System.Drawing.Bitmap($width, ($height * 2 + 8), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$cg = [System.Drawing.Graphics]::FromImage($compare)
$cg.Clear([System.Drawing.Color]::FromArgb(255, 20, 20, 26))
$cg.DrawImage($cpuImage, 0, 0)
$cg.DrawImage($gpuImage, 0, $height + 8)
$cg.Dispose()
$compare.Save((Join-Path $out 'compare-cpu-gpu.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$compare.Dispose()
$cpuImage.Dispose(); $gpuImage.Dispose()
"CPU vs GPU interior: PSNR={0:N2} dB  meanAbsDiff={1:N2}  maxDiff={2}  luminanceBias={3:N2}" -f $psnr, $mae, $maxDiff, $bias

# 6. Does a WriteableBitmap + ImageBrush update reach the shader without rebuilding it?
$solid = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$sg = [System.Drawing.Graphics]::FromImage($solid)
$sg.Clear([System.Drawing.Color]::FromArgb(255, 255, 0, 0))
$sg.Dispose()
$redBytes = New-Object byte[] ($stride * $height)
$rbd = $solid.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
[System.Runtime.InteropServices.Marshal]::Copy($rbd.Scan0, $redBytes, 0, $redBytes.Length)
$solid.UnlockBits($rbd); $solid.Dispose()
$part.wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $redBytes, $stride, 0)
Pump 400
$check = New-Object System.Drawing.Bitmap($width, $height)
$cg2 = [System.Drawing.Graphics]::FromImage($check)
$cg2.CopyFromScreen(250, 250, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$cg2.Dispose()
$cp = $check.GetPixel(570, 88)
"WB+ImageBrush live update: center=({0},{1},{2}) (expect near-red after refraction)" -f $cp.R, $cp.G, $cp.B
$check.Dispose()
$part.wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
Pump 300

# 7. CPU cost of the GPU path while updating the backdrop (banner-like cadence).
$proc = [System.Diagnostics.Process]::GetCurrentProcess()
$cpuBefore = $proc.TotalProcessorTime.TotalMilliseconds
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$frames = 60
for ($i = 0; $i -lt $frames; $i++) {
  $part.wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
  Pump 25
}
$sw.Stop()
$cpuAfter = $proc.TotalProcessorTime.TotalMilliseconds
$gpuLoad = Get-GpuEnginePercent $proc.Id
"GPU path @40Hz-ish: frames={0} wall={1:N0}ms cpuPerFrame={2:N2}ms gpuEngineSamples={3}% (pid {4})" -f $frames, $sw.Elapsed.TotalMilliseconds, (($cpuAfter - $cpuBefore) / $frames), $gpuLoad, $proc.Id

$cpuBefore = $proc.TotalProcessorTime.TotalMilliseconds
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$frames3 = 20
for ($i = 0; $i -lt $frames3; $i++) {
  $part.wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $srcBytes, $stride, 0)
  Pump 300
}
$sw.Stop()
$cpuAfter = $proc.TotalProcessorTime.TotalMilliseconds
"GPU path @3Hz: frames={0} wall={1:N0}ms cpuPerFrame={2:N2}ms" -f $frames3, $sw.Elapsed.TotalMilliseconds, (($cpuAfter - $cpuBefore) / $frames3)

$part.window.Close()
Pump 150
[System.Windows.Media.CompositionTarget]::remove_Rendering($handler)

# 8. CPU lens cost on the same buffer (warm).
$cpuBefore = $proc.TotalProcessorTime.TotalMilliseconds
$sw = [System.Diagnostics.Stopwatch]::StartNew()
for ($i = 0; $i -lt 50; $i++) {
  [GlassLens]::RenderTo($srcBytes, $stride, $width, $height, $saturation, $lift, $lens, $dome, $bevelPx, $radiusPx, $dispersion, $dstBytes)
}
$sw.Stop()
$cpuAfter = $proc.TotalProcessorTime.TotalMilliseconds
"CPU lens: wallPerFrame={0:N2}ms cpuPerFrame={1:N2}ms (50 warm iterations)" -f ($sw.Elapsed.TotalMilliseconds / 50), (($cpuAfter - $cpuBefore) / 50)

# 9. Software-rendering compatibility probe (separate process; ps_3_0 has no software shader).
$softScript = Join-Path $spike 'spike-soft.ps1'
if (Test-Path $softScript) {
  Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',$softScript -Wait -WindowStyle Hidden | Out-Null
  $softLog = Join-Path $out 'soft-render.txt'
  if (Test-Path $softLog) { Get-Content $softLog }
}
