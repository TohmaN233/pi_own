# Course Builder：备课与 Beamer

## 备课中补充素材

在对话中提供本地文件、附件路径或网址，Agent 可调用 `add_material`，将文件或抓取后的可读 Markdown 存入课程**已经链接的素材文件夹**。素材区的上传按钮使用相同存储流程；多个目录时可选择新增素材的保存位置，没有目录时先链接自己的目录。不会自动创建新的素材库，也不会把参考资料放进课件输出目录。

网页抓取保留正文结构、代码、公式、表格和原始链接，记录来源网址；图片链接仍指向原网页资源，不表示已离线下载所有图片。动态、登录或无法可靠提取的页面明确报错，Agent 可用合适的原生浏览器/终端方法获取后再导入本地文件。一次页面抓取不代表爬取整站。其他文件不按扩展名拒绝，原始字节保留；没有阅读适配器的格式会报告实际能力限制。

新增素材是按需读取的本地引用，不会全部进入上下文，也不会使已批准的大纲过期。从目录外导入的重名不同内容保存为版本文件，保留原文件。对课程素材目录内已经编辑的原文件再次调用 `add_material {expectedRevision: 当前项目revision, spec: {path: 原文件路径}}`，只更新该文件的索引，保留 materialId、子目录路径及其他文件，不必重新索引整个文件夹。独立素材任务使用 `materials` 交付类型；备课过程中导入只是当前教案或课件任务的辅助步骤，不改成 `visual` 任务。

## 独立交互教学可视化

课堂可视化默认是课程素材目录中的单文件离线 HTML，而不是工作区内的一张静态表格或固定轨迹。Agent 在教师已经选择的课程素材目录中写入带内联 CSS/JavaScript 的完整页面，通过 `add_material` 登记，再用 `interactive_visual` 将该材料绑定到确定的单课教案。Host 分配 visual ID，并在登记和每次打开时重新校验文件身份、完整 HTML、交互控件以及 Canvas/SVG 实时图形；文件在登记后被修改时必须重新登记，不能静默展示未经验证的新内容。

修订链路是：原地编辑 HTML → `add_material` 更新该文件索引 → `interactive_visual` 重新校验。成功保存的新 visual 自动成为当前交付目标；课次、原需求、版本基线与旧产物保留，模型不能通过 `delivery_route` 任意换到其他产品。素材索引更新本身不会让旧 visual 的校验哈希失效检查通过。`delivery_status.contentSources` 提供读取、索引刷新与登记模板；内容证据取自当前 HTML 或本次导入的 Rmd 等配套文件的 `read_material` 正文窗口，按 `materialId`、`offset`、`quote` 提交，不能用标题或 learningPurpose 代替。

可视化交付只读取当前页面与本次提交引文的配套文件，不把历史尝试中已经替换的文件当成当前依赖；素材独立交付仍检查其全部导入。旧任务若在 visual 已保存后因 ID 更换被拒绝，Host 根据同一任务的原生工具调用、错误回执、保存时间和产品归属恢复绑定，保留审计记录；不会猜测其他对话的最新 visual，也不会因此自动完成交付。

工作区的“打开交互网页”在独立标签页中打开该页面。页面允许滑块、按钮和页签直接驱动 Canvas/SVG 重绘，且必须覆盖当前课次的相关教学内容。运行策略允许页面内联脚本，但禁止网络连接、外部运行时依赖、表单提交、对象嵌入和父页面嵌套，因此上课时可离线使用。旧的 `visual` 固定 Renderer 继续用于教师明确要求的静态、确定性图示。

## 本地代码与计算图片

备课模式默认开启原生 read/write/edit 和随系统解析的终端工具，用户仍可调整当前对话的工具设置。Agent 可编写 `.Rmd`、R、Python 等文件并执行本机已安装的程序；TeX 编译器的文件与 shell 限制不应解释为禁止 Agent 写代码。

