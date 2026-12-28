# T12（GitHub Issue #13）验收与交付记录：按报价生成和归档 Flow 视频

- **对应工单**：[Issue #13 — [T12] 按报价生成和归档 Flow 视频](https://github.com/Huanzhi0526/AntigravityAIHub/issues/13)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1) 用户故事 28、31、33–38）
- **实现分支**：`feat/issue-13-t12`（隔离工作树内本地分支，未执行 `git push`）
- **多平台并行防冲突约定核实**：
  - 未修改 `src/storage/migrations.ts`（SQLite `schemaVersion` 严格保持为 `4`）；单条视频的四维参数独立核价、远端编号、异步排队/渲染阶段、在途风险提示与二进制容器核验记录通过 `src/adapters/flow/video-ledger.ts` 中的幂等 `ensureFlowVideoLedgerSchema`（`CREATE TABLE IF NOT EXISTS flow_video_items ...`）自举，确保与并行的 #11（Colab 长任务）、#15（跨平台多阶段编排）零迁移号冲突。
  - 核心逻辑集中封装于 `src/adapters/flow/`（`video-inspector.ts`、`video-ledger.ts`、`video-driver.ts`），通过 `FlowCombinedStepDriver` 将 `FlowImageStepDriver`（T11）与 `FlowVideoStepDriver`（T12）解耦组合后挂入现有 `CompositeStepDriver.drivers.flow`，确保 `flow:generate_image` 及全部既有 105 项测试 100% 独立无损运行。
  - 未修改根目录 `HANDOFF.md`。
- **安全与零真实消费声明**：全程在隔离临时目录中构建与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未安装或登录 `gflow-cli`，未登录任何 Google / Flow 账号，未外发任何本地素材，未触发任何真实视频生成、扣费、自动充值或切换至 Gemini API / 第三方付费渠道。本机无真实 Flow 视频积分测试预算授权，按独立授权验证一条最小真实 Flow 视频严格标为 **`NOT_RUN`**（详见第 4 节实测规程）。

---

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增 npm 运行依赖）

本次未引入任何新增第三方 npm 依赖，完全复用既定锁定版本及 Node.js 24 原生内置能力（与 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | SPDX 许可 | 在 T12 中的复用方式 |
|---|---:|---|---|
| Node.js `node:crypto` / `node:fs` / `node:child_process` | Node 24 内置 | MIT | 纯 TypeScript ISO BMFF MP4（32/64 位 Box 边界解析、`ftyp` / `moov`(`mvhd` + `trak`) / 非空 `mdat`）与 WebM（EBML `0x1A 0x45 0xDF 0xA3` + `DocType` + `Segment`）二进制容器检验、字节长度与 SHA-256 核验、`.part` 临时文件原子改名（`fs.renameSync`）及 `shell: false` 隔离 CLI 子进程执行 |
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 通过 `ensureFlowVideoLedgerSchema` 幂等自举 `flow_video_items` 表，与 `jobs` / `job_steps` / `budget_ledger_entries` / `reconcile_*` 原子协同，保持 `schemaVersion === 4` |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 沿用 Agent 与右侧栏共享的 `hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_status` 公开工具契约（仅传输视频元数据与相对路径，绝不将视频二进制写入 1 MiB MCP 历史工具结果） |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏 Flow 卡片与「任务」页通过公开 `hub_control` 执行单视频「核对原任务」与「补下载原视频（不重生成）」键盘操作 |
| `zod` | `4.6.7` | MIT | `.strict()` 白名单入参扩展（`durationSeconds` / `resolution` / `expandPerVideo`），阻断 `reuseImageQuote`、`creditCapOverride`、`noMaxCredits` 等非法参数 |
| `gflow-cli`（外部隔离 CLI，不随插件打包） | `0.124.0`（基线） | MIT | 遵循上游 `--max-credits` / `GFLOW_CLI_MAX_CREDITS` / 退出码 `45` 及 `video quote` / `video t2v` / `video i2v` / `video status` / `media download` 单视频受控子命令协议 |

### 1.2 核心模块变更清单

- **`src/adapters/flow/video-inspector.ts`（新建）**：
  - 实现纯 TypeScript 二进制视频容器完整性检验器（`inspectFlowVideoBytes`）：
    1. **ISO BMFF MP4 结构校验**：解析所有顶层 Box（支持标准 32 位与 `size === 1` 64 位扩展长度），校验合法 `ftyp` 品牌标识（`isom`、`iso2`、`mp41`、`mp42`、`avc1`、`M4V `、`qt  ` 等）、存在完整 `moov`（含合法 `mvhd` 与 `trak` 子 Box）与非空 `mdat` 媒体负载，且所有顶层 Box 边界相加与文件总字节长度精确吻合；
    2. **WebM / EBML 结构校验**：校验 EBML 头魔数 `0x1A 0x45 0xDF 0xA3`、`DocType`（`webm` / `matroska`）及非空 `Segment` 媒体负载；
    3. **伪装与损坏拒绝**：显式拦截 0 字节、截断流以及伪装成 `.mp4` / `.webm` 的 HTML/JSON 错误页文本；
    4. **长度与摘要核验**：同步比对真实字节长度与上游预期长度、真实 SHA-256 与预期摘要；提供 `encodeValidMp4` / `encodeValidWebm` 确定性测试构造器。
- **`src/adapters/flow/video-ledger.ts`（新建）**：
  - 幂等自举 `flow_video_items` 表（不修改 `src/storage/migrations.ts`），持久化每条视频的模型、时长、分辨率、宽高比、四维核价签名（`quoteSignature`）、授权参考图脱敏标签、积分池、Hub 强制积分上限、核实报价与实际扣用积分、远端编号（`remoteId`）、远端归档引用（`remoteArtifactRef`）、排队/渲染等待阶段（`remoteStage`）与进度百分比、在途扣费风险提示（`inFlightRiskNote`）、轮询次数、容器校验结果（格式/可打开性/长度/摘要/摘要说明）及补下载/核对计数。
- **`src/adapters/flow/video-driver.ts`（新建）**：
  - **独立四维核价与反图片报价复用铁律**：针对 `(model, durationSeconds, resolution, aspectRatio, count)` 调用 `video quote` 独立重新核价；硬性拒绝图片模型、`reuseImageQuote` / `reused_image_quote` / `image_quote` 来源、未经明确核实的 0 积分观测以及参数回显不一致响应；
  - **双限制与 Hub 硬上限**：同时受 `video_count` 与已授权 `flow_credits` 积分池双重约束（严禁动用未授权 `other_ai_credits` 或切换付费 API），并由 Hub 计算同时下发 `--max-credits <N>` 与 `GFLOW_CLI_MAX_CREDITS=<N>`；价格不可核实（`COST_UNKNOWN`）或派发前涨价超额（`BUDGET_BLOCKED`）立即停下且生成调用次数为 `0`；
  - **异步排队等待与取消/断线绝不假设退款**：提交受理后立即持久化 `remoteId`、等待/渲染阶段与 `FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE`；轮询 `video status` 跟踪 `queued` → `generating` / `rendering` → `ready`；轮询超时、断线、重启或中途 `cancel_job` 均**先查原远端任务状态**——仅当远端明确证实 `not_charged` / `not_submitted` 才释放预留；若远端已完成扣用则单次结算并归档原视频；若远端仍在渲染或状态未决则保持 `reconciling`、冻结预留并展示 Flow 官方核对入口（重投生成次数恒为 `0`）；
  - **下载中断只补下载与独立降级隔离**：下载流截断/HTML 伪装/长度或 SHA-256 校验失败时不落盘损坏文件、保留 `remoteArtifactRef` 进入 `redownload_needed`，经 `hub_control(redownload_artifact)` 仅调用 `media download` 补取原视频（重新生成次数恒为 `0`）；支持 `AI_HUB_FLOW_VIDEO_DISABLED=true` 或运行时 `setVideoDisabled(true)` 单独关闭/降级视频能力，通过 `FlowCombinedStepDriver` 保证 Flow 图片生成（T11）与只读查询（T03）100% 正常工作。
- **`src/adapters/flow/constants.ts` / `src/adapters/flow/index.ts` / `src/adapters/index.ts`**：新增视频模型/时长/分辨率/宽高比白名单、轮询环境变量键与在途风险提示文案，并导出 T12 模块。
- **`src/shared/types.ts` / `src/policy/types.ts` / `src/policy/engine.ts`**：扩展 `FlowVideoItemView`、视频容器元数据字段与四维参数白名单预检，在 `previewPlan` 阶段直接拦截非法视频参数与企图复用图片 0 积分报价的行为，支持多条视频自动拆分为逐条步骤（`expandPerVideo`）。
- **`src/worker/types.ts` / `src/worker/composite-driver.ts` / `src/worker/control.ts` / `src/worker/engine.ts`**：
  - 扩展 `StepCancelResult` 支持 `requiresReconcile`（冻结预留转 `reconciling`）与 `alreadyCompletedRemotely`（已扣费完成原视频归档并单次结算，同时取消下游未发视频）；
  - `CompositeStepDriver` 按产物类型路由 Flow 视频与图片补下载；
  - `WorkerEngine` 集成 `FlowVideoLedger`，在任务退出前保留 `reconciling` 态不被取消态覆盖，并在 `loadJobDetail` / `queryArtifacts` 中附带视频台账与容器核验元数据。
- **`src/server/index.ts` / `src/server/mcp-server.ts` / `src/server/snapshot.ts`**：挂载 `FlowCombinedStepDriver`，扩展 MCP Schema 参数，在快照与无界面中文文本输出中呈现视频台账与独立禁用态。
- **`src/panel/state.ts` / `src/panel/styles.css` / `plugin/skills/ai-hub/SKILL.md`**：右侧栏「总览」Flow 卡片与「任务」页新增视频任务展示区（模型/时长/分辨率/宽高比、独立核价与 Hub 上限、`remoteId`、等待/渲染阶段、在途扣费风险提示、容器校验摘要、本地元数据路径与键盘「核对原任务 / 补下载原视频（不重生成）」操作），保持 `320px`/`375px`/`860px` 零水平溢出。
- **`tests/`**：新增 `tests/unit/flow-video-generation.test.ts`（6 项单元套件）、`tests/integration/flow-video-stdio.test.ts`（独立打包服务端 + 隔离假 `gflow` 视频/图片 CLI 子进程集成测试）与 `tests/ui/flow-video-panel-bridge.test.ts`（本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试）。

---

## 2. 完整复现命令

```powershell
# 1. TypeScript 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（要求 build/plugin 与 dist/ai-hub-0.1.0.zip 均 0 error、0 warning）
npm run validate:plugin

# 4. 全量自动化测试（既有 Wave 1–4 105 项 + T12 新增 8 项 = 113/113 通过，0 失败，0 跳过）
npm test
```

---

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #13 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| **AC1**：设置允许的模型、参考图或提示词、时长、分辨率、宽高比与条数；按这些参数独立重新核价（严禁复用图片报价），同时受视频条数与适用积分池双限制，上限不足或价格不可核实立刻停下 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/flow-video-generation.test.ts`（白名单 & AC1 用例）与 `tests/integration/flow-video-stdio.test.ts`：验证首帧/参考图目录 `realpath` 校验与纯提示词模式（`video i2v` / `video t2v`）；验证允许模型（`veo-3-fast` 等）、时长（`5s`/`8s`）、分辨率（`720p`/`1080p`）、宽高比白名单并拒绝图片模型进入视频流程；验证按 `(model, durationSeconds, resolution, aspectRatio, count)` 独立重新核价，硬性拦截 `reused_image_quote`（`POLICY_CONFLICT`）、未核实 `0` 积分图片观测挪用（`COST_UNKNOWN`）、参数回显不符、未授权 `other_ai_credits` 池与 `COST_UNKNOWN`，上述拦截下外部生成调用均为 `0`；验证 `video_count` 与 `flow_credits` 双上限约束，及真实子进程 trace 中严格下发 `--provider flow`、`--count 1`、`--max-credits` 与 `GFLOW_CLI_MAX_CREDITS`。 |
| **AC2**：展示远端编号、等待状态和在途扣费风险；取消或断线后先查原任务，不得盲目假设已退款 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/flow-video-generation.test.ts`（AC2 & AC4 用例）、`tests/integration/flow-video-stdio.test.ts`（真实打包服务端跨进程重启对账）与 `tests/ui/flow-video-panel-bridge.test.ts`：验证提交受理后立即持久化并展示 `remoteId`、等待/渲染阶段（`queued` → `rendering` → `ready` 及进度）与明确的在途不可退风险提示；验证延迟回执超时后进入 `reconciling`、冻结预留并在服务进程重启后自动调用 `video status` + `media download` 找回原视频（重投生成次数 `0`）；验证中途 `cancel_job` 先查原远端任务并完整覆盖三分支：① 远端仍在渲染/未决 → 绝不假设退款，保持 `reconciling` 且冻结预留；② 远端已扣费完成 → 归档原 MP4 并单次结算，同时取消下游未发视频；③ 远端明确证实 `not_charged` → 安全释放预留。 |
| **AC3**：验证视频可打开、字节长度和文件摘要；下载中断只补下载；视频故障或禁用不影响 Flow 图片功能 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/flow-video-generation.test.ts`（容器检验器 & AC3 用例）、`tests/integration/flow-video-stdio.test.ts` 与 `tests/ui/flow-video-panel-bridge.test.ts`：验证真实 ISO BMFF MP4（32/64 位 Box 边界、`ftyp`、`moov`(`mvhd` + `trak`)、非空 `mdat`）与 WebM（EBML + `DocType` + `Segment`）通过检验，拒绝 0 字节、截断 MP4、缺失 `moov`/空 `mdat` 及伪装成 `.mp4` 的 HTML/JSON 错误页；验证下载截断或伪装被拦截并保留 `remoteArtifactRef`，经 `hub_control(redownload_artifact)` 仅调用 `media download` 原子落盘（`.part` → 校验 → `renameSync`），`regenerateCount = 0`、子进程 trace 额外视频生成调用为 `0`；验证 `AI_HUB_FLOW_VIDEO_DISABLED=true` / `setVideoDisabled(true)` 下视频被 `ADAPTER_UNAVAILABLE` 拦截，而同实例内 Flow 按张图片生成（T11）与 Flow 只读查询（T03）均 100% 正常工作。 |
| **AC4**：用可控响应覆盖派发前报价变化、渲染失败和延迟回执；按独立授权验证一条最小真实 Flow 视频 | **模拟 / 自动化测试验证（PASS）** + **待授权实测（`NOT_RUN`）** | **可控响应自动化验证（PASS）**：`tests/unit/flow-video-generation.test.ts`（AC4 用例）与 `tests/integration/flow-video-stdio.test.ts` 完整覆盖：① 派发前实时报价上涨（`10 → 18` 或 `10 → 28` 超出单任务上限）→ 就地 `BUDGET_BLOCKED` 停下，生成调用 `0`；② 远端渲染失败三子分支（证实 `not_charged` 释放预留 / 证实已扣用单次结算 / 状态未明冻结预留转 `reconciling`）；③ 异步延迟回执轮询超时后经手动对账或服务端重启恢复并归档合法 MP4（0 重投）。<br>**独立授权最小单条真实 Flow 视频实测**：**`NOT_RUN`**（详见第 4 节实测规程）。 |
| **AC5**：全量构建、宿主严格校验、自动化回归、脱敏与面板窄屏适配无回归 | **本机只读 / 严格校验实测（PASS）** + **待授权实测（`NOT_RUN`）** | **本机只读 / 严格校验实测（PASS）**：`npm run typecheck` 退出码 `0`；`npm run build` 产出 `build/plugin/`（`panel.html` 396.5 KiB、`ai-hub-server.mjs` 2430.6 KiB）与 `dist/ai-hub-0.1.0.zip`（600.3 KiB，7 个白名单文件）；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；全量测试 **113/113 通过（50 套件，0 失败，0 跳过）**；无头 Chromium 实测 Flow 卡片与「任务」页在 `320px`/`375px`/`860px` 全三页零水平溢出、键盘操作「核对原任务」与「补下载原视频（不重生成）」成功、零控制台/CSP 报错；MCP 产物响应保持轻量元数据（远低于 1 MiB 上限）；SQLite `schemaVersion` 保持 `4`；脱敏扫描零命中。<br>**待授权实测（`NOT_RUN`）**：真实 Antigravity 桌面主环境 `aux_pane` 加载及真实账号最小单条 Flow 视频生成均保持 `NOT_RUN`。 |

---

## 4. 待授权实测清单（`NOT_RUN`）与最小单条真实 Flow 视频验收规程

| 待实测项 | 当前状态 | 阻塞原因与前提条件 |
|---|---|---|
| 隔离安装 `gflow-cli==0.124.0`、受控登录测试账号并执行**单条最小 Flow 视频生成**（如 `veo-3-fast`、`5s`、`720p`、`count: 1`），核对上游活动与积分扣用 | **`NOT_RUN`** | 本机当前未全局安装或授权登录 `gflow-cli`，且用户尚未授予任何真实 Flow 视频积分测试预算；严格遵守零登录、零素材外发、零真实生成与零扣费红线。 |
| 真实 Antigravity 桌面 App 主环境安装 `dist/ai-hub-0.1.0.zip` 并核验 `aux_pane` 右侧栏中的 Flow 视频卡片与操作 | **`NOT_RUN`** | 严格遵守未经授权不修改用户日常插件配置目录（`%USERPROFILE%\.gemini\config\plugins`）红线。 |

### 最小单条真实 Flow 视频实测规程（仅在用户另行单独授权与设定独立测试预算后执行）

1. **隔离安装与登录**：使用 `uv` + Python 3.13 在隔离目录安装固定版本 `gflow-cli==0.124.0`，通过 `AI_HUB_GFLOW_BIN` 指定原生可执行文件，由用户本人在独立隔离配置中完成 Flow 登录（绝不复用日常浏览器资料）。
2. **只读基线采样**：先调用 `hub_status(refresh: true)` 记录生成前各 Flow 积分池余量与视频计数基线，并同步记录 Flow 官方网页（`https://labs.google/fx/tools/flow`）活动页基线。
3. **最小独立视频预算授权**：在独立测试项目内将 Flow 单任务视频上限设为 `video_count = 1`，并将已授权 `flow_credits` 单任务上限设为刚好覆盖单条最小规格（`veo-3-fast` / `5s` / `720p` / `16:9`）独立核价的最小额度，严禁勾选 `other_ai_credits`；由用户本人在右侧栏「预算」页确认。
4. **独立核价预检与单条生成**：调用 `hub_plan` 确认零消费预检通过且未复用图片报价，再调用 `hub_submit` 派发单条视频；观察右侧栏显示的 `remoteId`、等待/渲染阶段与在途风险提示。
5. **落盘核验与补下载演练**：生成完成后核验本地 MP4 通过容器可打开性/字节长度/SHA-256 检验并对照 Flow 官网活动页扣用一致；如遇上游接口字段变化、报价不可核实或人机验证，立即开启 `AI_HUB_FLOW_VIDEO_DISABLED=true` 降级视频功能，确认 Flow 图片与只读功能仍不受影响。

---

## 5. 未决风险与后续演进

1. **上游 `gflow-cli` 视频子命令与轮询回执字段漂移风险**：Google Flow 网页端视频渲染接口与 `gflow-cli` 子命令输出结构可能随版本更新发生变化。实测阶段需第一时间核实 `video quote` / `video t2v` / `video i2v` / `video status` / `media download` 的实际 JSON 字段；若解析异常或价格不可核实，驱动会默认以 `COST_UNKNOWN` / `reconciling` 安全停机，且可通过 `AI_HUB_FLOW_VIDEO_DISABLED=true` 零影响单独关闭视频通道。
2. **大体积视频文件的预览边界**：受 Antigravity MCP 工具单次历史结果 `1 MiB` 预算限制，Hub 仅通过元数据与工作区相对路径展示视频信息与容器校验摘要，不在 MCP 工具返回或右侧栏 `postMessage` 中内联原始 MP4/WebM 二进制流。
3. **并行合入与后续联动**：`src/storage/migrations.ts` 保持 `schemaVersion === 4` 不变，视频台账独立幂等建表，可直接与 Wave 5 并行分支 #11（Colab 长任务）和 #15（完整跨平台多阶段编排）零冲突合入主干。
