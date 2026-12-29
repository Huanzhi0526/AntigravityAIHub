# Antigravity AI Hub 0.2.0 发布集成验收报告（Spec #20 · V01–V27）

本报告为 **Antigravity AI Hub v0.2.0**（[总规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) 及全部 27 张子票 `V01–V27` / Issues `#21–#47`）的统一发布验收与证据索引，严格遵守以下诚实分级与红线：

1. **禁止混淆验证层级**：严格区分 **受控离线自动化验证**、**本机只读与严格包校验**、**真实 Antigravity 桌面宿主交互与 5 人试用（`NOT_RUN`）** 以及 **真实外部三平台在线消费实测（`NOT_RUN`）**。
2. **禁止越权替代发布或消费授权**：本报告仅基于客观可复现证据给出结论，**不构成正式发布批准，亦不授予任何真实云端登录、上传、开机、生成或扣费权限**。
3. **全程脱敏**：零个人绝对路径、零真实账号/邮箱、零凭据/Cookie/Token、零真实账户余额。

---

## 1. 发布门禁结论（Release Gate Verdict）

| 评估维度 | 当前结论 | 说明与阻塞条件 |
|---|---|---|
| **代码整合与工程质量** | **PASS（全部 27/27 子票合入主干）** | `V01–V27`（Issues `#21–#47`）全部完成并合入本地 `main`；核心 SQLite Schema 稳定保持 **v5**（`005_global_toolbox_and_drafts`），全部 0.2 扩展表幂等自举，零核心迁移冲突。 |
| **静态类型检查与确定性打包** | **PASS** | `npm run typecheck` 通过；`npm run build` 确定性生成 `build/plugin/`、`dist/ai-hub-0.2.0.zip` 与 `dist/ai-hub-0.2.0.manifest.json`（两次构建字节级 SHA-256 100% 一致）。 |
| **宿主严格校验与脱敏包核验** | **PASS** | `npm run validate:plugin`（`agy plugin validate --strict --json` 对目录与 `.zip` 均 0 error / 0 warning / 0 notes，且逐文件 SHA-256 一致）；`verify-package` 确认 `valid: true`、`sensitiveHits: 0`。 |
| **全量自动化测试套件** | **PASS** | 涵盖单元测试、打包后独立服务端 stdio MCP 与 `127.0.0.1` 离线 Chromium 集成测试、无头 Chrome/Edge SEP-1865 桥接 UI 测试（含 `320/375/420/860/1000 px`、明暗双主题、`125%/150%` 缩放与 IME 稳定性）及插件包/发布门禁校验测试。 |
| **本机只读 CLI 对照** | **PASS（仅 Colab 只读）** | T02 / V09 已对照本机 `google-colab-cli 0.8.1` 只读查询（脱敏一致性核验通过）；未触发任何云端写入或开机。 |
| **真实 Antigravity 桌面宿主交互验收** | **`NOT_RUN`（阻塞正式宣称桌面就绪）** | 真机桌面窗口内空参冷启动、连续唤起、关闭重开、账号与工作区切换、输入中刷新及 `320–1000 px` / 明暗主题 / `125%–150%` 缩放人工实测尚未执行。 |
| **5 位陌生用户可用性试用** | **`NOT_RUN`（阻塞正式宣称可用性达标）** | 10 秒 / 30 秒 / 90 秒发现效率及 5/5 辨认模拟与真实扣用风险指标尚未在真实用户群执行。 |
| **主观语音自然度与角色区分度评审** | **`NOT_RUN`** | V21 配音仅完成容器可播放与参数一致性验证，主观人工试听未执行。 |
| **真实外部三平台最小闭环在线实测** | **`NOT_RUN`（阻塞正式宣称真实在线自动/消费可用）** | Colab 真实 Windows 云端算力开停与文件收发、Flow 隔离版 `gflow-cli v0.124.0` 真实核价生图生视频、AI Studio 真实在线 `aistudio.google.com` 9 类工具与跨平台自主最小闭环均未在真实预算下执行。 |

> **综合发布裁决（非授权）**：
> **`0.2.0` 已满足“隔离目录安装试用 / 自动化与严格打包全绿”标准，但正式对外发布（GA）与真实外部平台消费能力宣称仍受上述 4 项 `NOT_RUN` 实测门禁阻塞**。在用户另行授权并完成真机桌面交互、5 人陌生试用及独立小额测试预算下的真实平台逐项核验之前，任何未实测渠道严禁对外宣称“已支持真实直连执行”。

---

## 2. 全部 55 条用户故事（#20）证据映射表

> 缩写说明：`自动/受控 PASS` = 打包服务端 stdio / 单元测试 / 隔离假 CLI / 无头 Chromium SEP-1865 桥接测试通过；`本机只读 PASS` = 本机只读 CLI 脱敏对照通过；`真机/实测 NOT_RUN` = 真实桌面宿主、陌生用户或真实外部在线平台待实测。

