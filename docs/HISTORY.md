# 版本记录与历史资料

只用于追溯。当前状态看 [项目交接](../HANDOFF.md)，日常开发约定看 [AGENTS](../AGENTS.md)。

## 0.4.0（Issue #82 · 01–06 阶段收口） · 2026-12-31 至 2027-01-02

阶段验收、桌面分步联测与 18 项能力真实可用边界见 [阶段 05–06 验收报告](./STAGE_05_06_ACCEPTANCE.md)、[阶段 01 原型与基线](./STAGE_01_PROTOTYPE_AND_BASELINE.md) 与 [会员接入调研](./AI_STUDIO_0.4_RESEARCH.md)。

- 按顺序完成 [Issue #82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 六个阶段开发、全仓回归与零消费桌面联测，插件与包版本正式升为 `0.4.0`，SQLite 主库保持 **Schema v5**：
  - `32362a4`（01）：复现 0.3 五项基线缺陷，交付四页高保真交互原型与矩阵测试。
  - `1eb99f7`（02）：落地持久化范围任务账本（`ScopedTaskLedger`）、作用域纪元防串写、`125%/150%` 缩放修复与通用受控素材选择器（`Source Picker`）。
  - `37164ab`（03）：正式包接通 Colab `0.8.1` 受管安装器、免重启实时发现、首屏合并开机工作区与 V100 禁选/首次验证顶部取消保护。
  - `189f64d`（04）及联测契约修复：正式包接通 Flow `uv` + Python 3.13 + `gflow-cli==0.124.0` 一键隔离安装、专用浏览器交互登录与免重启热绑定；面板对齐 `0.124.0` 四图片模型、四视频模型、`360p/720p` 直出分辨率、视频上下控件双向同步、Lite `5s/8s` 与参考图限制及不兼容参数禁用重选拦截。
  - 阶段 05–06：落地 AI Studio 九类本机草稿工作台与内置浏览器只读状态检查；补齐 v5 范围任务升级/卸载盘点与项目暂停拦截、跨平台分步成片（R31）双入口项目/账号归属过滤、撤权即停、总览多任务卡片与可复制脱敏清单。
- 验证与范围调整：全仓自动化回归 **258 套 / 610 项全绿（0 失败）**，严格校验 `0 error / 0 warning / 0 notes`，隔离桌面 7 步零消费联测全部通过。正式安装包 `dist/ai-hub-0.4.0.zip` SHA-256 为 `2d99236bc36bbe83d7d8a319e6e17141bd10309917861ed01b37ac424fe983bb`。经用户确认，AI Studio 内置浏览器会员网页真实可用生成及三平台在线消费/5 人试用拆入 [0.5 规格 #83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83) 继续迭代。

## 0.3.x 架构重构（Issue #81 · 01–06 阶段） · 2026-12-30 至 31 日

历次审阅记录见 [首轮](./ISSUE_81_INDEPENDENT_REVIEW.md)、[第二轮](./ISSUE_81_INDEPENDENT_REVIEW_2.md)、[第三轮](./ISSUE_81_INDEPENDENT_REVIEW_3.md) 和 [最终验收](./REFACTOR_ACCEPTANCE_ISSUE_81.md)。

- 按顺序完成 [Issue #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81) 全部六阶段重构（`4f55bd2..4f94d0f`），通过 Gemini 六轮子代理审阅和 Codex 最终离线抽验，SQLite 保持 **Schema v5**：
  - `0656b39`（01）：统一 `project-scope.ts` 请求项目解析与按 ID 归属核验。
  - `3870067`（02）：统一 `start-eligibility.ts` Colab 开机资格、7 表未释放核查与 `ACCOUNT_MISMATCH` 映射。
  - `5504b4b`（03）：统一 `command-selector.ts` 默认 `gflow_0_124_0` 命令选择与打包入口默认接线，修复 `image-driver.ts` 首次在途锁自拦截缺陷。
  - `b3d0c21`（04）：统一 `readiness.ts` 就绪评估与 `capability_unavailable` 如实提示，封堵 Flow 安装/拒换号两处 Agent 绕过。
  - `2d81644`（05）：新增浏览器安全 `flow-video-draft.ts`、`flow_video_draft_previews` 与 `previewId` 校验，消除迟到预览覆盖与跨项目污染。
  - `5100a03`（06）：拆分统一 `audio-service.ts`、共享 `AISTUDIO_AUDIO_SHARED_FIELDS` 与 `writeAudioArtifactNoOverwrite`（`-v2`/`fail`），收窄 Agent 自断言授权并统一回填纪要元数据。
  - `ecf9258` / `fd420b6`：修复旧假 CLI 探针计数、V26 显式 `legacy_0_2` 声明及受控 Colab 测试证据种子。
  - `04c135b` / `e57354a`（首轮独立验收修复）：隔离错误概览中的 Flow/Colab/全局草稿数据（01）；在版本探测超时或输出不可解析时失败关闭并接入 `hub_plan` 已观测版本（02）；补齐 Flow 视频 6 项共享执行前门禁、阻塞通用 `flow:generate_video` 旧报价与 Windows `.mjs` `spawn EFTYPE`（03/05）；收口 Flow/Colab 离线能力缺失时的安装/重试/登录按钮（04）；按 `(project, account, draftId)` 隔离多素材视频表单并显式传 `projectId`、在作用域切换时禁用聚焦输入框保护（05）；修复 R12 窄栏测试初始快照注入竞态。
  - `013a188`（第二轮独立验收修复）：新增 `DirectBudgetCoordinator` 统一接入 R16/R17/R18 共享预算账本；在文生/多素材/编辑视频全路径优先拦截显式 `costConfirmed=false` / `executionApproved=false`；历史 `cli_version=NULL` 或探测超时统一失败关闭；面板可编辑视频草稿与预算上限按 `(projectId, accountAlias, draftId)` 完整隔离。
  - `24c709e`（第三轮独立验收修复）：在 `computeUnitBudgetAvailability` 与 `DirectBudgetCoordinator` 预留事务中按 `(accountAlias, platform, unitKey)` 扣减平台余额尚未反映的在途预留与采样后结算（不重复扣除已反映历史结算），将核实余额传入 R18 全部付费 `video_extend` / `video_edit` 步骤；持久化 `flow_r18_edit_steps.budget_reservation_id` 并同事务打通 `confirm_unsubmitted` / `attach_verified_download` 对 `pending_reconcile` 预留的幂等释放与结算；在 `colab new` 前持久化验证环境、账号与模式，确保回收自建实例不受环境变更阻碍且仅在当前环境与开机记录完全一致时写入解锁证据。
  - `4f94d0f`（Gemini Neon 六轮子代理审阅后的修复）（终审 **PASS**）：补齐 R18 正式入口输出参数注入与 `outcome_unknown` 预留挂起；统一 Colab 日常/短/长任务策略与预算预留、服务端 `runtimeRef` 账本归属核验、`challengeToken` 脱敏及面板专属审批/移交；支持会话中 Flow CLI 契约漂移实时失效重验；全入口前置 `resolveScope` 并在 `PROJECT_NOT_FOUND` 时返回零泄露空快照；Flow 换号与卸载按账号指纹隔离并清理草稿；新增面板专属 `hub_app_artifacts`（注册 MCP 工具由 51 增至 52），严格分离输入读取信任根与输出保存目录（排除 `default_save_dir` 与仅关联未批准工作区、`planId`-only 绑定零外溢、撤权即时失效，覆盖 Colab 传输/浏览、Flow 多素材/改图、R31 及 AI Studio 含 `hub_handoff` 全部 9 个 `attachmentPaths` 在内的本地读写入口，拦截 NTFS 目录联接与敏感文件），新增 `tests/integration/issue81-neon-audit-regressions.test.ts`。
- Gemini 验证记录：`Gemini Neon (XHigh)` 第六轮终验 **PASS**，前序三轮共 **24/24 份独立复现探针通过**，全量 `npm test` **597/597 通过**（251 套件，0 失败 / 0 取消 / 0 跳过），严格插件校验与敏感扫描 0 命中，双 `core.autocrlf` 克隆复制 `node_modules` 构建 ZIP SHA-256 一致（`c27390e020795f7f...`），本机 Colab 0.8.1 只读核对与隔离生命周期升级回退演练通过。详见 [重构验收报告 #81](./REFACTOR_ACCEPTANCE_ISSUE_81.md)。真实线上消费、完整桌面走查、人工试听与 5 人试用仍为 `NOT_RUN`，AI Studio R04/R20 保持 `BLOCKED`。
- 2026-12-31，Codex 在 `4f94d0f` 重建并核验插件，第三轮三组反例 8/8 场景及两套集成回归 10/10 通过。日常安装仍匹配旧包。范围与复跑命令见 [#81 验收报告](./REFACTOR_ACCEPTANCE_ISSUE_81.md)。

## 0.3.0 · 2026-12-30

- [规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 的 32 张子工单均有实现与报告。0.3.0 代码基线为 `fa5a47e`。用户已安装试用，正式发布仍受阻。
- 主库保持 SQLite **Schema v5**（无损承接 0.1.0 v4 与 0.2.0 v5 账本，0.3 扩展表幂等自举），统一注册 **51 个无重复 MCP 工具**，零新增第三方运行时 npm 依赖。
- 本机 Colab 0.8.1 只读对照、隔离 Flow 0.124.0 帮助采样、包校验均通过。默认安装器、Flow 登录与部分执行路径仍未接通。AI Studio 会员执行保持 `BLOCKED`。
- 57 条故事、7 组验收与 18 项能力的证据见 [0.3 验收报告](./RELEASE_ACCEPTANCE_0.3.md) 与 [R01–R32 逐票报告](./tickets/)。真实线上消费、完整桌面走查、主观语音试听与 5 位陌生用户试用仍为 `NOT_RUN`。
- 同步前改正了两份历史报告中的本机路径，保留原有 129 次提交的合并关系。本文和逐票报告中的短提交号已更新到同步后的历史。原本机基线 `0c1530f`、`4d3a8d1` 分别对应 `48f7cb2`、`fa5a47e`。

## 0.3 前期核对 · 2026-12-29

- 在 Windows 桌面已打开的 AI Hub 0.2.0 中查看总览、Colab、Flow、设置与 AI Studio。Flow 指南只到诊断，Colab 已连接仍缺开机核验入口，AI Studio 的本地草稿按钮混入发送语义。只做导航，已回到 Colab。未完成整套桌面验收。
- 22:28–23:09 的初稿、网页代操作和替换本机 CLI 的建议已由[第三轮方案](../AI-Hub-0.3-首次使用与连接方案.md)取代。用户确定按需一键安装、已有工具优先复用。正常使用须在右栏完成，Agent 可按授权独立操作，不能让用户在网页搬运结果。
- Colab 官方 0.8.1 主包内容比对和只读调用通过。Windows x64 依赖解析预演成功。Flow 和 AI Studio 只核对官方文档、上游实现与本地代码。具体证据、版本、链接及限制见方案第三至五节。
- [交互演示](../方案附件/AI-Hub-0.3-首次使用体验稿.html)核对过 18 项能力与 36 个主入口，Chrome 离线检查宽度 320、375（暗色）、420、1100 px，含中断重试、授权耗尽、暂停和释放。所有结果均为示例。

## 0.2.0 · 2026-12-29

[规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) 和 27 张子工单 #21–47（V01–V27）均已按完成关闭，已移除待接手标签。代码基线为 `48f7cb2`，Schema v5。历史记录有 330 项自动化测试、严格校验与确定性打包通过。以[验收总表](./RELEASE_ACCEPTANCE_0.2.md)和[逐票报告](./tickets/)区分受控测试与线上实测。旧代码使用的模拟报价、文件清单和网页桥不能证明真实兼容性。

## 0.1.0 · 2026-12-28 至 29 日

[规格 #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1) 与 #2–19 对应 T01–T18，历史基线 `f877e3d`。保留[逐票报告](./tickets/)及 [v4 到 v5 升级回退说明](./INSTALL_UPGRADE_ROLLBACK.md)。

## 找回历史文档

- [规划资料快照 438eb58](https://github.com/Huanzhi0526/AntigravityAIHub/tree/438eb5812cacee01dd0df7372a284f70eb071506) 包含 0.1、0.2 旧方案、Gemini 提示词、多 Agent 派工指南、三份旧原型和预览图。旧派工顺序不再有效。
- 本地执行 `git show 48f7cb2:HANDOFF.md` 可查看瘦身前已提交的完整开发流水。查看旧设计可用 `git show 438eb58:AI-Hub-0.2-迭代方案.md`。无需切换工作树或覆盖当前文件。
