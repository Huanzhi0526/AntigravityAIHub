# R19 · Issue #67 验收报告：Flow 素材与补下载

- 分支：`feat/r19-67`（基线 `ea037e8`，已包含 R03 #51、R06 #54、R14 #62 与 R16 #64）
- 关联规格：Issue #48（用户故事 20、36、41）
- 数据库迁移：未修改 `src/storage/migrations.ts`（在 `src/adapters/flow/asset-recovery-real.ts` 中使用幂等 `CREATE TABLE IF NOT EXISTS flow_asset_catalog_r19` 与 `flow_reusable_characters_r19`）

## 变更摘要

1. **新增 Flow 真实 `gflow-cli 0.124.0` 按账号隔离素材目录、可复用角色与零重生成补下载模块**（`src/adapters/flow/asset-recovery-real.ts`）：
   - 与 0.2 既有 `reconcile-recovery.ts`（V17）完全共存，不破坏任何既有导出符号或测试。
   - **按账号隔离与编号持久化**：
     - `flow_asset_catalog_r19` 与 `flow_reusable_characters_r19` 均强制绑定 `account_id`，完整持久化 `job_id`（任务编号）、`media_id`（远端媒体编号）与 `request_key`（本机请求键）；
     - `listAssetsByAccount`、`listReusableCharactersByAccount`、`previewSelectedAssetScope` 严格按账号隔离；发现任意跨账号素材或角色时立即硬性拦截（`POLICY_CONFLICT`），绝不跨账号混用素材或覆盖他人记录。
   - **真实 `0.124.0` 命令契约与防假命令守卫**：
     - `buildRealFlowDataListArgv` → `data list <images|videos> [--profile <P>] [--limit <N>] --json`
     - `buildRealFlowDataMediaCheckArgv` → `data media <MEDIA_ID> --check [--profile <P>] --json`
     - `buildRealFlowDataDownloadArgv` → `data download <MEDIA_ID> --out <DIR> [--profile <P>] --json`（**强制仅限 `assetKind === "video"`**）
     - 上述全部 argv 构造后强制经过 R03 `assertFlowArgsMatchRealContract(argv)` 校验，绝不调用不存在的 `media status` / `media download` / `image quote` / `video quote` 或虚构参数。
   - **图片与视频补下载差异诚实边界**：
     - 对 R03 已核实的「`gflow-cli 0.124.0` 的 `data download` 仅支持视频、不支持图片」事实诚实处理：图片缺失原件时仅调用 `data media <MEDIA_ID> --check --json` 核对状态或读取本地已归档原件，**绝不假装调用只支持视频的 `data download`，也不重新生成**（`imageDownloadUnsupportedHonest: true`、`regenerateCalls: 0`）。
   - **临时 `.part` 校验与完好原件零覆盖**：
     - 补下载先检查本地目标文件是否已存在且通过格式与 SHA-256 校验；如已完好直接返回 `preserved_existing`（不调用下载、不覆盖）。
     - 视频补下载先写入隔离临时目录，再暂存为 `.part` 文件并通过 `inspectFlowVideoBytes` 严格核对 MP4/WebM 容器魔数与 SHA-256 完整性，校验通过后原子移动至目标路径；**缺失、损坏、下载失败或远端过期时立即清理 `.part`，100% 完整保留已成功既有文件与批次兄弟文件，零覆盖**。
   - **断线零重生成与本机请求键诚实边界**：
     - 按原 `mediaId` 恢复全程 `regenerateCalls === 0`、`usedFakeCommand === false`。
     - **当无 `mediaId` 且提交结果不明（`outcome_unknown`）时硬性保持 `pending_reconcile`（待核对），不调用任何外部生成或下载命令，绝不重跑整批，并显式声明 `localRequestKeyIsNotRemoteDedupProof: true`（本机 `requestKey` 绝不是远端平台已去重的凭据）**。
2. **双端共享 Hub 服务与独立 MCP 工具入口**（`src/shared/types.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`）：
   - 在 `PlatformStatusSummary` 挂载可选 `flowAssetsRecoverySummary`，并在 `hub_status` 文本摘要中输出账号范围统计、请求键诚实边界与图片/视频差异说明。
   - 新增 `HubService.flowAssetRecovery` 与共享入口 `HubService.handleFlowAssetsR19(...)` / `formatFlowAssetsR19AsText(...)`。
   - 新增独立非冲突 MCP 工具：面板入口 `hub_app_flow_assets_r19`（`visibility: ["app"]`）与 Agent 入口 `hub_flow_assets_r19`（`visibility: ["model", "app"]`），共用同一实现。