| 故事编号 | 总规格 #20 用户故事摘要 | 落地工单 | Hub 公开接口 / 侧栏路径 | 自动化与只读测试证据 | 真机 / 实测状态 |
|---:|---|---|---|---|---|
| 1 | 初次打开即见三平台能做的事，不读手册即可开始 | V01, V03, V04, V27 | `hub_open({})` → 原生总览页三平台入口卡片 | `tests/ui/v01-global-toolbox-panel.test.ts`, `tests/ui/v03-native-four-tab-panel.test.ts`, `tests/ui/v04-capability-search-panel.test.ts` | 自动/受控 PASS；真机/5人试用 `NOT_RUN` |
| 2 | 不创建项目、不发消息即可手动操作工具 | V01, V06, V27 | `hub_open({})` 进入 `proj_000000000000` 全局工具箱 + 面板手动入口 | `tests/unit/v01-global-toolbox.test.ts`, `tests/integration/v01-global-toolbox-stdio.test.ts`, `tests/integration/v06-unified-budget-stdio.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 3 | 让 Agent 打开指定工具或任务并在右栏接着操作 | V03, V07, V27 | `hub_open({ tab, targetToolId, targetJobId })` | `tests/integration/v03-host-bridge-stdio.test.ts`, `tests/integration/v07-task-center-stdio.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 4 | 窄栏下看清标题、关键数字、单位与主按钮且无横向滚动 | V03, V27 | 原生四页 CSS 响应布局（`320/375/420/860/1000 px`、`125%/150%` 缩放） | `tests/ui/v03-native-four-tab-panel.test.ts` | 无头 Chromium PASS；真机 `NOT_RUN` |
| 5 | 全键盘完成搜索、选择、预估、执行与返回 | V03, V04, V27 | 键盘焦点环、Tab 顺序、回车触发、`Escape` 返回原位 | `tests/ui/v03-native-four-tab-panel.test.ts`, `tests/ui/v04-capability-search-panel.test.ts`, `tests/ui/lifecycle-panel-bridge.test.ts` | 无头 Chromium PASS；真机 `NOT_RUN` |
| 6 | 重开侧栏找回运行状态与已保存草稿 | V01, V03, V18, V27 | `global_drafts` / `hub_open` 重开恢复活动页与任务状态 | `tests/integration/v01-global-toolbox-stdio.test.ts`, `tests/ui/v03-native-four-tab-panel.test.ts`, `tests/ui/v18-aistudio-handoff-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 7 | 区分实测、估计、本机计数、未知和过期数据 | V02, V09, V18, V27 | `usageSource` / Colab 5 态数据状态 / AI Studio 网页 vs 本机计数 | `tests/unit/v09-colab-usage-and-runtimes.test.ts`, `tests/unit/v18-aistudio-session-handoff.test.ts`, `tests/ui/v09-colab-panel.test.ts` | 自动/受控 PASS；本机 Colab 只读 PASS；真机 `NOT_RUN` |
| 8 | 一个平台失联时照常使用其他平台工具 | V03, V04, V27 | `AdapterRegistry` 故障隔离 + 侧栏单平台错误横幅不阻断他页 | `tests/unit/v04-capability-search.test.ts`, `tests/ui/v03-native-four-tab-panel.test.ts`, `tests/ui/v04-capability-search-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 9 | 无工作区时保存到可配置工具箱目录并支持另存 | V05 | `hub_artifacts` 默认工具箱保存目录与 `copy_artifact` 另存 | `tests/unit/v05-workspace-and-storage.test.ts`, `tests/integration/v05-workspace-storage-stdio.test.ts`, `tests/ui/v05-workspace-storage-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 10 | 单个成果复制到当前工作区，保留原件且不改默认位置 | V05 | `hub_artifacts(action="copy_artifact")`（`.part` + SHA-256 原子复制） | `tests/unit/v05-workspace-and-storage.test.ts`, `tests/integration/v05-workspace-storage-stdio.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 11 | 仅为本次任务关联可信工作区，明确输入/脚本/输出归属 | V05 | `task_workspace_bindings` 按任务绑定工作区，严禁默认全目录放权 | `tests/unit/v05-workspace-and-storage.test.ts`, `tests/integration/v05-workspace-storage-stdio.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 12 | 发送前看清选中文件、目标账号与接收平台控制外发范围 | V05, V08, V19 | 外发前文件清单/账号/接收平台披露、软链接逃逸与敏感文件拦截 | `tests/unit/v05-workspace-and-storage.test.ts`, `tests/unit/v19-gemini-multiturn-chat.test.ts`, `tests/ui/v19-gemini-chat-panel.test.ts` | 自动/受控 PASS；真实外发 `NOT_RUN` |
| 13 | 切换工作区时保持原任务资源归属、预算和输出位置不串目录 | V05, V07 | `task_workspace_bindings` 与 `job_origin_meta` 隔离绑定 + 迟到响应过滤 | `tests/integration/v05-workspace-storage-stdio.test.ts`, `tests/ui/v03-native-four-tab-panel.test.ts`, `tests/ui/v05-workspace-storage-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 14 | 无法识别工作区时继续使用全局工具，仅用文件时处理目录 | V01, V05 | `proj_000000000000` 全局工具箱无工作区可用 | `tests/unit/v01-global-toolbox.test.ts`, `tests/integration/v05-workspace-storage-stdio.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 15 | 升级后找回旧项目历史、产物、预留和实例，不丢数据不扩权 | V25, V27 | `prepareUpgrade`（v4 迁移前先备份）→ `runUpgrade`（v5）→ 旧项目保持独立 | `tests/unit/v25-upgrade-rollback-settings.test.ts`, `tests/integration/v25-lifecycle-v4-to-v5-stdio.test.ts`, `tests/plugin/v27-release-acceptance.test.ts` | 隔离目录 PASS；主桌面升级 `NOT_RUN` |
| 16 | 查看 Colab 总 CU、消耗速率、采样时间和活动实例 | V09 | `hub_status` / Colab 页 5 态指标、真实历史点与三态实例归属 | `tests/unit/v09-colab-usage-and-runtimes.test.ts`, `tests/integration/v09-colab-readonly-stdio.test.ts`, `tests/ui/v09-colab-panel.test.ts` | 本机 Colab 只读 PASS；真机 `NOT_RUN` |
| 17 | 按实际供应选择 CPU/GPU/TPU/高内存并单独开机 | V10 | `colab:provision_runtime`（无脚本独立开机、`highMem` 与硬件目录） | `tests/unit/v10-colab-standalone-runtime.test.ts`, `tests/integration/v10-colab-standalone-stdio.test.ts`, `tests/ui/v10-colab-standalone-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 18 | 启动前看清费率上界、最长时限、回收余量与预计占用 | V06, V10 | `hub_plan` Colab 费率上界、最长时限、回收余量与预估明细 | `tests/unit/v10-colab-standalone-runtime.test.ts`, `tests/unit/v06-unified-budget-auth.test.ts` | 自动/受控 PASS；真实云端 `NOT_RUN` |
| 19 | 在指定实例运行脚本或 Notebook，查看日志、输出和检查点 | V12 (承接 T09/T10) | `reuseRuntimeId` 脚本/Notebook 执行、增量日志与检查点监控 | `tests/unit/v12-colab-runtime-reuse.test.ts`, `tests/unit/colab-long-job.test.ts`, `tests/integration/colab-long-job-stdio.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 20 | 浏览、上传和下载指定运行时文件并验证结果 | V11 | `colab_file_transfers` 浏览/上传/`.part`+SHA-256 校验下载（`execCount=0`） | `tests/unit/v11-colab-file-transfer.test.ts`, `tests/integration/v11-colab-files-stdio.test.ts`, `tests/ui/v11-colab-files-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 21 | 手动开机后交给 Agent 并指定用完是否释放，免重复开机或误停 | V12, V26 | `colab_runtime_handoffs` + `reuseRuntimeId`（`newCalls=0`、`keep_for_user`/`release_after_run`） | `tests/unit/v12-colab-runtime-reuse.test.ts`, `tests/integration/v12-colab-reuse-stdio.test.ts`, `tests/integration/v26-cross-platform-e2e.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 22 | 分清中断作业、重启内核与释放实例，选择最小影响操作 | V12 | `hub_control` 区分 `interrupt_job` / `restart_kernel` 诚实探测与 `early_stop_runtime` | `tests/unit/v12-colab-runtime-reuse.test.ts`, `tests/ui/v12-colab-reuse-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 23 | 提前释放前核对实例、关联任务与未保存内容防误停 | V10, V12 | `early_stop_runtime` 归属核验与未保存内容/关联任务确认门禁 | `tests/unit/v10-colab-standalone-runtime.test.ts`, `tests/unit/worker-control-supervision.test.ts`, `tests/ui/v10-colab-standalone-panel.test.ts` | 自动/受控 PASS；真实云端 `NOT_RUN` |
| 24 | 看到后端确认释放结果，未确认时持续提醒不标完成 | V10, V12, V27 | `verify_release` 查后端 `sessions`，未核实持久化 `RELEASE_PENDING` 告警 | `tests/unit/v10-colab-standalone-runtime.test.ts`, `tests/unit/colab-short-job.test.ts`, `tests/unit/v12-colab-runtime-reuse.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 25 | Flow 输入提示词、参考图并选模型/画幅/数量直接生图 | V13 | Flow 图片模式零消费预估与逐张生成（`Nano Banana`/`Pro`/`imagen-4`） | `tests/unit/v13-flow-image-workflow.test.ts`, `tests/integration/v13-flow-image-stdio.test.ts`, `tests/ui/v13-flow-image-panel.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 26 | 原图基础上改图、局部编辑、放大或提取素材，保留原件与版本 | V14 | `flow_image_versions` 不可覆盖原图谱系 + 5 类编辑路由 + SVG XSS 防护 | `tests/unit/v14-flow-image-edit.test.ts`, `tests/integration/v14-flow-image-edit-stdio.test.ts`, `tests/ui/v14-flow-image-edit-panel.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 27 | 用文字、图片、首尾帧或角色参考生成视频 | V15 | Flow 视频四输入模式与兼容矩阵（`text_to_video`/`image_to_video`/`first_last_frame`/`character_reference`） | `tests/unit/v15-flow-video-spec-pricing.test.ts`, `tests/integration/v15-flow-video-stdio.test.ts`, `tests/ui/v15-flow-video-panel.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 28 | 按时长、模型和分辨率组合看到独立报价，不套用图片或其他规格价 | V15 | `specKey` 组合绑定报价、变价/换号/过期拦截、MP4/WebM 容器检验 | `tests/unit/v15-flow-video-spec-pricing.test.ts`, `tests/unit/flow-video-generation.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 29 | 延长或修改片段、提取帧、组织场景并预览导出 | V16, V27 | `flow_video_versions`/`scenes`/`clips` 分层本机 0 积分抽帧编排导出 vs 网页接手 vs 云端重生成 | `tests/unit/v16-flow-video-scenes.test.ts`, `tests/integration/v16-flow-video-scenes-stdio.test.ts`, `tests/ui/v16-flow-video-scenes-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 30 | 批量任务逐项展示已生成、待核对、未开始，部分失败保已有成果 | V13, V17 | `FlowRecoverySummary` 逐项状态展示与部分失败不丢前序产物 | `tests/unit/v13-flow-image-workflow.test.ts`, `tests/unit/v17-flow-reconcile-recovery.test.ts`, `tests/ui/v17-flow-reconcile-panel.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 31 | 仅补下载缺失或损坏文件，绝不重新生成和重复扣用 | V16, V17, V26 | `hub_control(action="redownload_artifact")` `.part`+SHA-256 补取（`regenerateCalls=0`） | `tests/unit/v17-flow-reconcile-recovery.test.ts`, `tests/integration/v17-flow-reconcile-stdio.test.ts`, `tests/integration/v26-cross-platform-e2e.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 32 | 区分每日、月度、其他积分池与次数限制，不动用未授权来源 | V06, V13, V15 | 积分池白名单 + `image_count`/`video_count` 双重约束，禁换池 | `tests/unit/v13-flow-image-workflow.test.ts`, `tests/unit/flow-adapter.test.ts`, `tests/unit/v06-unified-budget-auth.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 33 | 按「生图」「配音」「推理」等用途搜索找到适用模型和操作 | V04, V21, V23 | `evaluateCapabilityCatalog` 18 项能力用途索引 + 总览/AI Studio 统一搜索 | `tests/unit/v04-capability-search.test.ts`, `tests/integration/v04-capability-search-stdio.test.ts`, `tests/ui/v04-capability-search-panel.test.ts` | 自动/受控 PASS；5人试用 `NOT_RUN` |
| 34 | 选 Gemini 模型、指令、图片/文档多模态分析并连续追问 | V19 | `hub_app_aistudio_chat` 多轮会话、三渠道分离、变更分支保护 | `tests/unit/v19-gemini-multiturn-chat.test.ts`, `tests/integration/v19-gemini-chat-stdio.test.ts`, `tests/ui/v19-gemini-chat-panel.test.ts` | 受控离线 PASS；真实在线 `NOT_RUN` |
| 35 | AI Studio 用 Nano Banana 生图和连续改图，保留原图与版本 | V20, V27 | `hub_app_aistudio_image`（锁定 `aistudio_web`，`v0→v1→v2` 谱系不覆盖） | `tests/unit/v20-aistudio-nano-banana.test.ts`, `tests/integration/v20-aistudio-nano-banana-flow.test.ts`, `tests/ui/v20-aistudio-image-panel.test.ts` | 受控离线 PASS；真实在线 `NOT_RUN` |
| 36 | 按条件比较方案或分类、评分，得到可解释可复查结果 | V23 | `hub_app_aistudio_reasoning` 区分普通推理与专门决策示例（`Gemini Decision` 非门槛） | `tests/unit/v23-aistudio-reasoning-tools.test.ts`, `tests/integration/v23-aistudio-reasoning-flow.test.ts`, `tests/ui/v23-aistudio-reasoning-panel.test.ts` | 受控离线 PASS；真实在线 `NOT_RUN` |
| 37 | 选单人/多人、角色音色与朗读风格试听和保存配音 | V21, V27 | `hub_app_aistudio_speech`（`planHash` 预览、WAV/MP3/OGG 核验、失败保脚本） | `tests/unit/v21-aistudio-speech.test.ts`, `tests/integration/v21-aistudio-speech-flow.test.ts`, `tests/ui/v21-aistudio-speech-panel.test.ts` | 容器/受控 PASS；人工试听与真实在线 `NOT_RUN` |
| 38 | 录音转写、摘要和提取时间点并从结论回到原片段 | V22 | `hub_app_aistudio_audio`（路径/魔数/时长预检、严格 `[0, durationMs]` 时间点、缺界标未知） | `tests/unit/v22-aistudio-audio.test.ts`, `tests/integration/v22-aistudio-audio-flow.test.ts`, `tests/ui/v22-aistudio-audio-panel.test.ts` | 受控离线 PASS；真实在线 `NOT_RUN` |
| 39 | 按可用权限使用 Lyria 音乐与 AI Studio 视频能力统一管理 | V24, V27 | `aistudio_experiment_records` 音乐/视频条目（明分网页会员 vs 开发者 API vs Flow） | `tests/unit/v24-aistudio-media-experiments.test.ts`, `tests/integration/v24-aistudio-media-flow.test.ts`, `tests/ui/v24-aistudio-experiments-panel.test.ts` | 矩阵/草稿 PASS；真实在线 `NOT_RUN` |
| 40 | 按模型能力使用搜索、结构化输出、函数调用和代码执行 | V23 | 模型切换移除不兼容参数/工具、Schema 校验导出、引用追踪与禁扩权 | `tests/unit/v23-aistudio-reasoning-tools.test.ts`, `tests/integration/v23-aistudio-reasoning-flow.test.ts` | 受控离线 PASS；真实在线 `NOT_RUN` |
| 41 | 找到 Live、Build、Agents 等实验入口并看清条件与边界 | V24, V27 | 5 项实验可用性矩阵、硬禁自动设备/部署/发布、不把链接当直连 | `tests/unit/v24-aistudio-media-experiments.test.ts`, `tests/integration/v24-aistudio-media-flow.test.ts`, `tests/ui/v24-aistudio-experiments-panel.test.ts` | 矩阵/门禁 PASS；真实在线 `NOT_RUN` |
| 42 | 网页接手保留草稿、附件清单与会话关联，导入后继续原任务 | V18 | `hub_handoff` 四态核验、草稿持久化、四重防注入导入与单次幂等推进 | `tests/unit/v18-aistudio-session-handoff.test.ts`, `tests/integration/v18-aistudio-handoff-stdio.test.ts`, `tests/ui/v18-aistudio-handoff-panel.test.ts` | 受控离线 PASS；真实在线 `NOT_RUN` |
| 43 | 一句话委托跨平台任务，授权范围内自动按依赖执行 | V26, V27 | `hub_plan` / `hub_submit` + `src/workflow/cross-platform-orchestrator.ts` | `tests/unit/v26-cross-platform-verdict.test.ts`, `tests/integration/v26-cross-platform-e2e.test.ts`, `tests/integration/workflow-zero-handoff-e2e-stdio.test.ts` | 受控多进程 PASS；真实三平台 `NOT_RUN` |
| 44 | 仅把选定文件、消息或实例交给 Agent，保护其余私密内容 | V08, V12, V19, V26 | `hub_app_agent_share` 4 选 2 / 单条回答交接、`grantsNewSpendAuth = 0`、支持收回 | `tests/unit/v08-selective-agent-handoff.test.ts`, `tests/integration/v08-agent-share-stdio.test.ts`, `tests/ui/v08-agent-share-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 45 | 从手动与 Agent 两端看到同一任务的来源、进度、用量和结果 | V07, V26 | `job_origin_meta` + 全局任务中心 4 维筛选与双端状态一致 | `tests/unit/v07-task-center-control.test.ts`, `tests/integration/v07-task-center-stdio.test.ts`, `tests/ui/v07-task-center-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 46 | 暂停/恢复/取消时看清仍会发生的在途消耗以决定是否另行停机 | V07, V10, V26 | `hub_control` 暂停仅阻新派发并提示在途消耗/已保成果，继续监管回收 | `tests/unit/v07-task-center-control.test.ts`, `tests/integration/v07-task-center-stdio.test.ts`, `tests/ui/v07-task-center-panel.test.ts` | 自动/受控 PASS；真实云端 `NOT_RUN` |
| 47 | 未授权时先保存草稿和零消费预估（不上传、不预留、不提交） | V01, V02, V06, V18 | `hub_plan` `zeroSpendAudit` + `global_drafts` 零上传/零预留/零外调 | `tests/unit/v02-execution-channel-truth.test.ts`, `tests/unit/v06-unified-budget-auth.test.ts`, `tests/integration/v06-unified-budget-stdio.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 48 | 手动与 Agent 共享账号上限并按需收紧工作区/单任务限额 | V06 | SQLite 跨进程原子预留（两端争用最后 1 份只放行 1 项） | `tests/unit/v06-unified-budget-auth.test.ts`, `tests/integration/v06-unified-budget-stdio.test.ts`, `tests/ui/v06-unified-budget-panel.test.ts` | 自动/受控 PASS；真实消费 `NOT_RUN` |
| 49 | 看清已用、在途、可用及不足的具体单位便于报价变化时调整 | V06 | `effectiveBottleneck` / `shortfallHintDisplay` 分单位显示禁跨单位换算 | `tests/unit/v06-unified-budget-auth.test.ts`, `tests/ui/v06-unified-budget-panel.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 50 | 本人亲自确认提额、换号与扩权，并可立即收紧或撤销 | V05, V06 | `hub_policy` 提案 + 面板 `hub_app_confirm_policy`（屏蔽 `challengeToken`）+ 即时撤权 | `tests/unit/policy-and-budget.test.ts`, `tests/unit/v06-unified-budget-auth.test.ts`, `tests/ui/policy-panel-bridge.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 51 | 分清演示、网页接手与真实执行及同名模型所属平台 | V02, V04, V13, V20, V27 | `executionTruth`、`CHANNEL_CHANGED`、同名组（`Nano Banana`/`Veo`）分列禁补扣 | `tests/unit/v02-execution-channel-truth.test.ts`, `tests/integration/v02-execution-channel-stdio.test.ts`, `tests/ui/v02-execution-channel-panel.test.ts` | 自动/受控 PASS；5人试用 `NOT_RUN` |
| 52 | 失联先核对原任务，仅确认未提交才重试对应项防双扣 | V17, V18, V26 | `reconcileOnStartup` + `hub_control(reconcile / retry_unsubmitted)` | `tests/unit/v17-flow-reconcile-recovery.test.ts`, `tests/integration/reconcile-recovery-stdio.test.ts`, `tests/integration/v26-cross-platform-e2e.test.ts` | 自动/受控 PASS；真实平台 `NOT_RUN` |
| 53 | 打开真实产物并核对每步来源、用量和资源终态 | V26, V27 | `delivery-manifest.json` + 四层防伪裁决 + 侧栏交付清单与资源状态 | `tests/unit/v26-cross-platform-verdict.test.ts`, `tests/integration/v26-cross-platform-e2e.test.ts`, `tests/ui/v26-cross-platform-panel.test.ts` | 受控多进程 PASS；真实三平台 `NOT_RUN` |
| 54 | 在设置里检查依赖、导出脱敏诊断、清理历史与升级预检不扰日常 | V25, V27 | 设置 → 维护区集中承载；日常四页零工程验收矩阵与 `NOT_RUN` 墙 | `tests/unit/v25-upgrade-rollback-settings.test.ts`, `tests/ui/v25-settings-maintenance-panel.test.ts`, `tests/ui/lifecycle-panel-bridge.test.ts` | 自动/受控 PASS；真机 `NOT_RUN` |
| 55 | 平台更新后持续扩展可用功能并看清未开放原因与复测条件 | V04, V24, V27 | `extraDescriptors` 动态扩展 + 逐项 `blockedReason`/`retestCondition` | `tests/unit/v04-capability-search.test.ts`, `tests/plugin/v27-release-acceptance.test.ts` | 自动/受控 PASS；真实平台复核 `NOT_RUN` |

