# 游戏模式项目按需加载：Host 授权契约与接线说明

本文件记录项目按需初始化与会话级作用域隔离的实现契约。`scripts/stage-ohmygame-runtime.mjs` 已将 `build-lazy-project-overlay.mjs` 纳入正式 staging 组合，生产 Host 通过 `apps/pi-web/lib/ohmygame-lazy-project-authority.ts`、`ohmygame-gateway-authorization.ts` 与 `ohmygame-runtime-host.ts` 提供请求规划、租约、跨请求外部任务栅栏与会话隔离。涉及真实付费外部服务或操作系统内核句柄级并发替换的边界见文末说明。

## 已验证的原型行为

- 项目启动仅读项目目录的 ID 列表及必要的全局位置索引，不读项目工作区、不迁移工作区，也不清理旧导入暂存目录。按当前 scope 提供的授权 ID 读取名称、类型、预览状态与封面，旧封面从原存储只读回退。首次真正操作时只初始化和迁移该项目。
- 两个 owner 的项目列表、活动事件、封面、素材关联、用量结果和对话通知分别限制在 Host 授权范围。活动事件和 heartbeat 每次重新检查订阅作用域，撤权后关闭连接。后台定时任务使用原始 claim 初始化自己的项目；目标会话不存在时任务被保留。
- 上游并发 `UsageIndex.stats()` 会将不同 owner 合并到同一 `#running`；实验适配按 Host 提供的完整权限快照身份分开缓存，保留同一授权快照的增量统计。会话通知有每个 owner 的独立游标，不暴露另一 owner 的全局序号。
- 固定上游的 `PluginSetupManager` 构造和 `onReady` 不加载 setup；实验列表只读取 Host 返回的 setup ID，先授权并初始化关联项目。旧记录 adoption 需要独立 Host 许可。共享 Library 只在显式授权后开放；删除还要求 Host 证明已核查全部项目引用，不能依据当前 owner 的子集删除。
- `AssetLibrary.load()` 只读解析 `assets.json`，不逐素材读取尺寸或写归一化记录。访问旧素材内容时只把该文件的尺寸记在内存；独立维护调用仅在 Host 授权下写回指定素材。新素材仍在创建时计算尺寸。

运行：

```powershell
node --test mode-packs/ohmygame/runtime/lazy-asset-library.test.mjs mode-packs/ohmygame/runtime/lazy-project-assets.test.mjs mode-packs/ohmygame/runtime/lazy-projects.test.mjs mode-packs/ohmygame/runtime/lazy-project-routes.test.mjs mode-packs/ohmygame/runtime/lazy-project-composition.test.mjs
```

测试包含真实上游 Fastify、Node HTTP 和 Windows junction，模拟两个 owner、撤权、断线后 handler 仍运行、有限权限 setup、外部 MCP 会话与假的异步生成任务；不启动用户实例或图形界面。

## 实验构建入口

先执行现有 `adaptOhMyGameRuntimeSources`，然后从 `build-lazy-project-overlay.mjs` 应用：

| 上游文件 | 实验转换 |
| --- | --- |
| `upstream/dist/daemon/app.js` | `adaptOhMyGameLazyApp(staged.app)` |
| `upstream/dist/daemon/projects.js` | `adaptOhMyGameLazyProjects(staged.projects)`，必须先做现有 workspace 安全读取转换 |
| `upstream/dist/daemon/plugin-setup.js` | `adaptOhMyGameLazyPluginSetup(staged.pluginSetup)`，必须保留现有 Host 对话和旧 setup 导入转换 |
| `upstream/dist/daemon/external-mcp.js` | `adaptOhMyGameLazyExternalMcp(source)` |
| `upstream/dist/daemon/asset-library.js` | `adaptOhMyGameLazyAssetLibrary(source)` |

`lazy-project-authority.mjs`、`lazy-project-assets.mjs`、`lazy-project-notices.mjs`、`lazy-request-lifecycle.mjs` 已置于包的 `runtime/`，纳入构建输入哈希及便携包完整性清单，并由 `scripts/stage-ohmygame-runtime.mjs` 正式组合应用；Host 侧授权与路由集成由 `apps/pi-web/lib/ohmygame-lazy-project-authority.test.mjs` 覆盖验证。

## Host 与 Worker 必须实现的契约

Worker 在创建上游 app 前安装不可替换的 `globalThis.__PI_OWN_OHMYGAME_LAZY_PROJECTS__`。`lazy-project-authority.mjs` 列出所有必需方法；缺失时直接失败。scope 必须来自 Host 的已验证 owner generation、请求 admission 或原后台 claim，不能由 URL、请求正文、MCP session ID 或 Worker 自行决定。

