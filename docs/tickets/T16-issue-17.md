# T16（GitHub Issue #17）验收与交付记录：导出脱敏诊断并安全清理历史

- **对应工单**：[Issue #17 — [T16] 导出脱敏诊断并安全清理历史](https://github.com/Huanzhi0526/AntigravityAIHub/issues/17)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-17-t16`（隔离工作树内本地分支，基于 `feat/issue-9-t08` `0ef4c35` 创建，未执行 `git push`）
- **分支防冲突约定核实**：
  - 核心脱敏诊断导出与安全历史清理引擎独立落位于 `src/diagnostics/`（`schema.ts`、`exporter.ts`、`cleanup.ts`、`index.ts`）；
  - 全程未修改 `src/storage/migrations.ts`（`db.schemaVersion` 保持为 `3`，将 `version: 4` 完整留给并行工单 T07 / Issue #8，零迁移号冲突）；
  - 新增表 `diagnostics_request_key_tombstones`、`diagnostics_preserved_artifacts`、`diagnostics_cleanup_previews` 与 `remote_resource_ownership` 均通过 `ensureDiagnosticsSchema(db)` 幂等自举（`CREATE TABLE IF NOT EXISTS`）；
  - 未修改根目录 `HANDOFF.md`，独立验收记录写入本文档。
- **安全与零消费声明**：全程在隔离临时目录构建与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未登录任何 Google / Colab / Flow / AI Studio 账号，未外发任何本地素材，未触发任何真实外部生成、扣费、开机、自动充值或开发者付费 API 切换。所有任务执行、对账与历史清理测试均由受控模拟驱动完成，真实外部调用次数恒为 `0`。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增第三方依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，完全复用项目既定锁定版本与 Node.js 24 原生能力（与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T16 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 幂等自举防重墓碑表、保留产物索引表、清理预览令牌表与远端资源归属表，并在 `BEGIN IMMEDIATE` 事务中实现预览校验、产物索引归档、防重墓碑写入与受控删除 |
| Node.js `node:crypto` | Node 24 内置 | MIT | 提示词/任务目标 SHA-256 指纹摘要、清理预览范围哈希（`scope_hash`）、随机 `previewToken` 生成与导出诊断文件 SHA-256 完整性校验 |
| Node.js `node:fs` / `node:path` | Node 24 内置 | MIT | 复用 `resolveArtifactTargetPath` 严格工作区安全边界与 `realpath` 符号链接防逃逸检查，通过 `.part` 临时文件 + `fs.renameSync` 原子写入脱敏诊断 JSON，磁盘用户素材零删除 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 注册 Agent 与右侧栏共享的公开工具 `hub_diagnostics`（`visibility: ["model", "app"]`）与同源中文摘要输出 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 在单文件右侧栏内通过 `app.callServerTool("hub_diagnostics", ...)` 驱动脱敏诊断导出与两步式预览清理 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 入参白名单校验，阻断未知字段与非法参数 |

### 1.2 核心模块变更清单

- **`src/diagnostics/schema.ts`（新增）**：
  - `ensureDiagnosticsSchema(db)` 幂等自举 4 张独立扩展表（无 `migrations.ts` 冲突）：
    - `diagnostics_request_key_tombstones`：已清理完结任务的幂等 `requestKey` 与 `payload_fingerprint` 永久防重墓碑（无外键级联删除）；
    - `diagnostics_preserved_artifacts`：已清理完结任务的本地用户素材归档索引表（无外键级联删除，保障清理后仍可找回并打开磁盘素材）；
    - `diagnostics_cleanup_previews`：绑定项目范围哈希（`scope_hash`）与过期时间的一次性清理预览令牌表；
    - `remote_resource_ownership`：记录未释放远端算力实例（`running` / `release_pending`）归属线索，防清理误删。
- **`src/diagnostics/exporter.ts`（新增）**：
  - 实现严格项目隔离的 `exportProjectDiagnostics`：
    - 必含字段：Hub 版本、Snapshot Schema 版本、DB Schema 版本（`v3`）、三平台能力阶段与连接状态、宿主 UI 能力诊断、最近任务/步骤失败与阻塞原因（含错误码、`possibleCharge`、建议下一步与官方核对入口）、脱敏后的当前项目审计与对账事件、各平台分单位用量与四类来源统计（`platform_verified` / `local_counter` / `estimated` / `unknown`）以及当前受保护项概览；
    - 零容忍防线：查询层即排除 `workspace_real_path`、`real_path`、`challenge_token`、`prompt_text`、`prompt_preview`、`plan_input_json`、`step_spec_json` 与其他项目列表；对所有文本递归脱敏并在序列化后执行硬门禁校验（凭据/Token/Cookie/会话资料/提案令牌/提示词原文/绝对路径/其他项目标识检出数必须全为 `0`，否则中止导出）；
    - 安全落盘：按需通过 `.part` + `renameSync` 原子写入 `<outputDirScope>/diagnostics/hub-diagnostics-*.json`，仅返回相对路径与 SHA-256。
- **`src/diagnostics/cleanup.ts`（新增）**：
  - 实现两步式「先预览再生效」引擎（`previewProjectCleanup` → `executeProjectCleanup`）：
    - 未经预览或缺少 `previewToken` / `confirmCleanup: true` 时硬性拒绝（`CONFIRMATION_REQUIRED`）；
    - 使用项目级 `scope_hash` 绑定当前项目的任务、事件、草稿、提案与未释放资源状态（切换面板标签或其他项目操作不误失效，而本项目任一数据变动立即使旧预览令牌失效并拒绝 `POLICY_CONFLICT`）；
    - 在 `BEGIN IMMEDIATE` 事务内二次实盘校验四大保护铁律：
      1. **活动任务**：`queued` / `running` / `paused` 及含在途步骤/尝试的任务绝不删除；
      2. **未结算预留与当期预算账目**：任一单位 `SUM(reserved_delta_minor) > 0` 的任务绝不删除，且 `account_cycle_budgets` / `project_budget_usage` / `aistudio_local_counters` 绝不清零；
      3. **未释放远端资源**：`remote_resource_ownership` 中 `running` / `release_pending` 记录、`RELEASE_PENDING` 任务及平台未释放自建/未知归属实例绝不删除；
      4. **对账线索与防重墓碑**：`reconciling` 任务、未知提交、待补下载远端产物引用全部保留；已清理完结任务的 `job_artifacts` 先转存至 `diagnostics_preserved_artifacts`（磁盘文件零删除）、`request_key` 先转存至 `diagnostics_request_key_tombstones`。
- **`src/diagnostics/index.ts`（新增）**：统一封装 `DiagnosticsService` 并导出模块公共接口。
- **`src/shared/redact.ts`、`src/shared/types.ts`**：增强 Cookie/Authorization/Token 脱敏正则；扩展 T16 诊断、清理与远端资源类型及 `TaskOverviewSummary` 可选归档/保护计数。
- **`src/adapters/aistudio/store.ts`**：新增单项目已关闭草稿列表/安全删除（严格排除打开中草稿与本机计数）及仅供诊断门禁自检使用的内部只读方法。
- **`src/worker/engine.ts`**：
  - `submitPlan` 在查完活动 `jobs` 后同步核查 `diagnostics_request_key_tombstones`（同键同载幂等返回归档摘要、零重复执行零扣费；同键异载拒绝 `IDEMPOTENCY_CONFLICT`）；
  - `queryArtifacts` 合并查询 `job_artifacts` 与 `diagnostics_preserved_artifacts`，确保已清理完结任务的本地用户素材仍可通过 `hub_artifacts`（含按原 `jobId` 查询）完整找回。
- **`src/server/snapshot.ts`、`src/server/mcp-server.ts`、`plugin/skills/ai-hub/SKILL.md`**：
  - 注册 Agent 与右侧栏共享公开工具 `hub_diagnostics`（`export_diagnostics`、`preview_cleanup`、`execute_cleanup`，`visibility: ["model", "app"]`）与同源中文摘要 `formatDiagnosticsResultAsText`；同步更新 Skill 协作规范。
- **`src/panel/state.ts`、`src/panel/main.ts`**：
  - 「预算」页新增脱敏诊断导出与快捷清理预览卡片，展示脱敏自检状态与相对落盘路径；
  - 「任务」页新增「预览清理历史 → 确认安全清理已完成历史」两步式全键盘操作区及「已归档保留的本地用户素材索引」列表；切换项目时严格重置诊断与清理预览状态，保持 `320px`/`375px`/`860px` 零水平溢出。
- **`tests/`**：新增 `tests/unit/diagnostics-and-cleanup.test.ts`、`tests/integration/diagnostics-cleanup-stdio.test.ts`、`tests/ui/diagnostics-panel-bridge.test.ts`。

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（70/70 通过，31 套件，0 失败，0 跳过）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #17 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| AC1：诊断包括版本、阶段、失败原因、脱敏事件及用量来源，不包含凭据、会话、提示词原文、敏感路径或其他项目数据 | **模拟/自动化测试验证（PASS）** | `tests/unit/diagnostics-and-cleanup.test.ts`（AC1 & AC3 用例）与 `tests/integration/diagnostics-cleanup-stdio.test.ts`：构造双项目（项目 A 与项目 B）并注入模拟 API Key、OAuth Token、JWT、Bearer、Cookie、会话标识、邮箱、提案 `challengeToken`、AI Studio 草稿提示词原文、`task_plans.plan_input_json` 内嵌提示词原文及个人目录路径。导出项目 A 诊断包并同步验证内存结构化返回、落盘 JSON 文件（`AIHub/outputs/diagnostics/hub-diagnostics-*.json`）及中文文字摘要：均包含 Hub/Snapshot/DB 版本（`v3`）、三平台能力阶段、宿主 UI 能力、失败/阻塞原因（含错误码、`possibleCharge`、`nextAction`）、脱敏审计与对账事件、四类用量/结算来源（`platform_verified`/`local_counter`/`estimated`/`unknown`），且凭据、会话、提案令牌、提示词原文、绝对路径与项目 B 数据检出数全部严格为 `0`（仅保留草稿字数与 SHA-256 指纹）。 |
| AC2：清理前列明生效范围，操作后仍能找回用户素材。活动任务、未结算预留、未释放资源与必要的防重记录不可被误删 | **模拟/自动化测试验证（PASS）** | `tests/unit/diagnostics-and-cleanup.test.ts`（AC2 & AC3 用例）、`tests/integration/diagnostics-cleanup-stdio.test.ts` 与 `tests/ui/diagnostics-panel-bridge.test.ts`：在同一项目同时构造 ① 已完成结算任务（含已落盘磁盘素材文件）、② 运行中活动任务、③ 含未结算预留的待对账任务、④ 运行中与 `RELEASE_PENDING` 未释放远端资源记录、⑤ 打开中草稿 + 已关闭旧草稿 + 本机今日计数 + 待核准提案。验证无预览令牌/未确认时硬拒（`CONFIRMATION_REQUIRED`）；状态变化后旧令牌拒绝（`POLICY_CONFLICT`）；执行 `preview_cleanup` → `execute_cleanup` 后：已完成任务、已关闭草稿与冗余事件被清理，磁盘文件删除数恒为 `0` 且原文件 SHA-256 完好可读并仍可通过 `hub_artifacts`（含按原 `jobId`）与右侧栏归档索引找回；活动任务、未结算预留、待对账任务、未释放资源归属、打开中草稿、待核准提案、当期已用预算账目（`used=2, reserved=2, allocatable=6` 不归零防超额）及防重 `requestKey` 墓碑 100% 完好无损。 |
| AC3：用含敏感占位值和多个项目的样本核对导出内容。清理后重启，待对账仍能恢复且不重复扣用 | **模拟/自动化测试验证（PASS）** | `tests/unit/diagnostics-and-cleanup.test.ts` 与 `tests/integration/diagnostics-cleanup-stdio.test.ts`（真实关闭并重启独立打包 MCP Server 子进程 `build/plugin/bin/ai-hub-server.mjs` 指向同一 `--data-dir`）：验证清理后重启服务时，启动自动对账先查原远端记录并恢复受保护的 `reconciling` 任务（匹配原 `remoteRef`，重投次数 `resubmitCount === 0`，`attemptCount === 1`，跨流程预算严格只结算一次 `used=6, reserved=0`）；对已清理完结任务的旧 `requestKey` 以相同载荷重放触发防重墓碑拦截（`idempotentReplay === true`，外部调用 `0`，预算不增加），以不同载荷重放拒绝 `IDEMPOTENCY_CONFLICT`；已清理任务的磁盘素材文件在重启后仍完好可读并可查。 |
| AC4：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读/严格校验实测（PASS）** + **模拟/自动化测试验证（PASS）** + **待授权实测（NOT_RUN）** | **本机只读/严格校验实测（PASS）**：`npm run typecheck` 退出码 `0`；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；`db.schemaVersion === 3`（零迁移号冲突）；全仓增量文件与压缩包脱敏静态扫描零命中。<br>**模拟/自动化测试验证（PASS）**：全量 `npm test` **70/70 通过（31 套件，0 失败，0 跳过）**，含本机无头 Chrome + 严格默认 CSP + SEP-1865 桥接 UI 测试验证右侧栏全键盘「导出脱敏诊断」「预览清理历史」「确认安全清理已完成历史」流程，以及 `320px`/`375px`/`860px` 全三页零水平溢出、零控制台/CSP 报错。<br>**待授权实测（NOT_RUN）**：真实 Antigravity 桌面 App 主环境安装后的 `aux_pane` 人工交互验收、以及三平台真实账号/真实在线消耗后的诊断导出与对账清理闭环均保持 `NOT_RUN`（需用户另行授权与独立测试预算）。 |

## 4. 未决风险与后续演进

1. **真实 Antigravity 桌面主环境 `aux_pane` 人工验收（`NOT_RUN`）**：本票已通过本机无头 Chrome + 严格默认 CSP + SEP-1865 `postMessage` 桥接实测真实打包产物，但真实桌面宿主中的右侧栏展示、文件打开与人工点击交互仍待用户在隔离测试环境授权后确认。
2. **三平台真实执行模块接入后的远端资源登记联动（T09–T14）**：当前 `remote_resource_ownership` 表与 `DiagnosticsService.registerRemoteResource` / `markRemoteResourceReleased` 已就绪并已纳入清理保护与诊断导出；后续 T09/T10 接入真实 Colab 实例生命周期时，可直接写入该表并在释放核实后更新状态，无需改造历史清理保护边界。
3. **与并行 T07（Issue #8）主干合入**：本分支未改动 `src/storage/migrations.ts`，`hub_diagnostics` 为完全独立公开工具且 `src/diagnostics/` 模块自包含，与 #8 合入零迁移号及路由冲突。
