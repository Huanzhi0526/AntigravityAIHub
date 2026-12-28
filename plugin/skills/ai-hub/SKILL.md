---
name: ai-hub
description: 当用户需要打开 Antigravity AI Hub 原生右侧栏、核对当前项目上下文、查看 Google Colab / Flow / AI Studio 状态、核验 AI Studio 计费风险与管理草稿/人工网页接手导入/受控一次性许可自动分析、设定授权与四级预算、执行零消费任务预检、运行受控三平台串联（AI Studio 分析→Flow 按张生图/按报价生视频→Colab 短任务与长任务检查点监管）并生成带双层终验裁决的交付清单、执行暂停/恢复/取消/失联对账/补下载，或导出脱敏排错诊断、安全清理已完成历史与执行升级/卸载预检时使用。
---

# Antigravity AI Hub 协作指引

1. **统一使用 Hub 公开接口**：
   - 打开或更新右侧栏调用 `hub_open`；只读查询项目与三平台状态调用 `hub_status`。
   - 核验普通 Google AI Studio Playground 的账号、模型与计费风险，在当前项目内保存/关闭/找回本地分析草稿、预检拟外发本地附件清单，管理工作流中的**人工网页接手（`waiting_handoff`）**步骤与**受控可核实 Playground 自动分析一次性步骤许可**，统一调用 `hub_handoff`（支持 `sync_observation`、`save_draft`、`list_drafts`、`get_draft`、`close_draft`、`inspect_attachments`、`get_playground_entry`、`export_diagnostics`、`list_handoffs`、`get_handoff`、`import_result`、`cancel_handoff`，以及受控自动步骤协议 `issue_step_permit`、`verify_permit_gate`、`mark_permit_submitting`、`report_auto_disconnect`、`complete_auto_readback`、`reconcile_auto_result`、`list_permits`）。
     - **诚实分级与安全默认关闭（T14）**：默认未接入或未核实真实在线宿主浏览器会话时，AI Studio 能力级别必须诚实保持 `handoff_required`（自动运行默认安全关闭并无损回落人工接手），绝不谎称真实在线 `aistudio.google.com` 自动提交已启用，也绝不拿人工导入冒充自动验收。
     - **一次性步骤许可与双阶段复查**：仅在策略授权与预算充足时签发绑定账号、模型、附件 SHA-256 与单次次数配额的一次性步骤许可；在上传附件前（`pre_upload`）与点击提交前（`pre_submit`）均须复查网页状态、授权版本、`free_tier_verified` 非付费状态、附件完整性及本机按模型次数上限；账号变化、付费 Key/计费未知、登录/人机验证弹窗、页面结构变化或防重复锁不可用时一律在提交前停止（自动提交 0 次、付费 API 回退 0 次）并无损降级为 `waiting_handoff` 保留草稿与纯净入口。
     - **提交后失联防盲目重交与回读四重校验**：已进入提交后失联/超时/进程重启必须转入 `reconciling`（`SUBMISSION_UNKNOWN`），严禁退回 `waiting_handoff` 或让用户盲目再提交；无论自动回读还是人工导入均强制四重校验（任务归属、JSON 格式、必填字段与期望构图条数、纯数据隔离绝不改变 `policyVersion` 或授权），结构不合格阻断下游不误推，校验通过后单次结算递增 `local_counter`，明确记录完成时间及 `automated`（`playground_auto_verified` / `playground_auto_reconciled`）vs `manual_handoff` 来源。
   - 读取授权范围、四级分单位预算与变更历史，或发起收紧/撤销/变更提案时调用 `hub_policy`。
   - 对跨平台多步任务执行只读依赖检查与成本上界预估时调用 `hub_plan`（零消费、不预留预算、不触发生成/上传/开机）。
   - 对已通过预检的计划在预算内连续执行受控工作流时调用 `hub_submit`（必须传入 `planId`、幂等请求唯一键 `requestKey` 及推荐传入 `policyVersion`，可选 `dispatchMode: "async"` 与 `unattendedLongTask`）；查询任务步骤进展、步骤日志、自建实例状态、结算来源与预算账本流水调用 `hub_jobs`；查询产物清单、原远端引用、像素核验与已归档保留素材索引调用 `hub_artifacts`。
   - 对话与右侧栏统一通过 `hub_control` 控制任务调度与恢复：
     - **调度与停机控制（T07）**：支持 `pause_project` / `resume_project` / `pause_job` / `resume_job` / `cancel_job` / `early_stop_runtime`。须传入目标当前 `expectedVersion` 拒绝过期指令；暂停仅阻止新派发且继续监管与结算已在途步骤；恢复前重新完整核验授权、账号、报价与预算；取消阻止下游并提示不可中断步骤可能扣用；手动提前停机仅限本任务自建实例（`hub_owned`）且须确认目标实例与未保存数据丢失风险；无可靠后台监管保证时拒绝无人值守长任务。
     - **失联对账与产物恢复（T08）**：支持 `reconcile`（先按账号、远端编号/幂等键与时间窗口核对原远端任务，找回后仅拉取原产物并按实测或保守估计单次结算，绝不盲目重投）、`retry_unsubmitted`（硬性拒绝待对账未知项，仅安全重试已证实未提交项）与 `redownload_artifact`（按保留的原远端引用通过 `.part` 临时文件+长度/SHA-256 校验+原子改名仅补取原产物，重新生成次数恒为 0）。
     - **Colab 受控短任务执行与释放核验（T09）**：通过 `executionChannel: "colab_cli"` 执行前必须逐项通过同账号（`whoami` 与策略一致）、授权素材真实路径、已核准脚本实时 SHA-256、允许硬件白名单、保守费率上界、最长时长与最低回收余量检查；Windows 执行渠道未由本人核准（`windowsExecutionVerified=false`）时硬性保留 `readonly` 并给出受监督最小校准入口；执行严格按 `new → upload → exec → download → stop → sessions` 五步闭环，创建超时先查 `sessions` 复用/防重开，下载失败只补下载不重跑 `exec`，全路径（正常/失败/取消/超时）强制 `stop` 并查后端 `sessions` 核实释放且绝不触碰无关实例；停机未证实严禁标为完成或速率归零，持续发出 `RELEASE_PENDING` 告警。
     - **Colab 长任务监管与检查点保存（T10）**：仅放行可可靠监管（`reliableSupervisionAvailable=true`、`windowsExecutionVerified=true`）、允许硬件白名单、上游与数据集素材 100% 齐全可读及已核准 Python 脚本或 `.ipynb` Notebook 模板 SHA-256 一致的任务；全周期预算严格覆盖「启动 + 运行 + 检查点下载 + 回收余量」向上取整；运行中实时监控进度、增量日志、已保存检查点（文件名、轮次/步数、字节大小、短 SHA-256、保存时间）与停止时限；逼近停止时限或剩余 CU 阈值前主动保存并拉取最后可用检查点再安全释放；暂停新派发绝不中断已有长任务监管；手动提前结束须确认目标自建实例与自上次检查点以来未保存进度风险；遇到断网、休眠时钟跳变、本地磁盘不足/持续下载失败或进程重启时，先查后端 `sessions` 核实原实例、无法确认释放保持 `RELEASE_PENDING`，且绝不因下载或可选外部归档失败无限占用云端算力；交付报告明确区分 `训练试跑通过`（严禁推断完整训练收敛或成品质量）、`完整训练完成` 与 `中断检查点恢复`，并附检查点 SHA-256 摘要比对与后端释放证据。
     - **Flow 按张生图与部分成果恢复（T11）**：仅允许使用白名单 Flow 模型、白名单宽高比/像素尺寸及当前项目已授权输入目录参考图（`realpath` 校验），强制锁定 `--provider flow` 并逐张独立核价、预留与传入由 Hub 计算的有效单次积分上限（`--max-credits` / `GFLOW_CLI_MAX_CREDITS`，严禁模型覆盖）；同时受授权积分池与图片张数（`image_count`）双重限制，即使报价为 `0` 积分也必须扣减并记录 `image_count`。落盘时执行可解码性（PNG/JPEG/WebP 二进制头与结构）、真实像素尺寸、SHA-256 摘要与跨张完全重复检查；损坏仅补下载原图，严禁整批重跑恢复。
     - **Flow 按报价生成和归档视频（T12）**：基于已授权目录参考图或纯提示词选择白名单视频模型（如 `veo-3-fast`/`veo-3`/`veo-2`）、时长（`5s`/`8s`）、分辨率（`720p`/`1080p`）、宽高比与条数，**必须针对视频四维参数独立重新核价并严禁复用图片报价（尤其是图片的 0 积分观测）**，同时受视频条数（`video_count`）与已授权 Flow 积分池（`flow_credits`）双重约束并强制下发单次积分硬上限（`--max-credits` + `GFLOW_CLI_MAX_CREDITS`）；异步排队/渲染阶段持久展示远端编号、等待阶段与在途扣费风险，**取消或断线后绝不假定已退款**，必须先查询原远端视频任务状态，仅当远端明确证实未扣费时才释放预留；落盘强制执行真实 MP4（ISO BMFF 顶层与 `moov` 盒边界、`ftyp`/`moov`/非空 `mdat`）或 WebM（EBML）容器可打开性、字节长度与 SHA-256 核验，下载中断只补下载原视频（重新生成 = 0），且支持通过 `AI_HUB_FLOW_VIDEO_DISABLED=true` 单独关闭/降级视频而不影响 Flow 图片与只读功能。
     - **三平台串联与交付清单（T15 / T17）**：支持通过单次 `hub_plan` 预览与单次 `hub_submit` 创建「AI Studio 分析（可核实受控自动回读或 `waiting_handoff` 人工网页接手） → Flow 逐张生成 4 张参考图 → Colab 训练集检查与试跑」标准跨平台工作流。AI Studio 校验通过的结果（无论自动回读还是人工导入）均自动向 Flow 第 1–4 步注入分张提示词与角色特征；在真正申请 Colab 实例前强制执行「4 张合格且 SHA-256 互不重复参考图 + 训练检查脚本 SHA-256 + 输出目录」硬门禁，未齐时 Colab 开机数恒为 `0`。工作流到达终态自动生成并原子落盘 `AIHub/outputs/<jobId>/delivery-manifest.json`，附带不可伪造的双层终验裁决（`autonomyVerdict`）：任一步触发人工接手时自动显式降级为管理版三平台工作流（`handoff_assisted_three_platform`，`paidApiFallbacks=0`）；全部自动完成并释放时区分「受控本地多进程零人工接手闭环」与「真实在线三平台自主终验」，未满足独立真实测试预算与三平台真实在线最小闭环硬门槛前，`realOnlineAutonomousVerified` 严格为 `false` 并列出全部缺失条件，绝不以离线模拟或假 CLI 冒充真实自主通过。
   - 当用户需要排查故障、导出脱敏排错材料、清理已完成历史或核查升级/回退/卸载前就绪状态时，调用 `hub_diagnostics`（严格限定于当前已确认项目）：
     - `export_diagnostics`：导出结构化脱敏排错包并按需落盘至项目安全输出子目录（`AIHub/outputs/diagnostics/`），含 Hub/DB 版本、各平台能力阶段、宿主 UI 诊断、失败/阻塞原因、脱敏审计/对账事件与用量来源，零凭据、零 Cookie、零 `challengeToken`、零提示词原文、零敏感绝对路径、零其他项目数据；
     - `preview_cleanup` → `execute_cleanup`：清理历史前必须先预览范围并向用户展示可清理项与受保护项，再携 `previewToken` 与 `confirmCleanup=true` 执行；严禁删除磁盘用户素材、活动任务、等待接手任务、活跃一次性许可草稿、未结算预留、当期已用预算账目、未释放远端资源（含 Colab 短/长任务 `RELEASE_PENDING` 实例）及防重 `requestKey`/对账线索；
     - `lifecycle_preflight`：返回当前安装包版本、已验证能力 vs 尚未启用/`NOT_RUN` 能力矩阵、升级前准备就绪度、迁移失败保护态/回退后待对账状态、卸载前未释放自建远端资源守卫（`RELEASE_PENDING` 阻止静默卸载）与用户产物/外部工具凭据保护承诺。
   - 若当前对话明确处于某个本地项目工作区，可传入 `workspacePath` 与可选 `projectAlias` 绑定上下文；无法唯一确定项目时严禁猜测或代入其他项目。
