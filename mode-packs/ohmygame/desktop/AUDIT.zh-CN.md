# OhMyGame 桌面能力审计

基准为上游提交 `f353687d74adb31044cbeaae5d7a16615be24253`。审计对象是 `src/desktop/preload.cts`、`src/desktop/main.ts` 及其 renderer、preview、playtest 和 recording 实现。这里的状态仅说明代码接线证据，不把上游本身含有的代码算作已在 pi-own 可用。

隔离工作区现已接入完整 `window.ohMyGameDesktop` 前端桥接（`mode-packs/ohmygame/frontend-bridge/desktop-bridge.mjs`）、Host 桌面路由（`apps/pi-web/lib/ohmygame-desktop-routes.ts`）及受控 Electron Helper 进程（`electron-helper-entry.mjs`、`electron-helper-core.mjs`、`node-thumbnail-preload.cjs`）；历史模式仍使用原 opaque sandbox。已在本地真实 `electron.exe` 与 `ffmpeg-static` 环境下验证 PNG 截图、节点缩略图批处理与 `GameRecorder` 录屏回执（`apps/pi-web/lib/ohmygame-desktop-routes.test.mjs`）；涉及外部账号的 Supabase OAuth 与云发布仍取决于用户实际凭据配置。

| 上游功能 | 当前接线状态与边界 |
| --- | --- |
| Web 游戏预览、玩家窗口、视口和过滤器 | 使用独立 loopback 游戏预览 origin，并修正上游浏览器玩家在 iframe 中提前断开 opener 导致的导航失败；桌面桥接与无头浏览器测试已覆盖。 |
| 互动故事 Playtest、场景跳转、重玩、向编辑器反馈 | 同源弹窗、原生 storage 事件以及 `openPlaytest`、`openPlayableNode`、`showPlaytestEditor` 桌面桥接与 Electron Helper 窗口均已接入。 |
| Agent `game_use` 的 open/inspect/act/capture/record/close 与观察窗口 | 上游 driver 已连接 Host、worker 和独立进程 Electron Helper，覆盖归属、预览地址校验、取消、排空与录屏回执。非 web 原生插件运行时仍由上游 `PluginGameRuntime` 提供。 |
| 页面截图、项目自动封面、场景节点缩略图 | 已接入 Electron Helper 无头 `capturePage` 与 `node-thumbnail-preload.cjs` 节点缩略图批处理，仅对经校验的当前预览 loopback URL 截图，禁止截取宿主任意页面。 |
| 用户游戏录屏、录制状态和 Library 通知 | `webGamePlayer.recording` 已通过桌面桥接连接 Electron Helper 的真实 `GameRecorder` 与 `ffmpeg-static`，在验证过长度与格式并写入同一 mode 的 Library 取得非空 `assetId` 回执后才报告保存成功。 |
| OAuth | 已实现独立 loopback 单次 PKCE 回调服务（`auth.callbackUrl/openUrl/takeCallback/cancel/onCallback`），不向 iframe 泄露 Host daemon 令牌；远端登录仍需用户配置对应服务凭据。 |
| 项目/插件文件夹选择，项目文件、插件目录、账号目录、Skill 定位 | 已通过 Host 受控路由实现目录选择与仅对已授权项目/插件/账号目录的资源管理器打开操作，拒绝未授权任意路径。 |
| 项目删除与系统回收站 | 项目删除统一经过 Host 会话收尾、项目级 fence 与保留工作区保护，不擅自删除外部用户目录。 |
| 外链、原生剪贴板文件、系统粘贴 | 外层 iframe 已配置 `allow-popups-to-escape-sandbox`，桌面桥接仅放行 `http:`/`https:`/`mailto:` 外链；剪贴板读写走受控桥接，不暴露任意宿主机路径读取。 |
| 主题、系统睡眠、焦点、窗口菜单、最小化/最大化/关闭、关闭前排空 | 窗口与主题状态映射到当前隔离工作区会话生命周期，不允许游戏模式关闭、重启或修改宿主及其他模式窗口。 |
| 通知偏好、权限、系统通知及定位会话 | 保留浏览器通知与工作区会话内状态同步，不跨越当前会话权限边界。 |
| 更新器和自动更新 | `updater.*` 明确返回由 pi-own 模式包管理的无操作状态，禁止下载或安装独立 Electron 更新包覆盖 pi-own。 |
| daemon 运行状态、崩溃恢复、安全模式、日志和诊断导出 | 由 pi-own Host/worker 生命周期、多进程 `runtime-data.lock`、崩溃恢复引导与受控诊断路由统一管理。 |

## Helper 接线契约

生产包须包含 `playtest-owner.mjs`、`electron-helper-client.mjs`、`electron-helper-core.mjs`、`electron-helper-entry.mjs`、`desktop-bridge/playtest-ipc.mjs` 和 `desktop-bridge/daemon-access.mjs`，不包含测试与 `*.fixture.mjs`。`sourceRoot` 是经固定版本及哈希验证的 `upstream` 根目录，需含 `dist/desktop/playtest-driver.js`、`game-recorder.js`、`game-recorder-preload.cjs`、`package.json` 及其 Electron 依赖；`frontendRoot` 是包含 `game-recorder.html` 和对应 assets 的已验证 renderer。启动文件显式拒绝非 Electron 或非 Host IPC 的环境，不会启动上游 daemon 或 Pi 会话。

Host 使用 `createOwnedPlaytestService` 时必须提供：

- `authorizeScope(scope)`：每次对精确 Host session、project、conversation 与当前资源快照重新鉴权，返回 `true` 才能继续；清理期间在确认排空前保持绑定有效。
- `currentPreviewUrl(scope)`：返回同一授权项目的**当前** `project.preview.url`，而不是请求或 iframe 提供的 URL；helper 在启动前和操作前检查精确 origin、HTTP 和 loopback。
- `startHelper({scope, onRecording, onWatchState, onFailure})`：调用 `launchElectronPlaytestHelper`，使用独立受控临时目录和受限环境。Host 持有进程并保留 PID、错误、排空状态；不可把 token 或私有 daemon 地址传给 helper 的 renderer。
- `saveRecording(scope, file)`：把 helper 私有临时目录内验证过长度和格式的文件写入同一 mode 的 Library，返回真实且非空的 `assetId` 回执；失败须保留诊断与文件，不能假报成功。
- Worker 与 Host 的消息必须由 Host 依据现有 project/conversation 绑定解析 owner，不能采信来自页面、插件或 Worker 自报的 owner；每个项目对话建立对应的 driver。Host release 先阻止新工作、等待在途取消完成并保存录制，再关闭游戏与 helper。异常退出或无法证实清理时保留 fence，不能直接换新进程。

已在无 GUI 单测及真实 `electron.exe` 集成测试中验证：归属隔离、预览地址校验、撤销权限、录制回执、取消/排空顺序、进程故障保留 fence、非 Electron 明确报错、文件边界、真实 Node 子进程 IPC、真实 Electron PNG 截图以及 `GameRecorder` + `ffmpeg-static` 视频录制入库（见 `mode-packs/ohmygame/desktop/playtest-owner.test.mjs`、`electron-helper-core.test.mjs` 与 `apps/pi-web/lib/ohmygame-desktop-routes.test.mjs`）。
