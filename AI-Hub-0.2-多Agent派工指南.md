# AI Hub 0.2 多 Agent 派工指南

[总规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) · [本地方案](./AI-Hub-0.2-迭代方案.md) · [原生风格体验稿](./方案附件/AI-Hub-0.2-原生风格体验稿.html) · [最新交接](./HANDOFF.md)

**可以直接指定 Issue 编号。** 只给一个 Agent 一个明确的主任务和一个独立工作树。#1–19 是 0.1 的历史任务，#20 是 0.2 总规格。0.2 子票从 #21 开始，V01 是 #21，V07 是 #27。当前的标签表示适合 Agent 接手，能否开工看 GitHub 的 Blocked by 和主干实际代码。

## 第一轮怎么分

| 可独立启动的工作 | 建议负责范围 | 最容易冲突的地方 |
|---|---|---|
| [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21) 全局工具箱 | 全局归属、会话与兼容性，打通草稿重开 | 和 #23 约定入口，#21 负责是否需要项目，#23 负责展示方式 |
| [#22](https://github.com/Huanzhi0526/AntigravityAIHub/issues/22) 执行渠道 | 预估、提交、驱动选择、真实回执的对应关系 | 和 #21 可能都改快照。先约定新增字段、默认值和兼容性 |
| [#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23) 原生侧栏 | 四页导航、宿主桥接、键盘和焦点稳定 | 和 #21、#22 都有界面变动。只做本票需要的共享外壳改动，不顺手重排整个项目 |

三张票都无需等另一张完成。首次并行可选 **#22 和 #23**，分别把重点放在执行路径和宿主交互上。即使两个分支都通过测试，合并时仍要复测。#21 与 #27 不可作为首批并行组合，#27 需要 #21 和 #23。

## 可直接复制给 Codex、Gemini 或其他 Agent

以下以 #22 为例。换票时改编号，分支名和目录按工单号生成。

> 你负责 Huanzhi0526/AntigravityAIHub 0.2 的 GitHub Issue #22，只完成这一票。
>
> 先只读查看所用主干基线中的 AGENTS.md、HANDOFF.md、AI-Hub-0.2-迭代方案.md、AI-Hub-0.2-多Agent派工指南.md 和原生风格体验稿。读取 GitHub 总单 #20、#22 正文、最新评论与原生 Blocked by 关系。检查前置提交是否已进入你的基线，确认本票没有其他人正在接手。若无法读取线上状态，明确指出缺口，不能猜测已解锁。
>
> 使用独立 Git worktree 和独立分支。已有分配目录就复用它，否则从已核实的主干基线创建本票专用工作树。只在该工作树写代码、安装依赖、构建、测试、记录交接和提交。不要切换主工作树分支、覆盖他人改动或重用其他 Agent 的输出、数据库、运行时及浏览器资料。
>
> 按本票验收清单做出能演示的完整路径，优先从共用 Hub 公开接口与侧栏验证。运行对应测试、类型检查及受影响的打包验证。先协调共享接口，避免无关重构。更新本票工作树的 HANDOFF.md 和独立验收报告，记录基线、改动、测试、结果和 NOT_RUN 项。只提交本票本地变更，回报工作树、分支、提交和合并注意事项。
>
> 不自行合并主干、推送、发 PR、关闭或评论工单，不修改日常插件配置。真实登录、外发素材、消耗权益或开机需另有明确授权。完成即停。

## 工作树与合并

1. **先看分配和基线。** 在主工作树运行 `git status -sb`、`git worktree list`、`git branch --list` 和 `git log -1 --oneline`。确认负责人与票号唯一。不要把未提交的其他功能当作已具备的前置。
2. **逐票创建，或交给各 Agent 创建。** 例如在仓库根目录执行 `git worktree add -b feat/v02-22 .worktrees/issue-22 main` 和 `git worktree add -b feat/v02-23 .worktrees/issue-23 main`。只在对应分支和目录不存在、且本地 main 为所需基线时使用。把两个 Agent 分别指向各自目录；主目录资料可从各目录通过 `../..` 只读查看。不要用同一个目录同时切分支。
3. **核对文档基线。** 本指南、0.2 方案和两版原型随同一次提交提供。在包含该提交的工作树里直接阅读仓库内的资料，优先采用原生风格体验稿。旧工作树不会自动更新。后续未提交的修改也不会自动共享，勿复制主目录中的个人配置或运行数据。
4. **独立验证。** 工作树共享 Git 对象和引用，不能隔离整台电脑。分开测试数据目录、端口、浏览器配置、缓存和构建产物，使用受控适配器。桌面真机、主安装目录、账号、云端实例、额度都可能共享，有外部副作用的实测由一人串行协调。
5. **逐票集成。** 可以指定一位集成负责人，也可以轮换审查者或使用通过检查的合并队列。对照验收证据复核变更，同步最新主干并解决冲突，保留各自交接记录。尤其复查共享类型、快照、侧栏事件、依赖锁文件和数据库迁移。按授权完成合并，在合并结果上跑全量验证再放行下游。代码未合入时即使 Issue 已关闭也不能视作依赖就绪。最后由 #47 在已集成的版本上验收发布条件。
6. **批量委派。** 可以说“负责 #29、#30，按依赖推进”。若 #29 已完成但 #26 仍未就绪，先汇报 #30 的阻塞；前置结果未进入基线时不要抢做。开发一票后可立刻解锁下游，不必等待同一批的所有其他工单。

## 27 张子票与直接依赖

下表是发布时的依赖快照。实际派工先查线上最新关系、评论和前置验收。每行最后一列是 #20 的用户故事序号，不能当作 Issue 号。

| 工单 | 独立交付 | 直接前置 | 故事 |
|---|---|---|---|
| [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21) · V01 | 无需创建项目即可打开全局工具箱 | 无 | 1、2、6、13、14、15 |
| [#22](https://github.com/Huanzhi0526/AntigravityAIHub/issues/22) · V02 | 核实预估与实际执行渠道，避免模拟误提交 | 无 | 7、8、47、49、51、55 |
| [#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23) · V03 | 实现原生四页侧栏与稳定的宿主交互 | 无 | 1、3、4、5、6、7、8 |
| [#24](https://github.com/Huanzhi0526/AntigravityAIHub/issues/24) · V04 | 按用途搜索三平台功能并进入可用操作 | [#22](https://github.com/Huanzhi0526/AntigravityAIHub/issues/22)、[#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23) | 1、3、5、7、8、33、41、51、55 |
| [#25](https://github.com/Huanzhi0526/AntigravityAIHub/issues/25) · V05 | 全局保存、单次复制与按任务关联工作区 | [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21) | 9、10、11、12、13、14、15、53 |
| [#26](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26) · V06 | 统一两端预算、零消费预估和本人授权 | [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21)、[#22](https://github.com/Huanzhi0526/AntigravityAIHub/issues/22) | 12、43、47、48、49、50、51 |
| [#27](https://github.com/Huanzhi0526/AntigravityAIHub/issues/27) · V07 | 从任务中心和对话控制同一任务 | [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21)、[#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23) | 3、6、45、46、52、53 |
| [#28](https://github.com/Huanzhi0526/AntigravityAIHub/issues/28) · V08 | 仅把选定文件或消息交给 Agent | [#25](https://github.com/Huanzhi0526/AntigravityAIHub/issues/25)、[#27](https://github.com/Huanzhi0526/AntigravityAIHub/issues/27) | 9、12、13、44、45、53 |
| [#29](https://github.com/Huanzhi0526/AntigravityAIHub/issues/29) · V09 | 在 Colab 核对算力用量和活动实例 | [#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23) | 7、8、16、24 |
| [#30](https://github.com/Huanzhi0526/AntigravityAIHub/issues/30) · V10 | 独立启动 Colab 运行时并核实释放 | [#26](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26)、[#29](https://github.com/Huanzhi0526/AntigravityAIHub/issues/29) | 17、18、21、23、24、48 |
| [#31](https://github.com/Huanzhi0526/AntigravityAIHub/issues/31) · V11 | 浏览指定运行时并核验文件传输 | [#25](https://github.com/Huanzhi0526/AntigravityAIHub/issues/25)、[#30](https://github.com/Huanzhi0526/AntigravityAIHub/issues/30) | 9、11、12、20、53 |
| [#32](https://github.com/Huanzhi0526/AntigravityAIHub/issues/32) · V12 | 让 Agent 复用手动实例运行脚本与 Notebook | [#27](https://github.com/Huanzhi0526/AntigravityAIHub/issues/27)、[#30](https://github.com/Huanzhi0526/AntigravityAIHub/issues/30) | 19、21、22、23、24、44、46 |
| [#33](https://github.com/Huanzhi0526/AntigravityAIHub/issues/33) · V13 | 在 Flow 预估并逐张生成图片 | [#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23)、[#26](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26) | 25、30、32、47、49、51 |
| [#34](https://github.com/Huanzhi0526/AntigravityAIHub/issues/34) · V14 | 基于原图编辑、放大和提取素材 | [#33](https://github.com/Huanzhi0526/AntigravityAIHub/issues/33) | 25、26、53、55 |
| [#35](https://github.com/Huanzhi0526/AntigravityAIHub/issues/35) · V15 | 按规格核价并生成 Flow 视频 | [#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23)、[#26](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26) | 27、28、30、32、49、51 |
| [#36](https://github.com/Huanzhi0526/AntigravityAIHub/issues/36) · V16 | 编辑 Flow 视频并组织场景交付 | [#35](https://github.com/Huanzhi0526/AntigravityAIHub/issues/35) | 27、29、53、55 |
| [#37](https://github.com/Huanzhi0526/AntigravityAIHub/issues/37) · V17 | 核对 Flow 失联项并只补下载缺失成果 | [#27](https://github.com/Huanzhi0526/AntigravityAIHub/issues/27)、[#33](https://github.com/Huanzhi0526/AntigravityAIHub/issues/33)、[#35](https://github.com/Huanzhi0526/AntigravityAIHub/issues/35) | 30、31、45、46、52、53 |
| [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) · V18 | 核实 AI Studio 会话与计费，支持网页接手 | [#24](https://github.com/Huanzhi0526/AntigravityAIHub/issues/24)、[#26](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26) | 6、12、33、42、47、51、52 |
| [#39](https://github.com/Huanzhi0526/AntigravityAIHub/issues/39) · V19 | 在 Gemini 会话里分析附件并连续追问 | [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) | 6、12、34、42、44 |
| [#40](https://github.com/Huanzhi0526/AntigravityAIHub/issues/40) · V20 | 通过 AI Studio 的 Nano Banana 生图和连续改图 | [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) | 12、35、51、53 |
| [#41](https://github.com/Huanzhi0526/AntigravityAIHub/issues/41) · V21 | 在 AI Studio 完成单人与多人语音合成 | [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) | 33、37、42、53 |
| [#42](https://github.com/Huanzhi0526/AntigravityAIHub/issues/42) · V22 | 转写录音并按时间点核对摘要 | [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) | 12、33、38、42、53 |
| [#43](https://github.com/Huanzhi0526/AntigravityAIHub/issues/43) · V23 | 按模型使用推理、评分与开发工具 | [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) | 33、36、40、51、55 |
| [#44](https://github.com/Huanzhi0526/AntigravityAIHub/issues/44) · V24 | 核实音乐、视频、实时与开发实验的可用入口 | [#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38) | 33、39、41、51、55 |
| [#45](https://github.com/Huanzhi0526/AntigravityAIHub/issues/45) · V25 | 集中设置与维护并验证旧版升级回退 | [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21)、[#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23) | 6、15、50、54 |
| [#46](https://github.com/Huanzhi0526/AntigravityAIHub/issues/46) · V26 | 跨平台接续选图、分析、试跑和回收 | [#28](https://github.com/Huanzhi0526/AntigravityAIHub/issues/28)、[#31](https://github.com/Huanzhi0526/AntigravityAIHub/issues/31)、[#32](https://github.com/Huanzhi0526/AntigravityAIHub/issues/32)、[#37](https://github.com/Huanzhi0526/AntigravityAIHub/issues/37)、[#39](https://github.com/Huanzhi0526/AntigravityAIHub/issues/39) | 12、19、20、21、30、42、43、44、45、46、48、52、53 |
| [#47](https://github.com/Huanzhi0526/AntigravityAIHub/issues/47) · V27 | 验收 0.2 的真实侧栏、能力覆盖与发布包 | [#34](https://github.com/Huanzhi0526/AntigravityAIHub/issues/34)、[#36](https://github.com/Huanzhi0526/AntigravityAIHub/issues/36)、[#40](https://github.com/Huanzhi0526/AntigravityAIHub/issues/40)、[#41](https://github.com/Huanzhi0526/AntigravityAIHub/issues/41)、[#42](https://github.com/Huanzhi0526/AntigravityAIHub/issues/42)、[#43](https://github.com/Huanzhi0526/AntigravityAIHub/issues/43)、[#44](https://github.com/Huanzhi0526/AntigravityAIHub/issues/44)、[#45](https://github.com/Huanzhi0526/AntigravityAIHub/issues/45)、[#46](https://github.com/Huanzhi0526/AntigravityAIHub/issues/46) | 1、2、3、4、5、6、7、8、15、24、29、35、37、39、41、43、51、53、54、55 |

## 最早可并行的批次

1. [#21](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21)、[#22](https://github.com/Huanzhi0526/AntigravityAIHub/issues/22)、[#23](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23)
2. [#24](https://github.com/Huanzhi0526/AntigravityAIHub/issues/24)、[#25](https://github.com/Huanzhi0526/AntigravityAIHub/issues/25)、[#26](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26)、[#27](https://github.com/Huanzhi0526/AntigravityAIHub/issues/27)、[#29](https://github.com/Huanzhi0526/AntigravityAIHub/issues/29)、[#45](https://github.com/Huanzhi0526/AntigravityAIHub/issues/45)
3. [#28](https://github.com/Huanzhi0526/AntigravityAIHub/issues/28)、[#30](https://github.com/Huanzhi0526/AntigravityAIHub/issues/30)、[#33](https://github.com/Huanzhi0526/AntigravityAIHub/issues/33)、[#35](https://github.com/Huanzhi0526/AntigravityAIHub/issues/35)、[#38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38)
4. [#31](https://github.com/Huanzhi0526/AntigravityAIHub/issues/31)、[#32](https://github.com/Huanzhi0526/AntigravityAIHub/issues/32)、[#34](https://github.com/Huanzhi0526/AntigravityAIHub/issues/34)、[#36](https://github.com/Huanzhi0526/AntigravityAIHub/issues/36)、[#37](https://github.com/Huanzhi0526/AntigravityAIHub/issues/37)、[#39](https://github.com/Huanzhi0526/AntigravityAIHub/issues/39)、[#40](https://github.com/Huanzhi0526/AntigravityAIHub/issues/40)、[#41](https://github.com/Huanzhi0526/AntigravityAIHub/issues/41)、[#42](https://github.com/Huanzhi0526/AntigravityAIHub/issues/42)、[#43](https://github.com/Huanzhi0526/AntigravityAIHub/issues/43)、[#44](https://github.com/Huanzhi0526/AntigravityAIHub/issues/44)
5. [#46](https://github.com/Huanzhi0526/AntigravityAIHub/issues/46)
6. [#47](https://github.com/Huanzhi0526/AntigravityAIHub/issues/47)

共有 49 条直接阻塞关系。批次只用于估算先后次序，实际以本票的直接前置为准。用 [Git worktree](https://git-scm.com/docs/git-worktree) 隔离工作目录后，仍须协调同一文件、同一接口和外部资源。
