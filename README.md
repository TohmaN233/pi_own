# pi-own

**开发中。默认提供通用对话、备课与学习研究。**

pi-own 基于 Pi 与 Pi Web，探索一个在本地保存资料、课程资产和对话的个人 Agent 工作台。当前开发重点是教师备课：从资料与学期安排，到单课教案、Assignment、可视化和 Beamer 课件的生成、修改与审阅。

项目仍在迭代，功能和数据结构可能变化；尚不承诺稳定版本或生成内容完全正确。

## 当前能力

- 以课程／项目组织多个对话，共享默认模型、提示词和 Skills，并允许会话单独调整。
- 链接本地资料文件夹、按需读取资料；支持聊天附件，课程和 Assignment 资料分开管理。
- 编写和审阅学期计划、单课教案、作业及课件；已有资产按版本继续修改。
- 编辑 TeX、预览 PDF、执行编译和确定性检查，以及人工验收与取消验收。
- 为生产请求保存交付要求，未完成时自动续跑，并明确显示阻碍；不会将保存或编译成功等同于内容完整。
- 在项目的 `skills/` 中管理技能，由模式组合启用，用户可调整。

## pi-CAW 工作流

在 Pi Web 对话里输入 `/caw` 打开工作台。仓库提供[备课、学习与 HTML 讲解工作流的可导入版本和使用说明](workflows/pi-caw/README.md)，包含流程图、节点指令及配套资源。模型选择、凭据、课程输入和运行历史由使用者在本机管理。

## 本地运行与文档

环境需要 Node.js 和 npm；PDF 文本提取需要 `pdftotext`，Beamer 编译需要可用的 XeLaTeX。模型凭据由使用者在本机配置。

Windows 启动脚本默认启用通用、备课和学习研究。也可以显式选择本次使用的模块。

```powershell
.\start-learning-harness.ps1
.\start-learning-harness.ps1 -Modules general
.\start-learning-harness.ps1 -Modules course-builder
.\start-learning-harness.ps1 -Modules study-research
```

直接使用 `npm run dev` 时，在启动前设置 `PI_ENABLED_MODE_MODULES=general,course-builder,study-research` 可得到相同组合。未设置时开发入口兼容全部模块。模块选择在进程启动时生效，切换前请等任务结束再重启。未启用的模块保留历史与安装数据。

- [Windows 本地运行](docs/LOCAL_TESTING.zh-CN.md)
- [备课工作流](docs/COURSE_BUILDER.md)
- [功能测试清单](docs/HARNESS_ACCEPTANCE_CHECKLIST.zh-CN.md)
- [技能参考与适配记录](docs/SKILL_PARITY_AUDIT_2026-09-05.zh-CN.md)

仓库不提供个人凭据、聊天记录、课程资料或生成课件。运行数据与附件保存在本地，不应提交到 Git。

### 复现实验和类型检查

CI 使用 [Pi 模型目录快照](third_party/pi-model-data/.manifest.json)构建。它固定公开的模型标识、接口类型和价格等元数据，不包含账号配置。首次检出后可以在仓库根目录用 PowerShell 复现检查。

```powershell
npm ci --ignore-scripts
npm ci --prefix apps/pi-web --ignore-scripts
npm run prepare:runtime --prefix apps/pi-web
Copy-Item -Recurse -LiteralPath third_party/pi-model-data -Destination packages/ai/src/providers/data
npm run check:model-data
npm run check
```

`npm run build:offline` 使用这份目录构建各包并验证清单。需要尝试最新上游模型时，可用 `npm run hydrate:model-data` 重新获取目录。上游可能下架旧模型，更新后应重新检查兼容性。

## Credits · 基础项目与参考

