# T03（GitHub Issue #4）验收记录：核对 Flow 连接、积分池和图片次数

- **关联工单**：GitHub Issue #4（父规格：Issue #1 用户故事 4–7、24）
- **实现分支**：`feat/issue-4-t03`
- **评估与适配基线**：外部隔离安装的 `gflow-cli v0.124.0`（MIT，[上游仓库](https://github.com/ffroliva/gflow-cli/releases/tag/v0.124.0)），运行时不随插件压缩包分发，亦未新增任何 npm 第三方依赖。
- **官方核对入口**：`https://labs.google/fx/tools/flow`（另参考 [Flow 官方积分说明](https://support.google.com/flow/answer/16526234?hl=en)）
- **数据库迁移变更**：无（只读快照、429 退避窗口与风控验证停试锁定均保存在独立内存只读缓存 `InMemoryFlowReadOnlyCache` 中，不修改 SQLite schema v1，避免与并行工单迁移号冲突）。

---

## 一、架构与核心实现摘要

1. **隔离可执行文件定位与版本核对（`src/adapters/flow/locator.ts`）**：
   - 支持通过 `AI_HUB_GFLOW_BIN`、`AI_HUB_GFLOW_DIR` 或适配器选项定位隔离安装的 `gflow` 可执行文件，并支持通过 `AI_HUB_FLOW_DISABLED=true` / `AI_HUB_FLOW_ENABLED=false` 单独禁用 Flow 接入而不影响 Colab 与 AI Studio。
   - 拒绝 URL、上级目录穿越（`..`）及 Windows 下的脚本包装器（`.cmd`/`.bat`/`.ps1` 等），对输出位置标签严格脱敏，不暴露任何个人主目录绝对路径。
   - 通过只读 `--version` 核对版本号，区分 `pinned_match`（精确匹配 `v0.124.0`）、`version_mismatch`（漂移告警）、`version_unknown`、`not_installed` 与 `disabled`。
2. **严格只读动作白名单与零消费防线（`src/adapters/flow/allowlist.ts`、`src/adapters/flow/executor.ts`）**：
   - 仅允许三条固定只读命令元组：`["--version"]`、`["auth", "status", "--json"]`、`["credits", "user", "--json"]`（严禁传入会启动无头浏览器续期的 `--refresh`、跨账号选项或 `--provider`）。
   - 执行器强制 `shell: false` 与超时上限，并在启动子进程前二次校验参数白名单；对图片生成、视频生成、文件上传、本地素材写入、充值、自动登录/续期及 Gemini API / 第三方付费提供方调用一律抛出 `READ_ONLY_BLOCKED`（`possibleCharge: false`），外部调用次数恒为 `0`。
3. **多积分池区分、缺项诚实标注与 CLI/官网核对边界（`src/adapters/flow/parser.ts`、`src/adapters/flow/index.ts`）**：
   - 按来源独立展示并区分：
     1. **每日 Flow 积分**（`daily_flow_credits`）及重置时间；
     2. **月度 Flow 积分**（`monthly_flow_credits`）及重置时间；
     3. **其他 AI 积分（Google One）**（`other_ai_credits`，固定标注 `autoFallbackAllowed: false`：默认不作为自动补扣池，防止误花未授权积分）；
     4. **图片用量 / 可用次数**（`image_quota`，附上游 0 积分观测说明与官网活动页核对提示）。
   - 仅当 CLI 返回真实数值（含合法数值 `0`）时标为 `platform_verified`；任何缺失、`null` 或无法识别的分项与重置时间均严格标记为 `value: null`、`displayValue: "未知"`、`source: "unknown"`，严禁猜零。若上游 `gflow-cli v0.124.0` 仅返回未拆分的聚合 `credits` 余额，则诚实展示聚合项并保持每日/月度分池为「未知」，提示用户到 Flow 官网账户菜单核对。
   - 始终附带 `sampledAt` 精确采样时间、非官方接入与账号风控免责声明（`riskNotice`）、CLI 实测项与必须到官网查看项的清晰边界（`verificationBoundary`）及官方网页入口。
4. **异常、风控停试、429 限流退避与陈旧快照（`src/adapters/flow/cache.ts`、`src/adapters/flow/index.ts`）**：
   - 未安装：展示 `uv` + Python 3.13 固定 `gflow-cli==0.124.0` 隔离安装指引、风险提示与官网入口。
   - 未登录或 Cookie/会话失效：返回 `AUTH_REQUIRED`（`possibleCharge: false`），立即停止后续查询，提示受控重登或官网核对，绝不自动弹出或劫持日常浏览器。
   - 平台人机/风控挑战：返回 `VERIFICATION_REQUIRED`（`retryable: false`），立即触发内存停试锁定（后续查询外部命令调用次数为 `0`），提示前往 Flow 官网由本人处理。
   - 接口 429 限流 / 临时超时：按 `Retry-After`（默认 60 秒）进入安全退避窗口（退避期内外部调用次数为 `0`），若存在上次成功采样快照则保留原值与原 `sampledAt` 并标为 `freshness: "stale"`（陈旧）。
   - 故障隔离：Flow 任意异常仅影响 Flow 卡片，Colab 与 AI Studio 卡片及侧栏交互完全正常。
5. **公共类型、文字摘要与右侧栏展示扩展（`src/shared/`、`src/server/snapshot.ts`、`src/panel/`）**：
   - 仅以向后兼容的可选字段扩展 `PlatformMetric` 与 `PlatformStatusSummary`，同步增强 `formatSnapshotAsText` 与单文件右侧栏卡片渲染，保证无界面文字摘要与右侧栏结构化快照同源一致，并在 `320px`/`375px`/`860px` 宽度下零水平溢出。

---

## 二、完整复现命令

在仓库根目录（或本工单隔离工作目录）执行：

```powershell
# 1. TypeScript 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主 CLI 严格校验（要求目录与 ZIP 均为 0 error、0 warning）
npm run validate:plugin

# 4. 运行全量自动化测试（单元 + MCP 集成 + 无头 Chromium UI 桥接 + 插件包安全校验）
npm test
```

---

## 三、分级验收证据（逐条对照 Issue #4 Acceptance Criteria）

### 1. 模拟 / 自动化测试验证（PASS — 25/25 通过，0 跳过）

| Issue #4 验收条款 | 验证方式与测试文件 | 实测结果 |
|---|---|---|
| 记录所用版本与非官方接入风险；未安装、未登录、需要验证时给出可操作提示与官方网页入口 | `tests/unit/flow-adapter.test.ts`、`tests/integration/flow-mcp-stdio.test.ts`、`tests/ui/flow-panel-bridge.test.ts` | **PASS**：覆盖未安装（含 `uv` + Python 3.13 + `v0.124.0` 指引）、单独禁用、版本精确匹配/版本漂移告警、`AUTH_REQUIRED`、`VERIFICATION_REQUIRED` 停试锁定（后续刷新 0 次外部调用），所有状态均携带非官方风控免责声明与 `https://labs.google/fx/tools/flow` 入口。 |
| 按来源区分每日/月度 Flow 积分、其他 AI 积分、图片用量及重置时间；不可见分项标「未知」并显示采样时间 | `tests/unit/flow-adapter.test.ts`、`tests/integration/flow-mcp-stdio.test.ts`、`tests/ui/flow-panel-bridge.test.ts` | **PASS**：完整多池返回独立区分四类分项与重置时间，其他 AI 积分明确标 `autoFallbackAllowed: false`（默认不自动补扣）；合法数值 `0` 与缺项 `null` 严格区分，缺项恒为 `value: null` / `"未知"` / `source: "unknown"`；支持未拆分总余额诚实展示与文本兜底解析，精确记录 `sampledAt` 并保持文字摘要与结构化快照同源一致。 |
| 只接受必要只读查询操作；未发生生成、上传、素材写入、充值或其他渠道调用 | `tests/unit/flow-adapter.test.ts`（含 `assertAllowedOperation`、`assertReadOnlyArgv` 与 `NodeFlowCommandExecutor` 实测） | **PASS**：完整刷新仅调用 `--version`、`auth status --json`、`credits user --json`；对图片生成、视频生成、文件上传、本地写入、充值、`--refresh`、登录/续期、MCP 启动及 Gemini API / ElevenLabs 渠道切换全部硬拦截为 `READ_ONLY_BLOCKED`，受禁调用执行次数实测为 **`0`**；`NodeFlowCommandExecutor` 以 `shell: false` 实测放行 `--version` 并在拉起进程前拦截非白名单参数。 |
| 覆盖余额缺项、会话失效、风控验证与 429 限流（含陈旧快照保留）；故障仅影响 Flow；脱敏零泄露 | `tests/unit/flow-adapter.test.ts`、`tests/integration/flow-mcp-stdio.test.ts`、`tests/ui/flow-panel-bridge.test.ts` | **PASS**：429 限流与超时后保留上次快照、维持原 `sampledAt` 并标 `stale`，退避窗口内 0 次上游请求；上游结构漂移与非法提供方响应均安全隔离，Colab 与 AI Studio 卡片及侧栏交互完全正常；恶意 stderr（含用户路径、邮箱、Cookie、Token、API Key）脱敏后 `detectSensitivePatterns` 检出数为 `0`；真实无头 Chromium 在严格默认 CSP 下 `320px`/`375px`/`860px` 零水平溢出、零控制台报错。 |

### 2. 本机只读 / 严格校验实测（PASS）

- **本机环境只读探测（未安装、未登录、未写入任何用户主配置）**：
  - `node --version`：`v24.16.0`
  - `agy --version`：`1.5.30`
  - `uv --version`：`uv 0.12.23`（可用于后续经用户授权后的 Python 3.13 隔离安装）
  - `Get-Command gflow`：`NOT_FOUND_IN_PATH`（本机 PATH 当前未安装全局 `gflow`，未擅自安装或拉起浏览器登录）
- **独立打包 MCP 服务端本机只读实测（`tests/integration/flow-mcp-stdio.test.ts`）**：
  - 在隔离空工作目录以 `node build/plugin/bin/ai-hub-server.mjs` 启动真实打包服务端并调用 `hub_status`，实测 `flow.dependency.installed === false`、`flow.dependency.expectedVersion === "0.124.0"`、`flow.connectionStatus === "unconfigured"`、全部指标为 `"未知"`、包含完整非官方风险声明与 Flow 官网入口，且支持通过 `AI_HUB_FLOW_DISABLED=true` 单独禁用以及安全拒绝非法 URL 路径配置。
- **插件严格校验实测（`npm run validate:plugin`）**：
  - `agy plugin validate build/plugin --strict --json`：退出码 `0`，`errors=0, warnings=0, notes=0`
  - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`，`errors=0, warnings=0, notes=0`（包内 7 个白名单文件，零个人路径或凭据泄露）

### 3. 待授权实测（`NOT_RUN`）

| 待实测项 | 当前状态 | 原因与前置条件 |
|---|---|---|
| 隔离安装 `gflow-cli v0.124.0` 并使用真实 Google 账号登录后，对照 Flow 官方网页活动页与 CLI 实测读数 | **`NOT_RUN`** | 严格遵守“严禁自行登录账号、严禁擅自全局安装或拉起浏览器、严禁产生真实调用”红线；需由用户在获授权后的隔离测试环境中通过 `uv` + Python 3.13 安装 `gflow-cli==0.124.0` 并手动完成受控登录，再对照 Flow 官网核对每日/月度积分、其他 AI 积分与图片次数。 |
| 真实 Antigravity 桌面 App 加载本插件并人工核验 `aux_pane` 右侧栏中的 Flow 卡片渲染与外链跳转 | **`NOT_RUN`** | 严格遵守不修改用户日常主插件配置目录红线；待用户在隔离工作区或授权目录加载 `dist/ai-hub-0.1.0.zip` 后人工核验。 |

---

## 四、未决风险与后续注意

1. **上游接口与字段结构差异风险**：根据对 `gflow-cli v0.124.0` 开源实现与文档的核查，该版本 `credits user --json` 可能仅暴露聚合后的 Flow 积分余额而将部分订阅/分级字段返回为 `null`，且图片每日次数属于按模型独立统计。当前适配器已针对“完整多池 JSON”与“未拆分聚合余额”双形态实现诚实标注，但真实账号下的精确字段映射仍需在获授权的实测阶段与官网账户菜单逐项比对。
2. **风控与限流策略**：内存停试锁定与 429 退避在单进程生命周期内有效；跨进程重启后若账号仍处于上游风控状态，首次探测会再次捕获验证挑战并立即重新锁定。
3. **非官方接入稳定性**：`gflow-cli` 基于 Flow 非官方网页接口，上游随时可能改版；用户可随时设置 `AI_HUB_FLOW_DISABLED=true` 单独停用 Flow 适配器并直接通过官方网页入口操作。