`state.workspace.outputDirectory` 返回当前课程的本地输出目录。源文件和输出图按课次保存在其子目录；文件不会全部塞进上下文。Agent 使用 `import_generated_asset` 导入真实 PNG/JPEG/PDF，传入当前项目 revision 和 `{path,lessonPlanId,sourcePath?,purpose}`。Host 校验归属、文件内容与来源，分配 material ID 并返回 `beamerPath`。来源 Hash 表示记录的源文件身份，不等于证明代码已执行或结果正确。

在原课件上插图使用 `patch_deck` 的 `edits` 和 `addAssetMaterialIds`，同一次保存保留原资产并追加新资产，再编译和审查。文件生成、资产登记、课件编译是三个不同状态，Agent 必须报告实际完成到哪一步。新默认设置不会强行覆盖所有已有对话的个人选择。

## 交付目标与恢复

工作台的“生成所选课次”将产品类型和课次作为结构化数据绑定到本次请求；教师审阅修改请求同样绑定实际目标。Host 从当前课程的课次、教案和课件关系解析 ID。新资产的 ID 由保存操作分配并自动绑定，模型不能自行命名产品 ID。直接对话可以选择课次或引用已存在的资产，引用会先经过所属课程和类型校验。

`delivery_finish` 只需提交各要求的证据，不需要再次传入产品 ID。保存、编译和审查使用同一目标；其他课次的 ID 会在写入前拒绝。版本冲突仍须读取当前版本后处理，不会自动覆盖其他对话的修改。

旧任务若错误地将教案 ID 绑定为课件 ID，恢复时根据真实父子关系追加修复记录，保留原要求与版本基线，不改写课件或代替教师批准。修复后可继续检查现有产物，无需仅为修复绑定生成新版本。未知或跨课程引用会明确报错，不会猜测相似名称。交付仍需通过原有内容证据、编译与审查检查；绑定修复本身不表示已交付。

## 同页备课与模式设置（2026-09-05）

教师工作台在同一页显示课程操作和原 Pi Agent 对话。进入已有工作区时，在原会话上激活备课模式并保留 JSONL 历史；不会仅因打开页面就发送模型请求。Agent 启动失败时，对话区显示错误和重试按钮，已保存的课程仍可编辑。

右侧的 **Skills 与提示词** 展示项目根目录 `skills/`（可由 `PI_SKILLS_DIR` 指定）、模式组合、完整技能原文与实际加载状态。必需技能受合同约束；可选技能和系统提示词可以修改并应用，保存为当前会话的一份新快照。切换模式时自动换入对应提示词与组合，切回时恢复自己的修改。模型和推理等级也通过同一事务修改，保留原会话和历史。

Pi Web 使用 SDK 1.0.4。Codex 订阅模型目录随 SDK 发布；新会话页会检查 Pi 稳定版，并可在本机一键同步四个核心包，重启后生效。账号权限与 `enabledModels` 设置仍决定可用列表。Codemode、MCP 与 tool-search 使用 Pi 原生能力，由各模式声明及会话开关决定加载；学习模式保留专用工具边界。

本功能通过普通 Pi 会话的 `course-builder` Mode Pack 加载专用插件、物理教学 Skills 及固定工作流，复用 Pi 原生对话与 LearningHarness 的 SQLite 连接。

备课默认加载本项目固定的 `pi-caw@0.5.10` Workflow 插件及完整 Skill。在备课对话输入 `/caw`，点击返回的链接即可打开 Workbench；Main 继承当前对话模型与思考等级，默认使用独立上下文，Cooperative 节点可显式选择当前对话。子节点的模型与思考等级需要在 Workbench 显式配置。开关、真实卸载和重新安装位于「设置 → 插件」。完整安装包保存在 `apps/pi-web/host-plugins/pi-caw-0.5.10.tgz`，归档与 Skill 身份记录在 `third_party/pi-caw.json`，不依赖插件开发目录。安装包、Host 版本检查、锁文件及 Skill 镜像必须一起更新；包升级本身不授权改写用户模型绑定或现有 Workflow。

## 开始

备课栏顶部的“模块跳转”固定显示课程概览、课程资料、Assignment、Agent 备课、学期计划、单课教案、覆盖进度、课件与验收和教学可视化。滚动时标出当前模块；窄屏目录可以横向滚动。跳转链接可直接打开或刷新，并在课程加载后定位，右侧对话保持独立滚动。

