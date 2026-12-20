# OhMyGame 隔离后台

`createOhMyGameDaemonService` 从固定上游构建的 `dist/daemon/app.js` 启动隔离 Worker。启动时只传基础系统环境，用户 home、Pi 配置和临时目录均指向独立 mode-data。创建 service 不启动后台，`acquire({modeId:"ohmygame",sessionId,signal})` 才获取显式游戏模式租约。

每份 service 只属于一份游戏模式数据目录。并发租约共享该后台，最后一个租约释放会取消流、关闭上游 app 并等待 Worker 退出。`status()` 和结构化 logger 提供状态、租约、绑定、请求数、workerId、关闭结果与错误。关闭失败会向调用方抛出。

## Host 接口

- 构造参数 `sourceRoot` 指向只读上游构建根，`dataDirectory` 指向模式私有可写数据根，两者必须分离。
- `createSession({sessionId,projectId,conversationId,project,conversation,signal})` 在 Host 执行，返回上游形状的 CodingSession。Host 根据自己的认证 scope 和真实项目记录创建或复用唯一 Pi 会话。运行时不会回退到上游 Agent。
- `registerSessionBinding({sessionId,projectId,conversationId})` 要求该 Host session 有活跃游戏租约，返回异步注销函数。跨身份绑定与重复绑定显式失败。
- 注销函数和最后一个 owner 租约的 `release()` 都会先关闭新工作准入，保留原 binding 的收尾写权限。Worker 对真实 AgentManager 执行 prepare，取消确切回合，等待真实 run、清理与 checkpoint 工作，并实时读取 Host ledger 验证 checkpoint 均有 durable turn-end。确认 receipt 后才 commit、dispose 和删除 binding。另一个 owner 的回合继续运行。
- prepare/commit 使用 `shutdownTimeoutMs` 限时。失败保留 lease、binding 和准入 fence，通过 `status().drainingBindings`、`drainErrors` 和结构化 logger 报告。可重试同一个注销函数或 release。旧 Worker 崩溃后，其 binding 不能由新 Worker 的空状态冒充完成。
- 会话的异步命令和原始 SDK 事件经过 Worker 消息通道，sessionManager 的读取和写入经过独立 MessagePort 与 SharedArrayBuffer 同步 RPC。Host 完成操作后才返回，同步超时后客户端 fencing 禁止重放。
- SDK `message_start/message_end` 附带 Host 在事件发出瞬间捕获的 ledger。只在 Worker 同步事件监听栈中使用该事件视图，保留上游事件发生时的读取顺序。事件栈外继续通过 SAB 读取真实 Host 当前状态，drain 最终验证同样使用实时读取。
- `invokeSynchronous(method,args,{activeSessionIds})` 接收额外的 Host operation。`conversations` 方法的 args 为一个元素的数组，其元素包含 `{sessionId,operation,args}`。Worker 内的 `globalThis.__PI_OWN_OHMYGAME_CONVERSATIONS__.call(operation,...args)` 供受校验的上游 ConversationManager 适配调用。
- HTTP 请求身份来自网关覆盖写入的 `x-pi-own-ohmygame-session`，通过 Worker AsyncLocalStorage 传播。后台调用的 sessionId 可为空，Host 必须用精确持久化的项目、对话 owner 映射解析。创建调用需要认证请求身份。
- 租约的 `gateway(request,rawPath)` 保留方法、状态、二进制与流，传递取消。认证令牌只在 Host 与 Worker 内持有。网关移除外部身份、认证、cookie 与 hop-by-hop headers，并覆盖私有认证与租约 header。
- 新协议移除 `__piOwnHostSessionId`，保留业务 `sessionId`。旧协议仅移除与租约身份相同的 `sessionId`，不匹配则失败。
- Host 已提取原始业务 URL 时，调用 `lease.gateway(request,rawPath,{queryIsOriginal:true})`，此时原样保留业务 query 中包括 `sessionId`、`__piOwn...` 在内的所有键。编码 slash 可以作为上游参数的一部分，解码后每段仍须安全，禁止空段、dot segment、控制符、反斜杠和二次编码。
- 受校验的上游 overlay 可向 `createSession` 传第三个能力 context。Worker 注册真实工具闭包后向 Host 传 `capabilityDescriptor`，Host factory 同时收到 `capabilityClient`。每次执行按确切租约、项目、对话绑定重新校验，Host 负责冻结工具选择。

打包时保持 `runtime/`、`capabilities/` 与 `sync-bridge/` 同级，上游放在 `upstream/`。生产 sidecars 为 `daemon-service.mjs`、`daemon-worker.mjs`、`broker-ipc.mjs`、`gateway.mjs`、`worker-channel.mjs`、`lifecycle.mjs`、`../capabilities/runtime-capabilities.mjs` 及 `../sync-bridge/sync-rpc.mjs`。staging 在其他固定源码适配后调用 `build-lifecycle-overlay.mjs` 的 `adaptOhMyGameLifecycleApp(appSource)`，把唯一 AgentManager 构造交给 Worker lifecycle 工厂，产物进入同一 hash manifest。测试与 fixture 不属于生产 closure。

## 验证与剩余接线

设置 `PI_OWN_OHMYGAME_TEST_SOURCE_ROOT` 为完整固定上游 host build 根后，执行 `node --test mode-packs/ohmygame/runtime/*.test.mjs`。测试覆盖真实 daemon 的 health、项目、canvas、Host factory 身份绑定，以及真实上游 AgentManager、Host SDK SessionManager 和 CheckpointStore 的计划取消、文件 snapshot、Undo、restore。测试的 prompt 是显式 fake，不调用模型或媒体 provider。临时目录删除前验证了绝对路径归属。

完整产品接入仍需接上 Host-backed ConversationManager，以及项目工具、启用插件 Skill/MCP 与 checkpoint hook。当前 createSession 注入本身会绕过这些上游闭包。ConversationManager 原来的 create/view/list/get/branch/rename/archive、model/reasoning/account/plan 等路径和 AgentManager 的少数 sessionPath 直接读取必须统一到 Host 唯一会话。后台 scheduled-message 和恢复调用需要持久 owner 映射。全局最后租约会在原绑定有效期间等待 app.close 完成，覆盖 turn/checkpoint 收尾。单 conversation 和多 owner 的独立 drain 已有真实 active-turn 验证，包括超时、abort 失败、turn-end 写失败、显式 ledger 恢复与 Worker crash。

真实插件 encoded-ID icon 返回 200，encoded model-ID 请求到达上游业务 handler。Electron playtest、桌面 IPC、完整插件与媒体链路尚未验收。上游 process-lifecycle 的注册只在 process.connected 时通过 process.send 工作，Worker 不满足该条件。进程实验确认 Worker terminate 后，其普通 Node 子进程仍可存活。因此 forced termination 保持显式 fenced，不允许自动重启。可靠解除该 fence 仍需 Host 原生进程所有权容器，例如创建即纳管且 kill-on-close 的 Windows Job Object，不能由共享 Host PID、PPID 枚举或事后 PID 上报证明完整清理。
