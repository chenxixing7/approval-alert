# 权限与提问提醒（Liquid Glass 置顶横幅版）

当 DeepSeek Harness 需要你**确认权限**或**从多个选项里做选择**时，屏幕顶部中央会落下一张**苹果 Liquid Glass 风格的置顶玻璃横幅**，同时连响两遍提示音、闪烁任务栏。横幅**常驻**，直到你处理：点「允许一次」直接赋权，点「去处理」切到 DSH，问答在面板里完成后横幅自动收起。

另外，**DSH 不在前台时一轮任务结束**，会轻轻落一张「任务已完成」横幅（绿色 ✓、**不闪任务栏**）：点横幅任意位置、或把 DSH 切到前台，它就自动消失；DSH 在前面时不会打扰你。

横幅是**独立置顶窗口**，所以即使 DSH 被别的程序挡住/最小化，它依然显示在最上层。

## 效果

审批横幅（可以点「允许一次」直接赋权）：

![审批横幅](docs/banner-approval.png)

提问横幅（点「去处理」回到 DSH 面板作答）：

![提问横幅](docs/banner-question.png)

玻璃材质在 v4.9 重做过一轮，下面是同一张横幅在四种背景下的新旧对比（**左旧右新**）：

![新旧玻璃材质对比](docs/glass-before-after.png)

## 玻璃刷新

- 默认：玻璃底每 **300ms** 重新抓一次横幅背后的**真实屏幕**（`CopyFromScreen` + `GlassLens.RenderTo`），重跑折射/模糊管线，实现近似实时的折射；一帧约 15–35ms，只影响横幅显示期间。
- 抓屏时用 `SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)` 把横幅自身**临时**从抓屏里排除（只持续一两毫秒，肉眼无感，普通截图仍能拍到横幅），因此抓到的是横幅背后完整的合成画面——跨窗口、跨应用、桌面壁纸都正确，不会出现"窗口外一片黑"。
- **背景没变就跳过折射**（v4.8）：对模糊后的帧做稀疏哈希，静帧直接跳过透镜与上传（仍会抓屏以判断变化），连续跳过 40 次（约 12s）强制重绘一帧兜底。静止背景实测跳过率约 85%，单核占用从约 6–8% 降到 2–3%。
- 系统不支持该 API（Windows 10 2004 之前）或处于**远程桌面**会话时，自动放弃实时刷新、保留弹出瞬间的快照（不会黑屏）。
- 想完全静止（省 CPU）：设环境变量 `APPROVAL_ALERT_LIVE=off` 后重启 DSH；或改 `GLASS_LIVE` 常量。
- 想逐帧查看各阶段耗时：设 `APPROVAL_ALERT_METRICS=all` 重启 DSH，日志会输出 `glass ready ms=… capture=… blur=… lens=… upload=…` 与每帧的 `live frames=…`；关闭时追加 `glass stats frames=N skipped=K`。
- 降级测试开关（仅调试）：`APPROVAL_ALERT_SIMULATE_RDP=1` 模拟远程会话、`APPROVAL_ALERT_SIMULATE_NO_WDA=1` 模拟不支持捕获排除的系统。

## 两种玻璃模式

| 模式 | 背景 | 模糊/折射 | 延迟 | 外观 |
|---|---|---|---|---|
| `snapshot`（默认） | 弹出瞬间抓屏快照，之后每 300ms 重抓 | ✅ 有（穹顶+倒角折射、色散） | ~0.5s（首次冷启动编译透镜约 1–2s，之后走缓存） | 高透液态玻璃，最有"玻璃感" |
| `clear` | **完全实时**：窗口半透明，直接透出桌面 | ❌ 无（WPF 拿不到背后的像素，无法模糊/折射） | 无（0.2s 出画） | 中性烟熏玻璃片：背景清晰锐利、随时间实时变化 |

为什么 `clear` 不能模糊：透明窗口只是把桌面**透**过来，WPF 无法读取并处理窗口背后的像素；要模糊/折射就必须先把背景抓成位图（`snapshot`）。系统亚克力（DWM）能实时模糊，但只支持矩形窗口。

**切换方式**（无需改代码）：在 `%TEMP%` 放一个 `approval-alert-glass.txt`，内容写 `clear` 或 `snapshot`；删掉该文件则回到默认值。也可以设环境变量 `APPROVAL_ALERT_GLASS=clear|snapshot` 后重启 DSH。

## 外观

