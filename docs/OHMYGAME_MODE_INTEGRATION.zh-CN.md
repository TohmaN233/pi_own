# OhMyGame 游戏模式接入与验收

上游基线：`WhiteTowerAI/ohmygame`，提交 `f353687d74adb31044cbeaae5d7a16615be24253`。该文件记录上游功能范围、正式接入状态、架构边界与验证证据。

此文记录可选模式 `custom.ohmygame` 的历史接入情况。当前默认启动通用、备课和学习模式。仓库保留兼容代码和[上游版本清单](../third_party/ohmygame-source/source.json)，不随附游戏运行包、上游源码归档或本地项目。

2026-11-18 对本机安装修订 2 的复核见 [生命周期与游戏功能审查](OHMYGAME_LIFECYCLE_AUDIT.zh-CN.md)。下文保留初次接入清单与历史验收记录。

## 接入原则

- 游戏模式拥有其前端、运行时、工具、Skill 和插件；Pi Host 继续管理当前会话、用户选择的公共能力、权限与模型。单模式和 `all` 复用同一份模式配置，不能自动启用已关闭的能力。
- 上游代码与资源固定版本并保留许可信息；工作数据、凭据、配置和生成产物存放在可变数据目录（`<agentDir>/ohmygame/runtime-data`），不写入经校验的不可变模式包。
- Host 已配置的对话模型、Canvas 文档/表格生成、自动项目命名及兼容媒体接口（OpenAI、Google/Gemini、OpenRouter 及自定义端点）通过受控代理复用宿主凭据，不向模式包或 `runtime-data` 写入明文 `auth.json`；游戏专用第三方网关（`Meshy`、`Tripo`、`Hyper3D`、`Seedance`、`MiniMax`、`Doubao`、`ElevenLabs`）保留在模式可变 `runtime-data` 中配置。
- 需要真实外部账号、付费生成额度或远端发布服务的边界在文末单独说明，不以本地模拟代替外部云服务验收。

## 产品功能清单