“接受当前有据版本”旁会说明未满足的条件。当前版本必须编译成功，并针对这次编译执行“检查源码和日志”；检查失败时直接列出问题。检查通过后，打开当前 PDF 逐页检查并勾选确认，即可接受。新源码版本或新的编译回执需要重新检查，旧版检查和人工确认不能沿用。系统不会代替教师验收。

课程可以包含多条对话。在课程列表、课程工作区顶部或备课 Agent 的对话选择器中点击“新建对话”，即可直接打开一条空对话，无需先进入旧对话或填写标题。课程资料、学期计划、单课教案、Assignment 与课件在同一课程的对话间共享；聊天记录各自独立。课程列表入口继承项目默认设置；对话内入口继承当前模式及设置。展开“项目默认设置”，可将当前对话的设置保存为以后从课程列表新建对话时的默认值。

主页顶部“项目与对话”打开 `/projects`：课程和普通任务都按文件夹展示，可新建普通项目和项目内对话。普通对话可整理到普通项目、移回项目外，也可选择“课程 · …”保留聊天历史并转为该课程的备课对话；Host 会先完成备课 Mode Pack 核验，再写入课程绑定。课程对话不能移出或改绑到另一门课程。顶部“新建独立对话”和原 Pi 的新建入口继续创建独立聊天，不继承当前课程。已有课程与对话会直接出现在目录中，无需重建。

课件区域点击“编辑 .tex”可在侧栏修改源码和 Frame 大纲，保存会生成新的未验收草稿，再点击“编译已保存源码”。未保存修改在本机暂存，重新打开可恢复；旧编辑不会覆盖其他对话刚保存的新版本。PDF 默认在浏览器内预览，下载按钮单独保留。课程计划审阅提示只在第一次生成学期计划时显示一次，刷新、修改版本或生成单课不会再次自动弹出。

单课计划可点击 **打开教案 · 阅读、编辑与审批** 在独立 HTML 页面查看。页面排版展示目标、前置知识、误解、逐段教学活动、练习、可视化与资料，支持公式和 Markdown。点击“编辑教案”可直接修改，保存为新草稿后再批准；这些操作不启动模型。未保存编辑与审阅意见按会话和教案在本机暂存，重新打开可恢复；工作区已有新版本时拒绝覆盖。返回按钮回到原课程。

添加技能：打开 **Skills 与提示词 → 技能库 · 添加与市场 → 添加技能**，搜索 skills.sh 市场或填入仓库地址/技能标识。普通 Pi 的“技能”设置页也提供相同入口。新增技能及后续更新统一保存到项目 `skills/`（默认 `<project>/skills`；可由 `PI_SKILLS_DIR` 配置），保留正文、参考资料和脚本，并保存来源与版本记录。安装后回到 **当前模式组合** 勾选并保存才会启用；安装本身不会改变当前组合。

更新 `main`，在仓库根目录运行 `start-learning-harness.ps1`。Node 最低要求以根
`package.json` 为准。可以直接打开 `/course-builder` 填写并创建课程，也可以从普通 Pi 会话进入。
课程绑定的学生会话不能切换成教师会话；备课项目绑定不能静默更换。

工作区 `/course-builder` 直接列出已有课程，选择课程回到原有 Pi 会话与已保存进度，
不新建空对话。`/course-builder?sessionId=实际会话ID` 直接读取工作区；课程设置、资料连接、
审批与下载不依赖活跃模型。课程标题下的“编辑课程设置”可以修改已保存的字段，保存使用
打开编辑时的 revision，发生冲突会拒绝覆盖。教师浏览器默认信息不会覆盖已有课程字段。

进入具名教师工作区时装入并核验 Course Builder；点击任务前再次确认实际状态。若旧 Skill 快照已过期，显式启动会在同一个
Pi JSONL 中追加当前完整资源的已核验快照，保持 sessionId、原消息与项目绑定。普通恢复仍严格
校验旧快照；Required 资源缺失或新候选验证失败时不得激活。学生会话不能进入教师工作区。