- **高透玻璃**：背景抓取后按 1.12 饱和度处理（略提色、保留原色，所以不会像早期版本那样被染成紫色），再按 18× 降采样做柔化（中央磨砂、去掉背后图标被拉成竖条的杂乱纹理）；底色很薄（浅色 16/4、深色 28/46 alpha）。
- **曲面玻璃（折射形变）**：先用圆角矩形 SDF 算出到卡片边缘的距离，再按「穹顶 + 边缘倒角」模型逐像素位移背景：
  - 穹顶：整块玻璃是凸面，越靠近边缘取样越向中心收（放大），背后的直线会向外轻微弯曲（`GLASS_DOME` 0.035）；
  - 倒角：距边缘 19 DIP 内取样沿边缘法线向内推，模拟厚玻璃圆角的折射（`GLASS_BEVEL_DIP` / `GLASS_LENS`）；
  - 色散：只在倒角带内让 R/B 通道沿法线反向偏移（`GLASS_DISPERSION` 0.155），边缘出现极细的彩虹边；玻璃中央保持中性，不再有整片彩纹；
  - 逐像素位移在 C# 里做（`GlassLens.RenderTo`），首次运行编译成 `%TEMP%\approval-alert-glass-lens-<源码哈希>.dll` 缓存（改 C# 自动换新文件，旧缓存自动清理），之后每张横幅直接加载（~0.5s 内出画面）。
- **高光**：顶部一条柔化的高光带（BlurEffect 7px）+ 左上角高光点，底部一条淡淡的焦散光；边缘高光与暗边都沿倒角法线走，并带对角衰减，长边上不会出现一条死板的白线。
- **玻璃细节**：41 DIP 连续圆角、**只保留顶部一条镜面高光**（不再用整圈 1px 描边，也没有内层第二道线）、3 层柔和外投影、36px 玻璃圆图标（审批=琥珀 `!`，提问=蓝 `?`）。
- **按钮**：同材质的胶囊玻璃按钮；主按钮为蓝色渐变玻璃，光晕比 v4.8 更收敛，悬停有描边、按下有透明度反馈。
- **文字**：标题 17px SemiBold、详情 13px 且对比度提高；标题或详情被省略号截断时，**悬停显示完整文本**。
- **自适应明暗**：采样玻璃区域平均亮度（阈值 132）——背景亮时呈**乳白透亮玻璃 + 深色字**，背景暗时呈**深色玻璃 + 白色字**。
- **动效**：从屏幕上方（横幅高度 + 30）缓动落到顶部 28px，约 360ms（CubicEase EaseOut）+ 240ms 淡入；出场淡出 170ms。
- **堆叠**：多个待处理请求最多向下堆叠 3 张（间距 12px）。

