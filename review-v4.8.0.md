# `@local/approval-alert` v4.8.0 技术评审与渐进式性能优化报告

评审对象：`@local/approval-alert` v4.7.0 → v4.8.0（Windows PowerShell 5.1 + WPF / .NET Framework 4.8，无 .NET SDK / VS）。
测试机：Windows 11 26300，iGPU + RTX 5060，单显示器 3840×2160 @150%（逻辑 2560×1440），非 RDP。
本报告附带两份证据：`spike-gpu/`（GPU PoC）与本次修改的插件源码。

---

## 0. 结论摘要

1. **第一阶段（低风险优化）已落地**，全部保持行为、外观、760×118 DIP 布局与三类事件不变：
   - 分阶段计时（capture / blur / lens / upload）写入日志，可随时观测；
   - 复用 GDI+ 位图 + WriteableBitmap，去掉了每帧 HBITMAP / BitmapSource / ImageBrush 与逐像素 `GetPixel`；
   - 背景变化检测：帧哈希（稀疏 FNV-1a + 低 2 bit 掩码），静止背景跳过折射，实测跳过率 **85%**；
   - WDA_EXCLUDEFROMCAPTURE 探测/异常恢复/连续失败重试 + RDP 自动回退静态快照；
   - 显式资源释放、错误路径不泄漏。
2. **第二阶段（GPU PoC）验证通过，建议以“可选第二渲染器”方式迁移**（默认仍走 CPU，可随时 `APPROVAL_ALERT_RENDER=cpu` 回退）：
   - 运行时用 `d3dcompiler_47.dll!D3DCompile` 把 HLSL 编译成 **ps_3_0**，经 `PixelShader.SetStreamSource` 加载，**不需要 fxc / .NET SDK / VS**；
   - 与 CPU 透镜的像素对比：**PSNR 35.38 dB，平均通道误差 2.15/255**，肉眼一致；
   - CPU 成本：CPU 透镜 **9.38 ms/帧** → GPU 透镜 **≈0.0 ms/帧（低于测量分辨率）**；发布（WritePixels）2.98 ms/tick 两条路径相同；
   - **硬性风险**：软件渲染（RDP / tier<2 / 驱动回退）下 ps_3_0 效果**直接输出黑图**，`InvalidPixelShaderEncountered` 也不触发 → 必须做能力门控并保留 CPU 渲染器。
3. 新增测试开关 `APPROVAL_ALERT_SIMULATE_RDP` / `APPROVAL_ALERT_SIMULATE_NO_WDA` 验证降级路径；RDP 模拟暴露并修复了一处真实缺陷（远程会话标记未真正关闭实时刷新）。
4. 多显示器 / 混合 DPI / 负坐标 / 真实 RDP 本机无法完整复现，已给出代码审计、可得测试与后续改造清单（v4.8 不做未验证的多屏改动）。

---

## 1. v4.7 现状与问题

### 1.1 渲染管线（v4.7）
```
DispatcherTimer 300ms
  → SetWindowDisplayAffinity(0x11)          # 抓屏瞬间隐藏自己
  → CopyFromScreen(card rect)  (Bitmap NEW)
  → new Bitmap(small) + new Bitmap(blurred) # GDI+ 每帧新建
  → LockBits → byte[] (NEW) → GlassLens.Render (CPU SDF) → Bitmap (NEW)
  → GetHbitmap (NEW) → BitmapSource (NEW) → ImageBrush (NEW) → Card.Background
```
每帧约 **2 个 GDI+ Bitmap + 2 个 byte[] + 1 个 HBITMAP + 1 个 BitmapSource + 1 个 ImageBrush**，且即使背景完全静止也全量重算。首帧另有 `GetPixel` 逐像素亮度采样（约 1400 次 GDI+ 调用）。