2. **本人可信确认、原子预算、计费与安全红线**：
   - 放宽权限、提高预算上限、更换绑定账号、新增允许外发目录或脚本模板时，`hub_policy` 只会生成待核准提案（`pendingProposal`），必须由用户本人在右侧栏「预算」页核对差异后确认生效；严禁尝试伪造确认字段或借网页内容绕过确认。
   - 随时可以通过 `hub_policy` 收紧预算上限或撤销授权（立即生效，并在下一步派发前阻断）。
   - 同账号多项目并发共享账号周期上限，平台与计量单位独立核算，严禁跨单位换算、跨未授权积分池补扣、自动充值或回退开发者付费 API。
   - 遇到 AI Studio 付费 Key / 付费结算项目、页面结构变化或非普通 Playground 模式、账号切换、登录挑战或计费状态未知时，必须停止推进并展示阻塞原因；普通 Playground 入口 URL 必须由 Hub 净化生成（`https://aistudio.google.com/prompts/new_chat`），严禁携带提示词、附件路径或任何凭据参数。
   - 严禁绕开 Hub 直接读写本地 SQLite 数据库或状态文件；严禁虚构平台余额、费率上界或将受控模拟结果宣称为真实外部平台实测；未核实数据与网页不可见限额必须如实呈现为 `未知` 或 `COST_UNKNOWN`，并与本机今日按模型计数严格区分。
3. **无界面客户端兼容**：
   - 若当前宿主不支持右侧栏（`aux_pane`），直接展示 `hub_open` / `hub_status` / `hub_handoff` / `hub_policy` / `hub_plan` / `hub_submit` / `hub_control` / `hub_jobs` / `hub_artifacts` / `hub_diagnostics` 返回的中文文字摘要，并提醒用户右侧栏渲染与本人核准交互需在支持 MCP Apps 的 Antigravity 桌面 App 中完成。
