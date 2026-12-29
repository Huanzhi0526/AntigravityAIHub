# Antigravity AI Hub 项目交接

## 2026-12-29 · 0.2.0 全量收官（Wave 6 · V27/#47 完成，27/27 工单闭环）

已完成 **Antigravity AI Hub 0.2.0** 全部 **27 / 27 张工单（`V01–V27` / Issues `#21–#47`，承接 0.1 全部 `T01–T18`）** 的本地研发、主干合并、版本升级、确定性打包、宿主严格校验与全量自动化测试闭环：

- **V27（#47）发布集成、55 故事/11 场景证据映射与发布门禁**（[`docs/RELEASE_ACCEPTANCE_0.2.md`](./docs/RELEASE_ACCEPTANCE_0.2.md) · [`docs/tickets/V27-issue-47.md`](./docs/tickets/V27-issue-47.md)）：
  - 统一升级版本号至 **`0.2.0`**（`package.json`、`package-lock.json`、`plugin/plugin.json`、`HUB_VERSION`、`LIFECYCLE_PLUGIN_VERSION`、`scripts/build.mjs`、`scripts/validate-plugin.mjs`），核心 SQLite Schema 稳定锁定 **v5**（`005_global_toolbox_and_drafts`），零新增第三方运行时 npm 依赖。
  - 修复全量回归发现的 2 处 AI Studio 视图返回按钮/渠道声明一致性问题（`src/panel/views/aistudio-image.ts`、`src/panel/views/aistudio-audio.ts`）以及 Windows 高并发下 UI 测试清理重试与等待时限问题。
  - 新增 `tests/plugin/v27-release-acceptance.test.ts` 程序化门禁，核验 `0.2.0` 元数据、全部 27 份工单脱敏报告、55 条用户故事与 11 组场景完整映射、18 项三平台能力默认离线诚实降级与真实 `dist/ai-hub-0.2.0.zip` 的隔离安装/`v4→v5` 升级/迁移失败封锁回退/卸载守卫闭环。
  - 同步更新 `README.md`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md`、`docs/INSTALL_UPGRADE_ROLLBACK.md`、`THIRD_PARTY_NOTICES.md` 与 `AGENTS.md` 至 `0.2.0`。
- **最终门禁实测结果（全部通过，退出码 0）**：
  - `npm run typecheck`：PASS（0 错误）。
  - 双次确定性构建 `npm run build`：`DETERMINISTIC_ZIP_MATCH=True`，产物 `dist/ai-hub-0.2.0.zip`（`1018.4 KiB`，7 文件，SHA-256 `e0c2d86302fa3806bd37f902975fb87c05519031a8686f1b35c6562d167548d9`）、`build/plugin/bin/panel.html`（`745.8 KiB`）、`build/plugin/bin/ai-hub-server.mjs`（`4164.9 KiB`）与 `dist/ai-hub-0.2.0.manifest.json`。
  - `npm run validate:plugin`：`build/plugin/` 与 `dist/ai-hub-0.2.0.zip` 均通过 `agy plugin validate --strict --json`（`errors=0, warnings=0, notes=0`），manifest 逐文件 SHA-256 一致。
  - `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.2.0.zip`：`valid: true`、`sensitiveHits: 0`、`errors: []`。
  - 全量 `npm test`（136 个测试文件）：**330 / 330 通过（150 / 150 套件，0 失败，0 跳过，耗时 ~4 分钟）**。
  - 本机只读对照：`google-colab-cli 0.8.1` 脱敏只读查询一致性通过（V09 / T02，零写入）。
- **严格红线与诚实 `NOT_RUN` 边界**：
  - 全程未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`，未执行 `git push` 或修改 GitHub Issue，未发起真实云端登录/上传/开机/扣费，零敏感信息泄露。
  - **以下 4 项严格保持 `NOT_RUN`（待用户另行操作与独立测试预算授权，不代替发布或消费授权）**：
    1. 真实 Antigravity 桌面 App 宿主交互验收（冷启动、连续唤起、关闭重开、账号与工作区切换、输入中刷新、`320–1000 px`、明暗双主题与 `125%/150%` 缩放）；
    2. 5 位陌生用户可用性试用（10s/30s/90s 指标及 5/5 辨认模拟与扣用风险）；
    3. AI Studio V21 主观语音自然度与角色区分度人工试听；
    4. 真实外部三平台（Colab 真实云端算力 / Flow 真实 `gflow-cli v0.124.0` / AI Studio 真实在线 9 类工具与跨平台自主最小闭环）在线消费实测。

## 2026-12-29 · Wave 4B + Wave 5 全量合入主干（V20/#40 + V21/#41 + V22/#42 + V23/#43 + V24/#44 + V26/#46）

已完成 0.2 **Wave 4B**（AI Studio 全用途工具箱补齐）与 **Wave 5**（跨平台接续、故障恢复与四层诚实裁决）全部 6 张工单的本地实现、独立验收与主干合入（核心 Schema 保持 **v5**，零核心迁移冲突，全部扩展表幂等自举，累计完成 **26 / 27** 张工单）：

- **V20（#40）AI Studio Nano Banana 生图与连续改图**（[`docs/tickets/V20-issue-40.md`](./docs/tickets/V20-issue-40.md)）：新增 `src/adapters/aistudio/nano-banana-studio.ts`（`aistudio_image_versions`）与 `src/panel/views/aistudio-image.ts`，支持 `Nano Banana` / `Nano Banana Pro` 能力核验、严格锁定 `ai_studio_web`（零 Flow / 付费 API 回退）、原图不覆盖连续两次改图（`v0 -> v1 -> v2`）谱系与真实字节检验，绝不将草稿标为已生成。
- **V21（#41）AI Studio 单人与多人语音合成**（[`docs/tickets/V21-issue-41.md`](./docs/tickets/V21-issue-41.md)）：新增 `src/adapters/aistudio/speech-studio.ts`（`aistudio_speech_runs`）与 `src/panel/views/aistudio-speech.ts`，支持搜索「配音」直达、手动与 Agent 一致的角色音色分配预览（`planHash`）、单人/多人音频容器可播放核验（WAV/MP3/OGG）、失败保留脚本与设置、按原任务归属导入（`HANDOFF_MISMATCH`）及单独标注 `voiceQualityAudit: NOT_RUN`。
- **V22（#42）录音转写与按时间点核对摘要**（[`docs/tickets/V22-issue-42.md`](./docs/tickets/V22-issue-42.md)）：新增 `src/adapters/aistudio/audio-transcriber.ts`（`aistudio_audio_transcripts`）与 `src/panel/views/aistudio-audio.ts`，强制音频路径/授权目录/魔数/真实时长与大小预检（零未授权上传）、严格时间点边界校验（缺失/越界一律标为「未知」，永不编造）、片段复核定位与重复回执幂等去重。
- **V23（#43）按模型使用推理、评分与开发工具**（[`docs/tickets/V23-issue-43.md`](./docs/tickets/V23-issue-43.md)）：新增 `src/adapters/aistudio/reasoning-tools.ts`（`aistudio_reasoning_runs`）与 `src/panel/views/aistudio-reasoning.ts`，明确区分普通推理与专门决策模型（标注 `Gemini Decision` 仅作示例不设发布门槛）、切换模型自动移除不兼容参数/工具、结构化输出校验导出与引用追踪、严禁工具调用扩权（`UNAUTHORIZED_TOOL_CALL` / `STRUCTURED_OUTPUT_INVALID` / 计费未知转接网页）。
- **V24（#44）音乐（Lyria）、视频、实时与实验能力矩阵**（[`docs/tickets/V24-issue-44.md`](./docs/tickets/V24-issue-44.md)）：新增 `src/adapters/aistudio/media-experiments.ts`（`aistudio_experiment_records`）与 `src/panel/views/aistudio-experiments.ts`，覆盖 5 项入口逐项条件/设备权限/计费边界（网页会员 vs 开发者 API vs Flow）/手动与 Agent 可用性矩阵，默认硬锁麦克风/摄像头/付费/部署/发布，且绝不把链接当直连验收。
- **V26（#46）跨平台接续选图、分析、试跑与回收**（[`docs/tickets/V26-issue-46.md`](./docs/tickets/V26-issue-46.md)）：新增 `src/workflow/cross-platform-orchestrator.ts`（`cross_platform_runs`）并增强 `autonomy-verdict.ts` / `delivery-manifest.ts` / `pipeline.ts` / `tasks.ts`，贯通 Flow 4 选 2 → V08 选择性交接 → V19 Gemini 分析 → V11/V12 复用手动 Colab 运行时（`colabNewRuntimeCallsDelta === 0`）、自主 4 图门禁、四类故障（网页接手/#3 失联零重生成补下载/手动暂停/冷重启）恢复原任务，以及防伪四层验证分级（`controlled_verification` / `web_handoff_verification` vs `real_single_platform` / `real_three_platform_autonomous = NOT_RUN`）。
- **诚实边界**：桌面真机冷启动/重开/主题与缩放交互、5 位陌生用户试用、主观语音质量人工试听及真实云端三平台小额消费实测均严格保持 **`NOT_RUN`**。

## 2026-12-29 · Wave 4A 全量合入主干（V11/#31 + V12/#32 + V14/#34 + V16/#36 + V17/#37 + V19/#39）

已完成 0.2 **Wave 4A** 全部 6 张平台深度能力工单的本地实现、独立验收与主干合入（Schema 保持 **v5**，零核心迁移冲突，全部扩展表幂等自举）：

- **V11（#31）浏览指定运行时并核验文件传输**（[`docs/tickets/V11-issue-31.md`](./docs/tickets/V11-issue-31.md)）：新增 `src/adapters/colab/file-browser.ts`（`colab_file_transfers`），强校验 `whoami` / `hub_owned` / `sessions` / 路径穿越与授权目录，原子 `.part` + SHA-256 校验下载且 `execCount === 0`，显式固定 `driveArchiveAuthorized: false`，扩展 `hub_artifacts` 与 Colab 文件浏览区。
- **V12（#32）让 Agent 复用手动实例运行脚本与 Notebook**（[`docs/tickets/V12-issue-32.md`](./docs/tickets/V12-issue-32.md)）：新增 `src/adapters/colab/runtime-reuse.ts`（`colab_runtime_handoffs`），通过 `reuseRuntimeId` 严格复用运行中 Hub 自建实例（`newCalls === 0`，支持 `keep_for_user`/`release_after_run` 且不突破原回收期限，任务结果与 `RELEASE_PENDING` 独立记录），扩展 `interrupt_job` / `restart_kernel` 诚实能力探测与 Colab 复用交接区。
- **V14（#34）基于原图编辑、放大和提取素材**（[`docs/tickets/V14-issue-34.md`](./docs/tickets/V14-issue-34.md)）：新增 `src/adapters/flow/image-editor.ts`（`flow_image_versions`），支持 5 类编辑操作诚实路由（`direct` / `web_handoff` / `blocked`）、`--provider flow` 锁定、原图 SHA-256 不可覆盖谱系链及带 SVG XSS 安全防护的网页结果导入，并在 Flow 编辑模式集成原图与衍生版本对照区。
- **V16（#36）编辑 Flow 视频并组织场景交付**（[`docs/tickets/V16-issue-36.md`](./docs/tickets/V16-issue-36.md)）：新增 `src/adapters/flow/video-scene-editor.ts`（`flow_video_versions` / `flow_video_scenes` / `flow_scene_clips`），明确区分本机处理（0 积分抽帧/编排/导出）、网页编辑器接手与云端重生成核价边界，原片不覆盖、预览与导出清单按 `parityHash` 100% 一致，缺失/损坏精准定位远端补下载且 `regenerateCalls === 0`。
- **V17（#37）核对 Flow 失联项并只补下载缺失成果**（[`docs/tickets/V17-issue-37.md`](./docs/tickets/V17-issue-37.md)）：新增 `src/adapters/flow/reconcile-recovery.ts`，实现三分支远端证据判定（保预留禁盲重投 / 零重生成补下载 / 仅重试已证实未提交项）、续派门禁、`commandId` 跨重启幂等重放与统一 `FlowRecoverySummary`（任务中心与 Agent 对称一致）。
- **V19（#39）Gemini 多轮会话与授权附件分析**（[`docs/tickets/V19-issue-39.md`](./docs/tickets/V19-issue-39.md)）：新增 `src/adapters/aistudio/gemini-chat.ts`（`aistudio_chat_sessions` / `aistudio_chat_turns`），支持附件白名单与敏感拦截、发送前零上传预检、三渠道诚实分离（零付费 API 回退）、模型/账号变更保护与干净分支（`forkSession`）、原子保存与 V08 单条回答受限共享。
- **诚实边界**：桌面真机交互、5 位陌生用户试用与真实三平台在线消费实测保持 **`NOT_RUN`**。

## 2026-12-29 16:00 +08:00 · Wave 3 全量合入主干（V08/#28 + V10/#30 + V13/#33 + V15/#35 + V18/#38）

已完成 0.2 **Wave 3** 全部 5 张核心平台工作流工单的本地实现、独立验收与主干合入（Schema 保持 v5，零核心迁移冲突，全部扩展表幂等自举）：

