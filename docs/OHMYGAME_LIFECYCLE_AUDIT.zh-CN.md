# OhMyGame 生命周期与游戏功能验收

上游归档固定为 `f353687d74adb31044cbeaae5d7a16615be24253`。首次审查针对本机修订 2。修复保留上游制作路径，并更新 Pi Own 的会话授权、工作区生命周期和桌面桥接。 [上游固定记录](../third_party/ohmygame-source/source.json)

当前 Pi Web 会话已激活 `custom.ohmygame` 修订 5，包哈希为 `sha256:6e1406b2e0675f034b34a450d3f524bca5d15a620b6aa3085901e5a4112eacef`。修订 4 通过双会话制作与隔离、旧项目及对话重开和新版本启动的验收。修订 5 加快 Windows 的实际路径解析，重新通过完整离线制作与规划回合。

在当前 Pi Web 进程中，新版工作区 HTML 约 0.7 秒返回，首次项目数据约 23 秒返回。升级前同一路径约 29 秒。热重开实测约 0.5 至 2.3 秒，取决于并行负载。冷启动的主要耗时仍在加载 Worker。 [包文件校验](../apps/pi-web/lib/portable-mode-file-integrity.mjs)

## 生命周期

| 阶段 | 修复与验证 |
| --- | --- |
| 创建项目与首个对话 | 宿主在 Worker 写入项目文件前登记创建意图，提交时核对项目 ID、目录和归属。托管目录、显式授权的外部目录和已配置的默认目录分别验证。项目创建后能立刻新建并读回对话。 [授权实现](../apps/pi-web/lib/ohmygame-lazy-project-authority.ts) |
| 创建中断后重试 | 以同一所有者的持久创建回执恢复已经写入的项目。模拟登记前中断，验证同目录重试取回原 ID，另一个会话无法接管。 [故障回归](../apps/pi-web/lib/ohmygame-lazy-project-authority.test.mjs) |
| 并发打开与快速关闭 | 两个会话排队完成共享插件准备。前端释放可撤销尚未完成的启动，启动完成或失败后回收取消标记。Chrome 以 1440 × 900 打开修订 5 的原版首页，读取项目列表后保持同一 iframe，并打开空白项目窗口。 [租约实现](../apps/pi-web/lib/ohmygame-runtime-host.ts) · [前端回归](../apps/pi-web/lib/portable-frontend-session-registry.test.mjs) |
| 关闭工作区与切换包 | 工作区关闭且 Worker 空闲时可以释放旧版本，原 Pi 对话继续存活。有运行中的工作时保留旧 Worker。 [集成回归](../apps/pi-web/lib/ohmygame-runtime-host.integration.test.mjs) |
| 升级后重新打开历史 | 已有项目对话和归档对话保留原包与快照。项目所有权被旧逻辑提前改写时，依据完全匹配的持久对话记录恢复登记。新会话选择最新版本。 [模式激活](../apps/pi-web/lib/rpc-manager.ts) · [归属回归](../apps/pi-web/lib/ohmygame-lazy-project-authority.test.mjs) |
| 删除中断后恢复 | 按原会话与原保留文件选项重试。同一会话的并发重试共用一次完成操作。已删除的项目无需再次调用 Worker 删除，遗留的删除锁也会释放。 [集成回归](../apps/pi-web/lib/ohmygame-runtime-host.integration.test.mjs) |
| 检查点与临时数据 | 检查点维护通过 Pi 条目的 ID 匹配回合结束回执。从真实离线制作回合核对了故事文件、检查点提交和维护标记。安装器只复用通过散列校验的包文件，Windows 硬链接达到上限时只复制对应文件。 [离线验收](../apps/pi-web/lib/ohmygame-full-package.smoke.mjs) · [安装器回归](../apps/pi-web/lib/portable-mode-pack-service.test.mjs) |

## 游戏制作功能

原始审查对上游归档和包内 daemon 比对了 307 个可静态确定的 HTTP 方法和路径。动态路由、事件、WebSocket 与外部服务按实际验收范围记录。

| 功能 | 验收结果 |
| --- | --- |
| 项目类型和编辑工作区 | 本地创建了 Web Game 和 Interactive Story，项目类型接口返回 Godot 和 TapTap。包内包含 Design、Canvas、Code、Assets、Preview 和 Asset Canvas。 |
| 故事、预览和本地交付 | 创建故事节点并校验剧情，读取隔离预览 HTML，完成 ZIP 导出和可分发构建。退出 Worker 后，同一 Pi 会话读回原项目、对话和节点。 |
| 复制和 ZIP 导入 | 设置外部默认目录后，普通新建使用该目录。复制和 ZIP 导入仍写入宿主管理目录，两个新项目都能打开且保留剧情节点。 |
| Agent 和检查点 | 离线脚本模型完成两个真实 Pi 回合。制作回合调用 `update_plan` 和 `playable_add_node`，规划回合保留只读文件查询工具。验证了对话保存、检查点提交和保留文件的删除。 |
| 试玩和插件控制 | Chrome 验收上游试玩入口和独立窗口。项目插件的 `context.game` 接到按项目和插件运行实例授权的宿主驱动。IPC 集成用可控的 Electron 子进程验证了隔离和关闭。各第三方引擎的实际编辑器尚未逐个试玩。 |
| 素材任务 | 双会话验证任务列表、取消隔离与原所有者重试。图片、音频、视频、3D 和兼容媒体代理已保留。付费提供方的实际生成仍需各自凭据。 |
| 剪贴板附件 | Chrome 验收 Ctrl+V 粘贴文字及浏览器提供的图片、文件附件事件。系统文件夹剪贴板依赖原生桌面能力，网页使用文件夹拖放或上传。 |
| 多人和外部服务 | 保留本地多人和引擎插件。真实多人对局、社区发布、云存档和排行榜尚未验收。没有配置云服务时继续隐藏登录入口。 |

此前创建中断留下的两个未认领项目仍保留，认领需要用户明确选择。

OhMyGame 回归 136 项和包文件完整性测试 20 项通过，Pi Web TypeScript 检查通过。更广的安装测试中，Course Builder 环境缺少 `pdfjs-dist/package.json`，相应测试未通过。