| 功能 | 上游主要位置 | 当前主工作区接入与验证状态 |
| --- | --- | --- |
| 模式选择、导入导出、离线依赖、v2 分块索引与历史快照 | `apps/pi-web/lib/startup-config.ts`、`portable-mode-pack-service.ts`、`portable-mode-package-index-store.ts` | 已完成并安装至本地实例；冷启动零全量清单读取，保留现有会话与历史快照兼容 |
| General Game、Web Game、Interactive Story、Asset Canvas、Godot 与插件项目类型 | `src/shared/contracts.ts`、`src/daemon/project-types.ts` | 完整保留上游项目类型、预装插件索引与示例库；工具集补齐 `bash/edit/find/grep/ls/read/write` 与宿主 Godot/PATH 探测 |
| Home、项目创建、搜索、排序、图标及封面 | `src/renderer/app.tsx`、`src/daemon/app.ts`、`ohmygame-lazy-project-authority.ts` | 原版渲染器与按需项目摘要已接入；封面提取支持 Electron Helper 无头截图 |
| Design、Canvas、Code、Assets、Preview 工作区及布局状态 | `src/renderer/project-shell.tsx`、`project-frame.tsx`、`ModePackFrontend.tsx` | `isolated-origin` 独立 loopback 工作区与 Plugin UI 同构嵌套（`127.0.0.2`）已接入，支持跨版本谱系复用 origin |
| 文件、Git、复制、删除、ZIP 导入导出及既有项目 | `src/daemon/project-archive.ts`、`app.ts`、`ohmygame-session-broker.ts` | 项目级所有权栅栏、精确会话收尾、保留工作区删除与既有未认领项目显式授权认领均已接入并测试 |
| 会话、模型、历史、取消、恢复、Planning、questionnaire 和计划 | `src/daemon/agent.ts`、`conversations.ts`、`ohmygame-model-catalog.ts` | 对话、模型列表、推理等级、自动命名与两阶段会话收尾已由 Host 统一接管并验证 |
| 定时消息、变更检查点、自动清理、Undo 与并发写保护 | `src/daemon/scheduled-messages.ts`、`checkpoint-routes.ts`、`project-maintenance.mjs` | 已接入持久化后台账本、跨重启恢复、旧定时任务逐条迁移与无主修复面板，以及带 SQLite CAS 回执与完整写入屏障的检查点清理授权 |
| 语言、外观、通知、代理、连接、provider、媒体模型、账号、用量及诊断 | `src/renderer/settings-page.tsx`、`src/daemon/provider-settings-routes.ts`、`model-execution.mjs` | `/settings/providers` 合并显示宿主可用状态与模式本地配置；兼容媒体 provider 走宿主代理，专用游戏网关保留模式本地配置 |
| Canvas 文档、表格、画板、素材引用、生成任务及版本控制 | `src/daemon/canvas-routes.ts`、`canvas-workspace.ts`、`model-execution.mjs` | Canvas 文本/文档/表格生成与多模态生成已接入宿主代理及流式网关，素材库按会话授权隔离 |
| 图片、音频、视频、3D、动画及各 provider 的任务恢复 | `src/daemon/tools.ts`、`docs/3d-providers.md` | 工具注册、宿主兼容媒体代理与外部后台任务租约已接入；真实付费 3D/视频云接口需用户自行配置凭据使用 |
| 裁图、像素检查、帧提取、GIF/视频/图层合成及转写 | `src/shared/media-tools.ts`、`docs/media-tools.md` | 完整包含 `sharp`、`@silvia-odwyer/photon-node`（WASM）与 `ffmpeg-static` Windows 原生运行时 |
| 游戏预览配置、leases、自动启动、空闲回收与服务恢复 | `src/daemon/preview.ts`、`frontend-bridge/isolated-server.mjs` | 独立预览 loopback 服务、代理路由与会话退出自动回收已接入 |
| 移动设备视口、元素选取、输入映射、游戏调参 | `src/daemon/game-tuning.ts`、`src/renderer/use-web-game-player.ts` | 渲染器视口控制、跨窗口预览桥接与调参通道完整保留 |
| Agent playtest、截图、交互、录像与编辑 | `src/daemon/playtest-tools.ts`、`src/desktop/game-recorder.ts`、`ohmygame-desktop-routes.ts` | `game_use` 与用户预览录屏均已接入真实 Electron Helper + `GameRecorder` + `ffmpeg-static`，并通过 PNG 截图与视频入库实测 |
| Interactive Story 节点、校验、模板和网页运行时 | `src/story-web/`、`docs/playable-nodes/README.md` | `story-web` 资源、节点工具与场景节点缩略图批处理（`node-thumbnail-preload.cjs`）均已打包接入 |
| 本地 Web 构建、发布、部署、社区、作品管理 | `src/daemon/app.ts`、`src/daemon/publish/` | 本地构建与导出路径保留；远端社区发布与部署依赖外部平台账号，未在无授权下发起外部写请求 |
| 多人房间、实时与回合制、本地服务 | `packages/games/`、`packages/server/`、`src/daemon/local-multiplayer.ts` | `multiplayer-sdk`、`@colyseus/*` 与本地多人房间运行时完整打包保留 |
| 玩家登录、云存档、排行榜及离线同步 | `packages/sdk/src/account.ts`、`cloud.ts` | 本地 SDK 构建产物完整保留；远端云存档/排行榜依赖外部服务端配置 |
| 桌面宿主、预览窗口、OAuth、剪贴板、通知、更新及故障恢复 | `mode-packs/ohmygame/frontend-bridge/desktop-bridge.mjs`、`ohmygame-desktop-routes.ts` | `window.ohMyGameDesktop` 完整桥接已接入（含 Playtest 窗口、截图、录屏、受控目录打开、单次 loopback PKCE OAuth 回调与多进程 `runtime-data.lock`）；`updater.*` 映射为宿主模式包受控无操作状态 |

## 工具、Skill 和插件清单

完整覆盖上游 `src/daemon/agent-tools.ts` 和项目插件动态注册的工具，以及通用编码基础工具 `bash`、`edit`、`find`、`grep`、`ls`、`read`、`write`：