---

## 3. 11 组验收场景分层结果矩阵（#20 Testing Decisions）

| # | 验收场景 | 离线 / 受控自动化（含无头 Chromium） | 本机只读 / 严格打包校验 | 真实桌面 / 5 人试用 | 真实单平台 / 跨平台在线实测 |
|---:|---|---|---|---|---|
| 1 | **首次打开和重开** | **PASS**：空参、有/无工作区均直入全局工具箱；连续 `hub_open` 复用面板无重复任务；消除已连接面板 `text_only` 误报，纯文本客户端保留完整摘要（`v01-*`, `v03-*`） | **PASS**：独立打包服务端 `build/plugin/bin/ai-hub-server.mjs` stdio 实测通过 | **`NOT_RUN`**：真实 Antigravity 桌面冷启动、重复唤起与重开待人工核验 | N/A |
| 2 | **真机与可读性** | **PASS**：无头 Chrome/Edge 覆盖 `320/375/420/860/1000 px`、明暗双主题、`125%/150%` 缩放零横向溢出；`375×760` 首屏导航 `<=125px` 见三平台；全键盘可达；轮询中 IME 合成/焦点/选区/`scrollTop` 零丢失（`v03-native-four-tab-panel.test.ts`） | **PASS**：单文件 `panel.html` 满足默认严格 CSP 且 `<10 MiB` | **`NOT_RUN`**：真实 Antigravity 宿主 `aux_pane` 字体、缩放与输入法待真机核验 | N/A |
| 3 | **陌生用户试用** | N/A（不可用自动化替代真人认知测试） | N/A | **`NOT_RUN`**：5 位未参与开发者（10s 发现双入口、30s 找算力/生图/聊天、90s 预估或识别阻塞、5/5 辨认演示 vs 真实扣用风险）尚未执行 | N/A |
| 4 | **功能发现** | **PASS**：搜索「配音」「生图」「推理」准确直达；18 项能力逐项输出平台提供/账号可用/手动/Agent 状态、阻塞与复测条件；单平台离线不阻断其余平台（`v04-*`, `v27-*`） | **PASS**：`CAPABILITY_CATALOG_DESCRIPTORS` 静态与动态评估核验通过 | **`NOT_RUN`**（同场景 3） | **`NOT_RUN`**：真实账号逐项平台可见性复核未执行 |
| 5 | **工作区与交接** | **PASS**：单次复制不改默认保存位置；手动开机后 Agent 复用 `newCalls=0`；4 选 2 只共享 2 张且 `grantsNewSpendAuth=0`；切换工作区与乱序响应不串数据；撤权立即拦截外发（`v05-*`, `v08-*`, `v12-*`, `v26-*`） | **PASS**：打包服务端跨进程 stdio 实测通过 | **`NOT_RUN`**：真实桌面多窗口切换工作区待实测 | **`NOT_RUN`** |
| 6 | **预算与渠道** | **PASS**：`hub_plan` 零上传/零预留/零提交；手动与 Agent 并发争用最后 1 份额度仅放行 1 项；涨价/换号/超额/渠道漂移（`CHANNEL_CHANGED`）拦截；演示零真调；同名模型不跨渠道补扣（`v02-*`, `v06-*`, `v13-*`, `v20-*`） | **PASS**：跨进程 SQLite 锁竞争集成测试通过 | **`NOT_RUN`** | **`NOT_RUN`**：真实扣费与账单核对未执行 |
| 7 | **Colab** | **PASS**：隔离假 CLI 覆盖独立开机（`V10`）、文件校验收发（`V11`）、手动复用与中断/重启探测（`V12`）、短/长任务与检查点（`T09`/`T10`）、异常路径释放核验与 `RELEASE_PENDING` 持续提醒 | **PASS（仅只读）**：本机 `google-colab-cli 0.8.1` 脱敏只读查询一致（`V09`/`T02`） | **`NOT_RUN`** | **`NOT_RUN`**：真实 Windows 云端开机、运行与停机释放未执行 |
| 8 | **Flow** | **PASS**：隔离假 CLI 覆盖图片/视频真实容器校验、`specKey` 防复用报价、编辑/场景本机 0 积分与网页/云端分层、第 3 张失联保前 2 张与预留并暂停第 4 张、找回仅补下载（`regenerateCalls=0`）（`v13–v17`） | **PASS**：打包服务端 + 隔离假 `gflow` 子进程全通过 | **`NOT_RUN`** | **`NOT_RUN`**：真实 `gflow-cli v0.124.0` 账号核价与消费未执行 |
| 9 | **AI Studio** | **PASS**：受控离线覆盖四态核验与网页接手（`V18`）、多轮追问（`V19`）、Nano Banana 连续改图（`V20`）、配音（`V21`）、录音转写与时间点（`V22`）、推理/工具（`V23`）、音乐/视频/实验矩阵（`V24`）；付费/换号零自动提交；错导入阻断、正确导入单次接续 | **PASS**：默认 `bridge=null` 保持 `handoff_required`，零付费 API 回退 | **`NOT_RUN`**（含 V21 主观语音试听 `NOT_RUN`） | **`NOT_RUN`**：真实在线 `aistudio.google.com` 网页接手与 9 类工具逐账号实测未执行 |
| 10 | **三平台协作** | **PASS**：多进程受控验证 Flow 4 选 2 → V08 交接 → Gemini 分析 → Colab 复用手动实例（`newCalls=0`），以及自主 4 图门禁（未齐 0 开机）、四类故障含冷重启零重投恢复、交付清单与四层防伪裁决（`v26-*`, `workflow-*`） | **PASS**：打包服务端跨进程端到端验证通过 | **`NOT_RUN`** | **`NOT_RUN`**：真实三平台最小闭环自主运行未执行（`realOnlineAutonomousVerified = false`） |
| 11 | **升级与回退** | **PASS**：`0.1.0 (v4) → 0.2.0 (v5)` 迁移前先备份、同名项目不合并、旧权限不扩至全局、失败进 `MIGRATION_LOCKDOWN` 拒绝盲覆盖回退、重启先对账 0 重复派发、清理保护未决项、`RELEASE_PENDING` 拦截静默卸载且零删用户文件与外部凭据（`v25-*`, `lifecycle-*`, `v27-*`） | **PASS**：`agy plugin validate --strict --json` 0 错误 0 警告；确定性 ZIP + manifest SHA-256；`verify-package` 零敏感泄露 | **`NOT_RUN`**：真实主桌面环境安装加载与卸载人工操作待执行 | N/A |