### 1.2 资源审计发现
- 首帧 `$glassBitmap` 从未 `Dispose`（GDI+ 句柄保留到进程退出）；`$bitmap`（抓屏）、`$small` 也未释放。
- 实时帧错误路径（`Render`/`CreateBitmapSourceFromHBitmap` 抛异常）会泄漏 `$frame`/`$rendered`。
- 每帧刷新 `Card.Background` 为新 `ImageBrush`，旧 brush 依赖 GC，长期存在 GC 压力。
- GDI 对象实测（旧路径 flag 帧）没有持续增长（Dispose 及时），但**分配率**高：200 帧约 1.6 MB 位图 + 1.6 MB 缓冲字节 + 大量依赖 GC 的 WPF 对象。

### 1.3 WDA 审计
- 正常路径有 try/finally 恢复；但 tick 内任何异常会**立即永久停止**实时刷新（瞬时失败无法恢复）。
- 未检测远程会话；WDA 不支持的系统靠返回值探测，但没有“远程/软件渲染”这一层判断。
- 截图兼容性：仅在抓屏的 1–2 ms 内临时隐藏，普通截图/录屏仍能拍到横幅（已验证多次）。

---

## 2. 第一阶段：已实施的改动（v4.8.0）

### 2.1 分阶段计时
`glass ready ms=… capture=… blur=… lens=… upload=…`（首帧）与
`live frames=N ms=… capture=… blur=… lens=… upload=… skipped=…`（每帧/每 20 帧）写入 `%TEMP%\approval-alert-host.log`；
关闭时追加 `glass stats frames=N skipped=K`。新增测试开关 `APPROVAL_ALERT_METRICS=all` 逐帧输出。

### 2.2 复用缓冲区 + WriteableBitmap
- 抓屏/降采样/放大全部复用 3 个 GDI+ Bitmap 与 2 个 Graphics（再无每帧 `new Bitmap`）。
- 透镜改为 `GlassLens.RenderTo(srcBytes, stride, …, dstBytes)` 直接写托管缓冲；亮度采样改为 `AverageLuminance`（无 `GetPixel`）。
- 每横幅创建一次 `WriteableBitmap(Bgra32)` + 一个 `ImageBrush`，每帧 `WritePixels(dstBytes)`；不再产生 HBITMAP / BitmapSource / 新 brush。
- 关闭时在 `finally` 中释放所有 Graphics/Bitmap 并解绑 Card.Background。

### 2.3 背景变化检测
- `GlassLens.Hash()`：稀疏网格（步长 4）FNV-1a，低 2 bit 掩码抗 DWM 抖动；成本约 1 ms。
- 背景未变 → 跳过透镜 + 上传（保留抓屏+模糊以判断变化），并记录 `skipped`；连续 40 次跳过后强制重绘一帧（约 12 s 安全网）。
- 实测：静止背景 **4 帧渲染 / 23 次跳过（85%）**；动态背景 26 帧全渲染。

### 2.4 WDA / 降级健壮性
- 探测失败 → 不启动实时刷新，保留首帧快照；
- 每帧 ON/OFF 均在 `try/finally` 中，异常也会恢复；
- 连续 4 次抓屏失败才停表（此前一次失败即永久停）；
- `GetSystemMetrics(SM_REMOTESESSION)` 为真 → 关闭实时刷新 + 日志 `remote session detected; live glass disabled`（修复了该分支只写日志、未真正关闭刷新的缺陷）；
- 测试开关：`APPROVAL_ALERT_SIMULATE_RDP=1`、`APPROVAL_ALERT_SIMULATE_NO_WDA=1`。
- 实测：RDP 模拟 → 无 live 帧、纯快照玻璃、无黑块；NO_WDA 模拟 → `live refresh unavailable`, 快照正常。

### 2.5 基准数据