- `generate_image`、`generate_3d_asset`、`animate_3d_asset`、`generate_video`、`generate_audio`。
- `crop_image`、`extract_gif_frames`、`compose_gif`、`image_grid_split`、`video_frame_strip`、`video_compose_frames`。
- `canvas_initialize`、`canvas_check`、`generate_canvas_media`、`playable_add_node`、`playable_check`、`multiplayer_setup`、`game_sdk_setup`、`game_use`。
- `install_plugin`、`questionnaire`、`web_search`、`update_plan` 及项目插件提供的动态工具与 MCP 服务。

完整保留上游内置插件、UI 面板与外部 Agent Skill：`game-studio`、`web-game-studio`、`blender`、`godot`、`cocos-creator`、`wechat-minigame`、`douyin-minigame`、`unity`、`unreal-engine`、`aseprite`、`tiled`、`taptap-maker` 及 `ohmygame-studio`。内置插件索引在打包阶段生成并绑定包哈希；TapTap 与 Godot stdio MCP 子进程与 Worker `ExtensionHost` 共享一致的受控 `HOME`/`APPDATA`/`OHMYGAME_DATA_DIR` 及安全系统工具链 `PATH`。

## 核心架构适配与验证记录

1. **源码固定与可复现打包**：
   - `third_party/ohmygame-source/source.json` 固定上游提交 `f353687d74adb31044cbeaae5d7a16615be24253`、归档哈希与文件清单哈希；补充 peer 依赖锁定在 `third_party/ohmygame-dependency-closure/package-lock.json`。
   - 最终发布包 `apps/pi-web/runtime/mode-packs/ohmygame.mode-pack.tar` 身份哈希为 `sha256:186b3b35f60c0dfc422b7f1916a33e767293954df5fb6dd7cc5ce1bf28657601`（`84,507` 个文件，`1,533,075,310` 字节），包含预装插件、示例项目及源码许可、`electron.exe`、`ffmpeg.exe`、`sharp` 原生模块与 `photon` WASM。

2. **宿主模型、Canvas 生成与媒体代理（WS2）**：
   - `mode-packs/ohmygame/models/model-execution.mjs` 与 `apps/pi-web/lib/ohmygame-model-catalog.ts` 将非对话文本生成（Canvas 文档/表格生成、自动项目命名）及兼容媒体生成请求通过绑定会话租约转发至 Host `ModelRuntime`，使用哨兵令牌 `__pi_own_host_broker__:<provider>` 标识宿主托管状态，零明文密钥落盘。
   - 验证：`model-catalog.test.mjs`、`request-admission.test.mjs`、`runtime-capabilities.test.mjs`、`ohmygame-model-catalog.test.mjs`、`mode-packs/ohmygame/models/upstream.test.mjs` 全部通过。

3. **桌面桥接与 Electron Helper 实测（WS3）**：
   - `mode-packs/ohmygame/frontend-bridge/desktop-bridge.mjs` 与 `apps/pi-web/lib/ohmygame-desktop-routes.ts` 实现 `window.ohMyGameDesktop` 接口，连接受控 Electron Helper（`electron-helper-entry.mjs`、`node-thumbnail-preload.cjs`）。
   - 验证：`playtest-owner.test.mjs`、`electron-helper-core.test.mjs`、`isolated-server.test.mjs`、`ohmygame-frontend-host.test.mjs` 及真实 `electron.exe` + `ffmpeg-static` 集成测试 `ohmygame-desktop-routes.test.mjs`（实测 PNG 页面截图与 `GameRecorder` 视频录制入库）全部通过。详见 `mode-packs/ohmygame/desktop/AUDIT.zh-CN.md`。

4. **检查点维护、崩溃恢复、谱系复用与多进程锁（WS4）**：
   - `apps/pi-web/lib/ohmygame-session-broker.ts` 与 `ohmygame-runtime-host.ts` 接入项目级写入屏障、持久化 SQLite CAS 维护回执、启动未决维护栅栏恢复、`runtime-data.lock` 跨进程独占锁，以及 `ModePackStore.listModulePackageLineage` 跨修订隔离 origin 端口延续。
   - `apps/pi-web/lib/ohmygame-legacy-schedule-routes.ts` 支持原 owner 任务幂等迁移及显式授权的无主历史定时任务认领。
   - 验证：`project-maintenance.test.mjs`、`legacy-scheduled-messages.test.mjs`、`ohmygame-legacy-schedule-routes.test.mjs`、`ohmygame-session-broker.integration.test.mjs`、`bundled-plugin-store.test.mjs` 全部通过。详见 `mode-packs/ohmygame/runtime/PROJECT_MAINTENANCE.md`。