---

## 4. 三平台全量能力覆盖、渠道与缺口盘点（18 项主能力 + 5 项实验子项）

> 严格口径：**除 Colab 本机只读查询（`colab:usage`）外，其余所有写入、生成、开机、文件传输与网页直连操作在真实外部平台均尚未实测，默认按诚实降级策略展示阻塞原因与复测条件，绝不向用户或 Agent 虚报为“已真实直连可用”。**

### 4.1 Google Colab（4 项能力）

| 能力 ID | 功能名称 | 默认/离线状态 | 手动支持（受控验证） | Agent 支持（受控验证） | 真实平台缺口与复测条件 |
|---|---|---|---|---|---|
| `colab:usage` | 算力与会话查看 | 本机只读已对照（`google-colab-cli 0.8.1`） | 直接查询（只读） | 直接查询（只读） | 已完成本机只读脱敏对照；桌面真机展示待核验 |
| `colab:runtime` | 独立启动与释放运行时 | 默认只读锁定（`windowsExecutionVerified=false`） | 隔离假 CLI 已验（V10） | 隔离假 CLI 已验（V10/V12） | **缺口**：真实 Windows 云端开机与后端 `sessions` 释放实测 `NOT_RUN`。复测：授权独立小额 CU 预算并完成 Windows 校准 |
| `colab:script` | 脚本与 Notebook 运行 | 默认只读锁定 | 隔离假 CLI 已验（T09/T10/V12） | 隔离假 CLI 已验（V12/V26） | **缺口**：真实云端执行、检查点拉取及 `interrupt_job`/`restart_kernel` 真实 CLI 子命令探测 `NOT_RUN` |
| `colab:files` | 运行时文件浏览与传输 | 默认只读锁定（Drive 归档硬关） | 隔离假 CLI 已验（V11） | 隔离假 CLI 已验（V11/V26） | **缺口**：真实 Windows `colab` CLI 文件列表与大文件收发 SHA-256 实测 `NOT_RUN` |

