# GPU PoC：WPF ShaderEffect + 运行时编译 ps_3_0 透镜

与插件隔离的可行性验证。不修改插件运行逻辑，只读取插件源码里的 CPU 透镜 C# 作为对照。

## 文件

| 文件 | 作用 |
|---|---|
| `lens.hlsl` | CPU `GlassLens.Render` 的 HLSL 移植（SDF 圆角 + 穹顶 + 倒角折射 + 3-tap 色散 + 去饱和）；`__TOKEN__` 在编译前烘焙 |
| `GlassGpuBridge.cs` | `ShaderCompiler`（d3dcompiler_47 P/Invoke，编译/反汇编）+ `GlassLensEffect`（采样器属性版 ShaderEffect） |
| `spike.ps1` | 同背景 CPU vs GPU 截图对比、PSNR、首帧/编译耗时、WB 热更新、软件渲染探测 |
| `spike-banner-shaped.ps1` | 分层透明置顶窗口 + 圆角裁剪 + 3 Hz 更新，验证真实横幅形态 |
| `spike-soft.ps1` | `ProcessRenderMode=SoftwareOnly` 下的兼容性（由 spike.ps1 调用） |
| `output/` | 截图与 shader 字节码/反汇编 |

## 运行

```powershell
cd plugins\approval-alert\spike-gpu
powershell.exe -NoProfile -ExecutionPolicy Bypass -File spike.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File spike-banner-shaped.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File spike-metrics.ps1   # 干净的 DispatcherTimer 指标
```

> 运行时会短暂弹出测试窗口并抓取屏幕上卡片区域，属于正常现象；需要桌面可见（非锁屏）。

## 关键结果（2026-12-01，本机 RTX 5060 / 150%）

- 编译：`D3DCompile` ps_3_0 → **13.4 ms / 1560 B / ~84 条指令**（无需 fxc / SDK）
- 视觉：CPU vs GPU **PSNR 35.38 dB**，平均通道误差 2.15/255（见 `out/compare-cpu-gpu.png`）
- CPU：透镜 **9.38 ms/帧 → ≈0 ms**（GPU 效果本身不占 CPU；发布 WritePixels 两条路径同为 ≈3 ms/tick）
- 首帧：效果可用 ≈29 ms（含编译 13.4 ms），与现有首帧 55–69 ms 同量级
- 分层窗口 + 圆角 + 效果：正常（`out/layered-window.png`）
- `WriteableBitmap + ImageBrush` 热更新可被 shader 实时采样（无需重建 effect）
- **软件渲染（RDP/驱动回退）：ps_3_0 输出纯黑**（`out/soft.png`），且不触发 `InvalidPixelShaderEncountered` → 必须硬件门控 + 保留 CPU 渲染器

## 关键实现注意

1. **WPF .NET 4.8 的隐式输入 sampler（s0）对自定义 ShaderEffect 不生效**；必须用 `RegisterPixelShaderSamplerProperty` 提供 `ImageBrush` 采样器。
2. 常量推荐编译期烘焙（每横幅尺寸固定），避开 `PixelShaderConstantCallback` 的类型/打包特性（Point4D 等）。
3. `PixelShader.SetStreamSource(MemoryStream)` 要求流可 seek、长度 4 字节对齐；`Freeze()` 后共享。
4. ps_3_0 无软件着色器：`ProcessRenderMode=SoftwareOnly`/RDP 下效果直接黑，**不能**作为兜底。
5. `RenderTargetBitmap` 不包含 ShaderEffect 输出（截图请用屏幕抓屏）。
6. 单例 shader 有 WPF 事件引用，长生命周期场景注意 effect 关闭时置空。

结论：视觉等价、CPU 收益明确，建议以 `APPROVAL_ALERT_RENDER=cpu|gpu|auto` 开关作为可选第二渲染器集成，默认保持 CPU 可回退。集成清单见 `../review-v4.8.0.md` §3.5。