| 指标（1140×177 物理像素） | v4.7（旧路径） | v4.8（新路径） |
|---|---|---|
| 抓屏 CopyFromScreen | 3.03 ms | 3.23 ms |
| 模糊（降/升采样） | 3.31 ms | 4.21 ms（含 LockBits+拷贝） |
| CPU 透镜 + 取像素 | 9.68 ms | 9.29 ms（同算法） |
| 发布到 WPF | 0.81 ms（HBITMAP+BitmapSource+brush） | **0.05 ms**（WritePixels） |
| 单帧合计 | **20.82 ms** | **16.78 ms** |
| 每帧新建 GDI+/byte 对象 | 2 Bitmap + 2 byte[] + HBITMAP + BitmapSource + Brush | 0 |
| 静止背景每帧 CPU | 全量（≈20 ms） | **8–12 ms（跳过 85%）** |
| 横幅进程 CPU（静止/动态，8 s 窗口） | ≈6–8% / ≈7% | **2.7–3.3% / 6.6%**（单核百分比） |
| GDI 句柄（200 帧） | 35 | 35（无增长） |
| 私有内存 | ≈179 MB | 179–183 MB（稳定） |

> 注：上表在“无窗口遮挡”的裸抓屏基准下取得；真实插件日志中抓屏 4–19 ms 波动（DWM/窗口叠加），其余阶段一致。

---

## 3. 第二阶段：GPU 可行性验证（隔离 PoC，`spike-gpu/`）

### 3.1 技术路线（无 SDK 依赖）
1. 用 `d3dcompiler_47.dll!D3DCompile`（Win10/11 系统自带）在 PowerShell 进程内把 HLSL 编译为 **ps_3_0** 字节码；实测 **13.4 ms / 1560 B / ~84 条指令**（ps_3_0 上限 ≥512）。
2. `new PixelShader(); .SetStreamSource(new MemoryStream(bytes)); .Freeze();` —— 官方支持的运行时加载路径，无需打包资源。
3. `ShaderEffect` 子类通过 `RegisterPixelShaderSamplerProperty` 的 `Input` 属性接收模糊后的背景（**WPF .NET 4.8 的隐式输入 sampler 实测不生效**，这是本次 PoC 的关键发现）；卡片尺寸/半径/倒角/折射参数在编译时以 `#define` 烘焙（每横幅一次，编译缓存在内存）。
4. 元素：透明 `Rectangle` + Effect，外套圆角 `Border`（`Clip`）复现 30 DIP 圆角；`WriteableBitmap + ImageBrush` 原位更新，不需要重建 effect。

### 3.2 视觉对比（同一张真实抓屏背景、同一套参数）
- **PSNR 35.38 dB**，平均误差 2.15/255，最大差 57（集中在边缘 AA 与色散细边），亮度偏差 +1.41。
- side-by-side：`spike-gpu/out/compare-cpu-gpu.png`（上 CPU/下 GPU），肉眼难以区分。
- 分层透明置顶窗口 + 圆角裁剪 + 效果实测正常：`spike-gpu/out/layered-window.png`。

### 3.3 性能对比

| 指标 | CPU 透镜（当前） | GPU 效果（PoC） |
|---|---|---|
| 每帧 CPU 透镜成本 | **9.38 ms** | **≈0.0 ms**（低于测量分辨率；两路径发布成本相同 2.98 ms/tick） |
| 首帧额外延迟 | — | 编译 13.4 ms + 窗口/eFfect 首帧 ≈29 ms（与现有首帧 55–69 ms 同量级） |
| 更新方式 | RenderTo → WritePixels | WritePixels → 合成线程采样 |
| 硬件要求 | 无 | tier≥2 且支持 ps_3_0；软件渲染下**黑图** |

