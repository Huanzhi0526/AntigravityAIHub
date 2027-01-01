# AI Hub 项目交接

2027-01-01（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5

**0.4 阶段 01（原型与基线）、阶段 02（共用交互与权限）、阶段 03（Colab）与阶段 04（Flow）已完成离线与受控端到端验收并合入本地 `main`，现交接给后续 Agent 继续推进阶段 05（AI Studio）与阶段 06（整体验收）。** 以 [GitHub #82 · 右栏打开即用、Flow 一键安装与 AI Studio 会员网页接入](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 为唯一开发规格，六个阶段在同一张工单依次推进，不拆分工单。基线包含已完成并关闭的[重构 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81)。

**当前进度与阶段 01–04 验证结论。**
- **阶段 01（原型与基线，`32362a4`）完成**：在 `375×600` 隔离无头浏览器与打包服务端复现 0.3 五项基线缺陷，交付 [四页高保真交互原型](./方案附件/AI-Hub-0.4-高保真交互原型.html)、[stage01-prototype-matrix.test.ts](./tests/ui/stage01-prototype-matrix.test.ts) 与 [阶段 01 验收报告](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md)。
- **阶段 02（共用交互与权限，`1eb99f7`）完成**：
  - **持久化范围任务账本与防伪回执**：新增 [scoped-task-ledger.ts](./src/worker/scoped-task-ledger.ts)（SQLite v5 幂等扩展表 `hub_scoped_tasks` 与 `hub_scoped_task_receipts`，保持主库 `schemaVersion = 5`），接通 `hub_app_scoped_task` 与 `hub_scoped_task` 双入口、总览待核对置顶告警与任务中心六态（草稿 / 排队 / 执行 / 等待核对 / 成功 / 失败）控制。统一绑定 `taskId`、`draftVersion`、`attemptSeq`、`receiptNonce`、`(projectId, accountAlias)`、授权、共享 `DirectBudgetCoordinator` 预留（含 `quoteOnly` 只读可用性核查）与单次有效回执；严拒错号、跨项目/跨账号、过期（自动转入 `reconciling` 并冻结在途预留）、重复、旧版本/停止后迟到写回，以及未派发草稿伪造中断对账。
  - **面板作用域纪元防串写与缩放修复**：在 [main.ts](./src/panel/main.ts) 客户端单一工具调用接缝接入全局 `activeScopeEpoch`、宿主权威跨项目推送 `stateVersion` 重置及 `(projectId, accountAlias)` 迟到响应拦截，切换范围时在 [state.ts](./src/panel/state.ts) 统一清空草稿、上传路径与选择器状态；修复 `.hub-shell` `100dvh` 在 `125% / 150%` 缩放下的底部裁切；移除总览页受阻的 AI Studio 推荐快捷项与重复的未配置状态侧栏，替换为零消费直达表单入口。
  - **通用受控素材选择器**：新增 [source-picker.ts](./src/panel/views/source-picker.ts)，支持选取、缩略图预览、移除、拖放与粘贴（面板专属原子 `.part` 暂存与 `-v2` 防覆盖重命名，按 `(projectId, accountSegment)` 隔离，严格排除未分区的全局 `outputs / toolbox-outputs` 目录，拦截 UNC/保留设备名/软链接/目录联接与敏感文件，Agent 侧仅见脱敏标识并支持按 `cand_*` 引用）；已在 Flow（文生参考图、视频首帧/尾帧/多素材参考、改图参考）与 Colab（文件上传）挂载完毕，并已预置 `aistudio_chat`、`aistudio_image`、`aistudio_audio` 三个插槽供阶段 05 直接挂载。
  - **自动化回归与红线检查**：新增 [stage02-shared-scope-auth-receipt.test.ts](./tests/integration/stage02-shared-scope-auth-receipt.test.ts) 与 [stage02-shared-interaction-panel.test.ts](./tests/ui/stage02-shared-interaction-panel.test.ts) 并全绿通过。
- **阶段 03（Colab，`37164ab`）完成**：
  - **正式包受管安装器与免重启实时发现**：新增 [managed-uv.ts](./src/adapters/shared/managed-uv.ts)（锁定 `uv 0.12.23` 官方归档 SHA-256、纯 Node ZIP 防越界解压与隔离 `UV_CACHE_DIR` / `UV_PYTHON_INSTALL_DIR`）与 [managed-installer.ts](./src/adapters/colab/managed-installer.ts) 中的 `NodeColabManagedInstallerTransport`（先校验 `google_colab_cli-0.8.1-py3-none-any.whl` SHA-256 再创建 `--relocatable` 隔离虚拟环境与只读 `colab version` 自检，失败或取消自动回滚清理暂存目录），并在正式入口 [index.ts](./src/server/index.ts) 与统一发现器 [locator.ts](./src/adapters/colab/locator.ts) 接通受管目录发现：优先复用本机兼容 `0.8.1` CLI，并行准备时不覆盖不兼容原环境，安装及登录复查后无需重启反重力即可立即刷新只读识别。
  - **Colab 首屏单一合并开机工作区与受控素材选择器**：重构 [colab.ts](./src/panel/views/colab.ts)、[colab-daily-runtime.ts](./src/panel/views/colab-daily-runtime.ts) 与 [colab-file-roundtrip.ts](./src/panel/views/colab-file-roundtrip.ts)，在正式生产环境中消除重复的第二套独立开机表单，将硬件、内存、快捷/自定时长（`30 / 60 / 120 分钟`）、预计 CU、明确区分「可查余额（只读）」与「可开机」的状态徽标置于首屏（`320 / 375 / 420 / 860 × 600` 均零横向溢出且首屏直达），把算力历史曲线与识别细节下移按需查看；原位单次试开验证释放后保留用户已选规格且绝不自动连开第二台机器；文件往返挂载 `colab_upload` 受控素材选择器自动回填上传与远端路径。
  - **阶段 03 验证与边界**：新增 [stage03-colab-e2e.test.ts](./tests/integration/stage03-colab-e2e.test.ts) 与 [stage03-colab-first-screen-panel.test.ts](./tests/ui/stage03-colab-first-screen-panel.test.ts) 并全绿通过。
- **阶段 04（Flow）完成**：
  - **正式包一键受管隔离安装、专用登录与免重启全能力热绑定**：在 [managed-setup.ts](./src/adapters/flow/managed-setup.ts) 实现 `NodeFlowManagedSetupTransport`（锁定 PyPI `gflow_cli-0.124.0-py3-none-any.whl` SHA-256 `7d6c60d5...`、复用 `managed-uv.ts` 创建 `--relocatable` Python 3.13 隔离环境并原子切换至 `managed-tools/flow/current`，支持断网重试、取消回滚、本机兼容 `0.124.0` 零重装复用且仍强制隔离核实账号，以及登录过期直接重登免重装）；统一 [executor.ts](./src/adapters/flow/executor.ts)、[image-driver.ts](./src/adapters/flow/image-driver.ts)、[video-driver.ts](./src/adapters/flow/video-driver.ts) 与 [command-contract.ts](./src/adapters/flow/command-contract.ts) 的隔离环境（共享 `GFLOW_CLI_HOME` 与专用 `browser-profile`，100% 剥离 `GEMINI_API_KEY` / `OPENAI_API_KEY` 等非 Flow 密钥与 `.env`）；在 [snapshot.ts](./src/server/snapshot.ts) 实现 `refreshFlowRuntimeBindings()` 并补齐 [command-selector.ts](./src/adapters/flow/command-selector.ts) 中的 `createNodeFlowImageEditorDriver` 与 [image-editor.ts](./src/adapters/flow/image-editor.ts) 全局工具箱产物目录对齐，使安装/登录/移除后**无需重启反重力**即可立即激活或解绑只读探测、生图、直连参考改图、文生/图生/首尾帧/多素材视频、视频延长编辑与按原编号补下载全链路。
  - **Flow 编辑器优先首屏与全模式素材选择器**：重构 [flow.ts](./src/panel/views/flow.ts) 与 [flow-video-multi-asset.ts](./src/panel/views/flow-video-multi-asset.ts)，将图片、视频、改图三模式的输入编辑器与主动作置于首屏（`320 / 375 / 420 / 860 × 600` 均零横向溢出、首屏 `<= 600px`，未连接即可先写提示词并选素材，一键安装并登录后自动回到原草稿且绝不自动提交生成），将逐模型限额长表、编辑矩阵表与 35 条未支持命令明细下移/折叠按需查看，并在 `flow_image_refs`、`flow_video_start`、`flow_video_end`、`flow_video_refs`、`flow_edit_refs` 全量挂载受控素材选择器。
  - **全仓验证与红线核对**：新增 [stage04-flow-e2e.test.ts](./tests/integration/stage04-flow-e2e.test.ts) 与 [stage04-flow-editor-first-panel.test.ts](./tests/ui/stage04-flow-editor-first-panel.test.ts)；全仓 `npm run typecheck`、`npm run build`、`npm run validate:plugin`（`errors=0, warnings=0, notes=0`）、`verify-package`（`dist/ai-hub-0.3.0.zip` SHA-256 `27af1311...`，`valid: true, sensitiveHits: 0`）与全量 `npm test`（**258 套 / 606 项测试全部通过，0 失败，0 跳过**）。未触碰 `%USERPROFILE%\.gemini\config` 与日常配置，未执行 `git push`，真实云端登录、上传、开机与消费均保持 `NOT_RUN`。

**下一步（阶段 05 与阶段 06 接手入口）。**
1. **阶段 05（`05 AI Studio`，Stories 40–54，接续 #52、#68–#77）**：
   - **优先复用既有基础设施**：直接复用阶段 02 已落地的 [scoped-task-ledger.ts](./src/worker/scoped-task-ledger.ts)（`hub_app_scoped_task` / `hub_scoped_task` 范围任务、单次 `receiptNonce`、过期转 `reconciling` 与 `DirectBudgetCoordinator` 共享预留）以及 [source-picker.ts](./src/panel/views/source-picker.ts) 已预置的 `aistudio_chat`、`aistudio_image`、`aistudio_audio` 受控素材插槽，避免重复造账本或选择器。
   - **核心实现与验收**：内置浏览器优先、会员网页为目标渠道（右栏建单 → 宿主协调内置浏览器 → Hub 工具校验回写 → 右栏读取，同时保留对话 Agent 直接发起；严禁普通外链打开系统浏览器或付费 API 回退）；分列反重力模型用量与 AI Studio 会员网页额度；在受控页面完整覆盖已选付费密钥、账号变化、超额、身份不明与 Drive/升级弹窗拦截（拒绝时零上传零提交，不替用户开启 Drive）；按证据逐项开放对话、多模态分析、生图改图、可试听配音、带时间点转写及其他子用途，未具备完整证据的子功能准确标注限制（如「保存草稿」）且不占据总览推荐位。
2. **阶段 06（`06 整体验收`，Stories 55–62，接续 #78–#80）**：
   - 覆盖升级回退、跨平台分步成片（只交接明确选中内容，末步失败保留前两步成果零重跑）、双入口一致性、18 项能力真实可用范围核对，以及获准环境下的桌面走查与首次试用标准（10s/30s/90s 与 5 人中至少 4 人独立完成）。

**0.3 工单已归档。** GitHub 回读确认 #48 及 30 张子工单均以 `not_planned` 关闭。原 23 张受阻（含总单）、8 张待实测已移除活动标签，票首注明原状态和接续阶段，原文、验收记录及原生依赖保留。#50、#52、#81 仍为 `completed`。GitHub 将 #48 显示为 32/32（100%），其中只有两张子工单按原范围完成。#52 仅完成可行性评估。仓库仅余 #82 开放，标签 `ready-for-agent`，无评论和原生阻塞依赖。

**Gemini 接手资料。** 本次在 `8b4386d` 基础上整理 [项目约定](./AGENTS.md)、本交接、[讨论稿](./AI-Hub-0.4-右栏与首次使用讨论稿.md)、[离线交互示例](./方案附件/AI-Hub-0.4-右栏讨论稿.html)、[会员接入调研](./docs/AI_STUDIO_0.4_RESEARCH.md)与[第三方说明](./THIRD_PARTY_NOTICES.md)。拉取 main 后用浏览器直接打开 HTML，试用四页操作顺序。示例使用模拟数据，刷新即清空。临时验证插件与回执不入库。未修改产品代码，本轮构建、回归、安装及新增平台实测均为 `NOT_RUN`。

交接资料检查通过。六个文件未命中常见凭据或个人路径模式，31 处相对链接目标存在，原型内联脚本语法通过。本次未重新走查交互。

### 2026-12-31 独立验证（截至 18:33）

**独立右栏验证已完成**。用户指定 Helium，授权少量宿主与会员用量，禁止付费 API。用户亲自信任项目。临时插件严格校验和离线回归通过（通用图标提示）。[两项实测](./docs/AI_STUDIO_0.4_RESEARCH.md)通过。纯消息回传 3.445 秒，一次真实 AI Studio 网页短文本经当前对话、内置浏览器、MCP 回写至右栏 87.989 秒。网页结果、对话、文件和面板逐字一致，未选 API Key，精确扣量未核实。回传后用户取消 Drive 保存提示以便核对。临时插件已移除，测试进程确认退出。保留本机 `tmp/hub04-check` 下源码、归档与 receipts，禁止重投。未改日常 AI Hub。独立后台对话和生产适配未验证。

### 2026-12-31 较早的 0.4 调研阶段（截至 18:17，后续验证见上）

- 0.4 已确定 Flow 首次使用一键安装、反重力原生风格与专业工具布局。AI Studio 优先评估内置浏览器使用本人会员网页额度，外部扩展备选。用户接受少量 Flash 用量，本次指定 Helium。独立对话「Browser Test And Status Check」一次请求成功调用内置浏览器，随机码与测试服务记录一致，Playground 只读检查通过。已关闭临时服务，保留测试对话及内置页面。0.3 右栏链接实际打开 Edge，已关闭该新增标签页。详见[实测证据](./docs/AI_STUDIO_0.4_RESEARCH.md)。精确用量未核实，右栏自动派发和接收、会员生成及扣量 NOT_RUN。
- 实机通过 Computer Use 查看总览、Colab、Flow 图片、AI Studio 列表、实验与语音页，已回到总览。复现重复开机表单、Flow 首屏安装不可用及命令明细挤占编辑器、AI Studio 九项受阻。未走查全部子页。
- Chrome + playwright-core 本地打开示例，在 320、375、420、980 × 700 验证模拟连接、图片与视频切换、提示词保留、试开后规格保留、开关机与暂存配音稿，主操作均在视口内。仅为离线示例。本轮项目构建、全量测试、安装与云端执行均为 NOT_RUN。

| 位置 | 本次核对结果 |
| --- | --- |
| GitHub `main` | 已核对远端包含重构代码 `4f94d0f` 和[验收文档 `751f17e`](https://github.com/Huanzhi0526/AntigravityAIHub/commit/751f17e4ee4489b49480e1fd6994c18b4a762a9d)。#81 已按 `completed` 关闭，未发布 Release。 |
| 本地安装包 | `dist/ai-hub-0.3.0.zip` 已构建并校验，SHA-256 以 `c27390e0` 开头。由用户自行安装，构建产物不入库。 |
| 日常安装 | 17:48 只读核对安装目录，ZIP 内 7 个文件的 SHA-256 均与已安装文件一致（新包 `c27390e0…`）。13:04 的旧包记录已过时。 |

## 0.3 与 #81 验收边界（历史记录）

- Codex 本次重建并校验安装包，复跑上轮 Flow 余额、视频编辑对账和 Colab 验证归属三组问题，8/8 场景、10/10 集成测试通过。Gemini 另记录了六轮子代理审阅及全仓 597/597 通过。命令、完整哈希与证据见 [#81 验收报告](./docs/REFACTOR_ACCEPTANCE_ISSUE_81.md)。
- 0.3 正式包的真实登录、上传、开机、生成、扣量、释放、完整桌面走查、试听和 5 人试用当时为 `NOT_RUN`。AI Studio 会员执行当时为 `BLOCKED`（#52、#68）。#55、#61 的真实下载与交互登录，以及 #80 总验收的历史证据见 [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 与[默认接入复核](./docs/RELEASE_ACCEPTANCE_0.3.md)。后续验收转到 #82。

## 新会话接手

1. 读 [AGENTS.md](./AGENTS.md)，运行 `git status -sb`、`git log -n 5 --oneline`，核对 GitHub 与工作区。不要合回 `archive/local-03-before-sync`。
2. 重读 [#82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 全文、[阶段 01 验收报告](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md) 与 [会员接入调研](./docs/AI_STUDIO_0.4_RESEARCH.md)，从 **阶段 05（AI Studio）** 继续推进至 **阶段 06（整体验收）**，严格复用 #81、阶段 02（`ScopedTaskLedger` 范围任务账本、`Source Picker` 预置插槽）及阶段 03–04 已落地的模块。
3. 按 #82 的顺序实施（已完成 01 → 02 → 03 Colab → 04 Flow；待实施 **05 AI Studio → 06 整体验收**），每个平台完成后从实际打包的右栏和 Agent 验收。重点核对安装后免重启、独立后台派发、结果归属和中断恢复。此前验证授权已用完，不沿用到生产开发或新实测。变更日常配置、登录、上传、开机、消费和发布须另行授权。

[安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
