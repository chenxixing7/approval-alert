# Software-rendering compatibility probe: does the ps_3_0 ShaderEffect still draw
# when WPF runs without hardware acceleration (RDP / driver fallback)?
$ErrorActionPreference = 'Stop'
$spike = $PSScriptRoot
$out = Join-Path $spike 'out'
$log = Join-Path $out 'soft-render.txt'

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SoftNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
'@
[SoftNative]::SetProcessDPIAware() | Out-Null

# Force software rendering before any Window exists.
[System.Windows.Media.RenderOptions]::ProcessRenderMode = [System.Windows.Interop.RenderMode]::SoftwareOnly
$lines = @()
$lines += ('tier=' + [System.Windows.Media.RenderCapability]::Tier)
$lines += ('ps3supported=' + [System.Windows.Media.RenderCapability]::IsPixelShaderVersionSupported(3, 0))
$lines += ('processRenderMode=' + [System.Windows.Media.RenderOptions]::ProcessRenderMode)

Add-Type -TypeDefinition (Get-Content (Join-Path $spike 'GlassGpuBridge.cs') -Raw) -ReferencedAssemblies 'WindowsBase','PresentationCore','PresentationFramework' -ErrorAction Stop
$bytecode = [System.IO.File]::ReadAllBytes((Join-Path $out 'lens.ps'))

$width = 1140; $height = 177
$source = [System.Drawing.Image]::FromFile((Join-Path $out 'input-blurred.png'))
$ib = [System.Drawing.Bitmap]::new($source)
$rect = New-Object System.Drawing.Rectangle(0, 0, $width, $height)
$bd = $ib.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$bytes = New-Object byte[] ($width * $height * 4)
[System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $bytes, 0, $bytes.Length)
$ib.UnlockBits($bd); $ib.Dispose(); $source.Dispose()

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
$wb.WritePixels((New-Object System.Windows.Int32Rect(0, 0, $width, $height)), $bytes, $width * 4, 0)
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
$window.Show()
$window.UpdateLayout()
$hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($window)).Handle
[SoftNative]::SetWindowPos($hwnd, [IntPtr](-1), 250, 250, $width, $height, 0) | Out-Null

$until = (Get-Date).AddMilliseconds(900)
do {
  [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{}, [System.Windows.Threading.DispatcherPriority]::Background)
  Start-Sleep -Milliseconds 10
} while ((Get-Date) -lt $until)

$shot = New-Object System.Drawing.Bitmap($width, $height)
$g = [System.Drawing.Graphics]::FromImage($shot)
$g.CopyFromScreen(250, 250, 0, 0, (New-Object System.Drawing.Size($width, $height)))
$g.Dispose()
$shot.Save((Join-Path $out 'soft.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$shot.Dispose()

function Compare-Psnr([string]$a, [string]$b) {
  $ia = [System.Drawing.Bitmap]::new($a)
  $ib2 = [System.Drawing.Bitmap]::new($b)
  $sse = 0.0; $n = 0
  for ($y = 55; $y -lt ($ia.Height - 55); $y += 2) {
    for ($x = 80; $x -lt ($ia.Width - 80); $x += 2) {
      $ca = $ia.GetPixel($x, $y); $cb = $ib2.GetPixel($x, $y)
      $dr = [double]$ca.R - $cb.R; $dg = [double]$ca.G - $cb.G; $db = [double]$ca.B - $cb.B
      $sse += ($dr * $dr + $dg * $dg + $db * $db) / 3.0
      $n++
    }
  }
  $ia.Dispose(); $ib2.Dispose()
  $mse = $sse / [Math]::Max(1, $n)
  if ($mse -le 0.000001) { return 99.0 }
  return 10.0 * [Math]::Log10(255.0 * 255.0 / $mse)
}
$soft = Join-Path $out 'soft.png'
$lines += ('effectRejected=' + [GlassLensEffect]::HardwareRejected)
if (Test-Path (Join-Path $out 'gpu.png')) { $lines += ('psnrSoftVsGpu=' + [Math]::Round((Compare-Psnr $soft (Join-Path $out 'gpu.png')), 2)) }
$lines += ('psnrSoftVsRawInput=' + [Math]::Round((Compare-Psnr $soft (Join-Path $out 'input-blurred.png')), 2))
$window.Close()
$lines | Set-Content $log -Encoding UTF8
$lines | ForEach-Object { $_ }