### 4.2 Google Flow（5 项能力）

| 能力 ID | 功能名称 | 默认/离线状态 | 手动支持（受控验证） | Agent 支持（受控验证） | 真实平台缺口与复测条件 |
|---|---|---|---|---|---|
| `flow:image` | 文生图与参考生图 | 未装隔离 `gflow-cli` 时降级修复提示 | 隔离假 CLI 已验（T11/V13） | 隔离假 CLI 已验（V13/V26） | **缺口**：隔离版 `gflow-cli v0.124.0` 真实登录、官网余额对照与按张扣分实测 `NOT_RUN`；与 AI Studio `Nano Banana` 严格分渠道 |
| `flow:image_edit` | 原图编辑与放大提取 | 仅网页接手 / 受控本地谱系管理 | 路由+网页导入已验（V14） | 禁止未核实编辑命令直跑 | **缺口**：Flow 网页编辑次数上限、放大与 SVG 提取真实回读 `NOT_RUN` |
| `flow:video` | 视频生成（Veo 四输入） | 未核价或 `AI_HUB_FLOW_VIDEO_DISABLED` 时阻断 | 隔离假 CLI 已验（T12/V15） | 隔离假 CLI 已验（V15） | **缺口**：真实四维组合核价、排队等待、MP4/WebM 下载及取消不盲退款实测 `NOT_RUN`；与 AI Studio `Veo` 严格分渠道 |
| `flow:video_edit` | 视频编辑与场景交付 | 本地 0 积分抽帧编排 / 网页编辑 / 云端重生成分层 | 本机编排与分层门禁已验（V16） | 仅开放已核实只读/本地与核价路径 | **缺口**：Flow Scenebuilder 网页延长/修改真实回读与报价 `NOT_RUN` |
| `flow:assets` | 素材与交付管理 | 本地记录只读可见；远端补下载需连接 | 补下载 0 重生成已验（V17） | 失联对账与补下载已验（V17/V26） | **缺口**：真实远端 `media status` / `media download` 断线恢复实测 `NOT_RUN` |

