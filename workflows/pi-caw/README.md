# Pi Own 的 pi-CAW 工作流

这两份 JSON 是可单独导入的工作流包。每个包包含节点、连接、指令和所需的资源文件。

| 工作流 | 导出时的修订 | 用途 |
| --- | ---: | --- |
| [course-production](course-production.workflow.json) | 90 | 备课、教案与课件制作、质量审阅，以及中断后恢复课件任务 |
| [study-explanation](study-explanation.workflow.json) | 5 | 结合学习材料组织讲解与理解检查 |

## 在 Pi Own 中使用

1. 启用对应的备课或学习模块，在对话里输入 `/caw` 打开工作台。
2. 下载所需的 JSON 文件，在工作台中导入。若本地已有同名工作流，先导出本地修改，再核对导入预览和版本。
3. 按本机环境选择模型、设置节点绑定并授权工作目录。运行前按工作流输入要求提供课程或学习材料。

Pi Own 首次初始化使用[内置工作流清单](../../mode-packs/domain-workflows/manifest.json)。本目录提供可选修订，下载仓库不会自动覆盖已有工作流。包中不含模型凭据、本地绑定、课程资料、对话或运行记录。

## 维护资料

- [备课工作流设计](../../docs/course-workflows/README.zh-CN.md)和[节点创作材料](../../docs/course-workflows/authoring/)
- [学习工作流创作材料](../../docs/study-workflows/authoring/)
- [随 Pi Own 提供的 pi-CAW 版本和来源](../../third_party/pi-caw.json)
