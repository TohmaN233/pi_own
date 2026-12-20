# Pi Web 上游同步

## 2026-11-16：v0.17.0 兼容升级

以 `6fcd7d44981ab51a21d6cd6eb06d361d0e3d3068` 为共同基线，在独立工作树合入 [Pi Web v0.17.0](https://github.com/agegr/pi-web/releases/tag/v0.17.0)，提交 `174bff967807cdb59abb0204198d3d7cc19c862d`，tree `95f37f4f62fe4b0e1bf37084a4c0dd15650c728b`。实际依赖为 Pi SDK 1.5.2、Next.js 与 eslint-config-next 16.4.6、React 与 React DOM 19.3.1。完整上游文件身份和下游差异保存在 manifest 与 identity 中；上游 demo、自动化及已退休的 Web 子代理调度器按下游删除项记录。

保留各 Mode Pack 已选的技能和插件、Host 唯一的 pi-subagents 调度、会话与课程数据路径、权限、Workflow 卡片、教师工作区、失败页限定修订、自动压缩及续跑；上游会话读取、目录选择、模型恢复与本地保护共同生效。便携模块通过声明的 Host 能力使用当前 Pi SDK 和课程 Workflow 服务，不依赖用户数据目录存在第二份 SDK。Pi 核心更新器同时校验并更新八个直接依赖及便携 Code runtime pin。

升级先在独立工作树完成兼容验证和生产构建。运行实例的版本以其实际 `/api/app-update` 响应为准；同步源码时保留用户数据目录、既有未提交改动与会话文件，切换服务前须取得 Host 安全排空确认。

升级后的会话列表和详情统一由 Next HTTP 服务负责压缩。Next 响应适配器会移除路由自行设置的 `Content-Encoding`，因此路由不得预先 gzip；回归测试经过实际 HTTP 压缩层验证 gzip 和 identity 请求都能解析 JSON。

## 2026-11-15 更新评估

本地已合入的基线仍为 v0.10.0（`6fcd7d44981ab51a21d6cd6eb06d361d0e3d3068`）。更正此前把 v0.16.0 当作最新版的评估：[上游最新正式版是 v0.17.0](https://github.com/agegr/pi-web/releases/tag/v0.17.0)，对应提交 `174bff967807cdb59abb0204198d3d7cc19c862d`，相对本地基线领先 429 次提交，比较结果涉及至少 300 个文件；v0.16.0 至 v0.17.0 则有 51 次提交、161 个文件变更。本地 Next.js 16.3.8、React 19.3.0；上游 v0.17.0 使用 Next.js 16.4.4、React `^19.2.4` 和 Pi SDK 1.5.2。评估时 Next.js 和 React 的最新正式版分别为 [16.4.6](https://github.com/vercel/next.js/releases/tag/v16.4.6) 和 [19.3.1](https://github.com/react/react/releases/tag/v19.3.1)。版本范围和本机 Node 24.14.1 在声明层面兼容，但不能据此认定本地模式、工作流及插件实际兼容。

本次没有覆盖式合并上游或直接替换正在运行服务的依赖；已参考上游 v0.16.0 的 Git 差异路径检查，验证并修复本地 Windows 目录链接可绕出允许目录的问题，同时保留已删除文件的差异查询。对照 v0.17.0 又修复了技能 `npx` 子进程继承 Host 私有环境变量、普通及部分模式会话的 PowerShell 缺少相同环境隔离，以及模型设置页读取未受信任项目设置的问题。隔离保留技能命令自己的环境参数和用户 PowerShell 扩展的优先级，且不自动启用 PowerShell。

v0.17.0 的 `session_start` 对话框修复涉及启动响应、事件流和工具就绪；本地 Mode Pack 候选会话还需在提交前验证，不能直接照搬上游实现。应为该交互增加真实模式会话的端到端验证，再单独合入。后续整体同步应在独立分支和独立构建目录中按固定 release 做三方合并，特别验证模式组件选择、会话恢复、课程工作流、插件加载、Windows 路径和生产构建；不得与运行中的开发服务共用 `.next`。

2026-10-08：以 v0.8.11 为三方合并基线，将正式发布的 [Pi Web v0.10.0](https://github.com/agegr/pi-web/releases/tag/v0.10.0) 合入本地。该历史基线的 commit 为 `6fcd7d44981ab51a21d6cd6eb06d361d0e3d3068`，tree 为 `ab7cdc0d41ea3412a9e5303fe2023527cde92536`。未追随尚未发布的 main 改动。

## 冲突取舍

| 部分 | 保留的实现与理由 |
| --- | --- |
| MCP、Codemode、终端、模型目录、会话索引、聊天交互 | 集成上游新能力，并接入现有模式与权限设置。 |
| Agent 生命周期 | 上游实现进入 `rpc-manager-base.ts`；保留 Mode Pack、课程和学习的 Host 适配层。 |
| 子代理 | 保留 Host 在 Pi Web 依赖中声明的 pi-subagents；不恢复已删除的上游 Agent/profile 调度器，避免两个定义同时生效。 |
| 课程与学习 | 保留课程绑定、多对话、Workflow 卡片、资料边界和教师审阅。 |
| 文件与编辑器 | 保留物理删除、所在目录路径复制、公式阅读及共用 TeX/PDF 编辑器；PDF 页码、缩放和编辑位置继续保留。 |
| 依赖（v0.10 历史记录） | Pi SDK 1.0.4；Next.js 与 eslint-config-next 16.3.8。现行版本见文首。 |
| 运行数据 | 沿用有效的 `PI_CODING_AGENT_DIR`、`PI_LEARNING_HARNESS_DIR`，不搬迁会话、凭据或课程数据。 |
| 构建与 PWA | 保留本地字体、有限文件追踪及不缓存 Next 开发资源的策略；加入上游 Safari 兼容、上传容量和终端追踪。Safari 自定义 loader 会关闭 Next 默认构建 worker，因此显式启用独立 worker 和 Webpack 内存优化。 |

修复合并中发现的实际冲突：旧普通会话的只读工具记录不得覆盖当前 Mode Pack 的工具选择；模型目录在资源加载时只作必要刷新。Windows MCP 与终端测试使用真实平台行为，避免把不兼容的测试夹具误当成运行缺陷。

会话目录索引增加了缓存命中后的同步恢复，因此工作区切换必须先清除旧 URL，再恢复当前会话，避免清除刚写入的课程 session。用户主目录仍在运行时读取；目录关联、项目信任、MCP 请求、终端和模型设置统一使用 `runtimeHomeDirectory()`，防止 Next 文件追踪在构建时展开构建机器的用户目录。

## 后续同步方式

使用固定 release commit、当前本地源码和上一版 manifest 作三方比较，逐项处理冲突。不要整体覆盖 app，也不要安装第二套 MCP 或子代理系统。更新上游 manifest 与下游文件 hash 后运行来源校验；运行测试、类型检查、生产构建和浏览器验收。开发服务与生产构建不得同时写同一个 `.next`。依赖应核对磁盘上的实际版本，不能只看 lockfile。

这次同步仅在本地升级分支进行；发布仍需用户明确要求 push。个人资料和运行数据不进入来源清单或 Git。

## v0.10 历史验收

正式生产构建、TypeScript、根项目检查和来源校验通过。生产依赖审计为 0 项漏洞。最终 133 份部署追踪清单检查通过，最大 6,199 个文件，未包含构建机器的用户或临时目录。

第二次全量应用测试为 2,523 项通过、2 项失败、2 项取消、46 项跳过；与构建并行造成的超时和 Windows 清理问题已分别复验通过。Python 环境测试在本机 Conda 创建 venv 时超时，改用测试进程内的独立 CPython 3.12.14 后通过，未修改生产 Python 设置，因此不把这一轮全量测试记录为全绿。完整 lint 无错误，仍有 55 条既有警告。

重启后在浏览器核对了首页恢复原会话及课程直达链接、原课程资料、MCP/Code Mode 设置、原生 Windows 终端和 Beamer/Assignment 共用 TeX/PDF 编辑器。详细本地证据保存在 `.artifacts/pi-web-0.10-sync/VERIFICATION.md`。