### 4.3 Google AI Studio（9 类用途能力 + V24 5 项实验细项）

| 能力 ID | 功能名称 | 生产默认状态 | 手动 / Agent 受控验证 | 真实在线缺口与复测条件 |
|---|---|---|---|---|
| `aistudio:chat` | 对话与分析（Gemini 多轮） | 默认 `bridge=null` → 草稿 + 人工网页接手（零付费 API） | 多轮/附件预检/分支/导入已验（V18/V19） | 真实在线 `aistudio.google.com` 非付费核验与多轮回读 `NOT_RUN` |
| `aistudio:image` | Nano Banana 生图与连续改图 | 草稿 + 网页接手（严格锁定 `aistudio_web`） | 连续两次改图不覆原图已验（V20） | 真实网页生图限额、下载回读及与 Flow 渠道独立核验 `NOT_RUN` |
| `aistudio:reasoning` | 推理与决策（含 `Gemini Decision` 示例） | 草稿 + 网页接手（普通推理与专用决策分列） | 模型切换清冲突参数、决策非发布门槛已验（V23） | 账号实际可见思考/决策模型与计费边界实测 `NOT_RUN` |
| `aistudio:speech` | 语音合成（单人/多人配音） | 草稿 + 网页接手 | `planHash` 预览、WAV/MP3/OGG 校验已验（V21） | 真实 `generate-speech` 网页音色/长度限制及**人工主观语音试听**均 `NOT_RUN` |
| `aistudio:audio` | 音频理解（录音转写与时间点） | 草稿 + 预检清单（未授权零上传） | 魔数/时长预检、严格时间点范围校验已验（V22） | 真实网页大音频上传限额与时间点准确度实测 `NOT_RUN` |
| `aistudio:tools` | 开发与工具（搜索/JSON/函数/代码） | 草稿 + 网页接手（严禁函数/代码扩权） | Schema 校验、引用追踪与禁扩权已验（V23） | 真实 Playground 工具开关导出与计费核验 `NOT_RUN` |
| `aistudio:music` | 音乐创作（Lyria） | V24 实验矩阵：草稿 / 网页查看（禁付费回退） | 矩阵与策略门禁已验（V24） | 账号地区 Lyria 网页权限、音频导出与计费实测 `NOT_RUN` |
| `aistudio:video` | AI Studio 视频创作与理解 | V24 实验矩阵：草稿 / 网页查看（禁自动跳 Flow） | 矩阵与防跨平台门禁已验（V24） | 网页会员视频权限 vs 开发者 API 边界实测 `NOT_RUN` |
| `aistudio:experiments` | 实时交互与开发实验（Live / Build / Agents） | V24 5 项矩阵细项（Live 实时、Build 原型、Agents 实验）：硬锁麦克风/摄像头/部署/发布 | 5 项条件/权限/风险拦截与禁把链接当直连已验（V24） | Live 设备授权、Build/Agents 项目计费与安全退出实测 `NOT_RUN` |

