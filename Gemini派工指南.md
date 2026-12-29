# 给 Gemini 派发 Antigravity AI Hub 开发任务

> 本文为 0.1 已关闭工单的历史派工记录。0.2 请使用[多 Agent 派工指南](./AI-Hub-0.2-多Agent派工指南.md)与 [总规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)，不要重新执行以下首单指令。

## 第一次从这里开始

1. 在 Antigravity 桌面 App 中用现有文件夹 `<WORKSPACE_ROOT>` 建立或打开本地项目。若有工作区选项，先选 Local。当前规划材料就在这个文件夹。发布任务时 GitHub 只有 Issues，没有可检出的代码分支。
2. 新建对话，在模型选择器直接选可用的 Gemini 模型。先用一个会话开发一张票，避免多个会话同时写同一目录。参考 [项目与本地模式](https://antigravity.google/docs/projects/) 和 [模型选择](https://antigravity.google/docs/models/)。
3. 粘贴下面的首单指令。GitHub 用于跟踪和验收，标签和子任务本身不会向这个本地会话发送指令。可以只让 Gemini 读公开 Issue，首次无需给它 GitHub 写权限。

## 直接复制给 Gemini 的首单指令

```text
请在当前项目开始开发 Antigravity AI Hub。这次只实现 T01（GitHub #2），完成后停下交付。
总规格 https://github.com/Huanzhi0526/AntigravityAIHub/issues/1
本次任务 https://github.com/Huanzhi0526/AntigravityAIHub/issues/2

先读本地 AGENTS.md、HANDOFF.md 和《反重力三平台插件制造方案》，参考方案附件中的交互稿。核对 GitHub #1、#2 正文和最新评论，若网页无法读取，请按本地《Gemini派工指南》的 T01 验收清单继续，明确标注未核实线上差异。当前指令授权开发本票，可在本项目里创建插件源码、测试、构建脚本及本地测试包，保留已有文档和用户的其他更改。

目标是实际可加载的 Antigravity 桌面原生插件。Agent 和手动入口应打开同一右侧栏，显示当前项目和三项服务的未连接状态，无 UI 的客户端能读到一致的文字摘要。只完成这条路径，不提前实现平台调用、预算调度或生成。

请执行构建、自动测试和 agy 严格校验。在隔离测试环境中核对真实桌面打开、重复打开及关闭重开。若需修改我的日常插件配置或安装到主环境，先说明并等我确认。不得登录三平台、上传素材、消耗权益、创建云实例、推送远端、改动或关闭 GitHub Issue。不要把本地交接、账号信息或凭据打包。

完成后更新本地 HANDOFF.md，列出改动、复现命令、包的位置、逐条验收证据和未验证项。没有实际运行的检查写 NOT_RUN。桌面未验证时不能仅凭打包成功宣称右侧栏可用。不要接下一张票。
```

### T01 验收清单

- [ ] 本地包通过严格校验。记录桌面宿主握手与真实渲染结果，单独标记无法执行的宿主测试。
- [ ] 手动空参数启动与 Agent 调用都能打开侧栏，重复打开更新原标签。项目不明时要求选择，切换项目不泄露其他项目数据。
- [ ] 三平台未连接时各自给出明确提示，不显示虚假余额。无界面客户端能读到相同的文字摘要。
- [ ] 窄屏下无需水平滚动，主要动作能用键盘完成。提供可复现的构建、状态查询测试和桌面验收说明，全程不调用付费功能。
- [ ] 提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算。

## 后续每次派发一张

先核对前置任务的验收证据和代码是否已进入当前工作目录。若用户自行管理 GitHub，验收后再关闭已交付的那张子票，避免下游一直显示阻塞。保留总规格 #1。首单通过后建议按 #3、#4、#5、#6 的顺序逐张派发。四张都只依赖 #2，可以调整先后。

```text
本次只执行 Huanzhi0526/AntigravityAIHub 的 Issue #【填实际编号】。
先读本地协作规则、交接和主方案，再读取 #1、目标票、最新评论与 Blocked by。
如果前置功能未验收或对应实现不在当前目录，列明阻塞，不抢做下游。
本次授权在本地实现并测试这一张票。沿用已验证的公开任务接口，保留其他更改。
只用模拟或已许可的只读数据。不得擅自登录、外发素材、消费、启用付费渠道、开云实例、推送或修改 GitHub。真实测试未获单独授权时，完成模拟路径并列出待实测项。
完成后逐条报告验收结果、复现命令、未决风险和变更文件，更新本地交接。明确下一张可开始的票，然后停止。
```

## 工单索引

编号前缀 T 表示拆分顺序，# 表示 GitHub Issue。下表只列直接前置关系，实时状态以 [GitHub 工单列表](https://github.com/Huanzhi0526/AntigravityAIHub/issues) 为准。所有子票的标签相同，不能只凭标签判断可开工。

| 顺序 | GitHub 工单 | 需要先完成 |
|---|---|---|
| T01 | [#2 打开原生右侧栏并核对当前项目](https://github.com/Huanzhi0526/AntigravityAIHub/issues/2) | 无 |
| T02 | [#3 用本机 Colab CLI 查看算力和实例](https://github.com/Huanzhi0526/AntigravityAIHub/issues/3) | #2 |
| T03 | [#4 核对 Flow 连接、积分池和图片次数](https://github.com/Huanzhi0526/AntigravityAIHub/issues/4) | #2 |
| T04 | [#5 识别 AI Studio 计费风险并准备本地草稿](https://github.com/Huanzhi0526/AntigravityAIHub/issues/5) | #2 |
| T05 | [#6 设定授权和预算，零消费预览任务](https://github.com/Huanzhi0526/AntigravityAIHub/issues/6) | #2 |
| T06 | [#7 在预算内自主执行模拟任务并阻止超额](https://github.com/Huanzhi0526/AntigravityAIHub/issues/7) | #6 |
| T07 | [#8 从对话和右侧栏暂停、恢复及取消任务](https://github.com/Huanzhi0526/AntigravityAIHub/issues/8) | #7 |
| T08 | [#9 提交失联后找回原任务并核对用量](https://github.com/Huanzhi0526/AntigravityAIHub/issues/9) | #7 |
| T09 | [#10 运行一次 Colab 短任务并核验释放](https://github.com/Huanzhi0526/AntigravityAIHub/issues/10) | #3、#8、#9 |
| T10 | [#11 监管 Colab 长任务并保存检查点](https://github.com/Huanzhi0526/AntigravityAIHub/issues/11) | #10 |
| T11 | [#12 按张生成 Flow 图片并恢复部分成果](https://github.com/Huanzhi0526/AntigravityAIHub/issues/12) | #4、#8、#9 |
| T12 | [#13 按报价生成和归档 Flow 视频](https://github.com/Huanzhi0526/AntigravityAIHub/issues/13) | #12 |
| T13 | [#14 从 AI Studio 网页接手并导入分析结果](https://github.com/Huanzhi0526/AntigravityAIHub/issues/14) | #5、#8、#9 |
| T14 | [#15 在可核实的 Playground 会话中自动运行分析](https://github.com/Huanzhi0526/AntigravityAIHub/issues/15) | #14 |
| T15 | [#16 串联分析、四张参考图和 Colab 试跑](https://github.com/Huanzhi0526/AntigravityAIHub/issues/16) | #10、#12、#14 |
| T16 | [#17 导出脱敏诊断并安全清理历史](https://github.com/Huanzhi0526/AntigravityAIHub/issues/17) | #9 |
| T17 | [#18 验证预算内无需人工接手的三平台工作流](https://github.com/Huanzhi0526/AntigravityAIHub/issues/18) | #15、#16 |
| T18 | [#19 验证本地安装、升级、回退和卸载](https://github.com/Huanzhi0526/AntigravityAIHub/issues/19) | #8、#17 |

## 看交付时注意什么

- 要求 Gemini 分开报告模拟、真实桌面、真实平台三类证据。看到运行中的右侧栏，再验收 #2。验收 #16 允许人工接手，#18 必须核实无需人工接手。#19 单独验证安装回退，不能据此认定三平台能力已齐全。
- 确需实测消费时，再明确指定平台、允许的输入、账号别名、操作和数量、单位上限、最长时限及回收条件。没有具体测试预算则不执行。示例和模拟用量均不构成授权。
- 若后续要把代码放上公开仓库，先检查文件清单，排除本机交接、私有路径、浏览器配置、凭据、账本、真实素材与敏感日志。当前派工模板只授权在本地工作。