### 3.4 兼容性与风险（PoC 实测）
| 风险 | 证据/结论 | 处置 |
|---|---|---|
| RDP / 软件渲染 | `ProcessRenderMode=SoftwareOnly` 下 ps_3_0 效果**纯黑**，且 `InvalidPixelShaderEncountered` 未触发 | 必须 `RenderCapability.Tier>=2 && IsPixelShaderVersionSupported(3,0) && !RemoteSession` 门控，否则 CPU 渲染 |
| 驱动拒绝 shader | `PixelShader.InvalidPixelShaderEncountered` 事件（静态） | 挂监听 → 回退 CPU（next frame） |
| PixelShader 单例泄漏 | WPF 对 shader 字节码事件强引用 | 共享一个 PixelShader；横幅关闭时 effect 置空、窗口销毁；不要每个横幅 new（或显式 Release） |
| ps_2_0 回退 | 64 条 ALU 装不下当前 3-tap 色散透镜 | 不做 ps_2_0 路径，直接 CPU 回退 |
| 编译依赖 | d3dcompiler_47.dll 为 Win10 2004+ 自带 | 缺失/失败 → CPU；可改为内嵌预编译字节码进一步去依赖 |
| 混合 DPI | 效果在设备像素执行 | 尺寸/半径按物理像素烘焙；跨显示器重建 effect |
| 截图/RTB | RenderTargetBitmap 不含效果 | 与现有截图验证方式一致（屏幕抓屏可用） |

### 3.5 迁移建议（渐进、可回退）
- 新增开关 `APPROVAL_ALERT_RENDER=cpu|gpu|auto`（默认 **cpu** 直到灰度验证；或 `auto` 在满足硬件条件时用 GPU，失败立即回落 CPU）。
- 集成点（最小改动）：
  1. XAML 卡片 Grid 中加一层 `<Rectangle x:Name="GlassRect" Fill="Transparent"/>`，由脚本在 GPU 模式下挂 `GlassLensEffect`，并给 Card 加圆角 `Clip`；
  2. 新增 `GLASS_GPU_CSHARP`（effect 类 + 编译器，Add-Type 编译，同透镜 DLL 机制/哈希缓存）；
  3. 每横幅计算一次 `EnableGpu = env + tier + ps3 + !remote`，并把 HLSL（烘焙尺寸/参数）编译为字节码（失败 → CPU）；
  4. `Update-Glass` 的 `lens+upload` 段在 GPU 模式下替换为 `WritePixels` 到 WriteableBitmap（效果采样该 brush），CPU 模式保持现状；
  5. 关闭/异常时释放 effect（置空 `GlassRect.Effect`），避免 shader 事件引用；
  6. 回退：`APPROVAL_ALERT_RENDER=cpu` 或删除开关默认值，代码路径完全保留。
- 预期收益：每帧省 **≈9 ms** CPU，静止背景配合变化检测后单核占用由 ~3% 降到 ~1%；动态背景降低约 35–45%。风险等级：中（限于渲染层，可开关回退）。

---

## 4. 多显示器 / 混合 DPI / 负坐标 / RDP 测试

### 4.1 已有环境
- 单显示器 3840×2160 @150%；非远程会话；WPF Tier=2，ps_3_0 可用（`IsPixelShaderVersionSupported(3,0)=True`）。
- 位置：`SystemParameters.WorkArea`（**仅主屏**）+ `SetProcessDPIAware`（系统级 DPI 感知）。

### 4.2 已执行的测试
| 场景 | 方法 | 结果 |
|---|---|---|
| 150% DPI | 实机运行 | 卡片 760×118 DIP = 1140×177 px，抓屏/圆角/主题均正确 |
| RDP | `APPROVAL_ALERT_SIMULATE_RDP=1` | 实时刷新关闭、静态快照正常运行（修复了未关闭的缺陷） |
| WDA 不可用 | `APPROVAL_ALERT_SIMULATE_NO_WDA=1` | 退化为静态快照，无黑块 |
| 软件渲染 | GPU PoC `ProcessRenderMode=SoftwareOnly` | ps_3_0 效果黑图 → 证明必须保留 CPU 渲染并门控（详见 §3.4） |
| 负坐标数学 | 代码审计 | 抓屏与 `PointToScreen` 接受负坐标；v4.8 无正值假设；未做实机验证 |
| 多显示器 | 代码审计 | 未支持副屏：横幅固定主屏顶部；副屏/混合 DPI 需改造（见 §4.3） |