---

## 5. 待执行真机与 5 人陌生试用核验表（当前 `NOT_RUN`）

### 5.1 真实 Antigravity 桌面宿主核验表（`NOT_RUN`）

> 严禁脚本自动修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。建议先在独立测试工作区 `.agents/plugins/ai-hub/` 放入 `build/plugin/`，再由用户按项勾选实测：

- [ ] (`NOT_RUN`) **空参冷启动**：从侧栏「＋」打开 AI Hub，无需建项目直接进入总览并可见三平台入口。
- [ ] (`NOT_RUN`) **连续唤起与关闭重开**：对话中连续调用两次 `hub_open` 复用同一右侧栏无重复任务；关闭再重开恢复活动页与草稿；已连接时不误报 `text_only`。
- [ ] (`NOT_RUN`) **宽度、主题与缩放**：在 `320 / 375 / 420 / 860 / 1000 px`、明暗双主题与 Windows `125% / 150%` 缩放下无关键标题/数字/单位/主按钮截断及横向滚动。
- [ ] (`NOT_RUN`) **账号/工作区切换与输入中刷新**：中文输入法拼写期间后台轮询不丢字、不跳焦、不重置选区与滚动；切换工作区不串原任务归属与输出目录。

### 5.2 5 位陌生用户可用性试用记录表（`NOT_RUN`）

| 试用者 | 10 秒内发现手动与 Agent 双用法 | 30 秒内找到算力、生图、聊天入口 | 90 秒内完成预估或准确指出阻塞原因 | 辨认演示 vs 真实扣用风险 | 当前状态 |
|---|---|---|---|---|---|
| 试用者 #1 | — | — | — | — | `NOT_RUN` |
| 试用者 #2 | — | — | — | — | `NOT_RUN` |
| 试用者 #3 | — | — | — | — | `NOT_RUN` |
| 试用者 #4 | — | — | — | — | `NOT_RUN` |
| 试用者 #5 | — | — | — | — | `NOT_RUN` |
| **达标门槛（#20）** | `>= 4 / 5` | `>= 4 / 5` | `>= 4 / 5` | `5 / 5` | **当前总体：`NOT_RUN`** |
