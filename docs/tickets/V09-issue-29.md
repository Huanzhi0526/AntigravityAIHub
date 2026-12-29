# V09（GitHub Issue #29）验收与交付记录：在 Colab 核对算力用量和活动实例

- **对应工单**：[Issue #29 — [V09] 在 Colab 核对算力用量和活动实例](https://github.com/Huanzhi0526/AntigravityAIHub/issues/29)（隶属总规格 [Issue #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)）
- **实现分支**：`feat/v02-29`（独立 Git Worktree，基于 `main` / `214c799`，未执行 `git push` 或合并）
- **防冲突与只读边界声明**：
  - 未修改 `src/storage/migrations.ts`（核心 SQL 迁移保持 **v5**）；真实只读 CU 历史采样点持久化于既有独立文件 `colab-readonly-cache.json`（由 `ColabReadOnlyCacheStore` 管理，兼容 0.1.0 无历史数组缓存格式）。
  - 查询严格保持只读：复用既有只读命令白名单（`assertReadOnlyColabArgs`），未执行任何创建、运行、上传、下载、登录或停机命令。
  - 未触碰用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未产生任何真实算力分配或消费。
  - 共享文件修改均按 `// V09 (#29)` 注释增量添加。

---

## 1. 变更摘要

### 1.1 显式数据状态模型与真实历史曲线数据（`src/shared/types.ts`、`src/adapters/colab/cache.ts`、`src/adapters/colab/adapter.ts`）

- **`src/shared/types.ts`**：
  - 新增 `ColabUsageDataState`（`"verified" | "verified_zero" | "stale" | "no_data" | "read_error"`）、`COLAB_USAGE_STATE_LABELS` 与 `ColabUsageSample`（`{ sampledAt, totalCu, burnRateCuPerHour, activeRuntimeCount }`）；
  - `PlatformStatusSummary` 增补可选字段 `colabUsageState`、`usageHistory` 与 `hasEnoughHistoryForChart`；
  - `PlatformRuntimeSummary` 增补可选字段 `officialVerifyUrl`。
- **`src/adapters/colab/types.ts` & `src/adapters/colab/ownership.ts`**：
  - 导出共享常量 `COLAB_OFFICIAL_VERIFY_URL = "https://colab.research.google.com/"`，避免模块循环依赖；
  - 每条活动实例（`hub_owned` / `external_owned` / `ownership_unknown`）均附带 `officialVerifyUrl`、`hardware`、`machineShape`、`variant`、`status`、`ownershipLabel`、`ownershipReason`，只读阶段强制 `stopAllowed: false`。
- **`src/adapters/colab/cache.ts`**：
  - `ColabReadOnlyCacheStore` 为每个作用域维护最多 **48 个**真实核实非错误采样点（`MAX_COLAB_USAGE_HISTORY_POINTS = 48`）；
  - 仅在 `freshness === "verified"` 且无错误、`total_cu` / `burn_rate` 为实测数值时追加采样，并按 `sampledAt` 去重（防止 TTL 缓存或同时间戳重复读取伪造第 2 个历史点）；
  - `toStaleSummary()` 降级时完整保留上次核实读数、原 `sampledAt`、`usageHistory` 与 `hasEnoughHistoryForChart`，绝不写入虚假或归零采样点；
  - 兼容读取 0.1.0 遗留的不含 `usageHistory` 字段的 `colab-readonly-cache.json`；落盘前继续经过 `detectSensitivePatterns` 检查。
- **`src/adapters/colab/adapter.ts`**：
  - `no_data`：未安装 CLI / `UnconfiguredColabAdapter`；
  - `read_error`：无缓存时遇到 CLI 失败、超时、鉴权失败或输出格式异常；
  - `verified_zero`：经 CLI 实测确认 `totalCu === 0 && burnRateCuPerHour === 0`（与无数据、读取失败严格区分）；
  - `verified`：经 CLI 实测确认非零总 CU 或消耗速率；
  - `stale`：超时/失败回退至上次成功缓存样本；
  - 始终保留 `balanceDisclosure` 混合总余额诚实说明（不猜测赠额与已购来源拆分）。
- **`src/server/snapshot.ts`**：
  - `formatSnapshotAsText()` 增补 Colab `用量数据状态` 与真实采样点数说明（Agent 与侧栏读数口径一致）。

### 1.2 原生 Colab 页签 UI（`src/panel/views/colab.ts`、`src/panel/styles.css`）

- 遵循 `方案附件/AI-Hub-0.2-原生风格体验稿.html` Colab 视图布局：
  - 标题「算力用量」+ 刷新图标按钮（`data-testid="btn-colab-refresh"`）+ 显式数据状态徽章（`data-testid="colab-usage-state-badge"`）+ 陈旧标记（`data-testid="stale-badge-colab"`）；
  - 两列关键指标网格（`tabular-nums`）：**账号总余额**（常驻副文案「混合总余额（非纯赠额）」，无数据时显示「未获取」、无缓存报错显示「读取失败」、真实零值显示 `0.00 CU` 并标「已核实为零」）与 **当前消耗**（`CU/h`）；
  - 独立显示精确采样时间（`data-testid="colab-sampled-time"`，陈旧态标注「保留上次核实读数」）；
  - **禁止虚假曲线**：仅当 `usageHistory.length >= 2` 时渲染真实 SVG `<polyline>` 折线图（`data-testid="colab-usage-chart"`），0 或 1 个采样点时仅展示「历史采样点不足，暂不绘制用量曲线」（`data-testid="colab-usage-chart-empty"`），不渲染任何占位 SVG 曲线；
  - 运行时列表清晰区分空会话（「当前无运行中的实例」）、不可知（附官网核对入口）、陈旧缓存提示（`data-testid="colab-runtimes-stale-note"`）与三态归属标签（硬件、`machineShape / variant`、状态、归属理由与「在 Colab 官网核对」链接）；
  - 增补 `.plot-wrap`、`.plot-meta`、`.plot-empty` 最小样式，保持 `320px / 375px / 860px` 零水平溢出，且 Colab 故障不阻塞 Flow 与 AI Studio 页签。

---

## 2. 测试覆盖与验证分层

### 2.1 (a) 自动化 / 模拟 / 受控验证（`PASS`）

所有测试均在隔离临时目录、`PATH`/`USERPROFILE`/`HOME` 隔离环境与受控 mock/fake CLI 下执行，零真实云端调用或消费：

- **新增单元测试**：`tests/unit/v09-colab-usage-and-runtimes.test.ts`（4/4 `PASS`）
  - 验证混合总余额披露（不猜赠额拆分）；
  - 验证 `no_data`、`read_error`、`verified_zero`、`verified` 与 `stale` 状态严格区分；
  - 验证 `usageHistory` 上限 48 点、同时间戳去重、跨实例 `colab-readonly-cache.json` 持久化、0.1.0 遗留缓存兼容及零敏感信息泄露；
  - 验证三态实例归属、`officialVerifyUrl`、`stopAllowed: false`、零变更 CLI 调用、文本摘要一致性及 Flow/AI Studio 可用性。
- **新增集成测试**：`tests/integration/v09-colab-readonly-stdio.test.ts`（1/1 `PASS`）
  - 通过打包后的 `build/plugin/bin/ai-hub-server.mjs`（stdio MCP）+ `tests/fixtures/fake-colab-cli.mjs` 验证：首次采样 1 点不可画图、二次采样 2 点解锁曲线、真实 `0.00 CU` 与空会话返回 `verified_zero`、零变更子命令执行、`colab-readonly-cache.json` 脱敏无原始邮箱；
  - 另起隔离 `PATH`（屏蔽宿主可执行文件）且无 CLI 实例，验证 `no_data` 且 Flow/AI Studio 不受影响。
- **新增无头 Chromium UI 测试**：`tests/ui/v09-colab-panel.test.ts`（1/1 `PASS`）
  - 验证 `no_data`（「未获取」、无图）、`read_error`（「读取失败」、无图）、`verified_zero`（`0.00`、`当前无运行中的实例`、1 点无图）、2 点 `verified`（真实 SVG `<polyline>` 曲线、混合总余额说明、三态归属与官网核对链接回调、无原始邮箱）、超时 `stale`（保留曲线/实例陈旧提示/原采样时间）、`320 / 375 / 860 px` 零水平溢出、零控制台/页面错误。
- **既有 Colab 回归测试**（13/13 `PASS`）：
  - `tests/unit/colab-adapter.test.ts`（10/10 `PASS`）
  - `tests/ui/colab-card-ui.test.ts`（1/1 `PASS`）
  - `tests/ui/colab-short-job-panel-bridge.test.ts`（1/1 `PASS`）
  - `tests/ui/colab-long-job-panel-bridge.test.ts`（1/1 `PASS`）
- **新增测试汇总**：`suites 3` / `tests 6` / `pass 6` / `fail 0`；**既有回归汇总**：`suites 5` / `tests 13` / `pass 13` / `fail 0`。

### 2.2 (b) 本机只读 / 严格校验实测（`PASS`）

- `npm run typecheck`（`tsc --noEmit`）：**exit 0**（0 错误）
- `npm run build`（`node scripts/build.mjs`）：**exit 0**
  - `build/plugin/panel.html`：`393.8 KiB`
  - `build/plugin/ai-hub-server.mjs`：`3037.6 KiB`
  - `dist/ai-hub-0.1.0.zip`：`729.6 KiB`（7 files，`sha256=fdf8c46d0d437e33...`）
- `npm run validate:plugin`（`agy plugin validate --strict --json` + SHA-256 清单核对）：**exit 0**
  - 插件目录：`errors=0, warnings=0, notes=0`
  - 插件 ZIP：`errors=0, warnings=0, notes=0`
  - 清单核对：`files=7`，SHA-256 一致
- **本机只读对照核验**：`node --import tsx scripts/verify-colab-readonly.ts`（严格脱敏输出，无邮箱、无真实余额、无个人路径）：
  - `status`: `"connected_readonly_parity_pass"`
  - `cliVersion`: `"0.8.1"`
  - `locationLabel`: `"PATH 中的 colab.exe"`
  - `connectionStatus`: `"connected"`
  - `capabilityLevel`: `"readonly"`
  - `accountVerifiedRedacted`: `true`
  - `activeRuntimeCount`: `0`（`hub_owned: 0, external_owned: 0, ownership_unknown: 0`）
  - `rawReadonlyCommands` & `adapterReadonlyCommands`: 均为 `["version", "usage", "sessions", "whoami"]`
  - `mutatingCommandsExecuted`: `0`
  - `sensitiveLeaksCount`: `0`
  - `sampledAt`: `"2026-12-29T07:37:09.931Z"`

### 2.3 (c) 真实桌面交互 / 5 用户试用 / 在线云端消费（`NOT_RUN`）

- 真实 Antigravity 桌面宿主中重新安装并打开 Colab 页签的视觉与交互验收：**`NOT_RUN`**。
- 5 名用户试用验证：**`NOT_RUN`**。
- Colab / Flow / AI Studio 真实在线算力分配、脚本执行、停机释放或任何付费/额度消费实测：**`NOT_RUN`**（本票仅只读核对，不授予消费权限）。

---

## 3. 集成与合并说明

- 本分支严格遵循 Wave 2 契约：未修改 `src/storage/migrations.ts`（保持 SQL schema v5）。
- 共享文件 `src/shared/types.ts`、`src/server/snapshot.ts` 均为增量追加且带 `// V09 (#29)` 标记。
- 合入主干时注意 `src/panel/styles.css` 仅在 `.plot-svg` 后追加 `.plot-wrap` / `.plot-meta` / `.plot-empty`；`src/panel/views/colab.ts` 与 `src/adapters/colab/*` 归本票独占。
- 合并后建议在主干执行一次全量 `npm test` 与 `npm run validate:plugin` 复核。
