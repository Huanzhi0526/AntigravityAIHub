# Issue #81 架构重构独立验收

> 历史记录 · 下文结论只适用于当轮提交。后续修复及 `4f94d0f` 离线抽验结果见 [#81 最终验收报告](./REFACTOR_ACCEPTANCE_ISSUE_81.md)。

2026-12-30（UTC+8） · Windows · Node.js 24.16.0 · `main` · `4f55bd2..b6c692b` · [唯一规格 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81)

**暂不通过，保持 Issue 打开。** [实现方报告](./REFACTOR_ACCEPTANCE_ISSUE_81.md)记录了六阶段的提交和自测。本次从打包服务、面板与共享 Hub 复测，原先两个故障都已修好。新增的反例涉及项目数据、执行资格、命令兼容和首次使用。建议先修 03/05 的外部派发、02 开机与 01 数据隔离，再收口 05 表单和 04 引导。无需拆新工单。

| 阶段 | 独立结果 | 复测发现 |
| --- | --- | --- |
| 01 项目归属 | 未通过 | 正常查询双端 A/A、显式全局 G/G、按编号越界拒绝均正确。无效项目报错仍带出三组任务 |
| 02 Colab | 未通过 | 既有矩阵通过。当前 CLI 版本无法核实时，日常开机仍调用一次假 CLI |
| 03 Flow | 未通过 | 0.124.0 生图回归通过。多素材执行忽略命令漂移，通用视频任务仍走旧报价 |
| 04 首次准备 | 未通过 | Agent 越权确认的拦截测试通过。打包右栏缺少下载能力时仍引导安装 |
| 05 视频草稿 | 未通过 | 375 px 旧单帧回包已被丢弃。切项目后素材和授权目录残留，缺少预览与确认仍可进入执行器 |
| 06 AI Studio 转写 | 离线通过 | R25 双入口、Agent 自行声明同意被拒、零上传与零付费回退、字幕时间点、纪要和同名保护均通过。#52 的会员执行仍受阻 |

## 复现与复验条件

以下脚本留在本机 `tmp/issue81-review/`，不随 Git 同步。仓库根目录先运行 `npm run build`，再用 PowerShell 7 逐个运行，例如 `& ./tmp/issue81-review/03-video.ps1`。它们针对本次提交，已逐个复跑，均触发对应失败断言。同名 `.log` 留有输出。修复时把对应的行为断言补进正式测试，保留现有正常场景。

### 03 / 05 · 优先阻止未核实的 Flow 派发

- `03-video.ps1` 复用仓库 0.124.0 帮助采样，移除 `video i2v`，让打包进程发现只记参数的假 CLI。空账本，未批准项目策略，未做预览。状态为 `drifted / disconnected`。面板工具与 Agent 分别传一张合成 PNG、调用方填写的目录和 40 积分上限，用不同请求键调用 `run`。两个入口各发出一次 `video i2v`。记录器退出 2 后，两边均进入 `SUBMISSION_UNKNOWN`。另用完整采样得到 `verified / disconnected`，仍各发出一次。仅记录命令，没有真实上传、生成或扣费。
- [Hub 分派](../src/server/snapshot.ts) 的 `handleFlowVideoMultiAsset` 传递调用方的参数。[多素材执行器](../src/adapters/flow/video-multi-asset.ts) 第 1123 行仅在提供 `previewId` 时核对绑定，执行前检查执行器存在，随后可到第 1315 行附近发命令。[命令选择器](../src/adapters/flow/command-selector.ts) 的 `evaluateActionReadiness` 没有在这条路径上阻断。**复验**分别让版本漂移、未登录、未授权、缺有效预览、费用未确认、执行未批准单独成立。两端均应在上传、生成与占用请求键前拒绝，不能产生“已提交待核对”。有效授权正例仍应在隔离环境只执行一次。
- 独立补测通用视频任务。沿用 [V15 stdio](../tests/integration/v15-flow-video-stdio.test.ts) 的假视频 CLI 与策略，用真实采样应答帮助探针，不开启旧版兼容。对 `flow:generate_video` 走 `hub_plan → hub_submit`，得到 `verified`、`canDispatch=true`，随后实际发出采样中不存在的 `video quote`，任务以 `BILLING_RISK_BLOCKED` 停止。另用通用 `AI_HUB_FLOW_CLI_SCRIPT` 指向同类 Node 记录器，Windows 报 `spawn EFTYPE`，stdio 连接关闭。后者只在脚本记录器环境复现。[视频驱动](../src/adapters/flow/video-driver.ts) 第 1357、1649 行需与默认命令选择统一。**复验**覆盖通用任务和专用工具，无法保证费用时提前拒绝，禁止发旧报价命令，服务保持可用。

### 02 · 未知版本不能当成环境未变

`02-version.ps1` 在内存中复用 [六场景矩阵](../tests/integration/issue81-stage02-colab-eligibility.test.ts) 第六例，保留 0.8.1 证据、授权、硬件与同一假 CLI，仅让本次 `version` 超时。得到 `launched=true, creates=1`。版本文本不可解析也得到 1，单独让 `whoami` 超时则拒绝且创建 0 次。[资格判断](../src/adapters/colab/start-eligibility.ts) 第 599–616、774 行在版本未知时跳过比对。**复验**独立、日常、任务创建都要在证据无法核对时零创建，提示重查，仍允许核对和回收自建资源。仅在假 CLI 上验证，未证明真实开机。

### 01 · 项目错误响应不得携带其他项目数据

`01-scope.ps1` 在全局 G、项目 A、B 各建一条合成视频任务，会话选 A。分别用 `hub_app_flow_video_edit_r18` 与 `hub_flow_video_edit_r18` 对不存在的 `proj_deadbeef0000` 调用 `list_pipelines`。两端都返回 `PROJECT_NOT_FOUND`，但 `snapshot.platforms` 中 Flow 的 `flowVideoEditPipelineSummary.pipelines` 都包含 B、A、G。[错误概览](../src/server/snapshot.ts) 第 5154、9587 行把空项目转成未指定项目，[流水线列表](../src/adapters/flow/video-edit-pipeline.ts) 第 1353 行因此查询全部。**复验**错误包无其他项目编号、标题、素材或成果，保留明确错误。扩展 [R18 测试](../tests/integration/r18-flow-video-edit-stdio.test.ts) 对错误包内容做断言。

### 05 · 切项目必须同时隔离表单和预览

`05-draft.ps1` 使用打包面板、375 px 无头浏览器和内存 Hub。A 中填入合成起始帧和授权目录，预览后改草稿编号并切换会话至 B。旧清单已隐藏，编号、路径和授权目录仍在。另一次在 B 点击预览，响应项目为 B，显示单素材校验通过。未上传。检查[状态清理](../src/panel/state.ts) 第 478–515 行和[预览请求](../src/panel/main.ts) 第 3026–3058 行，构造请求时仅传会话，未显式传草稿对应项目。**复验**切项目、账号、草稿都应清空或恢复各自输入，复核请求与回复的归属，旧响应不能覆盖当前表单。保留单帧迟到、双帧通过与过期提交回归。

### 04 · 新机只推荐能执行的操作

`04-setup.ps1` 用临时空目录启动打包服务及面板。Flow 下载、交互登录能力均为假，能力目录已有“查看本机接入说明”。Flow 页仍有两个可点击的“安装并连接 Flow”，点开披露后“确认风险并隔离安装”仍可点。另见 Colab 页“安装并连接 Colab”可点，能打开安装计划。没有确认安装。[Flow 页](../src/panel/views/flow.ts) 第 1256 行、[准备卡片](../src/panel/views/flow-setup.ts) 第 146 行、[Colab 页](../src/panel/views/colab.ts) 第 948 行仍按安装状态或阶段生成按钮。**复验**无传输能力时两端只给出说明、保稿、重查或返回，临时断网才给出合适的重试。#55、#61 的真实下载与登录继续单独跟踪。

## 构建和回归

- `npm test` 包含类型检查和构建，两者通过。248 套件共 576 项，575 通过、1 失败、0 跳过、0 取消。[R12 窄栏](../tests/ui/r12-colab-reuse-long-job-panel.test.ts) 第 223 行等待 `colab-r12-card` 可见超过 10 秒。原样单独复跑 3 次均通过，暂记偶发超时，原因未定。日志在本机 `tmp/issue81-accept-b6c692b.log` 与 `tmp/issue81-r12-1.log` 至 `-3.log`。修复后重新跑完整套件。
- `npm run validate:plugin` 目录、ZIP、7 个清单文件通过。`verify-package` 敏感项命中 0。相同依赖下 `core.autocrlf=true/false` 分别重建与当前 ZIP 一致，SHA-256 为 `1a3b9de8f6a33fb88855ad32e4b6eff63109492cf5fe012eb846ca27bca14ff6`。
- 临时目录安装旧包、准备升级、安装新包、回退、卸载预检及卸载通过，已核对面板文件替换和还原。日常安装的服务与面板哈希仍与旧备份一致，与本次新包不同。二者都标 0.3.0。
- 本次 `NOT_RUN` 包括真实云端只读复查、登录、上传、开机、生成、消费、资源释放、日常桌面完整人工验收和多人试用。未修改日常配置、产品源码、正式测试、远端代码或 Issue 状态。
