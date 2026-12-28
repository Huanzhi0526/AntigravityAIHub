---
name: ai-hub
description: 当用户需要打开 Antigravity AI Hub 原生右侧栏、核对当前项目上下文、查看 Google Colab / Flow / AI Studio 状态、核验 AI Studio 计费风险并准备本地草稿、设定授权与四级预算、执行零消费任务预检，或在预算内自主执行受控模拟任务与查询账本/产物时使用。
---

# Antigravity AI Hub 协作指引

1. **统一使用 Hub 公开接口**：
   - 打开或更新右侧栏调用 `hub_open`；只读查询项目与三平台状态调用 `hub_status`。
   - 核验普通 Google AI Studio Playground 的账号、模型与计费风险，或在当前项目内保存/关闭/找回本地分析草稿及预检拟外发本地附件清单时，统一调用 `hub_handoff`（支持 `sync_observation`、`save_draft`、`list_drafts`、`get_draft`、`close_draft`、`inspect_attachments`、`get_playground_entry`、`export_diagnostics`）。
   - 读取授权范围、四级分单位预算与变更历史，或发起收紧/撤销/变更提案时调用 `hub_policy`。
   - 对跨平台多步任务执行只读依赖检查与成本上界预估时调用 `hub_plan`（零消费、不预留预算、不触发生成/上传/开机）。
   - 对已通过预检的计划在预算内连续执行受控模拟工作流时调用 `hub_submit`（必须传入 `planId`、幂等请求唯一键 `requestKey` 及推荐传入 `policyVersion`）；查询任务步骤进展、结算来源与预算账本流水调用 `hub_jobs`；查询模拟产物清单、原远端引用与校验摘要调用 `hub_artifacts`。
   - 当任务出现提交后断线/回执丢失、进程重启或本地产物落盘失败/损坏时，调用 `hub_control`：
     - `reconcile`：先按账号、远端编号/幂等键与时间窗口核对原远端任务，找回后仅拉取原产物并按实测或保守估计单次结算（绝不重投或重复扣用）；
     - `retry_unsubmitted`：仅允许安全重试远端已证实未提交的项，严禁重试仍处于 `SUBMISSION_UNKNOWN` 待对账的步骤；
     - `redownload_artifact`：按保留的原远端引用通过 `.part` 临时文件+长度/SHA-256 校验+原子改名仅补取原产物（重新生成次数恒为 0）。
   - 当用户需要排查故障、导出脱敏排错材料或清理已完成历史时，调用 `hub_diagnostics`（严格限定于当前已确认项目）：
     - `export_diagnostics`：导出结构化脱敏排错包并按需落盘至项目安全输出子目录（`AIHub/outputs/diagnostics/`），含 Hub/DB 版本、各平台能力阶段、宿主 UI 诊断、失败/阻塞原因、脱敏审计/对账事件与用量来源，零凭据、零 Cookie、零 `challengeToken`、零提示词原文、零敏感绝对路径、零其他项目数据；
     - `preview_cleanup` → `execute_cleanup`：清理历史前必须先预览范围并向用户展示可清理项与受保护项，再携 `previewToken` 与 `confirmCleanup=true` 执行；严禁删除磁盘用户素材、活动任务、未结算预留、当期已用预算账目、未释放远端资源及防重 `requestKey`/对账线索。
   - 若当前对话明确处于某个本地项目工作区，可传入 `workspacePath` 与可选 `projectAlias` 绑定上下文；无法唯一确定项目时严禁猜测或代入其他项目。
2. **本人可信确认、原子预算、计费与安全红线**：
   - 放宽权限、提高预算上限、更换绑定账号、新增允许外发目录或脚本模板时，`hub_policy` 只会生成待核准提案（`pendingProposal`），必须由用户本人在右侧栏「预算」页核对差异后确认生效；严禁尝试伪造确认字段或借网页内容绕过确认。
   - 随时可以通过 `hub_policy` 收紧预算上限或撤销授权（立即生效，并在下一步派发前阻断）。
   - 同账号多项目并发共享账号周期上限，平台与计量单位独立核算，严禁跨单位换算、跨未授权积分池补扣、自动充值或回退开发者付费 API。
   - 遇到 AI Studio 付费 Key / 付费结算项目、页面结构变化或非普通 Playground 模式、账号切换、登录挑战或计费状态未知时，必须停止推进并展示阻塞原因；普通 Playground 入口 URL 必须由 Hub 净化生成（`https://aistudio.google.com/prompts/new_chat`），严禁携带提示词、附件路径或任何凭据参数。
   - 严禁绕开 Hub 直接读写本地 SQLite 数据库或状态文件；严禁虚构平台余额、费率上界或将受控模拟结果宣称为真实外部平台实测；未核实数据与网页不可见限额必须如实呈现为 `未知` 或 `COST_UNKNOWN`，并与本机今日按模型计数严格区分。
3. **无界面客户端兼容**：
   - 若当前宿主不支持右侧栏（`aux_pane`），直接展示 `hub_open` / `hub_status` / `hub_handoff` / `hub_policy` / `hub_plan` / `hub_submit` / `hub_control` / `hub_jobs` / `hub_artifacts` / `hub_diagnostics` 返回的中文文字摘要，并提醒用户右侧栏渲染与本人核准交互需在支持 MCP Apps 的 Antigravity 桌面 App 中完成。