> 参考实现（GitHub）：[trrahul/glassmorphism-wpf](https://github.com/trrahul/glassmorphism-wpf)（WPF 毛玻璃/SkiaSharp 采样渲染）、[V4SS3UR/BlurredBackground.WPF](https://github.com/V4SS3UR/BlurredBackground.WPF)、[shayxo.dev LiquidGlass](https://klibs.io/project/shayann07/liquidglass)（iOS 26 风格折射 + WPF/WriteableBitmap 适配器）；系统级实时模糊见 [FluentFlyout 的 WindowBlurHelper](https://github.com/unchihugo/FluentFlyout/blob/e5da6514/FluentFlyoutWPF/Classes/WindowBlurHelper.cs)。本插件走的是"抓屏 + 逐像素折射"，因为系统亚克力只能给矩形窗口。

## 按钮行为

| 卡片 | 按钮 | 行为 |
|---|---|---|
| 权限确认 | **允许一次** | 以 `allowed-once` 直接批准该请求，工具立即继续；浏览器批准面板自动作废 |
| 权限确认 | **拒绝** | 以 `rejected` 拒绝该请求 |
| 权限确认 / 提问 | **去处理** | 把 DSH 窗口切到前台（不改变任何决定），可在面板里细看 |
| 提问 | **去处理**（主按钮） | 同上；提问的完整选项仍在面板里 |
| 两种 | **✕** | 关闭横幅（不改变决定；请求仍在面板里等你） |
| 任务完成提醒 | **查看** | 把 DSH 切到前台（随后横幅关闭） |
| 任务完成提醒 | 点横幅任意位置 / **✕** / 切到 DSH | 关闭横幅（不改变任何状态） |

**任务完成提醒**的规则：

- 触发：`session/event` 收到 `turn/end`（未完成/出错/被中止时标题会写「任务已结束（出错）」等）；子智能体会话不触发。
- 只有 **DSH 不是前台窗口**（含最小化、被遮挡）时才显示；DSH 在前台则直接跳过，不出声也不闪。
- **不闪烁任务栏**，只播提示音；每次最多一张，两次之间至少间隔 4 秒。
- 自动消失：检测到 DSH 变成前台窗口（160ms 轮询）→ 淡出；点横幅任意位置 → 立即淡出。
- 点击可靠性：横幅用 **PreviewMouseLeftButtonDown** 捕获点击（即使点在文字/图标/按钮子元素上也能收到），并在显示后用 `SetWindowPos(HWND_TOPMOST)` 明确抬到置顶层最上面；每次点击都记 `banner clicked` 到日志。

横幅不拦截请求：监听器在 waterfall 最前面发提醒，然后把请求交给原回答者；只有你点了「允许/拒绝」才会由横幅给出答案。

## 技术实现

- **Host 端**（`index.js`）：
  - 监听 `approval/request`、`user-questions/request`（`{ prepend: true, global: true }`）与 `session/event` 里的 `turn/end`。
  - 生成并启动一个隐藏的 PowerShell + **WPF** 脚本作为横幅（非 detached，已验证 detached 在 Windows 上不会执行脚本）；脚本本身纯 ASCII，文案与路径一律 base64 传入。
  - 完成提醒：脚本启动时先比对 `GetForegroundWindow()` 与 DSH 主窗口句柄——DSH 在前台就直接退出（不出声、不显示）；显示后每 160ms 复查，DSH 变前台即自行淡出；完成横幅还会把整张卡片点击视为关闭，并跳过任务栏闪烁。
  - 玻璃底：先以 `Opacity=0` 显示窗口 → `PointToScreen` 得到**卡片自身**的物理像素矩形 → `CopyFromScreen` 抓屏 → 缩放柔化 → C# 透镜（穹顶/倒角/色散 + 饱和度）→ `ImageBrush` 铺到底卡上；之后每 300ms 用"临时捕获排除"重抓一次并重算。
  - 决定回传：横幅把 `allow|reject|open|dismiss|panel` 写入 `%TEMP%\approval-alert-<id>.decision`，Node 侧每 140ms 轮询读取；Node 用 `Promise.race` 与浏览器面板的答案竞争，谁先到用谁。
  - 请求在别处结案时，Node 写 `*.close`，横幅淡出并退出；进程与临时文件随之清理。
- **声音与闪烁**：`SoundPlayer` 连播两遍 WAV（间隔 1.25s），`FlashWindowEx` 闪烁任务栏；1.5 秒内的重复提醒只响一次。
- **日志**：`%TEMP%\approval-alert-host.log`，记录 `reminder raised`、`glass theme luminance=… light=…`、`banner shown at x,y w×h`、`sound started 1/2|2/2`、`decision …`、`banner closed`。

## 占用文件

**插件源码**（`plugins\approval-alert\`）

| 文件 | 作用 |
|---|---|
| `package.json` | 清单：`dsh.bundle.patch`、exports/files |
| `cordis.patch.yml` | 向 profile 插入插件行 |
| `index.js` | 全部逻辑：事件监听、横幅脚本（WPF + 玻璃材质）、决定回传 |
| `locale/zh.json`、`locale/en.json` | 插件页标题与描述 |
| `icon.svg` | 插件图标 |
| `README.md` | 本文件 |
| `review-v4.8.0.md` | v4.8 技术评审、性能基准、风险清单、GPU 迁移方案 |
| `spike-gpu/` | GPU 渲染隔离 PoC（HLSL + ShaderEffect + 对比脚本，不影响插件运行） |

**profile 注册**：`C:\Users\lucky\.dsh\profiles\desktop\` 下的 `package.json`、`pnpm-lock.yaml`、`node_modules\@local\approval-alert`（Junction）。

**运行时**：`%TEMP%\approval-alert-*.ps1`、`*.decision`、`*.close`（用完即删）、`%TEMP%\approval-alert-glass-lens-<哈希>.dll`（透镜缓存）、`%TEMP%\approval-alert-host.log`。

## 使用

1. 安装并启用后自动生效，无需配置。
2. 出现权限确认或提问 → 顶部落下玻璃横幅 + 两遍提示音 + 任务栏闪烁。
3. 审批直接点「允许一次」；想先看细节点「去处理」。
4. 改 `index.js` 后重启 DSH 或停用/启用一次插件生效。

## 限制

- 仅 Windows；依赖 `powershell.exe`、WPF（.NET Framework 4.8）与系统音量。
- 玻璃底**每 300ms 刷新一次**（v4.7 起）：用 `CopyFromScreen` 重抓横幅背后**整块屏幕合成画面**（抓的瞬间把横幅自身排除出抓屏），再重跑折射/模糊管线（单帧约 15–35ms，横幅显示期间约 3fps；v4.8 起静帧跳过折射）。跨窗口、桌面壁纸、多个应用混合的区域都正确；不支持捕获排除或处于远程会话时自动退回静态快照。
- 系统通知不再使用（由横幅承担视觉提示）；任务栏闪烁在窗口已在前台时不明显。
- 版本 4.9.0。v4.7 修复了 v4.6 实时刷新时"窗口外一片黑"（旧实现只 `PrintWindow` 抓单个窗口）；v4.8 做了低风险性能优化（分阶段计时、复用 GDI+ 位图与 `WriteableBitmap`、静帧跳过折射、WDA 失败重试与远程会话检测）；v4.9 重做了玻璃材质（中央柔化、色散收进倒角带、41 DIP 圆角、按钮与文字微调）。GPU 渲染（ps_3_0 ShaderEffect）已完成隔离 PoC（视觉 PSNR 35.4dB、GPU 透镜 CPU≈0ms），尚未集成，详见 `review-v4.8.0.md` 与 `spike-gpu/`。画面里的曲面折射是**近似的 2D 折射模型**（穹顶 + 倒角 + 色散），不是光线追踪；`snapshot` 模式的玻璃底是抓屏位图，`clear` 模式没有快照也没有模糊。曾经尝试过的「页面内实时模糊弹窗」已移除（它只在 DSH 窗口内可见，丢掉了置顶提醒的意义）。

## 为什么不能实时模糊

`backdrop-filter` 的实时模糊要求元素与背景在同一页面合成器里；置顶横幅是独立系统窗口，背后是别的程序的像素，Windows 只提供三种选择：系统亚克力/Mica（只支持矩形、不能透明圆角、模糊半径与色调由系统固定，做不出这套玻璃卡片）、WinRT `Windows.Graphics.Capture` 逐帧抓取 + D3D 模糊（可行但需要整条 D3D11/D2D 管线，4K 开销大且对受保护窗口无效）、以及现在的「抓屏 + 自己模糊/折射」（抓屏时用捕获排除暂时藏起横幅，拿到的是真实合成画面，再用 CPU 做 2D 折射）。所以选了第三种：简单、稳定、参数完全可控；代价是约 3fps 的采样刷新，而不是每帧实时。

## 调参

- 尺寸/位置/堆叠：`BANNER_WIDTH_DIP`、`BANNER_HEIGHT_DIP`、`BANNER_TOP_DIP`、`BANNER_GAP_DIP`、`BANNER_MARGIN_DIP`。
- 背景清晰度：`GLASS_BLUR_FACTOR`（默认 18；调大更糊，可用环境变量 `APPROVAL_ALERT_BLUR` 覆盖，范围 2–24）。
- 无色程度：`GLASS_SATURATION`（默认 1.12 = 略提饱和保留背景原色；0 = 完全黑白；可用 `APPROVAL_ALERT_SATURATION` 覆盖，0–2）。
- 曲面形变：`GLASS_LENS`（边缘倒角折射强度，默认 0.82）、`GLASS_DOME`（整块凸面弯曲，默认 0.035）、`GLASS_BEVEL_DIP`（倒角宽度，默认 19）、`GLASS_DISPERSION`（色散，默认 0.155）。
- 主题与动效：`$shade`（底色浓度）、`New-SheenBrush`（曲面高光）、`$isLight` 阈值 132；动效 `APPROVAL_ALERT_SLIDE_MS`，强制主题 `APPROVAL_ALERT_FORCE_THEME=light|dark`。

## 更新日志

### 4.9.0（2026-12-12）

玻璃材质重做，参考 [Kyant0/AndroidLiquidGlass](https://github.com/Kyant0/AndroidLiquidGlass)、[LiquidLens](https://github.com/DevBehindYou/LiquidLens) 与 [WPF Liquid Glass](https://github.com/dragosniamtu/WPF-Liquid-Glass-Effect)：

- **玻璃中央**：增强柔化、保留背景色彩，减少背后图标被拉成竖条的杂乱纹理。
- **玻璃边缘**：保留清晰折射，减弱彩虹色散。
- **圆角**：30 → **41 DIP**，更圆润。
- **按钮**：减弱蓝色光晕，补上悬停描边与按压反馈。
- **文字**：标题加大到 17px、详情对比度提高；标题或详情被省略号截断时，**鼠标悬停显示完整文本**。
- **排版**：文案与右侧按钮之间留出右边距，省略号不再贴着按钮。

### 4.8.0（2026-12-01）

低风险性能优化：分阶段计时、复用 GDI+ 位图与 `WriteableBitmap`、静帧跳过折射、WDA 失败重试与远程会话检测、错误路径资源释放。GPU 渲染（ps_3_0 ShaderEffect）已完成隔离 PoC（视觉 PSNR 35.4dB、GPU 透镜 CPU≈0ms），尚未集成，详见 `review-v4.8.0.md` 与 `spike-gpu/`。

## 许可

[MIT](LICENSE) © 2026 chenxixing7


## 删除

**只停用**：插件页关掉 `@local/approval-alert`——提醒立即停止，文件保留。

**彻底删除**：插件页移除 `@local/approval-alert` → 删除源码目录 → 可选删除 `%TEMP%\approval-alert-host.log` → 必要时重启 DSH。