5. **项目按需懒加载授权（WS5）**：
   - `scripts/stage-ohmygame-runtime.mjs` 组合 `build-lazy-project-overlay.mjs`，配合 `apps/pi-web/lib/ohmygame-lazy-project-authority.ts` 与 `ohmygame-gateway-authorization.ts` 实现按会话可见性隔离、首次访问按需初始化、外部 MCP 会话绑定及外部异步生成任务持久租约。
   - 验证：`ohmygame-lazy-project-authority.test.mjs`、`lazy-projects.test.mjs`、`lazy-project-routes.test.mjs`、`lazy-asset-library.test.mjs`、`lazy-project-assets.test.mjs`、`lazy-project-composition.test.mjs` 全部通过。详见 `mode-packs/ohmygame/runtime/LAZY_PROJECTS_PROTOTYPE.zh-CN.md`。

6. **Portable Mode Package v2 分块 Merkle 索引与冷启动实测（WS6）**：
   - `packages/mode-pack-host/src/portable-mode-package-index.ts` 与 `apps/pi-web/lib/portable-mode-package-index-store.ts` 建立 256 条目分块、二进制 Merkle 根、前缀压缩 `runtimeAssets` 及预认证 `runtimeManifests` 头部，并由 Host 独立回执（`mode-packs/package-index-receipts/<hash>.json`）绑定文件身份戳；对旧版 v1 包自动执行加锁一次性完整校验迁移。
   - 针对本地已安装的完整 `custom.ohmygame` 包（`84,507` 个文件，原 `manifest.json` 约 `83.3 MB`、`runtime-manifest.json` 约 `18.3 MB`）在独立新 Node 进程中的冷启动实测：
     - `manifest.json` 读取次数：`0`（`0` 字节）
     - `runtime-manifest.json` 读取次数：`0`（`0` 字节）
     - 索引头部 `header.json` 读取字节：`130,831` 字节（校验耗时约 `5 ms`）
     - 按需读取分块数：`1` 个分块（256 条目/块）
     - 冷进程完成包清单核验与 `loadPortableModeRuntime` 路由加载总耗时：`285.34 ms`，当时进程 RSS：`203.36 MiB`（优化前冷进程解析整份清单与加载耗时约 `3.34 s`、RSS 约 `720 MiB`）
     - 验证过程保留了已有模式历史和会话目录。
   - 验证：`portable-mode-package-index.test.mjs`、`portable-mode-pack-registry.test.mjs`、`portable-mode-runtime-loader.test.mjs`、`packages/mode-pack-host/test/portable-mode-package.test.mjs`、`study-worker-startup.test.mjs` 全部通过。

## 剩余外部服务与环境边界说明

- **外部账号与付费媒体服务**：未在未经用户授权的情况下调用付费生成 API、远端多人服务器或社区发布接口；用户需要使用 `Meshy`、`Tripo`、`Hyper3D`、`Seedance`、`MiniMax`、`Doubao`、`ElevenLabs` 或 Supabase OAuth 登录/云发布时，需在模式设置或环境变量中填入自有凭据后进行真实业务验收。
- **外部引擎软件**：Godot、Blender、Unity、Unreal Engine、Cocos Creator、Aseprite、Tiled、微信/抖音小游戏开发者工具等外部桌面软件依赖用户本机自行安装；Host 已保留安全系统 `PATH` 与 Godot 导出模板链接能力。
- **文件系统并发模型**：工作区受限读取在 Node 层对根路径、符号链接组件及同一文件句柄身份做前后复验，但不能等同于操作系统内核级句柄路径锁定证明；生产路径继续保留 Host 目录授权检查。