### 4.3 多显示器改造清单（未实施，属未验证代码，保持 v4.8 行为不变）
1. 由 DSH 主窗口 `MonitorFromWindow(…, MONITOR_DEFAULTTONEAREST)` + `GetMonitorInfo` 取工作区；
2. `GetDpiForMonitor` 换算物理↔DIP，`APPROVAL_ALERT_MONITOR=primary|dsh|cursor`；
3. 进程声明 **Per-Monitor V2**（`SetProcessDpiAwarenessContext`）并验证 WPF .NET 4.8 的 PMv2 行为；
4. 副屏负坐标抓屏回归（`CopyFromScreen` 对负源坐标的兼容性）、混合 DPI 下卡片像素与圆角；
5. 双屏 + 100%/150% 混合 + RDP 的完整回归矩阵。

---

## 5. 风险清单

| 等级 | 风险 | 影响 | 缓解 |
|---|---|---|---|
| 中 | GPU 路径在软件渲染/RDP 黑图 | 横幅不可见 | 硬件能力门控 + CPU 回退 + 开关 |
| 低 | `d3dcompiler_47.dll` 缺失或被策略拦截 | 无法编译 shader | 回退 CPU；后续可内嵌字节码 |
| 低 | shader 共享 PixelShader 事件引用导致 effect 不释放 | 内存缓慢增长 | 关闭时清空 Effect；后续测长生命周期 |
| 低 | 变化检测哈希漏检极小变化 | 玻璃短暂冻结 | 40 次跳过强制重绘；后续可加均值阈值 |
| 低 | 抓屏 API 失败（锁屏/UAC 安全桌面/受保护内容） | 单帧失败 | 连续 4 次失败停表，保留最后画面；不崩溃 |
| 低 | WDA 临时隐藏期间的截图漏帧（1–2 ms） | 截图工具偶发拍不到横幅 | 可接受；文件化说明 |
| 待确认 | 多显示器/混合 DPI 未实机验证 | 副屏可能错位或模糊 | 保持“仅主屏”行为；按 §4.3 单独迭代 |

---

## 6. 最小改动方案（已实施 vs 未实施）

**已实施（v4.8.0，单文件 `index.js` + 文档）**
1. 分阶段计时 + `glass stats` 汇总 + `APPROVAL_ALERT_METRICS=all`；
2. 复用 Bitmap/Graphics/byte[]、`GlassLens.RenderTo/Hash/AverageLuminance`、WriteableBitmap 发布；
3. 静止背景跳过 + 40 次强制刷新；
4. WDA 返回值检查、失败重试、RDP 检测、两个测试开关；
5. 首帧/实时/关闭路径的资源释放；
6. 回归：三类事件、按钮/点击/决定回传、760×118 布局、降级模式、动画均未改动。

**未实施（需单独评审）**
1. GPU 可选渲染器（§3.5，建议下一步做，可回退）；
2. 多显示器/PMv2 定位（§4.3，需双屏实机）；
3. 更聪明的变化检测（均值差阈值/分块）；
4. 把模糊也搬到 GPU（需要额外 sampler/blur pass，收益低于透镜）。

---

## 7. 复现方式

```powershell
# 第一阶段指标（真实插件日志）
Get-Content "$env:TEMP\approval-alert-host.log" | Select-String 'glass (ready|stats)|live frames'

# GPU PoC（隔离，不影响插件）
powershell.exe -File plugins\approval-alert\spike-gpu\spike.ps1
powershell.exe -File plugins\approval-alert\spike-gpu\spike-banner-shaped.ps1
powershell.exe -File plugins\approval-alert\spike-gpu\spike-metrics.ps1
```
PoC 产物：`spike-gpu/out/{cpu,gpu,soft,compare-cpu-gpu,layered-window}.png`、`lens.ps/lens.asm`、`soft-render.txt`。