1. 在字段表单中填写教师、课程、周数、课次、时长、学生层次、目标和 Beamer 配置。
   无需预先打开会话；点击创建时才建立具名 Pi 会话并绑定课程，不启动模型。重复提交同一创建请求
   返回原有课程与会话。课程编号中的空格和斜杠按页面预览转为短横线。新课程表单在当前标签页
   自动保存，刷新可恢复；“保存草稿文件 / 载入草稿文件”可跨标签页保留尚未提交的字段。
   教师姓名、机构、语言、比例和字号作为本机浏览器偏好保存，课程身份与内容仍由项目存储负责。
2. 点击“链接本地资料文件夹”，在本机目录选择器中选中课程资料根目录。Host 递归登记文件清单、
   相对路径、大小和修改身份，不复制正文，也不把整个文件夹加入模型上下文。文件扩展名不决定
   文件能否成为资料。需要保留一个独立副本时，也可以使用“上传文件副本”。
3. 需要布置作业时，在“Assignment 独立工作链”填写名称和要求，为该 Assignment 选择专属资料
   文件夹，再启动 Assignment Agent。每个 Assignment 单独保存资料、草案 revision 和教师审批；草案
   使用与课程计划相同的数学 Markdown 审阅器展示，并可下载学生版或教师版 Markdown。Agent 生成的
   `.tex`、`.Rmd`、`.md`、`.R` 和 `.txt` 保存在该 Assignment 的 Host 分配目录，可从工作区打开编辑；
   `.tex` 复用课件/讲稿的左右源码与 PDF 编辑器，Ctrl+S 成功编译后才替换旧 PDF。
4. 点击“分析资料”“生成学期计划”，在同页右侧 Agent 对话查看完整流式输出，或直接与 Agent 讨论修订。
5. 阅读工作区内的实际已保存草案，批准或写意见要求修改。
6. 学期计划批准后生成单课计划；单课批准后生成 Beamer。
7. 编译、检查日志、下载 PDF。人工逐页检查后才点击“接受”。

进入路径由你操作：主页空对话也有“备课 · 继续已有课程”入口；已有会话可点击“打开备课工作区”。
进入工作区后，可用“模式与生效资源”查看本次实际加载的物理 Skill、完整正文 Hash
和 Runtime verified 状态。尚未启动 Agent 时，工作区可编辑不代表模型已激活。

Course Builder 默认加载：课程与 Beamer 规划、学习蓝图、学会学习、课程连续性、证据台账、
最小修订、做中学和教学可视化。Teach-back 作为条件性 Skill 同时可用。Required Skill
文件缺失、变更或正文不完整时，候选 Runtime 不会激活。

模型使用 Pi 设置中的 Provider/Model。没有真实凭据时，不能生成教学文本。
工作区按钮发送任务给当前 Pi，不会自行创建另一个模型循环。可在自定义消息框
提交修订要求；状态会定期刷新。选择旧计划的 revision 会被拒绝。

## 跨课次覆盖 Checkpoint

“模块跳转 → 覆盖进度”中，每节课对每个文件只有一条 Checkpoint，记录本课实际使用内容、可选接续定位、该文件下次从哪里继续；不按读取批次拆成多个范围。已存的范围记录按文件汇总展示，原始修订历史保留。一个文件不能在同一课的新记录中重复出现。

可以手工填写，也可以点击“让 Agent 整理本课 Checkpoint”，让它读取现有教案、课件与原始资料后补记；该任务不重做教案或课件。已有课程初始显示“未记录”，不会自动杜撰历史覆盖范围。Agent 与手工保存均先产生“计划覆盖”记录，教师核对后点击“确认当前覆盖记录”。这表示备课范围已确认，不是已经上课或学生已掌握。

后续“生成所选课次计划 / Beamer”会带入此前 Checkpoint，并要求先通过 `read_checkpoints` 读取覆盖范围，说明哪些只是简短复习、哪些是新增内容。超出内联预算时明确要求分页读取，不静默截断记录。新的教案或课件保存后通过 `save_checkpoint` 更新衔接记录，模型不能自行确认。