- **V10（#30）独立启动 Colab 运行时并核实释放**（报告见 [`docs/tickets/V10-issue-30.md`](./docs/tickets/V10-issue-30.md)）：新增 `src/adapters/colab/standalone-runtime.ts`，支持无脚本 `colab:provision_runtime` 与可选 `highMem`、硬件目录与 Windows 未核验硬拦截、`new` 超时先查 `sessions` 防重、`verify_release` / `early_stop_runtime` 强校验 `hub_owned` 归属、倒计时与重启对账。
- **V15（#35）按规格核价并生成 Flow 视频**（报告见 [`docs/tickets/V15-issue-35.md`](./docs/tickets/V15-issue-35.md)）：支持四输入模式（文字/图生视频/首尾帧/角色素材参考）与兼容矩阵、`specKey` 绑定防复用图片或其他规格报价、提交前变价/换号/过期复核、MP4/WebM 容器检验与 Flow 视频模式原生 UI。
- **V18（#38）核实 AI Studio 会话与计费，支持网页接手**（报告见 [`docs/tickets/V18-issue-38.md`](./docs/tickets/V18-issue-38.md)）：四态表面/计费核验（含 `specialized_tool` 净化入口）、Fail-Closed 零付费 API 回退、按用途保存/重开草稿与附件预检、四层导入防注入校验、幂等单次接续与重启 `submitting -> reconciling` 对账优先。
- **V13（#33）在 Flow 预估并逐张生成图片**（报告见 [`docs/tickets/V13-issue-33.md`](./docs/tickets/V13-issue-33.md)）：模型别名统一（`Nano Banana` / `Nano Banana Pro` / `imagen-4`）、积分池与张数双约束防换池/跨平台、Flow 图片模式零消费预估与逐张原图画廊及部分失败保留。
- **V08（#28）仅把选定文件或消息交给 Agent**（报告见 [`docs/tickets/V08-issue-28.md`](./docs/tickets/V08-issue-28.md)）：新增 `src/handoff/agent-share.ts`，支持 4 选 2 产物与单条消息严格子集交接、`grantsNewSpendAuth = 0`、接收端归属/工作区/过期/收回/SHA-256 校验、幂等接收、`ui/message` 直发或受限 `shareRef` 复制回落与用户收回。

未修改用户日常主配置目录、未推送远端、未触发真实外部云端消费。真实桌面主环境交互、5 用户试用与真实三平台在线消费保持 `NOT_RUN`。

## 2026-12-29 15:41 +08:00 · Wave 2 全量合入主干（V04/#24 + V05/#25 + V06/#26 + V07/#27 + V09/#29 + V25/#45）

已完成 0.2 **Wave 2** 全部 6 张工单的本地实现、独立验收与主干合入（Schema 保持 v5，零核心迁移冲突，全部新扩展表均幂等自举）：

- **V05（#25）全局保存、单次复制与按任务关联工作区**（报告见 [`docs/tickets/V05-issue-25.md`](./docs/tickets/V05-issue-25.md)）：新增 `src/workspace/`（`artifact_copy_records` / `task_workspace_bindings`），支持无工作区配置默认保存目录、原子 `.part`+SHA-256 单次复制/另存副本（保留原件、不改默认位置、冲突重命名/安全报错）、单任务可信工作区绑定（拦截越界/软链接逃逸/敏感文件/未授权外发与撤权阻断）。
- **V06（#26）统一两端预算、零消费预估和本人授权**（报告见 [`docs/tickets/V06-issue-26.md`](./docs/tickets/V06-issue-26.md)）：全局工具箱直接配置预算与零消费预估、工作区仅收紧不清空共享账号上限、`effectiveBottleneck`/`shortfallHintDisplay`、跨日未决预留、面板专用 `hub_app_submit_manual` 与 `manualSingleRun` 单次不扩权边界。
- **V25（#45）集中设置与维护及 0.1→0.2 升级回退**（报告见 [`docs/tickets/V25-issue-45.md`](./docs/tickets/V25-issue-45.md)）：集中诊断与维护区、日常四页零工程验收矩阵、`global_drafts` 脱敏黑名单、v4→v5 备份先于迁移、双同名旧项目无合并保留及回退/卸载守卫。
- **V07（#27）全局任务中心与双端任务控制**（报告见 [`docs/tickets/V07-issue-27.md`](./docs/tickets/V07-issue-27.md)）：`job_origin_meta` 记录手动/Agent 来源与范围、`hub_jobs` 4 维筛选与空态/零匹配/错误态区分、双端控制同步与诚实在途扣费/保留产物提示。
- **V04（#24）按用途搜索三平台功能并进入可用操作**（报告见 [`docs/tickets/V04-issue-24.md`](./docs/tickets/V04-issue-24.md)）：新增 `src/capabilities/` 覆盖三平台 18 项能力与扩展复核、同名模型分列不自动切换、单平台独立降级、总览与 AI Studio 统一搜索与诚实动作门禁（零虚假运行按钮）。
- **V09（#29）Colab 算力用量与活动实例只读核对**（报告见 [`docs/tickets/V09-issue-29.md`](./docs/tickets/V09-issue-29.md)）：显式 5 态数据状态、最多 48 点真实历史采样（不足 2 点绝不画假曲线）、三态实例归属与官网核对入口、本机只读脱敏一致性核验通过。

未修改用户日常主配置目录、未推送远端、未触发真实外部云端消费。真实桌面主环境交互、5 用户试用与真实三平台在线消费保持 `NOT_RUN`。

## 2026-12-29 15:22 +08:00 · Wave 1 全量合入主干（V01/#21 + V02/#22 + V03/#23）

已完成 0.2 **Wave 1** 全部 3 张基础工单合入本地 `main` 与联合集成回归：

- **V03（#23）原生四页侧栏与稳定宿主交互**（报告见 [`docs/tickets/V03-issue-23.md`](./docs/tickets/V03-issue-23.md)）：扩展 `HubTabId` 为 `overview | colab | flow | aistudio | tasks | settings`（向后兼容归一化 `"budget" -> "settings"`）；`hub_open` 支持 `targetJobId`/`targetToolId` 与重开恢复；新增 `HubSnapshot.panelBridge` 区分握手能力与实时在线连接，消除已连接侧栏 `text_only` 误报（纯文本客户端摘要保持完整）；将 `src/panel/` 拆分为 `icons.ts`/`types.ts`/`utils.ts`/`dom-patch.ts`/`views/*.ts` 模块，落地原生四页导航、顶栏任务中心/设置图标按钮、安全区与浅深双主题、总览单条最高优先级告警、单平台故障隔离、后台轮询 IME/焦点/选区/`scrollTop` 保护、乱序响应过滤与完整键盘导航（含 `Escape` 返回）。
- **V02（#22）执行渠道真值与防模拟误提交**（报告见 [`docs/tickets/V02-issue-22.md`](./docs/tickets/V02-issue-22.md)）：新增 `src/worker/execution-channel.ts`（5 类渠道 `simulated`/`readonly`/`draft_only`/`web_handoff`/`real_exec`、计划级 `executionTruth`、严格提交前渠道/身份/计费复核）；新增错误码 `CHANNEL_CHANGED` 与 `CHANNEL_UNAVAILABLE`；`CompositeStepDriver` 与 `src/server/index.ts` 对显式演示步骤强制隔离；文本摘要与侧栏预检/任务卡片与提交文案按 `executionTruth` 如实展示，杜绝混合/真实任务误标“模拟”。
- **V01（#21）无需创建项目即可打开全局工具箱**（报告见 [`docs/tickets/V01-issue-21.md`](./docs/tickets/V01-issue-21.md)）：新增 Migration v5（`005_global_toolbox_and_drafts`：`projects.scope_kind` 无损回填并保留同名工作区与别名项目、稳定全局归属 `proj_000000000000`、`global_drafts` 会话隔离草稿表），`scripts/build.mjs` 与 `COMPATIBLE_SCHEMA_CEILING` 同步至 `5`。空参、仅传 `workspacePath` 或设 `AI_HUB_TRUSTED_WORKSPACE` 均直接进入全局工具箱且不自动关联或授权工作区；支持面板 `hub_app_global_draft` 与共享 `hub_handoff` 草稿操作并强制服务端 `trustedCallerRole` 隔离。

未修改用户日常主配置目录，未推送远端，未触发真实外部调用或消费。真实桌面宿主重装验收、5 用户试用及真实三平台在线消费保持 `NOT_RUN`。

## 2026-12-29 14:38 +08:00 · 0.2 文档与原型共同基线

用户要求将文档和两版原型提交并推送到 GitHub main。以 f877e3d 为父版本，本批 11 个文件包含 0.2 方案、两版离线 HTML 和预览图、派工指南、README、协作规则及交接等文档。以原生风格稿为准，首轮稿仅供对比。下方历史记录中的“只在主工作树”“未提交”不再适用于含本条记录的提交。未改插件代码，未安装、分派开发任务或运行云端资源。

已检查暂存范围、相对链接、脚本语法、图片结构、敏感内容和 Git 空白错误。插件全套测试 NOT_RUN。远端可用性可用 `git fetch origin main` 后执行 `git log -1 --oneline origin/main -- AI-Hub-0.2-多Agent派工指南.md` 核对，预期能查到 0.2 文档基线或其后续更新。