3. **右栏「素材与补下载」卡片**（`src/panel/views/flow-assets-recovery.ts` + `src/panel/views/flow.ts` 最小挂载钩子）：
   - 展示 `零重生成补取`、`账号隔离` 徽章、`本机请求键非远端去重凭据` 与 `data download 不支持图片` 诚实说明、当前账号统计、持久化 `jobId` / `mediaId` 列表与可复用角色卡片。
   - 日常界面可见文案全部使用自然中文，不含字面量 `NOT_RUN` 工程标识（报告与结构化数据按规范保留 `NOT_RUN`）。
   - 375px 窄栏自适应换行，零横向溢出。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- 新增 R19 测试套件：
  - `tests/unit/r19-flow-assets-recovery.test.ts` → **6/6 PASS**（账号隔离与跨账号拦截、真实 `0.124.0` argv 与图片禁走 `data download`、视频 `.part` + MP4 + SHA-256 零重生成恢复、图片诚实 `data media --check` 零下载零重生成、损坏/过期/缺失保留完好既有与兄弟文件、无 `mediaId` + `outcome_unknown` 保持待核对且 `localRequestKeyIsNotRemoteDedupProof=true`）
  - `tests/integration/r19-flow-assets-recovery-stdio.test.ts` → **2/2 PASS**（真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 核验 + `hub_flow_assets_r19` / `hub_app_flow_assets_r19` 双入口一致零重生成补取与重复补取保留原件）
  - `tests/ui/r19-flow-assets-recovery-panel.test.ts` → **1/1 PASS**（Playwright 无头 Chrome SEP-1865 桥接核验卡片文案、`#panel-flow` 零 `NOT_RUN` 泄漏、零 console/page 错误与 375px 零横向溢出）
- 回归测试（全部通过）：
  - `tests/unit/r03-flow-command-contract.test.ts`、`tests/integration/r03-flow-command-contract-stdio.test.ts`、`tests/ui/r03-flow-command-contract-panel.test.ts` → **10/10 PASS**
  - `tests/unit/r14-flow-image-generation.test.ts`、`tests/integration/r14-flow-image-generation-stdio.test.ts`、`tests/ui/r14-flow-image-generation-panel.test.ts` → **8/8 PASS**
  - `tests/unit/r16-flow-text-video.test.ts`、`tests/integration/r16-flow-text-video-stdio.test.ts`、`tests/ui/r16-flow-text-video-panel.test.ts` → **8/8 PASS**
  - `tests/ui/flow-panel-bridge.test.ts` → **1/1 PASS**
  - `tests/unit/v17-flow-reconcile-recovery.test.ts` → **10/10 PASS**
  - `tests/ui/v17-flow-reconcile-panel.test.ts` → **1/1 PASS**（首轮并跑时发生背景 #4 自动派发竞态断言 `4 !== 3`，复跑单独通过；未改动 V17 代码）

### (b) 本地类型 / 构建 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 914.1 KiB，`ai-hub-server.mjs` 5272.5 KiB，`dist/ai-hub-0.2.0.zip` sha256 `92e21c09fe5466dd...`）
- `npm run validate:plugin` → PASS（插件目录、ZIP、SHA-256 清单均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实在线 Google Flow 账号下执行 `gflow data list`、`gflow data media --check`、`gflow data download` 找回真实线上媒体（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主加载右栏与交互（未触碰 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首用体验测试：`NOT_RUN`

## 供后续工单复用的导出接口（R30 / R31 / R32）

- 常量：`FLOW_ASSETS_R19_CLI_VERSION`、`FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION`、`FLOW_ASSETS_R19_REQUEST_KEY_HONESTY`
- 纯函数与建表：`ensureFlowAssetsR19Schema`、`buildRealFlowDataListArgv`、`buildRealFlowDataMediaCheckArgv`、`buildRealFlowDataDownloadArgv`
- 服务类：`FlowRealAssetRecoveryService`（`HubService.flowAssetRecovery`）
- Hub / MCP 入口：`HubService.handleFlowAssetsR19`、`formatFlowAssetsR19AsText`、`hub_app_flow_assets_r19`、`hub_flow_assets_r19`
- 面板视图：`renderFlowAssetsRecoveryCard`（`src/panel/views/flow-assets-recovery.ts`）

## 变更文件清单

- `src/shared/types.ts`
- `src/adapters/flow/asset-recovery-real.ts`（新增）
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/flow-assets-recovery.ts`（新增）
- `src/panel/views/flow.ts`
- `tests/unit/r19-flow-assets-recovery.test.ts`（新增）
- `tests/integration/r19-flow-assets-recovery-stdio.test.ts`（新增）
- `tests/ui/r19-flow-assets-recovery-panel.test.ts`（新增）
- `docs/tickets/R19-issue-67.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