Checkpoint 单独保存修订历史；切换课程内对话、刷新或重启后仍可读取。修改参考资料并重新索引、修改教案、课件或学期规划后，旧记录显示“待核对”，不能继续确认为当前覆盖。修改 Checkpoint 本身不会改变教案/课件版本或批准状态。编辑期间其他对话保存了更新版本时，旧表单会提示冲突并保留填写内容。

测试：`node --test scripts/course-coverage-checkpoints.test.mjs` 检查真实 SQLite 持久化、作用域、修订与来源；`node apps/pi-web/scripts/course-workspace-navigation-smoke.mjs` 检查表单、确认、刷新恢复和并发冲突。

## 编译只用于可信本地源码

默认关闭 TeX 执行。明确认可源码后，在启动服务前设置：

```powershell
$env:PI_COURSE_BUILDER_TRUSTED_TEX = "1"
# 仅当 xelatex 不在 PATH 中时设置：
$env:PI_XELATEX_PATH = "C:\path\to\xelatex.exe"
.\start-learning-harness.ps1
```

`-no-shell-escape`、受限路径、输入/输出预算、临时目录、环境过滤和超时并不等于
操作系统沙箱。不要编译故意恶意的第三方 TeX。环境变量只能由本地所有者设置，
备课模式默认只启用专用工作流工具；本地用户可以从对话工具菜单开启 read、shell、write/edit 等普通 Pi 工具。PowerShell/Bash 使用本机设置，可修改并重新加载；开启普通工具后不再具有“Agent 无任意文件/命令访问”的边界。教师批准仍由教师 UI 执行。命令缺失会显示失败，不伪造 PDF。

源码必须是独立 Beamer 文档，不支持任意 `input/include` 和外部 BibTeX。
使用 `thebibliography`。导入模板作为资料，由 Agent 合并为独立源码。
图片通过 `assets/材料ID.png`（对应 jpg/jpeg/pdf 扩展名）引用，并列入 `assetMaterialIds`。

## 实际范围

修订默认保留已有资产，只修改用户指出的部分。只有用户明确表示放弃现有资产时才整份重写。Agent 可用 `patch_deck` 对已保存源码做唯一匹配的精确替换，提交当前 deck/lesson 修订；匹配失败或版本冲突时整批不保存。新建课件仍用 `save_deck`，修订后编译并读回验证。

聊天输入框的附件按钮、拖放和文件粘贴支持普通文件与图片。文件以独立副本保存在当前工作目录的 `.pi/chat-attachments`，消息包含可点击原文件/文本链接，正文按需读取，不自动导入课程资料库。课程 Agent 用 `read_attachment`，受当前对话与 Assignment 作用域限制。PDF、PPTX、DOCX 和文本可提取文字；没有适配器的二进制保留原文件并明确说明能力限制。每批 1–10 个文件、总计最多 25 MiB，图片沿用原 Pi 限额。

编译失败会向 Agent 返回 TeX 原始错误（包括没有行号的 `!` 报错）和末尾日志摘录。Agent 可用 `read_compile_log` 按编译回执 ID 分页读取完整持久日志，再通过 `read_deck` 修正源码、保存新版本并重新编译；普通源码错误不应只报告退出码后停下。日志读取保留课程和 Assignment 边界。中途生成的部分 PDF 不代表成功。

- 备课工作区通过“返回 Pi”回到完整主界面，使用原有侧栏顶部“＋ 新建”打开普通对话。原备课工作区继续保存；新对话不继承当前备课模式或消息。模式选择条保留独立的顶部布局空间，不能遮住原有会话控件。
- 在“让 Agent 开始备课”中选择学期计划里的周次、课次和主题，再使用“生成所选课次计划”或“生成所选课次 Beamer”。未满足学期/单课审批时，按钮旁显示具体原因。服务器会重新核对实际课次与版本，Beamer 必须对应所选课次的当前已批准单课计划。

- 本地资料：链接时只建立文件清单；Agent 通过 `read_material` 选择一个材料并分页读取。文件在磁盘上
  被修改、移走或越出已选根目录时读取失败并说明原因，不会静默使用另一份内容。再次选择同一个
  文件夹会原子更新同名文件与新增清单项、提高用于并发保存检查的项目 revision；不会使学期、单课计划或课件审批失效。新题目和参考资料可直接用于后续备课。
