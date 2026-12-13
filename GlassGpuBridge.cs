// GPU lens bridge (C# 5, compiled at runtime through PowerShell Add-Type).
// - ShaderCompiler: d3dcompiler_47!D3DCompile / D3DDisassemble, no SDK needed.
// - GlassLensEffect: WPF ShaderEffect subclass fed with runtime ps_3_0 bytecode
//   via PixelShader.SetStreamSource (no embedded resources, no pack URIs), whose
//   backdrop arrives through a sampler dependency property (ImageBrush).
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Effects;

public static class ShaderCompiler {
  [DllImport("d3dcompiler_47.dll", CharSet = CharSet.Ansi, SetLastError = true)]
  static extern int D3DCompile(byte[] pSrcData, UIntPtr SrcDataSize, string pSourceName,
    IntPtr pDefines, IntPtr pInclude, string pEntrypoint, string pTarget, uint Flags1, uint Flags2,
    out IntPtr ppCode, out IntPtr ppErrorMsgs);

  [DllImport("d3dcompiler_47.dll", CharSet = CharSet.Ansi, SetLastError = true)]
  static extern int D3DDisassemble(byte[] pSrcData, UIntPtr SrcDataSize, uint Flags, string szComments,
    out IntPtr ppDisassembly);

  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate IntPtr GetBufferPointerFn(IntPtr self);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate UIntPtr GetBufferSizeFn(IntPtr self);

  static byte[] BlobToArray(IntPtr blob) {
    if (blob == IntPtr.Zero) return null;
    IntPtr vtable = Marshal.ReadIntPtr(blob);
    var getPtr = (GetBufferPointerFn)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtable, 3 * IntPtr.Size), typeof(GetBufferPointerFn));
    var getSize = (GetBufferSizeFn)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtable, 4 * IntPtr.Size), typeof(GetBufferSizeFn));
    IntPtr pointer = getPtr(blob);
    UIntPtr size = getSize(blob);
    byte[] data = new byte[(int)(ulong)size];
    Marshal.Copy(pointer, data, 0, data.Length);
    return data;
  }

  public static byte[] Compile(string hlsl, string entry, string target) {
    byte[] source = System.Text.Encoding.ASCII.GetBytes(hlsl);
    IntPtr code = IntPtr.Zero;
    IntPtr errors = IntPtr.Zero;
    try {
      // D3DCOMPILE_OPTIMIZATION_LEVEL3 = 1 << 15.
      int hr = D3DCompile(source, (UIntPtr)(uint)source.Length, "lens.hlsl", IntPtr.Zero, IntPtr.Zero,
        entry, target, 1u << 15, 0u, out code, out errors);
      if (errors != IntPtr.Zero) {
        byte[] text = BlobToArray(errors);
        if (hr != 0) throw new InvalidOperationException(text == null ? "compile failed" : System.Text.Encoding.ASCII.GetString(text));
      }
      if (hr != 0) throw new InvalidOperationException("D3DCompile hr=" + hr);
      return BlobToArray(code);
    } finally {
      if (code != IntPtr.Zero) Marshal.Release(code);
      if (errors != IntPtr.Zero) Marshal.Release(errors);
    }
  }

  public static string Disassemble(byte[] bytecode) {
    IntPtr blob = IntPtr.Zero;
    try {
      int hr = D3DDisassemble(bytecode, (UIntPtr)(uint)bytecode.Length, 0u, null, out blob);
      if (hr != 0) return null;
      byte[] text = BlobToArray(blob);
      return text == null ? null : System.Text.Encoding.ASCII.GetString(text);
    } finally {
      if (blob != IntPtr.Zero) Marshal.Release(blob);
    }
  }
}

public sealed class GlassLensEffect : ShaderEffect {
  public static bool HardwareRejected;
  static PixelShader _sharedShader;
  static byte[] _sharedBytecode;

  static PixelShader AcquireShader(byte[] bytecode) {
    if (_sharedShader == null || _sharedBytecode != bytecode) {
      PixelShader shader = new PixelShader();
      shader.SetStreamSource(new MemoryStream(bytecode, false));
      shader.Freeze();
      PixelShader.InvalidPixelShaderEncountered += delegate { HardwareRejected = true; };
      _sharedShader = shader;
      _sharedBytecode = bytecode;
    }
    return _sharedShader;
  }

  public GlassLensEffect(byte[] bytecode) {
    PixelShader = AcquireShader(bytecode);
    UpdateShaderValue(InputProperty);
    UpdateShaderValue(FocusProperty);
  }

  // Backdrop sampler at register s0 (WPF's implicit-input sampler does not bind
  // for custom effects in .NET Framework 4.8; a sampler property does).
  public static readonly DependencyProperty InputProperty =
    RegisterPixelShaderSamplerProperty("Input", typeof(GlassLensEffect), 0, SamplingMode.Bilinear);

  public static readonly DependencyProperty FocusProperty = DependencyProperty.Register(
    "Focus", typeof(System.Windows.Media.Media3D.Point3D), typeof(GlassLensEffect),
    new UIPropertyMetadata(new System.Windows.Media.Media3D.Point3D(0.5,0.5,0), PixelShaderConstantCallback(0)));
  public System.Windows.Media.Media3D.Point3D Focus {
    get { return (System.Windows.Media.Media3D.Point3D)GetValue(FocusProperty); }
    set { SetValue(FocusProperty, value); }
  }
  public Brush Input {
    get { return (Brush)GetValue(InputProperty); }
    set { SetValue(InputProperty, value); }
  }
}