从含此基线的主干创建独立工作树即可读取全部资料。旧工作树需先同步。先查 [#20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) 和目标票的实时依赖，按[多 Agent 派工指南](./AI-Hub-0.2-多Agent派工指南.md)逐票审查、合入和复测。可以轮换集成人，不必等到所有票完成。#47 验收最终集成版本。

## 2026-12-29 14:34 +08:00 · 当前接手点 · 0.2 子票发布完成

用户批准的 V01–V27 已发布为 [总规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) 下 #21–47。GitHub 独立回读核对 27 张标题和全文、open 状态、ready-for-agent 标签；原生子单列表 27 张，逐票 Blocked by 全部匹配，49 条直接阻塞，覆盖全部 55 条用户故事。父单标题、正文、open 状态及标签保持原样。前面准备与分批日志仅供追溯，不要重复创建。

新增 [0.2 多 Agent 派工指南](./AI-Hub-0.2-多Agent派工指南.md)，含真实编号、依赖表、模板和工作树说明。AGENTS.md、旧 Gemini 指南及 0.2 方案已指向新入口。已检查 4 份文档共 33 个本地链接及 git diff --check。main / f877e3d 仍只有一个工作树，方案、原型、指南等本地改动未提交，未推送。未实际派工、建分支、改插件或消费，开发测试 NOT_RUN。

下一步如获开发指令，先重新核对 #20 与目标票的评论、依赖、主干和负责人。发布时无前置的是 #21、#22、#23。按指南在独立工作树开发，主目录未提交资料只读参考，合入及回归后才解锁后续任务。

## 2026-12-29 14:31 +08:00 · 0.2 分批建单中

V01–V24 对应 #21–44 已收到创建回执。#21–28 的父子与直接阻塞写入完成，其余关联和独立核验进行中。若中断，先枚举 #20 子任务与全库 V 编号，补缺失关系，不按预期编号重建。0.2 方案和原型仍在主工作树，其他新工作树不会自动带入未提交文档。无代码实施或实际派工。

## 2026-12-29 14:27 +08:00 · 0.2 拆票获批，发布准备

已回读 #20 全文与评论，正文与发布稿一致，暂无评论，只有 #20 开放，原生子任务 0。用户已确认 V01–V27 全部 27 张及直接前置表，要求发布到 GitHub 并说明多 Agent 分工方法。按依赖顺序创建子票，标签 ready-for-agent，原生父子与阻塞关系逐项回读。中断时先按 V 编号检索全部状态和父子关系，不得重复建单。尚未派发开发，当前仅本地 main 工作树。

## 2026-12-29 14:24 +08:00 · 0.2 规格已发布并核验

已按用户要求通过 to-spec 发布 [GitHub 总规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)。创建后独立回读，标题、全文逐字一致，七节、连续 55 条用户故事、11 组验收场景，状态 open，标签 ready-for-agent。用户已确认主验收入口为 Agent 与侧栏共用的 Hub 公开接口，真实桌面及平台实测另验。Gemini Decision 按专门的分类、评分模型示例处理，不独立立项。已更新 AGENTS.md 和 [本地 0.2 方案](./AI-Hub-0.2-迭代方案.md) 的入口与说明。

本轮仅发布一张规格单。旧 #1–19 未改，尚未拆分子票。main / f877e3d，文档和体验稿仍为本地改动，无 Git 提交或推送，无安装、消费、后台资源。插件测试 NOT_RUN。后续接手先回读 #20 正文与评论及本地方案；若用户要求拆票，先检索已有子单并对照 55 条故事，避免再次创建总规格。

## 2026-12-29 14:21 +08:00 · 0.2 规格发布准备

用户要求使用 to-spec 发布到 GitHub，并确认继续以共用 Hub 公开接口为主，辅以真实桌面和单平台结果核验。线上 #1–19 均 closed，已核对总单收官评论，未发现重复的 0.2 规格。已修订 0.2 方案中 Gemini Decision 的含义，按分类与评分能力示例处理，不单立开发目标。下一步创建一张有 ready-for-agent 标签的新规格单并回读验证。如中断先查重，避免重复发布。

## 2026-12-29 14:16 +08:00 · 当前接手点 · 0.2 第三轮设计已落盘

已修订 [0.2 方案](./AI-Hub-0.2-迭代方案.md) 第 2–5 节及 AGENTS.md 入口。按用途整理 AI Studio 九类工具、Flow 创作与编辑、Colab 运行与文件管理。三平台均以可接入的完整能力为目标，每项分别核实账号、计费、手动和 Agent 路径。将“决策”暂解释为推理与方案比较。沿用全局工具箱，选择工作区仍为可选。上游证据和未核实项见方案第 2 节。

使用 `Invoke-Item -LiteralPath .\方案附件\AI-Hub-0.2-原生风格体验稿.html` 查看三个独立示例。已更新预览并目视核对。无头 Chrome 320/375/420/860/980/1340 px 初始布局及主题切换通过，窄栏可进入九种工具，示例开停、首帧、单次关联、搜索与请求预览通过。文档回读一致，21 个本地链接及表格列数检查通过。本轮仅文档与离线稿，未改运行代码或安装，未发布，未调用平台。无遗留测试服务。

真实会员额度、模型、桌面新版、跨入口接手、正式插件测试均 NOT_RUN。下一步按方案批次 A 建立逐操作的可用性和证据清单，先验证 Windows 独立开停、Flow 不同输入核价、AI Studio 图像与音频等是否能沿用网页权益。历史原型及上轮“新版原型待办”状态已过时。

## 2026-12-29 14:13 +08:00 · 第三轮调研与视觉稿

用户要求贴近 Codex / Antigravity 的原生界面，三个平台均扩大覆盖，先前举例不设功能上限。已复核 Google One、AI Studio 计费、模型文档、Flow 帮助及现有两款 CLI 的版本说明。新增 [原生风格体验稿](./方案附件/AI-Hub-0.2-原生风格体验稿.html) 与[预览](./方案附件/AI-Hub-0.2-原生风格预览.png)，三个独立示例。无头 Chrome 首屏已目视检查，未接外部平台。下一步验证交互并更新 0.2 方案与能力清单。

## 2026-12-29 14:05 +08:00 · 0.2 第二轮讨论 · 已选方案 A

本轮更新 [0.2 迭代方案](./AI-Hub-0.2-迭代方案.md) 与 AGENTS.md 入口。已确认日常默认全局工具箱，按需关联当前工作区，不要求创建或选择 Hub 项目。手动与 Agent 两种入口并重。第 2 节列出手动操作、关联与交接流程，第 4、5 节重排工作批次与验收。单次保存副本、四页导航、默认目录及预算界面是设计建议。首轮 10–16 人日估计已失效。

已回读方案，检索旧项目选择逻辑。原 HTML 和 PNG 仅保留作首轮视觉参考，不代表新流程。本轮只改文档，未开发、安装、发布或消费，插件测试 NOT_RUN。下一步可按第 2 节更新交互稿，实施前按 A 批次逐平台确认能力，重点验证独立开停机、Flow 视频、AI Studio 会员网页多轮会话。以下记录按历史时间保留。

## 2026-12-29 13:56 +08:00 · 0.2 需求讨论第一轮

用户认可体验稿的界面方向，提出要继续讨论后再修订方案。已明确同一插件面向两种使用方式。Agent 在预算与授权内自动操作三平台；用户独立在右栏直接操作 Colab 初始化与释放算力、Flow 输入提示词生图或视频、AI Studio 调用 Gemini 对话。仅看进度、预估和接手不能满足手动使用需求。此前 0.2 稿及工时只覆盖原拟范围，不视为新版定稿。

核对 src/panel/main.ts 的 register-project-form、src/server/snapshot.ts、src/storage/database.ts 及 src/shared/project.ts。手填别名只登记或复用本地记录并选入会话，不创建 Antigravity 工作区。按路径登记已有工作区是另一条分支，同名不自动关联。本轮仅更新交接，未改正式方案、体验稿或插件，运行测试 NOT_RUN。下一轮讨论独立使用时的默认保存位置、当前工作区关联方式，再确定预算、资源归属与三个手动操作页的范围。隐藏项目选择、提供全局使用方式目前是建议，待用户确认。

## 2026-12-29 13:50 +08:00 · 当前接手点 · 0.2 可用性提案交付

本轮目标是试用初版并交付下一版计划。已完成 [迭代方案](./AI-Hub-0.2-迭代方案.md)、[可点击的三场景体验稿](./方案附件/AI-Hub-0.2-侧栏体验稿.html)、[预览](./方案附件/AI-Hub-0.2-预览.png)，同步 AGENTS.md、本文和 THIRD_PARTY_NOTICES.md 的 ext-apps 包许可复核说明。上游链接与取舍在方案第 4 节。main / f877e3d 上的本地文档与附件改动，未提交、推送、发布工单或调整已安装插件。下方按时间保留阶段记录，先前进度以本节为准。

验收证据见下两节。预览图已目视复核，方案内 15 个本地链接有效，git diff --check 无空白错误。无本次遗留的测试服务。可运行 `Invoke-Item -LiteralPath .\方案附件\AI-Hub-0.2-侧栏体验稿.html` 复看，右栏点「核对原任务」后应可在示例中找回第 3 张图。图稿均为模拟。原版本安装手册及 README 的桌面未测状态对应发布当时，现有桌面抽查仍不足以替代完整验收。

若后续进入开发，按方案 A+B 先验证宿主状态与逐步执行渠道，做首屏并在真实窗口复查。特别复核 src/panel/main.ts 的 submit-plan 固定模拟提示和 src/server/index.ts 的 shouldRoute，未证实出现实际误扣。0.2 开发、npm test、全新安装、真实用户测试与三平台在线消费均 NOT_RUN。保持原有授权范围，示例预算不具备授权效力。

## 2026-12-29 13:48 +08:00 · 离线稿与基线

已生成 [0.2 侧栏体验稿](./方案附件/AI-Hub-0.2-侧栏体验稿.html) 和 [预览](./方案附件/AI-Hub-0.2-预览.png)。Node v24.16.0、playwright-core、本机无头 Chrome，检查 320/375/420/860/980/1320 px 场景切换和溢出，跑通示例预估、预算变更、暂停恢复、失联找回、看图、存草稿；仅静态页面模拟，无服务。以临时数据目录和隔离 PATH 通过 stdio 调用已有 0.1.0 包的 hub_open，再用源码渲染器和样式测量 375 px 未选项目页面。总览 3205 px、预算 4003 px。临时测试进程已关闭。下一步整理方案、同步入口并检查文档。

## 2026-12-29 13:41 +08:00 · 0.2 规划接手与桌面抽查

基线 main / f877e3d。已读原规划对话，保留预算内自主；GitHub #1 与 #2–19 均 closed，收官评论确认已推送。以下旧记录中“待推送”“整个桌面未测”为当时情况。目标为下一版可用性方案，未安排重新安装、发单或真实消费。

在 Windows 已打开的 Antigravity 会话中用 Computer Use 查看 0.1.0 AI Hub，未绑定项目。总览 → 任务 → 预算 → 滚至底部 → 回总览 → 刷新状态，页签可切且收到刷新完成提示。面板可见却仍报 text_only，任务展示八个零值格，预算混有安装验收矩阵。一次切换项目控件的自动化引用失效，未验证切换。未登记项目，未保留含用户数据的截图。冷启动、重复打开、绑定后流程与真实三平台消费 NOT_RUN。本阶段只改交接。下一步对照源码、上游与验收报告，落盘改版方案和离线交互稿。

---

## 2026-12-28 20:46 +08:00 · 开始规划

本次交付是根目录 [反重力三平台插件制造方案](./反重力三平台插件制造方案.md)。验收看是否讲清 Agent 能自行完成的操作、右侧栏怎么用、平台接入依据、失败处理、分期与验证。已建立 AGENTS.md 和方案初稿，自动执行范围待沟通，未进入开发。

当前目录 <WORKSPACE_ROOT> 初查为空，无 Git 仓库。Windows PowerShell 中 Get-Command 找到本机 agy.exe 和用户 .local\bin\colab.exe。引用对话 <HISTORICAL_SESSION_ID> 已读取。旧评估目录为 <USER_HOME>\Documents\Codex\2026-12-28\https-github-com-ffroliva-gflow-cli，核过该处 HANDOFF.md 和 outputs\Antigravity-会员工具集成方案.md。其记录的 agy 1.5.30、Colab CLI 0.8.1、Node 24.16.0 和只读 MCP 测试仅作历史依据。

接手先读主方案，核对实际宿主是否能承载常驻右栏，复查三项服务接口后补齐方案。旧目录 work\probe 和 outputs\membership-check-0.1.0.zip 仅供参考。当前任务安装、登录、运行时申请、生成、插件测试均 NOT_RUN，无本次启动的服务需要停止。

## 2026-12-28 20:51 +08:00 · 调研和权限已明确

用户选择“预算内完全自主”，已更新主方案。独立核对 Windows 本机 Antigravity.exe 文件版本 2.43.1、agy --version 为 1.5.30、Node v24.16.0，PATH 未找到 gflow 和 gemini-api。已查 Google 官方 MCP Apps 右栏协议、上游示例、Colab CLI 和 gflow-cli 版本源码、Playground 计费。下一步补接入细节、预算与故障验收、侧栏设计。真实加载和权益实测保持 NOT_RUN。

## 2026-12-28 20:53 +08:00 · 侧栏设计稿

已保存 `方案附件/右侧栏交互示意.html` 和同目录 `右侧栏预览.png`。在独立离线 Playwright / Chrome 159.0.8154.113 上查看 1250×865 截图，测试暂停、断线、解除手动暂停后仍待对账、找回原任务、报价升高、非法上限、修改上限及重置。320、375、860 px 下三页均无水平溢出。均为模拟数据，未连接宿主。下一步将示意和技术验收条件并入主方案。

## 2026-12-28 20:58 +08:00 · 本地方案完成

规划已交付，待用户审阅。用户仅确认预算内完全自主，未授权实施或任何具体额度。根目录主方案含任务案例、右栏、预算、工具契约、数据与恢复、P0 至 P6、验收场景。新增 [技术选型与复用依据](./方案附件/技术选型与复用依据.md)，图稿可从[离线交互示意](./方案附件/右侧栏交互示意.html)和[静态预览](./方案附件/右侧栏预览.png)查看。AGENTS.md 已同步目录。已回读文档、检查相对链接、代码围栏和七阶段工时合计 19 至 33 人日，工时属于规划估计。

主路径为本机 Antigravity App 2.43.1 的 MCP Apps 会话侧栏，拟以一个本地服务管理三项适配器。尚未实现。实际插件安装、握手及渲染、账号绑定、余额核对、Windows 上 Colab 任务与释放、Flow 登录和核价、AI Studio 网页自动提交、计费及端到端测试均 NOT_RUN。无本次部署、Git 提交或运行中的后台资源。上方阶段记录仅供追溯。

接手先在项目根目录执行 `Get-Content -Encoding UTF8 -LiteralPath .\反重力三平台插件制造方案.md`。可用 `Invoke-Item -LiteralPath .\方案附件\右侧栏交互示意.html` 查看纯离线稿。用户明确要求开发后，先按主方案 P0 复核本机版本、旧样例和官方协议，验证空参数手动启动、重复打开与恢复。再做 P1 只读总览。真实消耗测试使用用户设定的独立测试预算，禁止沿用示例数值。

## 2026-12-28 21:05 +08:00 · GitHub Spec 已发布

用户要求使用 to-spec 发布到公开仓库 Huanzhi0526/AntigravityAIHub。发布前仓库无分支、代码、现有 Issue 或测试套件。已创建 [Spec · Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，包含七节、40 条用户故事、10 组验收场景和 P0–P6 交付顺序。以 Agent 和侧栏共享的 Hub 公开任务接口为主要测试入口，桌面与平台实测补足外部行为验证。该测试设计为方案建议。

通过 GitHub 重新读取 Issue，标题与全文逐字匹配，状态 open，标签 ready-for-agent 已在 Issue 和仓库标签列表中确认。已同步本地 AGENTS.md 的规格入口。未推送本地文件、未创建分支或提交，未拆分子任务。开发与三平台实测仍为 NOT_RUN。接手先读 #1 最新正文与评论，再核对主方案。后续如需修改规格，沿用 #1，避免重复建单。等待用户另行指示开发或拆票。

## 2026-12-28 21:09 +08:00 · 拆票审批与发布准备

重新读取 #1 全文及评论，正文与原规格相同，暂无评论、分支及已有子任务。用户已明确批准 T01 至 T18 和依赖表，要求发布并提供 Gemini 派工方法。发布开始，先按标题前缀查重，再按顺序补建，勿盲目重跑。需核实每张票的 ready-for-agent 标签、#1 子任务关系与直接阻塞关系。尚未授权实际开发、向 Gemini 发送任务或调用平台。

## 2026-12-28 21:14 +08:00 · 当前交接 · 子任务已发布并核验

[GitHub 总规格 #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1) 下已发布 T01–T18，对应 #2–#19。通过 GitHub 原生子任务和阻塞接口建立关联，逐票回读标题、全文、open 状态、ready-for-agent 标签、父任务及 Blocked by 列表，18 张全部匹配，直接阻塞关系共 27 条。#1 标题、正文和 open 状态未变，子任务进度 0/18。不要重新创建。

已新增 [Gemini 派工指南](./Gemini派工指南.md) 并核对工单索引，更新 AGENTS.md。唯一无前置子票为 [#2 右侧栏](https://github.com/Huanzhi0526/AntigravityAIHub/issues/2)。用户可以从反重力桌面版打开当前本地目录，用指南内首单指令派给 Gemini。验收 #2 后 #3、#4、#5、#6 方可开始。不同时间接手需重新检查 GitHub 关系和代码状态。

当前只有规格与工单发布，未向 Gemini 发送任务、未上传本地文件、未创建 Git 分支或提交。用户目录尚无插件源码，开发及真实平台测试 NOT_RUN。后续有开发指令再按工单执行，真实用量另行设预算。本次没有留下后台任务。


## 2026-12-28 21:45 +08:00 · T01（Issue #2）实现与自动化验收完成

本次按工单只实现 **T01（[GitHub Issue #2](https://github.com/Huanzhi0526/AntigravityAIHub/issues/2)）：打开原生右侧栏并核对当前项目**，未提前实现 Colab/Flow/AI Studio 外部命令调用、预算扣减调度或任何生成操作；同时为 Wave 2 并行子票（#3、#4、#5、#6）建立了解耦的 TypeScript 模块骨架。

### 关键实现与目录变化

- `plugin/`：新增严格清单 `plugin.json`（零未知顶层字段）、`mcp_config.json`（使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`）、高对比度深浅色适配图标 `assets/logo.svg`、`skills/ai-hub/SKILL.md` 及插件 `README.md`。
- `src/shared/`：公共类型、统一错误码（`AUTH_REQUIRED`、`COST_UNKNOWN`、`BUDGET_BLOCKED`、`SUBMISSION_UNKNOWN`、`RELEASE_PENDING`、`PROJECT_REQUIRED`、`PROJECT_NOT_FOUND`、`INVALID_INPUT` 等）、敏感信息脱敏工具及工作区路径严格校验。
- `src/storage/`：基于 Node 24 内置 `node:sqlite`（`DatabaseSync`）实现版本化 SQL 迁移、项目注册表（仅存脱敏别名与路径指纹）、会话项目绑定、单调递增 `stateVersion` 与按 `project_id` 严格隔离的审计记录。
- `src/adapters/`（含 `colab/`、`flow/`、`aistudio/` 独立子目录）、`src/policy/`、`src/worker/`：统一 `PlatformAdapter` 接口、单平台故障隔离注册表、三平台 T01 默认未连接适配器（全部未核实额度标记为「未知」，零虚假数字）以及只读策略/任务占位实现。
- `src/server/`：基于官方 `@modelcontextprotocol/server@2.6.0` 与 `@modelcontextprotocol/ext-apps@2.2.0` 的 MCP stdio 服务端，声明 `resources` 与 `tools` 能力，握手检测 `io.modelcontextprotocol/ui` 与 `com.google.antigravity/ui`（`aux_pane`），提供 `ui://ai-hub/panel.html`（`text/html;profile=mcp-app`）、全参数可选的 `hub_open` / `hub_status` 与仅面板可见的 `hub_app_poll` / `hub_app_select_project` / `hub_app_set_tab`，保证结构化快照与中文文字摘要同源一致。
- `src/panel/`：基于 `@modelcontextprotocol/ext-apps` 的 `App` 类构建单文件自包含 HTML 面板（满足默认 CSP `default-src 'none'`），支持 `总览`/`任务`/`预算` 标签页、项目选择/切换/登记视图、深浅色主题变量联动、全键盘导航与窄屏自适应。
- `scripts/` 与 `tests/`：新增 `esbuild` 打包脚本、插件严格校验脚本及 6 组共 11 项自动化测试；同步建立 `.gitignore`、根目录 `README.md`、`THIRD_PARTY_NOTICES.md` 并更新 `AGENTS.md`，初始化本地 `main` 分支首个提交（未执行 `git push`）。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（含 `bin/ai-hub-server.mjs` 914.9 KiB 与单文件 `bin/panel.html` 246.7 KiB，无需外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（262.3 KiB，7 个白名单文件，已校验不含交接文档、源码、测试及敏感信息）
- 复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `npm test`

### T01 验收证据分级记录

1. **本机只读 / 严格校验实测（PASS）**：
   - `agy plugin validate build/plugin --strict --json`：退出码 0，`mcpServers: 1`、`skills: 1`、`findings: []`（0 error、0 warning）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 0，`mcpServers: 1`、`skills: 1`、`findings: []`（0 error、0 warning）。
2. **自动化测试验证（PASS — 11/11 通过，0 跳过）**：
   - 单元测试（`tests/unit/`）：SQLite 迁移幂等、重开保持与 `stateVersion` 单调递增、双项目审计事件严格隔离、非法 URL/越界路径拦截、敏感路径/凭据脱敏、三平台零虚假余额与单平台故障隔离。
   - 独立打包服务端 stdio MCP 集成测试（`tests/integration/mcp-stdio.test.ts`）：从隔离空目录直接用 `node` 启动 `build/plugin/bin/ai-hub-server.mjs`，实测带 UI 扩展 vs 无 UI 客户端握手诊断、Agent 打开与重复打开复用会话、空参数 `{}` 启动返回 `selection_required` 且零跨项目泄露、项目切换隔离、未知字段/非法路径拒绝、以及子进程重启后从同一 `--data-dir` 恢复状态。
   - 本机无头 Chromium + SEP-1865 `postMessage` 桥接测试（`tests/ui/panel-bridge.test.ts`）：驱动本机已安装的 Chrome/Edge 在严格默认 CSP 下加载真实打包的 `panel.html` iframe 并桥接至真实运行中的 MCP Server 子进程，实测 `ui/initialize` 握手、空参数项目选择、键盘选择与登记新项目别名、方向键切换三标签页、暗色主题通知、销毁并重建 iframe 恢复服务端项目与标签状态、切换项目零泄露，以及 `320×700`/`375×700`/`860×700` 全视图零水平溢出与零控制台/CSP 报错。
   - 插件包卫生与严格校验测试（`tests/plugin/validate-package.test.ts`）：核实打包内容白名单与零敏感信息泄露。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面主环境安装与人工点击渲染**：`NOT_RUN`（严格遵守不擅自写入用户日常插件目录的约束；隔离桌面验收步骤已写入根目录 `README.md`，待用户确认授权后核验真实桌面 `aux_pane` 渲染、侧栏「＋」入口与重复打开更新标签行为）。
   - **三平台账号登录、余额实测、算力开机及生成调用**：`NOT_RUN`（超出 T01 范围且未获消费授权，当前对外提交次数为 0）。

### 未决风险与下一步

- 桌面真实 `aux_pane` 握手与 UI 渲染仍需用户在隔离测试工作区或授权目录完成人工确认，不可仅凭打包校验或模拟宿主桥接宣称桌面主环境已实测通过。
- 完成 #2 桌面人工核验并在 GitHub 确认状态后，即可并行启动 Wave 2 的 #3（Colab 只读）、#4（Flow 只读）、#5（AI Studio 计费风险与草稿）与 #6（授权与预算预检）。本次无遗留后台进程。


## 2026-12-28 22:20 +08:00 · Wave 2A 主干合入与联合回归完成（T02/#3 + T03/#4 + T05/#6）

本次在根目录 `main` 分支按顺序完成三个已验收分支的主干合入、共享契约精细对齐与全量联合回归：

1. `feat/issue-6-t05`（**T05 / Issue #6**：SQLite Migration v2、授权边界、四级分单位预算引擎、本人可信核准提案与零消费 `hub_plan` 预检）；
2. `feat/issue-3-t02`（**T02 / Issue #3**：本机 `google-colab-cli` 只读适配器、三态实例归属、非纯赠额声明与独立 JSON 陈旧缓存）；
3. `feat/issue-4-t03`（**T03 / Issue #4**：隔离 `gflow-cli v0.124.0` 只读适配器、多积分池区分、默认不自动补扣 AI credits、429 限流退避与风控验证停试）。

全程严格遵守隔离与安全边界：未触碰 `.worktrees/` 并行工作树，未修改用户日常主配置目录，未执行 `git push`，未触发账号登录、素材外发、生成、开机或付费 API 调用；所有公开交接与验收记录（`docs/tickets/T02-issue-3.md`、`docs/tickets/T03-issue-4.md`、`docs/tickets/T05-issue-6.md`）均保持严格脱敏。

### 共享契约整合与联合修复要点

- **错误码与类型对齐（`src/shared/errors.ts`、`src/shared/types.ts`）**：完整保留 #6 新增错误码（`CONFIRMATION_REQUIRED`、`POLICY_CONFLICT`、`PATH_FORBIDDEN`、`SCRIPT_CHANGED`）与 #4 新增错误码（`VERIFICATION_REQUIRED`、`RATE_LIMITED`、`READ_ONLY_BLOCKED`）；向后兼容统一 `PlatformDependencyInfo`、`PlatformMetric` 与 `PlatformStatusSummary`，同时覆盖 Colab 依赖/实例归属/非纯赠额/陈旧数据与 Flow 版本固定/分池重置/`autoFallbackAllowed`/风险声明/核对边界。
- **默认适配器注册与离线测试隔离（`src/adapters/index.ts`、`src/server/index.ts`、`tests/`）**：默认服务端同时注册真实 `ColabReadOnlyAdapter`（持久化只读缓存至 `--data-dir/colab-readonly-cache.json`）与 `FlowReadOnlyAdapter`（AI Studio 暂保留未连接占位待 #5 合入）；统一隔离所有离线 stdio 与单元测试的环境（隔离 `PATH`/`USERPROFILE`/`HOME`/`LOCALAPPDATA`/`APPDATA` 及 `AI_HUB_GFLOW_*`/`AI_HUB_FLOW_*`，并在纯单测/UI 桥接测试注入确定性适配器），防止离线回归测试意外依赖本机实时 CLI 或外网状态。
- **同源文字摘要与单文件右侧栏整合（`src/server/snapshot.ts`、`src/panel/state.ts`、`src/panel/main.ts`、`src/panel/styles.css`）**：「总览」标签页与 `formatSnapshotAsText` 同步呈现 Colab 三态归属/非纯赠额/陈旧数据与 Flow 多积分池/默认不自动补扣/非官方风险/官网核对边界；「预算」标签页完整保留 T05 四级预算、待核准提案本人确认、变更历史与零消费预检计划视图。
- **文档与第三方声明同步**：同步更新 `README.md`、`AGENTS.md`、`plugin/README.md` 与 `THIRD_PARTY_NOTICES.md`（补充外部本机 CLI 复用与不随包分发说明）。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1233.8 KiB、`bin/panel.html` 287.4 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（339.2 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `npm test`

### Wave 2A 联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 本机只读基线沿用各票实测记录：`google-colab-cli 0.8.1` 只读对照逐字段一致（详见 `docs/tickets/T02-issue-3.md`，敏感余额与邮箱已脱敏）；本机 PATH 未安装 `gflow`，独立打包服务端探测安全返回未安装与官网入口（详见 `docs/tickets/T03-issue-4.md`）。
2. **模拟 / 自动化测试验证（PASS — 43/43 通过，18 套件，0 失败，0 跳过）**：
   - 覆盖 T01 + T02 + T03 + T05 全部单元测试（SQLite v1→v2 迁移、项目隔离、路径/脱敏校验、Colab 白名单/定位/解析/三态归属/超时陈旧缓存、Flow 版本固定/多池解析/白名单零消费/429 退避/风控停试、PolicyEngine 四级预算/本人核准/防注入/零消费 DAG 预检）、独立打包服务端 stdio MCP 集成测试（`mcp-stdio`、`flow-mcp-stdio`、`policy-and-plan-stdio`）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`policy-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面 App 主环境安装、`aux_pane` 渲染及「预算」页人工核准**：`NOT_RUN`（严守不修改用户日常主配置目录红线）。
   - **隔离安装 `gflow-cli v0.124.0` 与真实账号 Flow 官网读数对照**：`NOT_RUN`（严守不自行登录与零真实调用红线）。
   - **三平台真实算力创建、生成、外发素材与实际扣费闭环**：`NOT_RUN`（超出只读/预检阶段且需另行设定的独立测试预算与授权）。

### 下一步衔接

- 等待并行子代理完成 **T04（Issue #5：AI Studio 网页计费风险识别与草稿）** 与 **T06（Issue #7：任务状态机、事务预留与并发控制）** 后，继续合入 `main` 并执行 Wave 2B 联合回归。本次无遗留后台进程。


## 2026-12-28 22:30 +08:00 · Wave 2 全量主干闭环完成（T02/#3 + T03/#4 + T04/#5 + T05/#6）

在 Wave 2A（`008d98c`）基础上，已将 **`feat/issue-5-t04`（commit `996146c`，T04 / Issue #5：识别 AI Studio 计费风险并准备本地草稿）** 干净合入根目录 `main` 分支，实现 **Wave 2（#3 + #4 + #5 + #6）全量主干闭环与联合回归**。

全程严格遵守隔离与安全红线：未触碰 `.worktrees/issue-7-t06` 等并行工作树，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录，未发起账号登录、外发素材、网页运行或开发者付费 API 调用；保留全部四份逐票脱敏验收记录（`docs/tickets/T02-issue-3.md`、`T03-issue-4.md`、`T04-issue-5.md`、`T05-issue-6.md`）。

### 本次合入整合要点（T04 与 Wave 2A 联合对齐）

- **真实三平台适配器全量默认注册（`src/adapters/aistudio/`、`src/adapters/index.ts`、`src/server/index.ts`、`src/server/snapshot.ts`）**：默认服务端实例化共享的 `AiStudioStore(config.dataDir)` 与 `AiStudioAdapter`（同实例注入 `AdapterRegistry` 与 `HubService`，关闭时同步释放 `service.close()`、`aiStudioStore.close()` 与 `db.close()`），与 `ColabReadOnlyAdapter`、`FlowReadOnlyAdapter` 共同运行于单进程隔离架构中。
- **公共错误码、脱敏与类型全量对齐（`src/shared/errors.ts`、`src/shared/redact.ts`、`src/shared/types.ts`）**：合并保留全部 22 个结构化错误码（含 T04 新增 `BILLING_RISK_BLOCKED`、`PAGE_STRUCTURE_CHANGED`、`ACCOUNT_MISMATCH`、`DRAFT_NOT_FOUND`、`SENSITIVE_ATTACHMENT_BLOCKED`）、深度脱敏增强（OAuth `ya29.` / JWT / `Cookie:` 头 / 凭证赋值 / 邮箱指纹别名）与 `AiStudioOverviewDetail` 等类型，同时 100% 保留 T02/T03/T05 既有类型契约。
- **MCP 共享工具与单文件右侧栏全功能整合（`src/server/mcp-server.ts`、`src/server/snapshot.ts`、`src/panel/`）**：
  - 服务端同时暴露 `hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan` 公开工具及 `hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy` 面板私有工具（`_meta.ui.visibility = ["app"]`）。
  - 「总览」页并列呈现 Colab 只读卡片、Flow 多积分池与风控卡片、以及升级版 AI Studio 卡片（三态计费风险、网页限额与本机计数分栏、纯净普通 Playground 入口与项目内本地草稿工作台）；「预算」页完整保留 T05 四级预算、待核准提案本人确认与零消费预检视图。
- **离线测试环境全隔离与文档同步**：为 T04 新增的 `tests/integration/aistudio-handoff-mcp.test.ts` 与 `tests/ui/aistudio-panel.test.ts` 补齐离线环境变量隔离，避免误探测本机 `colab.exe`/`gflow.exe`；同步更新 `AGENTS.md`、`README.md`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md` 与 `HANDOFF.md`。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1328.4 KiB、`bin/panel.html` 305.6 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（362.3 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：`npm run typecheck` → `npm run build` → `npm run validate:plugin` → `npm test`

### Wave 2 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 本机脱敏静态扫描：全仓库源码、测试与新增文档零个人路径、邮箱、凭据、Token 或真实余额泄露。
2. **模拟 / 自动化测试验证（PASS — 51/51 通过，22 套件，0 失败，0 跳过）**：
   - 覆盖 T01 + T02 + T03 + T04 + T05 全部单元测试（38 项）、独立打包服务端 stdio MCP 集成测试（6 项：`mcp-stdio`、`flow-mcp-stdio`、`aistudio-handoff-mcp`、`policy-and-plan-stdio`）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（5 项：`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`aistudio-panel`、`policy-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试（2 项）。
3. **待授权实测（NOT_RUN）**：
   - 真实 Antigravity 桌面主环境安装、`aux_pane` 渲染及「预算」页人工点击核准：`NOT_RUN`。
   - 隔离安装 `gflow-cli v0.124.0` 与真实账号 Flow 官网读数对照、以及真实 AI Studio 网页登录后的在线 DOM 核验：`NOT_RUN`。
   - 三平台真实算力创建、图片/视频生成、附件上传、网页提交与扣费闭环：`NOT_RUN`（需另行设定的独立测试预算与明确授权）。

### 下一步衔接

- 待并行工单 **T06（Issue #7：任务状态机、事务性预算预留与并发控制）** 验收完成后合入 `main`，进入 Wave 3 任务调度与执行阶段。本次无遗留后台进程。


## 2026-12-28 22:40 +08:00 · T06（Issue #7）主干合入与全量联合回归完成（解锁 #8 与 #9）

在 Wave 2 全量主干（`be1f45e`）基础上，已将 **`feat/issue-7-t06`（commit `7280ddf`，T06 / GitHub Issue #7：在预算内自主执行模拟任务并阻止超额）** 干净合入根目录 `main` 分支，并完成 T01–T06 全量联合构建、严格校验与自动化回归测试，正式解锁 **T07（Issue #8）** 与 **T08（Issue #9）**。

全程严守安全与隔离边界：未触碰 `.worktrees/`，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录，未发起账号登录、外发素材或真实外部平台调用；保留全部五份逐票脱敏验收记录（`docs/tickets/T02-issue-3.md`、`T03-issue-4.md`、`T04-issue-5.md`、`T05-issue-6.md`、`T06-issue-7.md`）。

### 本次合入整合要点（T06 与 T01–T05 联合对齐）

- **SQLite Migration v3 与原子并发事务（`src/storage/migrations.ts`、`src/storage/database.ts`）**：落地 `003_worker_jobs_reservations_and_settlements`（新增 `jobs`、`job_steps`、`step_attempts`、`budget_ledger_entries` 含 `BEFORE UPDATE` 不可篡改触发器与 `job_artifacts`，以及 `task_plans.plan_input_json` 本地私有列）；强化 `runInTransaction` 应对跨进程 `SQLITE_BUSY` 有界退避重试。
- **WorkerEngine 与受控模拟驱动（`src/worker/`、`src/policy/engine.ts`）**：合入 `WorkerEngine`、`SimulatedStepDriver` 及可插拔 `StepExecutionDriver` 抽象，复用 `PolicyEngine` 同源策略状态与四级预算边界；严格落实请求唯一键幂等防重（同键异载拒绝 `IDEMPOTENCY_CONFLICT`）、派发前二次重核（报价涨价/撤权/换号/调低上限/付费 Key/未授权积分池硬拦截）、仅确认未提交才退回预留、成功单次结算且真实外部平台调用恒为 `0`。
- **公共错误码、类型与 8+5 全量 MCP 工具整合（`src/shared/`、`src/server/`）**：
  - 完整保留 25 个结构化错误码（含 T06 新增 `IDEMPOTENCY_CONFLICT`、`PLAN_NOT_FOUND`、`JOB_NOT_FOUND`）与全部平台/策略/任务类型。
  - MCP 服务端统一提供 **8 个公开工具**（`hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_jobs`、`hub_artifacts`）与 **5 个面板私有工具**（`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy`）以及同源中文摘要格式化器。
- **单文件右侧栏三页全功能整合（`src/panel/`）**：「总览」页完整保留 Colab 只读、Flow 多积分池与风控、AI Studio 计费核验与本地草稿及顶部超额/预算联动摘要；「任务」页升级展示工作流步骤进展、模拟产物、账本流水、一键模拟提交与预算实时占用；「预算」页完整保留四级预算、本人核准与实时已用/预留/可再分配联动。
- **离线测试隔离与工程文档同步**：为 `tests/integration/worker-submit-stdio.test.ts` 与 `tests/ui/worker-panel-bridge.test.ts` 补齐离线环境变量隔离（剥离本机 `PATH`/`USERPROFILE` 等与 Flow 环境变量），同步更新 `AGENTS.md`、`README.md`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md` 与 `HANDOFF.md`。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1458.3 KiB、单文件 `bin/panel.html` 316.0 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（389.2 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：`npm run typecheck` → `npm run build` → `npm run validate:plugin` → `npm test`

### T01–T06 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 脱敏静态扫描：全仓源码、测试、插件文档与交接增量零个人路径、邮箱、凭据、Token 或真实余额泄露。
2. **模拟 / 自动化测试验证（PASS — 58/58 通过，25 套件，0 失败，0 跳过）**：
   - 涵盖 T01 + T02 + T03 + T04 + T05 + T06 全部单元测试（42 项）、独立打包服务端 stdio MCP 集成测试（8 项，含双独立进程并发 SQLite 抢占预算）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（6 项：`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`aistudio-panel`、`policy-panel-bridge`、`worker-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试（2 项）。
3. **待授权实测（NOT_RUN）**：
   - 真实 Antigravity 桌面主环境安装、`aux_pane` 渲染与人工交互：`NOT_RUN`。
   - 隔离安装 `gflow-cli v0.124.0` 与官网读数对照、AI Studio 真账号登录页面 DOM 探查：`NOT_RUN`。
   - 三平台真实算力创建、生成、外发素材与真实扣费闭环：`NOT_RUN`（当前全部任务由受控 `SimulatedStepDriver` 模拟，真实外部调用次数恒为 `0`，不可代替真实平台实测）。

### 下一步衔接

- 已解锁 **T07（Issue #8：手动暂停、恢复、取消与提前停机控制）** 与 **T08（Issue #9：重启自动对账与中断恢复）**，可在隔离工作树推进。本次无遗留后台进程。


## 2026-12-28 23:20 +08:00 · Wave 3 全量主干闭环完成（T06/#7 + T07/#8 + T08/#9）

在 T06 主干（`6aab747`）基础上，已依次将 **`feat/issue-8-t07`（commit `3ec29db`，T07 / Issue #8：从对话和右侧栏暂停、恢复及取消任务）** 与 **`feat/issue-9-t08`（commit `0ef4c35`，T08 / Issue #9：提交失联后找回原任务并核对用量）** 干净合入根目录 `main` 分支，实现 **T01–T08（Issues #2–#9）全量主干闭环与联合回归**，正式解锁第 4 波三平台执行模块（#10、#12、#14）以及 #17、#19。

全程严守隔离与安全红线：未触碰 `.worktrees/issue-17-t16` 等并行工作树，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录，未发起账号登录、外发素材或真实外部平台调用；保留全部七份逐票脱敏验收记录（`docs/tickets/T02-issue-3.md` 至 `T08-issue-9.md`）。

### 本次 Wave 3B 融合整合要点（T07 + T08 深度协同）

- **零冲突数据库架构并存（`src/storage/migrations.ts`、`src/worker/reconcile.ts`）**：T07 SQLite Migration v4（`004_job_control_and_supervision`：`project_dispatch_controls`、`job_logs`、`job_runtimes`、`control_commands` 与 `jobs` 控制列）与 T08 幂等自举 `ensureReconcileSchema(db)`（`reconcile_attempt_records`、`reconcile_remote_artifacts`、`reconcile_audit_log`）零冲突并存，`schemaVersion === 4`。
- **`WorkerEngine` 与 `SimulatedStepDriver` 双向融合（`src/worker/`）**：
  - 统一 `hub_control` 全部 9 项动作路由：在 `WorkerEngine` 构造时通过 `JobControlController.registerReservedActionHandler` 默认挂接 T08 的 `reconcile`、`retry_unsubmitted`、`redownload_artifact` 处理器，同时完整保留 T07 的 `pause_project`、`resume_project`、`pause_job`、`resume_job`、`cancel_job`、`early_stop_runtime`，并兼容 `expectedVersion`/`expectedJobVersion`/`expectedStateVersion` 乐观并发校验。
  - 修复并加固两项深度集成边界：① `SimulatedStepDriver` 对 `unknown_submission`（模拟提交失联）严禁触发 `onSubmitted`，确保落库保持 `status='submitting'` / `submission_state='unknown'` 供真实杀进程重启对账；② **暂停与对账联动守卫**：当项目或任务处于暂停/取消/宿主退出状态时，`reconcile` 或 `redownload_artifact` 核清原步骤后严禁自动推进下游等待步骤，且 `refreshJobSummaryInTx` 正确标注 `pause_source='project'`，确保后续 `resume_project` 重核条件后可平滑恢复下游步骤（并新增专项联动单测覆盖）。
- **服务端全生命周期与单文件右侧栏三页整合（`src/server/`、`src/panel/`）**：
  - `src/server/index.ts` 启动服务前先执行 `await service.reconcileOnStartup()`，退出/stdio EOF 时先执行 `await service.handleHostExiting()` 停派并回收在途步骤再关闭句柄与数据库；服务端统一暴露 **9 个公开工具**与 **5 个 app-only 工具**及全部同源中文格式化器。
  - 「总览」页并列展示项目级暂停/恢复控制卡片、三平台完整只读/计费草稿卡片与预算预警；「任务」页完整整合暂停/恢复/取消、自建实例提前停机内联风险二次确认、步骤/监管日志展开、以及待对账原因、官方核对入口、结算来源徽章（`平台实测凭证` vs `保守估计`）、外部设备消费隔离说明与「核对原任务 / 重试已证实未提交项 / 补下载原产物」按钮。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1740.7 KiB、单文件 `bin/panel.html` 342.6 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（447.0 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：`npm run typecheck` → `npm run build` → `npm run validate:plugin` → `npm test`

### T01–T08 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 脱敏静态扫描：全仓源码、测试、插件文档与交接增量零个人路径、邮箱、凭据、Token 或真实余额泄露。
2. **模拟 / 自动化测试验证（PASS — 74/74 通过，31 套件，0 失败，0 跳过）**：
   - 涵盖 T01–T08 全部单元测试（52 项，含 T07+T08 暂停与对账联动用例、SQLite v1→v4 升级及幂等对账表验证）、独立打包服务端 stdio MCP 集成测试（12 项，含真实杀进程重启对账、跨日单次结算、真实 stdio EOF 宿主退出回收与双进程并发抢占预算）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（8 项：`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`aistudio-panel`、`policy-panel-bridge`、`worker-panel-bridge`、`control-panel-bridge`、`reconcile-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试（2 项）。
3. **待授权实测（NOT_RUN）**：
   - 真实 Antigravity 桌面主环境安装、`aux_pane` 渲染与人工交互：`NOT_RUN`。
   - 隔离安装 `gflow-cli v0.124.0` 与官网读数对照、AI Studio 真账号登录页面 DOM 探查：`NOT_RUN`。
   - 三平台真实算力创建、生成、外发素材与真实扣费闭环：`NOT_RUN`（当前全部任务由受控 `SimulatedStepDriver` 模拟，真实外部调用次数恒为 `0`）。

### 下一步衔接

- 已正式解锁第 4 波三平台执行模块（#10 Colab、#12 Flow、#14 AI Studio）以及 #17（进行中）与 #19。本次无遗留后台进程。


## 2026-12-29 00:25 +08:00 · Wave 4 全量主干闭环完成（T09/#10 + T11/#12 + T13/#14 + T16/#17）

在 Wave 3 主干（`ab0278e`）基础上，已按顺序将 Wave 4 全部四张验收通过的并行工单分支干净合入根目录 `main` 分支，实现 **12 / 18 张工单（Wave 1–4 全量：T01–T09、T11、T13、T16）** 主干闭环与联合回归，正式解锁 **第 5 波（#11 Colab 长任务、#13 Flow 视频、#15 完整跨平台多阶段编排、#16 通知与重试策略、#19 桌面真环境发布收口）**：

1. **`feat/issue-10-t09`（`74168d3`，T09 / Issue #10）**：Colab 受控短任务执行（`new → upload → exec → download → stop → sessions` 五步闭环）与后端 `sessions` 释放核验；
2. **`feat/issue-12-t11`（`cc96c32` → merge `5319cff`，T11 / Issue #12）**：Flow 按张生图、单次积分硬上限、四项真实二进制图像核验与单张部分成果恢复；
3. **`feat/issue-14-t13`（`a67b1ea` → merge `d840665`，T13 / Issue #14）**：AI Studio `waiting_handoff` 人工网页接手、四重校验纯数据导入与单次防重下游推进；
4. **`feat/issue-17-t16`（`dd6d749` → 本次主干闭环合入，T16 / Issue #17）**：`hub_diagnostics` 项目隔离脱敏排错诊断导出、两步式安全历史清理（预览→确认）、防重 `requestKey` 墓碑与永久保留用户素材归档索引。

全程严格遵守隔离与安全红线：未触碰 `.worktrees/`，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\`），未发起真实平台登录、外发素材、云端开机、生成扣费或付费 API 调用；完整保留全部 11 份逐票脱敏验收报告（`docs/tickets/T02-issue-3.md` 至 `T16-issue-17.md`）。

### Wave 4 深度融合整合要点

- **零迁移号冲突扩展架构**：主 SQLite 迁移版本保持 **`schemaVersion === 4`**，四张并行工单分别以 `CREATE TABLE IF NOT EXISTS` 幂等自举扩展表零冲突并存：`colab_owned_runtimes` / `colab_short_job_phases`（T09）、`flow_image_items`（T11）、`aistudio_handoff_steps`（T13 独立隔离库 `aistudio-state.sqlite`）、`diagnostics_request_key_tombstones` / `diagnostics_preserved_artifacts` / `diagnostics_cleanup_previews` / `remote_resource_ownership`（T16）。
- **统一多平台可组合执行驱动（`CompositeStepDriver`）**：
  - 在 `src/worker/composite-driver.ts` 与 `src/server/index.ts` 将 `ColabShortJobDriver`（T09）与 `FlowImageStepDriver`（T11）共同挂载到同一个 `CompositeStepDriver`（`drivers: { colab, flow }`），补齐 `supportsPerImageExpansionForStep`、`cancelStep` 及重启后的 `lookupRemoteAttempt` / `downloadRemoteArtifact` 双平台路由，同时完整保留 `SimulatedStepDriver` 离线回退能力；
  - 在 `WorkerEngine`（`src/worker/engine.ts`）无缝叠加 T13 的 `waiting_handoff` 人工接手、四重校验导入与幂等防重下游推进（严守 T07 暂停/取消/宿主退出守卫）、T11 Flow 多张展开与图片尺寸/重复告警、T09 Colab 短任务六阶段摘要以及 T16 的清理防重墓碑拦截与归档保留素材合并查询。
- **跨票安全清理与诊断防泄露联动加固（T16 + T09 + T13 + T07）**：
  - 升级 `src/diagnostics/schema.ts` 的 `listRemoteResourceOwnership` 与 `countDiagnosticsProtectionRecords`，将 T09 `colab_owned_runtimes`（`creating`/`active`/`stopping`/`release_pending`）与 T07 `job_runtimes`（`running`/`stopping`/`release_pending`）纳入统一的未释放远端资源保护清单，确保存在 `RELEASE_PENDING` 或运行中自建实例的任务绝对不会被历史清理误删；
  - 在 `src/diagnostics/cleanup.ts`、`src/diagnostics/exporter.ts` 与 `src/adapters/aistudio/store.ts` 将 T13 `waiting_handoff` 任务及关联草稿纳入活动保护清单并把 `aistudio_handoff_steps.prompt_text` 纳入零泄露黑名单扫描，同时新增 Wave 4 跨票联动自动化测试验证。
- **公开接口、右侧栏与测试稳定性优化**：
  - 服务端统一暴露 **10 个公开共享工具**（`hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_diagnostics`）与 **5 个 app-only 工具**及全部同源中文摘要格式化器；单文件右侧栏三页整合总览 `RELEASE_PENDING` 与 `等待接手` 横幅、Colab 六阶段/校准/释放证据、Flow 按张图片尺寸/短哈希/补下载、AI Studio 人工网页接手工作台、任务页两步式历史清理与保留素材归档列表、以及预算页脱敏诊断导出与 Colab 硬件/Windows 核验表单。
  - 在 `package.json` 的 `test` 与 `test:ui` 中配置 `--test-concurrency=4`，保障 12 个无头 Chromium UI 桥接套件并发稳定通过。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 2250.6 KiB、单文件 `bin/panel.html` 389.1 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（565.5 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 完整复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `npm test`

### Wave 1–4 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 脱敏静态扫描：全仓源码（`src/`）、插件（`plugin/`）、脚本（`scripts/`）、测试（`tests/`）、逐票验收报告（`docs/tickets/`）与根目录说明文档零个人路径、邮箱、凭据、Token 或真实余额泄露（`SENSITIVE_HITS=0`）。
2. **模拟 / 自动化测试验证（PASS — 105/105 通过，47 套件，0 失败，0 跳过）**：
   - 单元测试（13 个测试文件，涵盖 T01–T09/T11/T13/T16 与新增 Wave 4 跨票保护测试：`diagnostics-and-cleanup`、`colab-short-job`、`flow-image-generation`、`aistudio-handoff-workflow`、`worker-control-supervision`、`worker-reconcile`、`worker-engine` 等）；
   - 独立打包服务端 stdio MCP 集成测试（11 个测试文件，直接启动 `build/plugin/bin/ai-hub-server.mjs` 在隔离环境中实测假 `colab`/`gflow` 子进程、真实杀进程重启对账、AI Studio 接手跨重启恢复、诊断脱敏落盘与清理墓碑防重放、双进程并发预算竞争等）；
   - 本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（12 个测试文件，包含全部新增的 `colab-short-job-panel-bridge`、`flow-image-panel-bridge`、`aistudio-handoff-panel-bridge`、`diagnostics-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）；
   - 插件包卫生与严格校验测试（1 个测试文件：`validate-package.test.ts`）。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面主环境安装、`aux_pane` 渲染与人工点击交互**：`NOT_RUN`（严格遵守不擅自写入用户日常主配置目录红线）。
   - **真实 Google Colab Windows 受监督最小校准与云端算力开机/释放扣费实测**：`NOT_RUN`（所有 T09 自动化验证均基于隔离假 CLI 子进程与虚拟工作区，不可代替真实 Windows 云端实测）。
   - **真实隔离安装 `gflow-cli v0.124.0` 与 Google Flow 官网按张生图扣分实测**：`NOT_RUN`（所有 T11 自动化验证均基于隔离假 `gflow` 子进程与离线二进制图片）。
   - **真实 Google AI Studio 账号登录普通 Playground 网页人工运行与结果粘贴端到端实测**：`NOT_RUN`。

### 未决风险与下一步衔接

- 第 5 波已正式解锁：**#11（Colab 长任务检查点与断线续接）**、**#13（Flow 视频生成与多步编排）**、**#15（完整跨平台多阶段工作流编排）**、**#16（通知与分层重试策略）**、**#19（桌面真环境安装、升级、回退与端到端发布收口）**。
- 在获得用户明确授权并设定独立测试预算前，上述真实平台与桌面主目录实测仍保持 `NOT_RUN`。本次无遗留后台进程。


## 2026-12-29 03:18 +08:00 · Wave 5A 全量主干闭环完成（T10/#11 + T12/#13 + T14/#15）

在 Wave 4 主干（`f302508`）基础上，已按顺序将 Wave 5A 全部三张验收通过的并行工单分支干净合入根目录 `main` 分支，实现 **15 / 18 张工单（Wave 1–5A 全量：T01–T14、T16）** 主干闭环与全量联合回归：

1. **`feat/issue-11-t10`（`2c6c932` FF，T10 / Issue #11）**：Colab 长任务监管、阈值前主动保存检查点、`.py`/`.ipynb` 模板门禁、四类故障受限窗口回收与三态交付报告；
2. **`feat/issue-13-t12`（`847b6eb` → merge `d816455`，T12 / Issue #13）**：Flow 四维独立报价视频生成、防盲目退款三分支取消、MP4/WebM 容器结构校验与独立禁用隔离；
3. **`feat/issue-15-t14`（`e36c837` → 本次主干闭环合入，T14 / Issue #15）**：可核实 AI Studio Playground 一次性四要素步骤许可自动分析、双阶段复查、五类风险零提交无损降级与提交后失联对账防重交。

全程严格遵守工作区与安全红线：未触碰 `.worktrees/issue-16-t15` 与 `.worktrees/issue-19-t18`，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\`），未发起任何真实账号登录、素材外发、云端开机、生成扣费或付费 API 切换；完整保留全部 14 份逐票脱敏验收报告（`docs/tickets/T02-issue-3.md` 至 `T16-issue-17.md`）。

### Wave 5A 融合整合要点

- **零迁移冲突扩展架构**：主 SQLite 迁移版本保持 **`schemaVersion === 4`**，Wave 5A 三分支各自通过 `CREATE TABLE IF NOT EXISTS` 幂等自举扩展表零冲突并存：`colab_long_job_monitors` & `colab_checkpoints`（T10）、`flow_video_items`（T12）、`aistudio_step_permits` & `aistudio_step_permit_events`（T14，落于 `aistudio-state.sqlite`）。
- **三平台统一全能力组合驱动（`CompositeStepDriver` + `src/server/index.ts`）**：
  - **Colab 通道**：挂载 `ColabCombinedStepDriver`（在 T09 `ColabShortJobDriver` 与 T10 `ColabLongJobDriver` 间精准路由，支持 `driver.close()` 看门狗清理），并已将 `colab_long_job_monitors`（`preparing`/`running`/`saving_checkpoint`/`stopping`/`release_pending`）纳入 `src/diagnostics/schema.ts` 未释放资源保护；
  - **Flow 通道**：挂载 `FlowCombinedStepDriver`（解耦路由 T11 `FlowImageStepDriver` 与 T12 `FlowVideoStepDriver`，视频禁用 `AI_HUB_FLOW_VIDEO_DISABLED=true` 绝不影响按张生图与只读查询），在 `CompositeStepDriver` 中完整保留 `supportsPerImageExpansionForStep`、`supportsPerVideoExpansionForStep` 及 image/video 补下载路由；
  - **AI Studio 通道**：挂载 `AiStudioAutoPlaygroundDriver`（默认 `bridge: null` 诚实保持 `handoff_required` 且 `liveOnlinePlaygroundVerified: false`），在 `CompositeStepDriver` 保留 `shouldHandleAiStudioAutoStep` 与 `pmt_`/`pg_` 失联重连查询路由，且 `AiStudioStore.listClosedDraftIds` / `deleteClosedDrafts` 同步保护活跃/待对账一次性许可绑定的草稿不被历史清理误删。
- **`WorkerEngine` / `JobControlController` / `src/panel/` 全量整合与测试稳定性加固**：
  - `WorkerEngine` 与 `control.ts` 完整保留 T10 `colabLongJob` 注入与检查点抢救保留、T12 `expandPerVideo` 与 `StepCancelResult` 的 `requiresReconcile`/`alreadyCompletedRemotely` 防盲目退款路径、T14 `fallback_to_handoff` 原地保留预留转 `waiting_handoff` 与 7 项一次性许可协议方法；
  - 单文件右侧栏完整融合 Colab 长任务实时监控盒（进度/日志/检查点/停止时限/三态报告）、Flow 视频任务区（四维规格/远端等待阶段/在途不可退风险/MP4-WebM 校验/补下载）、AI Studio 一次性许可与降级/防重交/来源徽章；
  - 修复 `tests/ui/colab-long-job-panel-bridge.test.ts` 中 `#btn-refresh` 异步刷新与旧 DOM `[data-testid="colab-card-long-job-report-kind"]` 的竞态等待（精确等待 `[data-report-kind="smoke_trial_passed"]`），确保高并发下 100% 确定性通过。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 2775.8 KiB、单文件 `bin/panel.html` 410.8 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（669.9 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 完整复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `npm test`

### Wave 1–5A 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 脱敏与卫生静态扫描：全仓源码（`src/`）、插件（`plugin/`）、脚本（`scripts/`）、测试（`tests/`）、逐票验收报告（`docs/tickets/`）与根目录说明文档零个人路径、邮箱、凭据、Token 或真实余额泄露（`SENSITIVE_HITS=0`）。
2. **模拟 / 自动化测试验证（PASS — 133/133 通过，59 套件，0 失败，0 跳过，125.9s）**：
   - 单元测试（16 个文件）：覆盖 T01–T14 / T16 全量核心逻辑，含新增 `colab-long-job`、`flow-video-generation`、`aistudio-auto-playground` 及 Wave 4 跨票安全清理保护；
   - 独立打包服务端 stdio MCP 与本地 `127.0.0.1` 离线 DOM 集成测试（14 个文件）：直接启动 `build/plugin/bin/ai-hub-server.mjs`，实测 Colab 长任务 `.ipynb` 门禁/暂停续监/休眠时钟跳变/ENOSPC 受限停机/冷重启、Flow 视频四维核价/跨重启补下载/MP4-WebM 容器校验/视频禁用隔离、以及本地离线无头 Chromium 驱动模拟 Playground DOM 的双阶段复查/付费突变降级/重启防重交；
   - 本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（15 个文件）：覆盖 Wave 1–5A 全部右侧栏交互（含 `colab-long-job-panel-bridge`、`flow-video-panel-bridge`、`aistudio-auto-panel-bridge`），全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出、键盘导航与零控制台/CSP 报错；
   - 插件包安全与白名单校验测试（1 个文件：`validate-package.test.ts`）。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面主环境安装、`aux_pane` 渲染与人工点击交互**：`NOT_RUN`。
   - **真实 Google Colab Windows 长任务算力开机、检查点拉取与释放扣费实测**：`NOT_RUN`。
   - **真实隔离安装 `gflow-cli v0.124.0` 与 Google Flow 官网按报价生成图片/视频扣分实测**：`NOT_RUN`。
   - **真实在线 `aistudio.google.com` 宿主浏览器自动提交与人工运行端到端实测**：`NOT_RUN`（默认 `bridge: null`，诚实保持 `handoff_required`，绝不以 `127.0.0.1` 离线模拟 DOM 或人工导入代替真实在线自动化验收）。

### 未决风险与下一步衔接

- 当前仅余 Wave 5B 收口工单（`#16`、`#18`、`#19` 视依赖推进）；所有真实外部平台消费与桌面主目录安装仍严格保持 `NOT_RUN`，待用户明确授权与独立测试预算审批后执行。本次无遗留后台进程。


## 2026-12-29 03:30 +08:00 · T18（#19）主干合入与 16/18 工单联合回归完成

在 Wave 5A 主干（`34bf34f`）基础上，已将 **`feat/issue-19-t18`（commit `8371ed0`，T18 / Issue #19：验证本地安装、升级、回退和卸载）** 干净合入根目录 `main` 分支，并与刚刚合入的 Wave 5A（T10 / T12 / T14）完成全量生命周期联动对齐与联合回归（累计完成 **16 / 18 张工单**，当前仅余 `#16` / T15 与 `#18` / T17）。

全程严格遵守工作区与安全红线：未触碰 `.worktrees/issue-16-t15`，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未发起任何真实账号登录、素材外发、云端开机、生成扣费或付费 API 切换；完整保留 `docs/INSTALL_UPGRADE_ROLLBACK.md` 及全部 15 份逐票脱敏验收报告（`docs/tickets/T02-issue-3.md` 至 `T18-issue-19.md`）。

### T18 合入与 Wave 5A 联动对齐要点

- **确定性打包、SHA-256 清单与生命周期引擎（`scripts/build.mjs`、`scripts/validate-plugin.mjs`、`scripts/lifecycle-cli.mjs`、`src/lifecycle/`）**：
  - 确定性 ZIP 打包（固定条目顺序与固定时间戳）产出字节级可复现 `dist/ai-hub-0.1.0.zip` 与逐文件摘要清单 `dist/ai-hub-0.1.0.manifest.json`；
  - `src/storage/migrations.ts` 新增可选 `extraMigrations` 支持（便于模拟 v5 迁移失败演练），正式主库保持 **`schemaVersion === 4`** 零变化；
  - 服务端启动（`src/server/index.ts`）优先执行 `syncLifecycleStateFromDiskToDb(db)` 同步迁移失败封锁（`MIGRATION_LOCKDOWN`）与回退后待对账标记，再执行 `reconcileOnStartup()`；
  - `hub_diagnostics` 扩展 `lifecycle_preflight` 并在右侧栏「预算」页展示版本、已验证 vs `NOT_RUN` 能力验证矩阵与升级/卸载预检状态。
- **Wave 5A + T18 深度联动加固（T10 + T12 + T14 + T18）**：
  - **卸载前远端资源守卫 & 交还闭环（`src/lifecycle/uninstall-guard.ts`、`src/lifecycle/manager.ts`）**：T10 `colab_long_job_monitors`（运行/保存检查点/待释放）与 T09 `colab_owned_runtimes`、T07 `job_runtimes` 一同阻塞静默卸载（`RELEASE_PENDING`），显式用户交还确认同步更新 `colab_long_job_monitors.supervision_state = 'handed_back_to_user'`；同时 `listWaitingHandoffsFromAiStudioDb` 同步审计 `aistudio-state.sqlite` 中活跃/待对账的 T14 `aistudio_step_permits` 一次性步骤许可；
  - **一致性备份核验（`src/lifecycle/backup.ts`）**：通过 Node 24 原生 `node:sqlite` `backup()` 与 `PRAGMA integrity_check === 'ok'` 一致性备份并校验 `ai-hub.sqlite`（含 T10 检查点/长任务与 T12 视频账本）及 `aistudio-state.sqlite`（含 T13 接手与 T14 一次性许可）；
  - **能力验证矩阵对齐（`src/lifecycle/capabilities.ts`、`docs/INSTALL_UPGRADE_ROLLBACK.md`）**：更新 Colab（T02+T09+T10）、Flow（T03+T11+T12）、AI Studio（T04+T13+T14 离线模拟 DOM 许可框架且默认 `bridge=null` 保持 `handoff_required`）当前已验证能力说明，同时继续诚实标明全部真实外部平台账号消费、真实在线 `aistudio.google.com` 自动提交与真实桌面主目录安装均为 **`NOT_RUN`**；
  - 在 `tests/unit/lifecycle-manager.test.ts` 新增 Wave 5A+T18 跨票联防单测，实证 T10 `colab_long_job_monitors` 阻塞卸载与交还清除、T14 活跃许可审计及双库一致性备份校验。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 字节级确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 2809.4 KiB、单文件 `bin/panel.html` 418.8 KiB，零外部 `node_modules`）
  - 确定性版本压缩包：`dist/ai-hub-0.1.0.zip`（681.1 KiB，7 个白名单文件，确定性 `sha256=7f2ed7b13ed54d434204ec95983c0c903c119a9097f48de13ee8a7abaf2a6956`）
  - 校验清单：`dist/ai-hub-0.1.0.manifest.json`
- 完整复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`
  5. `npm test`

### Wave 1–5A + T18 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `npm run build` 连续两次构建确认 `dist/ai-hub-0.1.0.zip` 字节级 SHA-256 完全一致（`7f2ed7b13ed54d43...`）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`：`valid: true`、`fileCount: 7`、`sensitiveHits: 0`、`errors: []`。
   - 脱敏与卫生静态扫描：全仓源码（`src/`）、插件（`plugin/`）、脚本（`scripts/`）、文档（`docs/`）与测试（`tests/`）零个人路径、邮箱、凭据、Token 或真实余额泄露（`SENSITIVE_HITS=0`）。
2. **模拟 / 自动化测试验证（PASS — 140/140 通过，62 套件，0 失败，0 跳过，107.6s）**：
   - 单元测试（17 个文件）：涵盖 T01–T14 / T16 / T18 全量核心逻辑，含新增 `lifecycle-manager.test.ts`（4 项测试，含 Wave 5A+T18 跨票保护测试）；
   - 独立打包服务端 stdio MCP 与本地离线 Chromium 集成测试（15 个文件）：含新增 `lifecycle-e2e-stdio.test.ts`（隔离目录安装、升级暂停与一致性备份、v5 迁移失败封锁、防盲覆盖安全回退重启自动对账、卸载前未释放资源阻塞与显式交还、用户产物与外部凭据零删除验证）；
   - 本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（16 个文件）：含新增 `lifecycle-panel-bridge.test.ts`（验证版本/能力验证矩阵 `NOT_RUN` 诚实标注、`RELEASE_PENDING` 卸载阻塞、全键盘刷新与 `320px`/`375px`/`860px` 零水平溢出）；
   - 插件包安全与白名单校验测试（1 个文件：`validate-package.test.ts`，含确定性打包与 manifest SHA-256 校验）。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面主配置目录安装、`aux_pane` 渲染与人工交互**：`NOT_RUN`（严守不擅自写入 `%USERPROFILE%\.gemini\config\` 红线；手动隔离/主环境操作指南见 `docs/INSTALL_UPGRADE_ROLLBACK.md`）。
   - **真实 Google Colab Windows 短/长任务算力开机与实际 CU 扣费/释放实测**：`NOT_RUN`。
   - **真实隔离安装 `gflow-cli v0.124.0` 与 Google Flow 官网按报价生图/生视频扣分实测**：`NOT_RUN`。
   - **真实在线 `aistudio.google.com` 宿主浏览器自动提交与人工运行端到端实测**：`NOT_RUN`。

### 未决风险与下一步衔接

- 当前仅余 **#16（T15）** 与 **#18（T17）** 两张工单待推进；所有真实外部平台消费与桌面主目录实测仍严格保持 `NOT_RUN`，待用户明确授权与独立测试预算审批后执行。本次无遗留后台进程。


## 2026-12-29 03:40 +08:00 · T15（#16）主干合入与 17/18 工单联合回归完成（解锁收官工单 T17 / #18）

在 T18 主干（`2e50020`）基础上，已将 **`feat/issue-16-t15`（commit `e3a9dcc`，T15 / Issue #16：串联分析、四张参考图和 Colab 试跑）** 干净合入根目录 `main` 分支，并与 Wave 5A（T10 / T12 / T14）、T16 历史清理及 T18 能力验证矩阵完成无缝对齐与全量联合回归（累计闭环 **17 / 18 张工单**，正式解锁全项目最后一张收官工单 **T17 / Issue #18**）。

全程严格遵守隔离与安全红线：未执行 `git push`，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\`），未发起任何真实账号登录、素材外发、云端开机、生成扣费或付费 API 切换；完整保留全部 16 份逐票脱敏验收报告（`docs/tickets/T02-issue-3.md` 至 `T18-issue-19.md`）与 `docs/INSTALL_UPGRADE_ROLLBACK.md`。

### T15 合入与跨票对齐要点

- **三平台串联核心与零迁移冲突表结构（`src/workflow/`）**：合入 `plan-detector.ts`、`schema.ts`、`pipeline.ts`、`delivery-manifest.ts`、`index.ts`，保持 `src/storage/migrations.ts` 的正式 **`schemaVersion === 4`** 不变（`workflow_stage_contexts` 与 `workflow_deliveries` 幂等自举）；`hub_plan` 输出 `workflowSummary` 明确列出三平台阶段、分单位预算与停止条件。
- **跨阶段传播与硬门禁全渠道兼容（T15 + T13 + T14 + T09 + T10）**：
  - `src/worker/engine.ts` 在保留 T13 人工网页接手导入调用 `propagateAiStudioAnalysisToFlowStepsInTx` 向 Flow 第 1–4 步注入分张提示词的同时，已同步在 T14 `completeAiStudioAutoReadback`（覆盖正常自动回读与失联对账自动回读）中接入同源 `propagateAiStudioAnalysisToFlowStepsInTx` 与 `refreshWorkflowDeliveryManifestIfApplicable`，为收官工单 T17（#18）全自动串联无缝铺路；
  - Colab 开机前硬门禁 `evaluateAndPrepareColabUpstreamGate` 严保“4 张可解码、无损坏且 SHA-256 互异的参考图 + 已核准脚本 SHA-256 + 输出目录校验”，未齐时 Colab 开机次数恒为 `0`；
  - 将受控跨阶段上传 `ctx.workflowStageUploads`（严格限定于本项目任务输出目录、`lstat` 防符号链接、敏感路径拦截与上传前 SHA-256 复核）同时保留于 T09 `src/adapters/colab/short-job-driver.ts` 与 T10 `src/adapters/colab/long-job-driver.ts`。
- **交付清单落盘保护与能力验证矩阵对齐（T15 + T16 + T18）**：
  - 工作流终态、取消或对账收敛自动原子落盘 `AIHub/outputs/<jobId>/delivery-manifest.json` 并登记至 `job_artifacts`（`kind='manifest'`），经核实 T16 `src/diagnostics/cleanup.ts` 清理已完成历史时完整归档其索引至 `diagnostics_preserved_artifacts` 且磁盘零删除（`diskFilesDeleted === 0`）；
  - 同步更新 `src/lifecycle/capabilities.ts`、`docs/INSTALL_UPGRADE_ROLLBACK.md`、`src/panel/{state,styles.css}` 与根目录/插件文档，将 T15 允许人工接手的三平台串联工作流标注为已通过多进程协议级自动化验证，并在右侧栏整合三平台串联进度条、4 图门禁提示与交付清单摘要卡片，同时继续诚实保持 T17（#18）、真实桌面主环境加载与全部真实外部平台消费为 **`NOT_RUN`**。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 字节级确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 2907.5 KiB、单文件 `bin/panel.html` 427.2 KiB，零外部 `node_modules`）
  - 确定性版本压缩包：`dist/ai-hub-0.1.0.zip`（705.4 KiB，7 个白名单文件，确定性 `sha256=6464edb66a7e74009f98ad772992f1365c8e9914c3c60e128e392553165f62ea`）
  - 校验清单：`dist/ai-hub-0.1.0.manifest.json`
- 完整复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`
  5. `npm test`

### 17/18 工单全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `npm run build` 连续两次构建确认 `dist/ai-hub-0.1.0.zip` 字节级 SHA-256 完全一致（`6464edb66a7e7400...`）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`：`valid: true`、`fileCount: 7`、`sensitiveHits: 0`、`errors: []`。
   - 脱敏静态扫描：全仓源码（`src/`）、插件（`plugin/`）、脚本（`scripts/`）、文档（`docs/`）与测试（`tests/`）零个人路径、邮箱、凭据、Token 或真实余额泄露（`SENSITIVE_HITS=0`）。
2. **模拟 / 自动化测试验证（PASS — 149/149 通过，65 套件，0 失败，0 跳过，113.3s）**：
   - 单元测试（18 个文件）：含新增 `workflow-three-platform.test.ts`（4 项测试覆盖三平台预检、AI Studio→Flow 传播、4 图互异/防损坏 Colab 硬门禁、部分止损保留成果与 `RELEASE_PENDING` 诚实拦截）；
   - 独立打包服务端 stdio MCP 与本地离线 Chromium 集成测试（16 个文件）：含新增 `workflow-three-platform-stdio.test.ts`（独立子进程隔离假 `gflow` + 假 `colab` 全链路串联、第 3 张图断线重启对账与 `delivery-manifest.json` 原子落盘核验）；
   - 本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（17 个文件）：含新增 `workflow-three-platform-panel-bridge.test.ts`（验证三平台进度条、4 图门禁状态、人工导入推进、交付清单摘要卡片与 `320px`/`375px`/`860px` 全标签页零水平溢出）；
   - 插件包安全与确定性校验测试（1 个文件：`validate-package.test.ts`）。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面主配置目录安装、`aux_pane` 渲染与人工交互**：`NOT_RUN`。
   - **真实三平台账号登录、真实生图/生视频/云端算力开机与真实扣费闭环（及收官票 T17 / #18 真实外网验证）**：`NOT_RUN`。

### 未决风险与下一步衔接

- 已正式解锁全项目最后一张收官工单 **T17（Issue #18）**；在获得用户明确授权并设定独立测试预算前，所有真实平台消费与桌面主目录安装仍严格保持 `NOT_RUN`。本次无遗留后台进程。



## 2026-12-29 04:15 +08:00 · 18/18 全项目收官闭环完成（Wave 5B + Wave 6：T15/#16 + T18/#19 + T17/#18）

全项目最后一张收官工单 **`feat/issue-18-t17`（commit `d14d7fc`，T17 / GitHub Issue #18：验证预算内无需人工接手的三平台工作流）** 已通过 fast-forward 干净合入本地根目录 `main` 分支（基于 T15 主干 `7cc29a5`，此前 Wave 5B 已相继合入 T18 / #19 `2e50020` 与 T15 / #16 `7cc29a5`）。至此，**Antigravity AI Hub 全部 18 / 18 张工单（T01–T18 / Issues #2–#19）已完成本地研发、主干合入、全量文档/档案收官同步、确定性打包及本机只读严格校验与自动化回归闭环**。

全程严格遵守工程与安全红线：未执行 `git push`，未修改或评论远端 GitHub Issue，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未发起任何真实账号登录、素材外发、云端算力创建、生成扣费或付费 API 切换；已清理空 `.worktrees/` 目录，工作区保持整洁。

### 收官交付要点与架构总览

- **18/18 零冲突架构收敛**：
  - 正式 SQLite 主迁移版本稳定保持为 **`schemaVersion === 4`**（`src/storage/migrations.ts`），Wave 4–6 扩展表全部采用 `CREATE TABLE IF NOT EXISTS` 幂等自举，零迁移冲突；
  - 统一通过 **10 个 Agent 与右侧栏共享的公开 MCP 工具**（`hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_diagnostics`）+ **5 个 app-only UI 桥接工具**（`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy`）提供同源结构化状态、纯文本无界面中文摘要与单文件 SEP-1865 右侧栏三标签页（总览 / 任务 / 预算）；
  - 零新增第三方运行依赖：全部 18 张工单复用锁定依赖（`@modelcontextprotocol/ext-apps@2.2.0`、`@modelcontextprotocol/{server,client,core}@2.6.0`、`zod@4.6.7`，开发依赖 `esbuild@0.28.2`、`fflate@0.8.4`、`playwright-core@1.66.1`、`typescript@5.9.3`、`tsx@4.23.16`）及 Node.js 24 原生内置模块（`node:sqlite`、`node:http`、`node:crypto`、`node:fs`、`node:child_process`），详见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
- **T17 收官核心能力与不可伪造双层终验裁决（`AutonomyVerificationVerdict`）**：
  - `src/workflow/autonomy-verdict.ts` 以硬代码门禁严格区分 **受控本地多进程零人工接手闭环（`controlledAutomatedSuitePassed`）** 与 **真实在线三平台自主闭环（`realOnlineAutonomousVerified`）**：在未同时满足 4 项真实硬门槛前，`realOnlineAutonomousVerified` 强制锁定为 `false`（`NOT_RUN`），任何模拟证据冒充或落盘 JSON 篡改均被拒判（`forgedRealClaimRejected: true`）；
  - 生产默认安全关闭：`AI_HUB_TEST_LOOPBACK_PLAYGROUND_BRIDGE_URL` 默认未配置，`bridge === null`、`autoRunEnabled === false`、`capabilityLevel === "handoff_required"`、`liveOnlinePlaygroundVerified === false`；任一步骤触发人工网页接手即清晰降级至管理版（`handoff_assisted_three_platform`，`downgradedToManagementEdition === true`，`paidApiFallbacks === 0`），管理版全部功能完好可用；
  - 补齐 `docs/tickets/T01-issue-2.md`，使 `docs/tickets/T01-issue-2.md` 至 `docs/tickets/T18-issue-19.md` **18 份逐票脱敏验收档案 100% 齐全完备**，并同步更新 `AGENTS.md`、`README.md`、`docs/INSTALL_UPGRADE_ROLLBACK.md`、`THIRD_PARTY_NOTICES.md`、`plugin/README.md`、`plugin/plugin.json` 与 `plugin/skills/ai-hub/SKILL.md`。

### 全部 18 张工单验收档案索引

| 阶段 | 工单 / Issue | 主题 | 独立脱敏验收档案 |
|---|---|---|---|
| Wave 1 | T01 / `#2` | 安装原生插件并打开 AI Hub 右侧栏 | [`docs/tickets/T01-issue-2.md`](./docs/tickets/T01-issue-2.md) |
| Wave 2 | T02 / `#3` | 只读查看 Colab 状态和自建实例 | [`docs/tickets/T02-issue-3.md`](./docs/tickets/T02-issue-3.md) |
| Wave 2 | T03 / `#4` | 只读查看 Flow 权益与核对边界 | [`docs/tickets/T03-issue-4.md`](./docs/tickets/T03-issue-4.md) |
| Wave 2 | T04 / `#5` | 识别 AI Studio 计费风险并准备本地草稿 | [`docs/tickets/T04-issue-5.md`](./docs/tickets/T04-issue-5.md) |
| Wave 2 | T05 / `#6` | 制定预算授权并零消费预检计划 | [`docs/tickets/T05-issue-6.md`](./docs/tickets/T05-issue-6.md) |
| Wave 3 | T06 / `#7` | 在预算内自主执行模拟任务并阻止超额 | [`docs/tickets/T06-issue-7.md`](./docs/tickets/T06-issue-7.md) |
| Wave 3 | T07 / `#8` | 从对话和右侧栏暂停、恢复及取消任务 | [`docs/tickets/T07-issue-8.md`](./docs/tickets/T07-issue-8.md) |
| Wave 3 | T08 / `#9` | 提交失联后找回原任务并核对用量 | [`docs/tickets/T08-issue-9.md`](./docs/tickets/T08-issue-9.md) |
| Wave 4 | T09 / `#10` | 运行一次 Colab 短任务并核验释放 | [`docs/tickets/T09-issue-10.md`](./docs/tickets/T09-issue-10.md) |
| Wave 4 | T11 / `#12` | 按张生成 Flow 图片并恢复部分成果 | [`docs/tickets/T11-issue-12.md`](./docs/tickets/T11-issue-12.md) |
| Wave 4 | T13 / `#14` | 从 AI Studio 网页接手并导入分析结果 | [`docs/tickets/T13-issue-14.md`](./docs/tickets/T13-issue-14.md) |
| Wave 4 | T16 / `#17` | 导出脱敏诊断并安全清理历史 | [`docs/tickets/T16-issue-17.md`](./docs/tickets/T16-issue-17.md) |
| Wave 5A | T10 / `#11` | 监管 Colab 长任务并保存检查点 | [`docs/tickets/T10-issue-11.md`](./docs/tickets/T10-issue-11.md) |
| Wave 5A | T12 / `#13` | 按报价生成和归档 Flow 视频 | [`docs/tickets/T12-issue-13.md`](./docs/tickets/T12-issue-13.md) |
| Wave 5A | T14 / `#15` | 在可核实的 Playground 会话中自动运行分析 | [`docs/tickets/T14-issue-15.md`](./docs/tickets/T14-issue-15.md) |
| Wave 5B | T15 / `#16` | 串联分析、四张参考图和 Colab 试跑 | [`docs/tickets/T15-issue-16.md`](./docs/tickets/T15-issue-16.md) |
| Wave 5B | T18 / `#19` | 验证本地安装、升级、回退和卸载 | [`docs/tickets/T18-issue-19.md`](./docs/tickets/T18-issue-19.md) |
| Wave 6 | T17 / `#18` | 验证预算内无需人工接手的三平台工作流 | [`docs/tickets/T17-issue-18.md`](./docs/tickets/T17-issue-18.md) |

### 最终可安装构建产物与复现命令

- 本地已最新生成的确定性产物（均已 `.gitignore`，可供用户按 [`docs/INSTALL_UPGRADE_ROLLBACK.md`](./docs/INSTALL_UPGRADE_ROLLBACK.md) 在隔离目录或授权主环境随时校验与安装）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` **2946.1 KiB**、单文件 `bin/panel.html` **434.5 KiB**，零外部 `node_modules`）
  - 确定性版本压缩包：`dist/ai-hub-0.1.0.zip`（**716.2 KiB**，7 个白名单文件，连续构建字节级一致 **`sha256=ab6c206814879fa6b0476f8cdff0c9d1a026f3374ef055c7ca05620108718ee3`**）
  - 校验清单：`dist/ai-hub-0.1.0.manifest.json`
- 完整复现命令：
  1. `npm run typecheck`
  2. 连续两次 `npm run build`（比对 `dist/ai-hub-0.1.0.zip` SHA-256 字节级一致）
  3. `npm run validate:plugin`
  4. `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`
  5. `npm test`

### 18/18 全量总验收证据（严格区分三类证据）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - 连续两次 `npm run build`（含随后 `npm test` 触发的第 3 次构建）：`dist/ai-hub-0.1.0.zip` SHA-256 完全一致（`ab6c206814879fa6b0476f8cdff0c9d1a026f3374ef055c7ca05620108718ee3`）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`：`valid: true`、`fileCount: 7`、`sensitiveHits: 0`、`errors: []`。
   - 全仓静态脱敏扫描（`src/`、`plugin/`、`scripts/`、`docs/`、`tests/`、`README.md`、`AGENTS.md`、`THIRD_PARTY_NOTICES.md`、`HANDOFF.md` 新增区段）：`SENSITIVE_HITS=0`、`USERNAME_HITS=0`。
2. **模拟 / 自动化测试验证（PASS — 158/158 通过，68 套件，0 失败，0 跳过，133.2s）**：
   - 单元测试（19 个文件，覆盖 T01–T18 全模块核心逻辑与 `AutonomyVerificationVerdict` 防伪门禁）；
   - 独立打包服务端 stdio MCP 与本地离线 `127.0.0.1` 无头 Chromium 集成测试（17 个文件，覆盖三重真实 OS 进程冷重启失联对账、零重复点击/生图/开机、管理版无损降级、安装/升级/回退/卸载隔离全生命周期）；
   - 本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（18 个文件，覆盖三标签页同源交互、双层自主徽标、四项真实门槛 `NOT_RUN` 展示、纯键盘操作及 `320px`/`375px`/`860px` 全标签页零水平溢出）；
   - 插件包白名单与确定性校验测试（1 个文件：`validate-package.test.ts`）。
3. **待授权实测（`NOT_RUN`）**：
   - **真实 Antigravity 桌面 App 主配置目录安装、`aux_pane` 真实加载与人工点击交互**：`NOT_RUN`（严守不擅自修改 `%USERPROFILE%\.gemini\config\` 红线）；
   - **真实在线三平台自主闭环终验（`realOnlineAutonomousVerified === false`）**：全部 4 项硬门槛均保持 **`NOT_RUN`**，详见下方检查表。

### 已验证能力 vs `NOT_RUN` 待授权真实在线小额闭环检查表

- **已通过自动化与严格校验闭环的能力**：插件原生打包与宿主 `--strict` 零警告校验、单文件 CSP 严格右侧栏、三平台只读探测与风险门禁、四级预算与原子预留/单次结算、暂停/恢复/取消/提前停机/宿主退出安全停派、失联重启对账与原产物补下载、Colab 短/长任务监管与检查点/强制释放、Flow 按张生图与按报价生视频及二进制核验、AI Studio 网页接手导入与本地 `127.0.0.1` 模拟 DOM 一次性许可自动分析、三平台串联（4 图互异硬门禁 + 交付清单）、脱敏诊断导出与保留用户产物的安全历史清理、隔离目录安装/备份升级/防重回退/未释放阻塞卸载。
- **待用户单独授权与设定独立小额测试预算后方可执行的 `NOT_RUN` 实测清单**：
  - [ ] **桌面主环境加载实测**：经用户授权后按 [`docs/INSTALL_UPGRADE_ROLLBACK.md`](./docs/INSTALL_UPGRADE_ROLLBACK.md) 安装 `dist/ai-hub-0.1.0.zip`，在真实 Antigravity 桌面端核验 `aux_pane` 渲染、高对比主题、人工按钮点击与对话/面板状态双向同步；
  - [ ] **前置门槛 1（`independent_test_budget`）**：为独立测试项目由用户在右侧栏「预算」页单独核准小额真实测试预算（绝不复用文档示例数字）；
  - [ ] **前置门槛 2（`aistudio_real_online_loop`）**：在用户已登录的真实非付费 `https://aistudio.google.com/prompts/new_chat` 核实普通会话 DOM 控件、付费徽标识别与单次受控小样本回读；
  - [ ] **前置门槛 3（`flow_real_online_loop`）**：在独立虚拟环境安装锁定版本 `gflow-cli==0.124.0`，完成小额按张核价生图并与 Flow 官方活动页核对实际分池扣用；
  - [ ] **前置门槛 4（`colab_real_online_loop`）**：在 Windows 上使用真实 `google-colab-cli` 完成最小 CPU 短脚本受监督校准、检查输出与 `usage` 扣用并经后端 `sessions` 核实彻底释放后，再由本人开启 `windowsExecutionVerified`；
  - [ ] **最终真实三平台串联小额实测**：待以上四项前置门槛全部通过后，再单次发起小额预算内三平台串联测试并归档脱敏 `delivery-manifest.json`，方可评估将真实在线自主状态由 `NOT_RUN` 升级为已实测。

### 未决风险与收官状态

- **未决风险**：真实外网页面改版（`aistudio.google.com` DOM 变化）、非官方 CLI（`gflow-cli`）接口变动或 Windows `google-colab-cli` 云端网络波动属于客观外部依赖风险；工程层已通过 Fail-Closed 门禁、双阶段核查与无损管理版降级（`paidApiFallbacks === 0`）兜底。
- **仓库状态**：18/18 本地收官完毕，无任何遗留后台进程；未执行 `git push`，等待主管审阅与后续用户授权决策。



## 2026-12-29 09:35 +08:00 · 当前交接 · 首次公开推送前全历史脱敏与授权本机 CLI 主环境安装状态同步

在首次公开推送远端 GitHub 仓库前，已完成本地仓库全历史脱敏清理与用户授权本机 CLI 主环境安装状态的诚实文档同步（全程严守红线：未修改 `plugin/` 目录，未触碰 `%USERPROFILE%\.gemini\config\`，未执行 `git push`）：

1. **全历史脱敏清理（0 个人路径 / 0 用户名 / 0 会话 ID 残留）**：
   - 使用确定性脚本配合 `git filter-branch -f --tree-filter` 重写 `main` 全量历史提交中 `HANDOFF.md` 与 `Gemini派工指南.md` 的早期本机绝对路径与会话标识，统一替换为 `<WORKSPACE_ROOT>`、`<USER_HOME>` 与 `<HISTORICAL_SESSION_ID>`；
   - 清理 `refs/original/` 与已合入 `main` 的全部旧本地 `feat/issue-*` 分支引用，执行 reflog 过期与 `git gc --prune=now`，确保全库仅保留脱敏后的 `refs/heads/main`；
   - 经全历史 `git log --all -p` 与全工作区静态复查，敏感词命中数为 `0`。
2. **用户授权本机主环境 CLI 安装状态同步（严格分级）**：
   - **已实测（经用户明确授权）**：主管已通过官方 `agy plugin install .\build\plugin` 完成安装至本机主插件目录（`%USERPROFILE%\.gemini\config\plugins\ai-hub`）；`agy plugin list` 与语言服务器 `GetAllPlugins` 均确认 `ai-hub 0.1.0` 为 `enabled`，组件为 `1 skill (ai-hub), 1 MCP server (ai-hub_hub)`；
   - **字节级产物一致性**：未修改 `plugin/` 下任何打包输入文件，`npm run build` 与 `npm run validate:plugin` 复核确认 `dist/ai-hub-0.1.0.zip` 的确定性 SHA-256 仍严格保持为 `ab6c206814879fa6b0476f8cdff0c9d1a026f3374ef055c7ca05620108718ee3`（与刚安装到本机的 `build/plugin` 字节级一致，`agy plugin validate --strict` 均为 0 error、0 warning）；
   - **仍严格保持 `NOT_RUN`**：
     - 真实 Antigravity 桌面窗口内 `aux_pane` 右侧栏人工渲染与点击交互核验：**`NOT_RUN`**；
     - 独立小额预算下的真实外部三平台（AI Studio 真实在线 `aistudio.google.com` / Flow 真实 `gflow-cli` / Colab 真实 Windows 云端算力）在线消费实测与真实三平台自主终验：**`NOT_RUN`**。
3. **当前状态**：`AGENTS.md`、`README.md`、`docs/INSTALL_UPGRADE_ROLLBACK.md` 与 `HANDOFF.md` 已同步提交至本地 `main` 分支，等待主管复核后执行用户授权的首次公开推送。