- 扩展名只选择按需解析器。PPTX 使用 ZIP/CRC/实际页序与 Speaker Notes；PDF 使用有预算的
  pdftotext；TeX、Markdown、文本和可安全识别的 UTF-8 文件直接读取；图片保留为资产。未知二进制
  仍保留在清单中，读取时明确报告当前没有文本解析器。
- 学期与单课：严格字段、课程容量/目标/材料检查、乐观并发与祖先 revision 绑定。
- 学期规划单独跟踪 `planningRevision`，仅周数、每周课次、课时、教学对象、语言和目标变化会推进它。课程名称、教师署名、课件样式及资料清单不推进它。旧版未记录该字段时保留已有审批，并核对当前课次容量和目标覆盖；不会根据混合用途的旧项目版本号推断大纲已过期。升级后的规划条件修改均会被追踪。
- “额外要求”会随分析资料、生成学期计划、生成所选课次计划/Beamer 的按钮一起发送，并保留供下一次任务使用。直接点“发送给 Agent”只发送该输入内容，成功后清空；失败保留输入。
- Assignment：`assignment_state` 只返回一个作业及其专属资料；`read_assignment_material` 必须携带
  相同 Assignment ID；`save_assignment` 只接受该资料清单中的 ID。课程 `state`/`read_material` 不暴露
  Assignment 资料。教师点击“启动 Assignment Agent”时，Host 还会把这次 Agent 运行固定到所选作业；
  即使同一对话曾出现另一个 Assignment ID，也不能切换或交叉读取。作业资料、草案和审批只更新该
  作业的 revision，不改变课程项目 revision，因此不会使学期与单课计划过期。启动普通课程任务会
  显式回到课程作用域。课程设置中的“Assignment 固定格式”作为每份作业的稳定前言与生成约束，
  无需在每次任务里重复输入，也不会使已批准学期计划过期。教师批准后只保留当前批准的结构化计划/
  课件版本并删除 Assignment 编译辅助文件；已批准源码和当前 PDF 保留。
- 审批：教师 UI 的单独动作；模型工具表中不存在 approve/accept。
- 课件：独立 .tex、实际编译回执、PDF/日志哈希、当前证据接受与恢复。
- 源码审查：固定规则和日志诊断；不是语义正确性证明，也不是截图视觉检查。
- 可视化：默认在已链接课程素材目录中生成自包含交互 HTML，依次用 `add_material` 和 `interactive_visual` 登记；Host 校验控件、Canvas/SVG、依赖和文件 Hash，工作区以独立标签页打开。`visual_templates` / `visual` 仅保留给明确要求的固定 Renderer 图示。当前不自动转图片插入指定 Frame。
- 保存：同一 SQLite/WAL 所有者；上传副本、PDF 和日志持久化，本地链接只持久化清单与路径身份，
  并保留修改审计与版本检查。

本版本是单用户本地教师工作区，不是多租户学校服务；请求 Origin 检查和教师 UI
header 不是独立用户身份系统。普通 Coding Mode 本身有本机权限，不应赋予不可信用户。

## 自动测试与未完成事项

本地完整提交前检查（不会推送、触发 Actions 或合并）：

```sh
bash scripts/verify-course-builder-local.sh
```

该检查先拒绝缺入口/接线文件、不兼容 Node 和未安装的锁定依赖，再运行真实
XeLaTeX 回归、根仓库构建/检查/隔离测试，以及 Pi Web 类型检查、lint、测试和构建。
任何一步失败即退出；专项回归通过不能代替整个检查通过。

专项调试：

```sh
PI_TEST_XELATEX=1 node --experimental-strip-types --test scripts/course-builder*.test.mjs
npm run check
npm test --prefix apps/pi-web
npm run build --prefix apps/pi-web
```

回归测试先在旧失败树运行并失败，再修复入口/实际接线。真实 XeLaTeX 测试要求
编译器存在；不把跳过测试或仅存在源码当成通过。远端 CI 结论以该 PR exact HEAD 为准。

