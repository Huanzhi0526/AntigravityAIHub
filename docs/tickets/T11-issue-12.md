# T11（GitHub Issue #12）验收与交付记录：按张生成 Flow 图片并恢复部分成果

- **对应工单**：[Issue #12 — [T11] 按张生成 Flow 图片并恢复部分成果](https://github.com/Huanzhi0526/AntigravityAIHub/issues/12)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1) 用户故事 24–27、33–38）
- **实现分支**：`feat/issue-12-t11`（隔离工作树内本地分支，未执行 `git push`）
- **多平台并行防冲突约定核实**：
  - 未修改 `src/storage/migrations.ts`（SQLite `schemaVersion` 严格保持为 `4`）；单张图片远端编号、扣用依据、二进制核验与去重记录通过 `src/adapters/flow/image-ledger.ts` 中的幂等 `ensureFlowImageLedgerSchema`（`CREATE TABLE IF NOT EXISTS flow_image_items ...`）自举，确保与并行的 #10（Colab）、#14（AI Studio）零迁移号冲突。
  - 核心逻辑集中封装于 `src/adapters/flow/`（`image-inspector.ts`、`image-ledger.ts`、`image-driver.ts`），并通过 `CompositePlatformStepDriver` 按平台分发接入 `WorkerEngine`（`flow:generate_image` 在已配置/受控驱动下走 Flow 逐张驱动，其余平台与离线模拟场景无损回退 `SimulatedStepDriver`）。
  - 未修改根目录 `HANDOFF.md`。
- **安全与零真实消费声明**：全程在隔离临时目录中构建与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未安装或登录 `gflow-cli`，未登录任何 Google / Flow 账号，未外发任何本地素材，未触发任何真实生成、扣费、自动充值或切换至 Gemini API / 第三方付费渠道。本机无真实平台消费预算授权，真实账号单张最小任务核对上游活动实测严格标为 **`NOT_RUN`**。

---

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增 npm 运行依赖）

本次未引入任何新增第三方 npm 依赖，完全复用既定锁定版本及 Node.js 24 原生内置能力（与 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | SPDX 许可 | 在 T11 中的复用方式 |
|---|---:|---|---|
| Node.js `node:zlib` / `node:crypto` / `node:fs` / `node:child_process` | Node 24 内置 | MIT | 纯 TypeScript PNG CRC-32 与 `zlib.inflateSync` 像素流可解码性核验、JPEG SOF/EOI 与 WebP RIFF/VP8 头尺寸解析、SHA-256 摘要与跨张去重、`.part` 临时文件原子改名及 `shell: false` 隔离 CLI 子进程执行 |
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 通过 `ensureFlowImageLedgerSchema` 幂等自举 `flow_image_items` 表，与现有 `jobs` / `job_steps` / `budget_ledger_entries` / `reconcile_*` 原子协同 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 沿用 Agent 与右侧栏共享的 `hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_status` 公开工具契约 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏 Flow 卡片与「任务」页通过公开 `hub_control` 执行单张核对原任务与原图补下载 |
| `zod` | `4.6.7` | MIT | `.strict()` 白名单入参扩展（`aspectRatio` / `outputWidth` / `outputHeight` / `prompt` / `provider` / `expandPerImage`），阻断模型传入 `creditCapOverride`、`noMaxCredits` 等非法覆盖字段 |
| `gflow-cli`（外部隔离 CLI，不随插件打包） | `0.124.0`（基线） | MIT | 遵循上游 `credit_cap.py`（`--max-credits` / `GFLOW_CLI_MAX_CREDITS` / 退出码 `45`）与 `image t2i` / `image i2i` 单张协议；明确禁用 `cli_run.py` 整批重跑恢复 |

### 1.2 核心模块变更清单

- **`src/adapters/flow/image-inspector.ts`（新建）**：
  - 实现纯 TypeScript 真实二进制四项图像自动校验（`inspectFlowImageBytes`）：
    1. **可解码性**：PNG 魔数 + 全块边界/类型/IEEE 802.3 CRC-32 + `IHDR`/`IDAT`/`IEND` + `zlib.inflateSync` 像素流长度核验；JPEG `SOI`/`SOF`/`SOS`/`EOI` 完整性核验；WebP `RIFF`/`WEBP` + `VP8`/`VP8L`/`VP8X` 核验；直接拒绝空文件、截断文件、单字节翻转损坏与 HTML/JSON 错误页伪装文件；
    2. **尺寸核验**：真实解析像素宽高，校验非零且匹配请求的 `outputWidth`/`outputHeight` 或白名单宽高比（`aspectRatio`）；
    3. **文件摘要**：计算真实字节长度与 SHA-256 摘要，并核对上游预期摘要；
    4. **完全重复检查**：比对本任务已归档前序图片的 SHA-256（排除自身步骤以兼容单张补下载），检出完全重复字节即触发 `duplicate_alert` 告警并阻止归档与下游推进。
  - 提供确定性标准 RGB PNG 编码辅助工具 `encodeValidPng`（基于 `node:zlib` 与真实 CRC-32），供单元/集成/UI 测试构造真实可解码图像二进制。
- **`src/adapters/flow/image-ledger.ts`（新建）**：
  - 幂等建表 `flow_image_items`（不修改 `src/storage/migrations.ts`），持久化每张图的序号、总张数、模型、宽高比、预期/实测尺寸、脱敏参考图标签、积分池、Hub 传入的 `creditCap`、报价/实耗积分、`image_count` 扣减次数、扣用依据（`actual_verified` / `zero_credit_counted` / `estimated_conservative` / `unsettled_unknown` / `not_charged`）、`remoteId`、`remoteArtifactRef`、相对路径、SHA-256、四项核验标记、重复来源步骤、补下载/重投/整批重跑拦截计数，并与 `job_steps` 实时状态同步。
- **`src/adapters/flow/image-driver.ts`（新建）**：
  - 模型/宽高比/像素尺寸白名单（`ALLOWED_FLOW_IMAGE_MODELS`、`ALLOWED_FLOW_ASPECT_RATIOS`）与 Flow 渠道硬锁定（`--provider flow`），硬性拒绝 Gemini API、OpenAI、ElevenLabs、Vertex AI 等付费渠道与付费模型；
  - 严禁模型覆盖单次积分上限（拒绝 `creditCapOverride`、`--no-max-credits`），由 Hub 根据有效策略预算计算并同时通过 `--max-credits <N>` 与 `GFLOW_CLI_MAX_CREDITS=<N>` 强制下发；
  - 严格单张命令构造与 `assertFlowImageCommandArgv` / `assertNoBatchRerunAllowed` 守卫：强制 `--count 1`，严禁 `run` / `batch` / `cli_run` / `--resume-batch` 整批重跑；
  - 完整实现 `FlowImageStepDriver`（`quoteStep`、`executeStep`、`lookupRemoteAttempt`、`downloadRemoteArtifact`、`supportsPerImageExpansionForStep`）与按平台路由的 `CompositePlatformStepDriver`；
  - 落地四类风险硬拦截（积分池不明/动用未授权 `other_ai_credits`、报价不明 `COST_UNKNOWN`/超上限 `BUDGET_BLOCKED` 含退出码 `45`、要求改走付费 API `BILLING_RISK_BLOCKED`、触发人机/风控验证 `VERIFICATION_REQUIRED` 立即停试并保留官方网页入口）。
- **`src/adapters/flow/constants.ts` / `src/adapters/flow/index.ts` / `src/adapters/index.ts`**：导出 T11 白名单常量、二进制检验器、逐张台账、执行驱动与组合驱动。
- **`src/shared/types.ts` / `src/policy/types.ts` / `src/policy/engine.ts`**：向后兼容扩展 `FlowImageItemView`、Flow 图片参数预检（含可选 `expandPerImage` 逐张步骤拆分、Flow 渠道硬锁与模型/宽高比校验）。
- **`src/worker/types.ts` / `src/worker/reconcile.ts` / `src/worker/engine.ts`**：
  - `WorkerEngine` 支持在 Flow 图片驱动激活时自动将多张请求拆分为逐张独立步骤（`#1`..`#N`）、预置逐张台账记录、向驱动透传 Hub 计算的 `flowCreditCap`、透传报价阶段的精准错误码（`VERIFICATION_REQUIRED`/`BILLING_RISK_BLOCKED`/`BUDGET_BLOCKED`/`COST_UNKNOWN`）并在 `loadJobDetail` / `queryArtifacts` 中附带逐张状态与像素尺寸；
  - `ReconcileCoordinator` 支持二进制校验/去重失败项（`inspectionFailure`）拒写损坏或重复文件、保留 `remoteArtifactRef` 并通过 `redownload_artifact` 仅补取原图（重新生成次数恒为 `0`）。
- **`src/server/index.ts` / `src/server/mcp-server.ts` / `src/server/snapshot.ts`**：接入 `CompositePlatformStepDriver` + `FlowImageStepDriver`，向 `PLAN_STEP_INPUT_SCHEMA` / `HUB_PLAN_INPUT_SCHEMA` 增补白名单 Flow 字段，在快照 Flow 卡片与无界面中文文字摘要中同源输出逐张图片状态、像素尺寸、短哈希与扣用依据。
- **`src/panel/state.ts` / `src/panel/main.ts` / `src/panel/styles.css` / `plugin/skills/ai-hub/SKILL.md`**：右侧栏「总览」Flow 卡片与「任务」页新增逐张图片列表（独立状态徽章、像素尺寸、12 位短哈希、远端编号、Hub 单次限额、扣用依据、四项核验与单张键盘可操作的「核对原任务 / 补下载原图（不重生成）」按钮），保持 `320px`/`375px`/`860px` 零水平溢出。
- **`tests/`**：新增 `tests/unit/flow-image-generation.test.ts`（6 项单测）、`tests/integration/flow-image-stdio.test.ts`（独立打包服务端 + 本地隔离假 `gflow` CLI 子进程集成测试）与 `tests/ui/flow-image-panel-bridge.test.ts`（本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试）。

---

## 2. 完整复现命令

```powershell
# 1. TypeScript 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（要求 build/plugin 与 dist/ai-hub-0.1.0.zip 均 0 error、0 warning）
npm run validate:plugin

# 4. 全量自动化测试（原有 74 项 + T11 新增 8 项 = 82/82 通过，0 失败，0 跳过）
npm test
```

---

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #12 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| **AC1**：选择允许的模型、参考图、数量与输出参数。仅走 Flow，逐项核价并限制对应积分及图片数量，零积分也记录次数 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/flow-image-generation.test.ts`（AC1 用例）、`tests/integration/flow-image-stdio.test.ts`（真实假 `gflow` CLI 子进程追踪）与 `tests/ui/flow-image-panel-bridge.test.ts`：验证授权目录 `realpath` 参考图校验（越界文件被 `PATH_FORBIDDEN` 拦截）；验证模型/宽高比/尺寸白名单与 `--provider flow` 强制锁定（拒绝 `gemini-api` / 付费模型并报错 `BILLING_RISK_BLOCKED`，`paidApiFallbacks = 0`）；验证多张请求自动拆分为逐张独立步骤（`--count 1`），由 Hub 计算并强制通过 `--max-credits` 与 `GFLOW_CLI_MAX_CREDITS` 下发单次积分限额（拒绝覆盖）；验证 `0` 积分模型（`credits_per_item: 0`、`--max-credits 0`）每张均精准记录 `chargeBasis: "zero_credit_counted"`、`imageCountCharged: 1` 并扣减 `image_count` 预算，第 3 张触及 `image_count = 2` 上限时被 `BUDGET_BLOCKED` 拦截。 |
| **AC2**：未核实扣费来源、价格不明、要求换付费渠道或出现验证时拦截该项。不得把整批重新提交当作恢复 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/flow-image-generation.test.ts`（命令守卫 & AC2 用例）与 `tests/integration/flow-image-stdio.test.ts`：逐一验证四类硬拦截：① 积分池来源未核实（`credit_pool_verified: false`）及触及未授权 `other_ai_credits` → `BUDGET_BLOCKED`（0 次生成调用）；② 报价不明（`cost_unknown`）→ `COST_UNKNOWN`，实时涨价（`2 -> 5`）或上游退出码 `45` → `BUDGET_BLOCKED`（预留安全退回，0 结算）；③ 响应提示切换付费 Gemini API → `BILLING_RISK_BLOCKED`（`paidApiFallbacks = 0`）；④ 第 2 张触发人机/CAPTCHA 验证 → 保留第 1 张成果，第 2 张报错 `VERIFICATION_REQUIRED` 并附 Flow 官方入口，第 3 张与后续请求均 0 次调用；`assertFlowImageCommandArgv` 与 `rejectWholeBatchRerun` 严词拒绝 `run` / `batch` / `cli_run` / `--resume-batch` / `--no-max-credits`。 |
| **AC3**：每张图关联远端编号、扣用证据与本地结果。检查可解码性、尺寸、摘要和重复文件，损坏则只补下载 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/flow-image-generation.test.ts`（二进制检验器 & AC3 用例）、`tests/integration/flow-image-stdio.test.ts` 与 `tests/ui/flow-image-panel-bridge.test.ts`：验证真实 PNG（IHDR + 全块 CRC-32 + `zlib.inflateSync` + IEND）、JPEG（SOI/SOF0/SOS/EOI）与 WebP（RIFF/WEBP/VP8X）头解析与像素宽高校验，拒绝截断 PNG/JPEG、单字节损坏、HTML 错误页伪装与尺寸不符；验证每张图在 `flow_image_items` 与 `job_artifacts` 中绑定 `remoteId`、`remoteArtifactRef`、扣用依据、实测尺寸与 SHA-256；验证截断损坏下载不落盘损坏文件、进入 `redownload_needed`，通过 `hub_control(redownload_artifact)` 仅调用 `media download` 补取原图（`regenerateCount = 0`、`resubmitCount = 0`、生成次数不增加）；验证完全重复 SHA-256 文件被检出为 `duplicate_alert` 并标注重复来源步骤，不覆盖前序成果且不触发整批重跑。 |
| **AC4**：模拟四张中第三张失联，前两张保留，第四张等待对账。真实验收先以单张最小任务核对上游活动 | **模拟 / 自动化测试验证（PASS）** + **待授权实测（`NOT_RUN`）** | **自动化与真实重启验证（PASS）**：`tests/unit/flow-image-generation.test.ts`（AC4 用例）、`tests/integration/flow-image-stdio.test.ts`（真实打包服务端重启启动对账）与 `tests/ui/flow-image-panel-bridge.test.ts`（无头 Chromium 面板键盘点击「核对原任务」）：4 张参考图任务中第 1、2 张成功核验归档（磁盘 PNG 全部通过二进制校验），第 3 张提交后失联 → 前 2 张完好保留，第 3 张进入 `reconciling`（预留 `2 积分 + 1 张` 冻结，展示官方入口），第 4 张保持 `waiting_upstream`（核价与生成派发次数均为 `0`）→ 对账（或服务重启自动对账）调用 `media status` + `media download` 找回第 3 张原图（重投生成次数 `0`）并单次结算后，自动推进完成第 4 张，最终 4 张本地 PNG 均合法且 SHA-256 互异、总生成次数严格为 `4`。<br>**真实账号单张最小任务核对上游活动实测**：**`NOT_RUN`**（详见第 4 节规程，待用户另行授权隔离登录与设定独立测试预算）。 |
| **AC5**：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读 / 严格校验实测（PASS）** + **待授权实测（`NOT_RUN`）** | **本机只读 / 严格校验实测（PASS）**：`npm run typecheck` 退出码 `0`；`npm run build` 产出 `build/plugin/` 与 `dist/ai-hub-0.1.0.zip`（7 个白名单文件，零源码/测试/交接/敏感信息）；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, findings=[]`；全量测试 **82/82 通过（35 套件，0 失败，0 跳过）**；无头 Chromium 实测 Flow 卡片与「任务」页在 `320px`/`375px`/`860px` 全三页零水平溢出、全键盘可操作、零控制台/CSP 报错；SQLite `schemaVersion` 保持 `4`；全仓增量源码、测试、构建产物与本文档脱敏扫描零命中。<br>**待授权实测（`NOT_RUN`）**：真实 Antigravity 桌面主环境 `aux_pane` 加载及真实 Google Flow 账号单张最小生成与官网活动对照均保持 `NOT_RUN`。 |

---

## 4. 待授权实测清单（`NOT_RUN`）与单张最小真实任务验收规程

| 待实测项 | 当前状态 | 阻塞原因与前提条件 |
|---|---|---|
| 隔离安装 `gflow-cli==0.124.0`、受控登录测试账号并执行**单张最小 Flow 图片生成**，对照 Flow 官方网页活动页与实际扣用 | **`NOT_RUN`** | 本机当前未全局安装或授权登录 `gflow-cli`，且用户尚未授予任何真实 Flow 积分/图片次数测试预算；严格遵守“严禁自行登录账号、严禁外发素材、严禁产生真实生成或扣费”红线。 |
| 真实 Antigravity 桌面 App 主环境安装 `dist/ai-hub-0.1.0.zip` 并人工核验 `aux_pane` 右侧栏中的 Flow 逐张卡片渲染 | **`NOT_RUN`** | 严格遵守未经授权不修改用户日常插件配置目录（`%USERPROFILE%\.gemini\config\plugins`）红线。 |

### 单张最小真实任务验收规程（仅在用户单独授权与设定独立测试预算后执行）

1. **隔离安装与登录**：使用 `uv` + Python 3.13 隔离安装固定版本 `gflow-cli==0.124.0`，通过环境变量 `AI_HUB_GFLOW_BIN` 指定原生 `gflow.exe`，由用户本人在独立隔离配置中完成 Flow 登录（不复用日常浏览器资料）。
2. **只读基线采样**：先调用 `hub_status(refresh: true)` 记录生成前各积分池与图片次数的实测值及采样时间，并同步在 Flow 官方网页（`https://labs.google/fx/tools/flow`）记录活动页基线。
3. **最小独立测试预算授权**：在独立测试项目内仅授权 1 个非敏感参考图目录，将 Flow 单任务上限设为最小可测值（如图片张数上限 `1 张`、积分上限匹配单张报价或 `0` 积分模型），由用户本人在右侧栏「预算」页确认生效。
4. **单张预检与执行**：执行 `hub_plan`（`count: 1`、白名单模型与宽高比、`provider: "flow"`）确认 `canDispatch: true` 且零消费，再调用 `hub_submit` 执行单张生成。
5. **上游活动核对与补下载演练**：核验落盘 PNG 的真实像素宽高、SHA-256、远端编号及扣用依据是否与 Flow 官网活动页一致；手动将本地归档文件移出备份目录后触发 `hub_control(action: "redownload_artifact")` 确认仅补下载原图且 Flow 官网活动页无新增生成记录；如遇上游改版、报价不明或人机验证，立即停止并记录具体限制。

---

## 5. 未决风险与后续演进

1. **上游 `gflow-cli` 实际子命令与 JSON 字段漂移风险**：`gflow-cli v0.124.0` 依赖 Google Flow 非官方网页接口；上游不同子版本对 `image quote` / `image t2i` / `image i2i` / `media status` / `media download` 的具体输出字段或存在微调。在进入真实账号单张实测时，需第一时间对照实际 stdout/stderr 核实字段映射，若不匹配则立即降级为官网交接而不盲目重试。
2. **主客观验收边界**：本票已实现真实二进制可解码性、像素尺寸、SHA-256 摘要与跨张完全重复四项客观核验；构图主观相似度与创作质量仍需由用户人工抽查，不以二进制校验替代美学验收。
3. **与后续工单衔接**：`flow:generate_video`（T12 / Issue #13）仍独立路由，不会复用图片报价或图片张数上限；`src/storage/migrations.ts` 保持 v4 不变，可直接与并行分支 #10（Colab）和 #14（AI Studio）无冲突合入主干。