- `planRequest(scope, {method,url,route,params,body,externalRoots})` 在 Host 重新分类真实请求，返回精确 `hydrate` 集合和相关权限证明。未知入口拒绝。共享 Library、诊断、完整项目引用和全部会话统计分别需要 `sharedLibraryAuthorized`、`globalDiagnosticsAuthorized`、`allProjectReferencesVerified`、`allConversationsAuthorized`；引用聚合还需要 `includesAllVisibleProjects`。选择外部工作目录时必须全局检查既有注册，并由 `workspaceRegistrationChecked` 和已授权的 `existingProjectId` 表达结果，不能返回其他 owner 的项目内容或重复注册其工作区。
- `beginRequest(scope, plan)` 原子复验计划并持有全部项目/共享资源操作租约；`assertRequest(scope, lease)` 在返回正文及 Host 转发流的每个敏感数据块之前复验；`finishRequest(scope, lease)` 只在 handler 和输出都结束后释放。断线不代表 handler 已停止。未确认结束、Worker 崩溃或释放失败必须保留可诊断 fence。原型验证了假租约的断线和输出前撤权，尚无真实 Host/Worker 租约实现。
- `projectIds`、`setupIds` 返回该 scope 的精确授权对象。`withProject(scope,id,purpose,work)` 持有项目租约并传入经 Host 验证的 `{id,storagePath,workspacePath,record}`；`record` 来自真实项目记录，路径和目录身份在操作期间受保护。旧项目缺少 `project.json` 时仅 Host 可提供 `allowMissingRecord`，并固定受管理目录身份。授权操作可能合法改写记录，Host 必须以可核验的预期变更提交新版本，而非因任意文件变更自动放行。
- `withSetup` 同样验证真实 `state.json`、草稿根与关联项目，只有明确的 `allowAdoption` 允许迁移旧/孤儿 setup；项目初始化和旧对话导入必须保持相同 owner。`approveCreated` 与 `approveCreatedSetup` 从实际落盘记录和原创建请求核验新 ID 后扩展当前 admission。现有原型在批准失败时可能留下已落盘但未发布的项目；正式接入必须先有可恢复的创建/导入/复制提交回执或受控暂存，不能删除用户选定的外部工作区来掩盖失败。
- `isVisible`、`canViewConversation` 是 Host 授权的同步镜像，不是独立授权。`noticeIdentity` 对同一 owner generation 稳定，`usageIdentity` 对完全相同的 owner、项目集合、对话权限和授权代次稳定，任一授权变化立即换新身份；Worker 可将 Host 的不透明代次映射为本地对象，不能使用可伪造的客户端字段。Host 必须在输出边界再验证，不能只信 Worker 缓存。
- `assertExternalSession`、`bindExternalSession`、`releaseExternalSession` 将外部 MCP session 绑定到 Host owner；直接访问上游发布的裸 daemon token 不具备这个绑定，正式实现需要 Host 可认证入口和外部客户端身份分配。`beginExternalJob`、`runExternalJob`、`finishExternalJob`、`assertExternalJob` 在生成前签发可撤销的持久 claim，绑定 owner、项目、工具和 job；关闭原请求不能解除在途工作，结束回执不明时保留 fence。实验只运行了假生成工具，未验证真实付费任务、进程崩溃后的账单或结果恢复。
- `withLibraryMaintenance(scope, assetId, operation)` 需要独立的单素材及 Library 元数据写授权。当前 UI 将旧素材尺寸视为可选并能从图片/视频本身获得比例；首次读取后详情面板可能要刷新列表才显示新尺寸，尚未做真实界面验收。

Host 若没有可信的项目/权限摘要索引，不能凭 Worker 自报的 ID 直接判定可见；首次生成该索引可能需要按需核对旧项目记录。索引命中也不能代替每次实际使用前对权威记录及根路径的验证。共享 Library 还被 Canvas、故事、插件和生成工具间接调用；上述 `/library/assets` 路由守卫不覆盖全部间接入口，Host 的能力审计与路径授权完成前不得部署。

## 额外发现：回合完成后的 checkpoint 清理

生产路径当前可能在原请求完成后异步调用 `conversations.referencedSnapshots(project)`，因缺少项目级 admission 报错。上游 `agent.js` 的 `#finishRun` 此时仍有 `active.conversationId` 与 `active.turnId`，但不能把该对话的 finalization 扩大成整个项目的读取许可。

需要 Host 从已登记的真实 run 来源签发单独的短期项目维护 claim，只允许读取该项目全部已授权会话的 checkpoint 引用并清理该项目的快照。任一 owner 的记录不能授权或存在未确认删除时，必须保留所有快照并记录可重试错误。项目删除 fence 要先阻止新维护 claim，再等待**整个**引用扫描、删除和回执排空；现有 `projectOperations` 只跟踪单次 request RPC，不能证明异步 prune 本体已完成。还要协调会话分支、导入和恢复，避免引用扫描后出现新的旧快照引用。上游 `checkpoints.prune` 在删除循环前只检查一次 `proceed`，真实 Host 撤权/删除竞争需独立实现和验证；本实验没有修复生产 checkpoint prune。

## 不可忽略的边界

项目读取 helper 只能做 Node 路径及文件句柄前后核验，不能证明恶意并发 ABA 路径替换安全；Host 目录身份票据及原生句柄级防护仍未完成。插件全局变更回调在没有 owner scope 时不能遍历项目：需 Host 逐 owner 调度或其他授权设计。预装插件在未确认所有项目之前保守保留旧版本，不等于完成版本垃圾回收。完整包、真实 Host 断线恢复、外部 MCP 入口、后台回执、GUI、OAuth 和外部 provider 均尚未验收。