教学 Skill 的上游差异、取舍和许可证见 `docs/SKILL_PARITY_AUDIT_2026-09-05.zh-CN.md`。

未来：可编辑 PPTX 输出、母版/图片语义复刻、OS 沙箱、自动逐页视觉审查、完整教师/学生
发行包物理分离、完整 Teach-back 状态机、多模型教学效果评测。

学期计划保存后，页面顶部出现“审阅学期计划 · rN”。对话中使用过 Course Builder 工具时，输入框上方也提供“打开课程计划与教师审阅”链接。审阅页逐课显示目标、前提、活动、理解证据、作业与资料名称；支持展开全部课次。审查意见和批准/要求修改按钮绑定当前草稿版本；原始 JSON 只作为辅助版本记录。直接链接带 `#semester-plan`，等待资料加载后自动定位。

对话中的审阅提示只在成功保存计划后出现，可以用 × 关闭；同一版本刷新后仍保持关闭，新版本保存后重新显示。顶部审阅导航一直保留。点击“要求修改”会保存意见并自动发送给当前 Pi Agent，携带目标 ID、版本和资料范围。工作区显示修改任务的运行、未完成、失败或完成状态；只有对应目标的新版本成功保存才完成任务，新稿仍是待教师审批的草稿。发送失败保留意见和错误，可重新发送。旧版本仅记录、尚未发送的学期计划意见提供“将已有审查意见发送给 Agent”按钮。任务回执保存在当前会话的 JSONL 中，重启不会丢失。

浏览器交互回归（使用独立无头 Edge 和拦截的 API 数据，不修改用户工作区）：

```powershell
# 设置 PI_PLAYWRIGHT_MODULE 为本机 playwright 模块目录，或者安装该测试依赖。
node apps/pi-web/scripts/course-builder-browser-smoke.mjs
node apps/pi-web/scripts/course-workspace-navigation-smoke.mjs
```

此测试实际点击目录弹窗、修改既有课程字段、恢复同一会话，并验证无会话填表、草稿文件载入、刷新恢复和创建后进入工作区；真实 Host/SQLite/JSONL 接线由
`apps/pi-web/lib/course-builder-workspace.test.mjs` 验证，不调用模型供应商。

对话中的本地文件链接（含 Windows 路径）和工作区的作业 Markdown、TeX、编译日志、PDF、可视化链接，可在右侧文件预览中打开。预览支持滚动、展开、关闭和 Escape；Markdown 可切换源码，产物仍可下载。文件读取沿用当前会话的访问边界，点击预览不会将文件全文送入模型上下文。上述浏览器回归同时检查文件/作业预览、读取拒绝的错误提示以及关闭后保留工作区。


## Typed delivery evidence

课程的限定 Workflow 使用同一个教师工作区入口。新课草案、Beamer PDF 与 Rmd 使用 `course-lesson-artifacts`；修改已有课件使用 `course-slide-revision`，默认不加载课程资料，也不重写教案或学期计划。Host 为每项任务分配工作目录、请求 ID 和课程绑定，子节点只写入该任务的 `sources/`，确定性工具负责保存及真实编译。成功编译不会自动批准教师草案。失败保留产物、诊断和版本证据；另一次修复必须使用 Host 创建的新请求身份，不能在旧回执下重放改过的文件。

任务列表的 TeX、PDF、Rmd 和日志复用已有侧栏预览。修改源码后有效的旧 PDF 保留显示，并标明当前源码与原凭据的关系。个人模型绑定保存在有效的 Pi agent 目录；可分开配置 Role 与具体 Workflow 节点，导出的插件默认不携带个人模型或课程资料。

普通教师对话也可通过 `course_builder.workflow_prepare` 选择已绑定的课次与所需 Workflow，再用返回的 Host taskId 调用 `workflow_start`；`workflow_status` 查看该任务。无需先读取全课程状态。准备、启动和查询都复用网页入口的实现；新 Run 接管后不再续跑旧的整课程交付循环。不可用的能力与准备错误直接返回，不能用反复唤醒模型解除。