- [Pi / earendil-works/pi](https://github.com/earendil-works/pi)：Agent runtime、工具调用、多模型接入及会话基础。本仓库保留相关源码与许可证。
- [agegr/pi-web](https://github.com/agegr/pi-web)：Web 对话界面基础。当前集成基线为 v0.17.0；[来源清单](docs/pi-web-upstream-manifest.json)记录了上游版本，[同步记录](docs/PI_WEB_UPSTREAM_SYNC.zh-CN.md)说明了本地适配。
- [THU-MAIC/OpenMAIC](https://github.com/THU-MAIC/OpenMAIC)：教学技能、显式加载技能、目标与评估对齐、复述诊断、来源审查及教学交互设计的重要参考。这里是面向 Pi Own 工具和工作流的适配，并非完整移植。见[署名与许可证](third_party/openmaic-skills/NOTICE.md)。
- [Noi1r/beamer-skill](https://github.com/Noi1r/beamer-skill)：参考其 Beamer 创建、编译、审查与修订流程。见[署名与许可证](third_party/noi1r-beamer-skill/NOTICE.md)。
- [Mozilla PDF.js](https://github.com/mozilla/pdf.js)：浏览器中的 PDF 预览。
- [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents)：统一子代理调度、角色配置和运行看板（0.88.1）。
- [eko24ive/pi-ask](https://github.com/eko24ive/pi-ask)：交互式澄清问题（1.2.0）；[pi-context-usage](https://www.npmjs.com/package/pi-context-usage)：上下文用量查看（2.1.0）。
- [ff-labs/fff](https://github.com/ff-labs/fff)：工作区搜索，使用 `@ff-labs/pi-fff`（0.11.0）。
- `pi-CAW`：本项目独立迁移的 Pi Workflow 插件（0.7.0），保留 Codex Agents Workflow 的图形工作台、7 个完整通用 Role、系统创作 Workflow、备课与学习 Workflow、Skill 转换、资源与版本管理、恢复、并行补丁审阅和人工发布。备课使用 `course-production` 图；Study/Research 使用 `study-explanation` 图。输入 `/caw` 打开工作台；Main worker 默认继承当前模型与思考等级并使用独立上下文，Cooperative 编排 Main 可使用发起对话，其他子节点模型与思考强度需显式配置。沿用 Pi 原生 MCP；[安装来源](third_party/pi-caw.json)与完整 `pi-caw` Skill 随项目保存。

## Credits · Skills

教学参考方法保留在本地技能与按需加载的 Workflow 指导中；已迁移的旧技能存于 [`skill-backups/`](skill-backups/)，并不全部注入每次对话：

| 本地技能 | 用途与主要参考 |
| --- | --- |
| `course-planning-beamer` | 备课和课件工作流；参考 OpenMAIC 与 beamer-skill |
| `lesson-blueprint` | 目标、理解证据与活动对齐；参考 `understanding-by-design` |
| `feynman-teach-back` | 解释、定位缺口和迁移检查；参考 `feynman-learning` |
| `learning-to-learn` | 主动回忆、预测和自我解释 |
| `curriculum-continuity` | 跨课衔接；参考 `curriculum-planner`、`spiral-curriculum` |
| `evidence-ledger` | 来源与事实核查；参考 `fact-check`、`deep-research` |
| `revision-discipline` | 在已有资产上最小修改并验证；参考 `pro-editing` |
| `learn-by-doing` | 操作、观察与反馈；参考 `deep-interactive`、`workshop-style` |
| `visual-explanation` | 服务于理解的可视化；参考交互与 `slide-craft` 方法 |
| `personal-skill-builder` | 可审阅的个人偏好技能；参考 `build-personal-skill` |

另收录可选技能：`pi-subagents`、`council-mode` 来自 [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents)；`chrome-devtools` 来自 [github/awesome-copilot](https://github.com/github/awesome-copilot)；`gpt-image-2` 来自 [prime-skills/runcomfy-agent-skills](https://github.com/prime-skills/runcomfy-agent-skills)。收录不代表默认启用或已配置对应外部服务，来源记录保存在 `skills/.skills-lock.json`。

各第三方组件和技能遵循其各自许可证；本项目许可证见 [LICENSE](LICENSE)。