启动前先持久化准确 Run ID、请求身份及 `intent` 状态；只有核验同一 Run 的会话、Workflow、taskId 和工作目录后才记为 `confirmed`，界面才显示“已启动”。启动响应失败保留结构化错误及原身份，并核验同一 Run：存在则显示其实际状态，无法确认则保留 `unconfirmed`，不能重复启动该任务。查询仅将服务端带准确 Run ID 与 `run_directory_absent` 证据的 `RUN_NOT_FOUND` 作为未确认记录显示；普通 ENOENT、授权、绑定及损坏错误继续失败。当前目录不存在不证明从未执行或没有旧效果。旧版只有 Run ID 或字符串错误的记录明确标为待核验，原诊断保留，准确核验后记录兼容来源。

`delivery_route` requires explicit `verification` per requirement: `content`, `compile-review`, `checkpoint`, or `materials`. Omitted requirement IDs are allocated deterministically by Host. The route response and `delivery_status` provide the authoritative IDs and exact `finishTemplate`. Only content requirements have model-supplied quotes. Operational proof records come from current Host receipts/checkpoints/imports and are persisted in `delivered.hostEvidence`; unrelated source quotations cannot substitute for them. Historical completed tasks remain unchanged. Legacy unfinished requirements must be explicitly classified with their original ID/text before finish.

Material content checks include `materialId`, `offset` and `quote`. The extension reads that imported material's actual text window at finish; it does not compare its filename/registration metadata to body text. This is provenance validation, not a semantic guarantee that arbitrary quotations prove exhaustive crawling. Host status exposes the current per-lesson checkpoint and a save template so its revision is not confused with a deck or lesson revision. `state.workspace.materialAvailability` reports missing/changed local links without loading file contents into context. Unbound direct-chat routing mistakes can be corrected explicitly; saved/workspace-selected product ownership remains guarded.
# 教师讲稿与素材目录

课程“参考资料”只列出教师选择目录中的本地链接；网页抓取和补充文件也保存到这些已有目录，按需读取。生成课件使用的内部图片保存在独立资产区，不再作为参考资料混入列表。清理操作只删除没有被任何历史产物、备课记录或教师讲稿引用的内部图片副本，不删除教师目录里的文件。

在所选课次的 Beamer 生成入口勾选“同时生成教师讲稿（TeX）”，Agent 会交付课件和独立讲稿。每份已有 Beamer 也有单独生成讲稿的入口，不需要重新生成或撤销课件的接受状态。讲稿应逐页包含教师实际讲述的内容、公式推导、板书提示、转场、时间安排、提问及预期回答，而不是重复幻灯片要点。额外要求输入框适用于这两种入口。

讲稿作为独立 TeX 产物保存，链接可在侧栏打开、编辑和下载；保留独立修订号以及对应课件修订号。课件更新后会提示讲稿基于旧版课件。Host 工具是 `read_teacher_notes`、`save_teacher_notes`（`draft={deckId,deckRevision,title,source}`）和 `patch_teacher_notes`（`id`、`expectedRevision`、`parentRevision=当前课件修订号`、`draft={edits:[{oldText,newText}]}`）。ID 和课件内容哈希由 Host 决定。TeX 保存会检查结构、大小和已知命令泄漏；它不代表经过编译或课堂质量验收。


## 教师讲稿 PDF 与左右编辑

教师讲稿生成后还需要调用 `compile_teacher_notes`（`id=notesId`，`expectedRevision=讲稿修订号`）。失败时使用 `read_teacher_notes_compile_log` 读取该回执的完整分页日志，修订讲稿并重编译。讲稿交付要求对应当前修订与内容哈希的成功编译回执；课件的回执不能替代讲稿回执。原课件与讲稿的 PDF、日志和版本记录彼此独立。

教师可在讲稿编辑器编译已保存源码，关闭后重新打开仍能查看对应 PDF。桌面编辑器左侧是 TeX、右侧是 PDF，各自滚动；现有 Beamer 编辑器采用相同布局，窄屏允许上下排列。编译失败展示具体诊断与日志，不会把旧 PDF 当作本次编译成功。PDF 保持本地 JSON/base64 预览，避免浏览器下载管理器反复触发下载。
