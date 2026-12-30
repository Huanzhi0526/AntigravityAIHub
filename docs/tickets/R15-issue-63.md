# R15 · Issue #63 验收报告：Flow 图像编辑

- 分支：`feat/r15-63`（基线 `ea037e8`，已包含 R03 #51、R06 #54、R13 #61、R14 #62 与 R16 #64）
- 关联规格：Issue #48（用户故事 37）
- 数据库迁移：未修改 `src/storage/migrations.ts`（在 `src/adapters/flow/image-edit-contract.ts` 中使用幂等 `CREATE TABLE IF NOT EXISTS flow_image_edit_r15_lineage`）

## 变更摘要

1. **新增真实 `gflow-cli 0.124.0` Flow 图像编辑契约矩阵、局部遮罩守卫与谱系引擎**（`src/adapters/flow/image-edit-contract.ts`）：
   - 固化 `FLOW_IMAGE_EDIT_0_124_0_MATRIX`（逐项对照 `tests/fixtures/gflow-0.124.0-help-sample.json`）：
     - `reference_edit` → `image i2i`（`cloud_upload` / `uploadsToCloud: true` / `zero_credit_image_limit` / 锁定 `--provider flow` 与位置提示词）；
     - `local_inpaint` → 无 CLI 遮罩参数（实测 `0.124.0` 无 `--mask` / `--region` / `--inpaint`），标注 `blocked_no_cli_mask`、`unsupported_unverified`，严禁用 `image i2i` 整图重画冒充局部编辑；
     - `upscale` → `image upscale`（`MEDIA_ID` + `--scale 2k|4k|8k` + `--out`；明确 2K 当前为 0 积分限次、4K/8K 需 Ultra 套餐且属待核实云端操作）；
     - `extract_layers` → `image layers`（`SOURCE` + 唯一支持 `--prompt` + `--out-dir`；标明 `spends_credits=true`、`unverified_cloud_op`，绝不计为本机免费）；
     - `export_svg` → `image svg`（位置 `PROMPT` + `--aspect 1:1|9:16|16:9|3:4|4:3` + `--embed|--no-embed` + `--out-dir`；标明 `spends_credits=true`、`unverified_cloud_op`，绝不计为本机免费，写入前强制 XSS 安全净化）；
     - `svg_to_pptx` → `image pptx`（唯一纯本机转换 `local_only` / `local_free` / 零云端上传，依赖可选 `python-pptx`）。
   - 提供硬性不变量校验 `isOpMarkedLocalFreeSafe(...)`：仅纯本机且零云端上传操作可标为本机免费，任何待核实云端操作绝不计为本机免费。
   - 实现 `buildRealFlowImageEditArgv(...)`：构造严格通过 R03 `assertFlowArgsMatchRealContract(argv)` 的命令，拒绝 `local_inpaint` 伪装替换、非 Flow `--provider`、非法放大倍率与非法 SVG 画幅。
   - 实现 `decodePngRgbaPixels(...)` 与 `verifyLocalMaskEditDiff(...)`：支持 RGB/RGBA/Gray/GrayA 8-bit PNG 与全部 5 种滤波解码，对显式 `maskRegion` 或 `maskPngBytes` 执行像素级边界校验；遮罩外变化超阈值即判定为 `full_image_redraw` 并拒绝。
   - 实现 `sanitizeAndValidateSvgOutput(...)`：复用 V14 `inspectEditedImageBytes` 并补充 `<use href="http...">`、`@import`、`expression()`、外部 `url()` 拦截。
   - 实现 `FlowRealImageEditRunner`：
     - 登记不可变原图基线 `v0`（`originalSha256`），支持连续多步谱系 `v0 -> v1 -> v2`（`parentVersionId` 链完整），读写前后双重核对 `v0` 哈希完好；
     - 局部编辑遇到驱动声称 `full_image_redraw` 或遮罩外像素越界变化时，硬性拒绝并返回 `LOCAL_EDIT_FULL_REDRAW_REJECTED`（不落盘、不覆盖旧版）；
     - `extract_layers` 逐张校验图层 PNG，`export_svg` 强制防 XSS 净化，`upscale` 拦截尺寸倒退；
     - 使用临时 `.part-*`（`flag: "wx"`）与排他硬链接原子写入，任一失败/取消/校验未通过绝不覆盖原图与旧版；
     - 接入 R06 `SubmissionGuardLedger`：执行前持久化提交前锁，`outcome_unknown` 时对同 `requestKey` 硬性拦截重投（`SUBMISSION_UNKNOWN`），并提供只读 `checkOutcomeByRequestKey(...)`。
2. **双端共享服务与 MCP 工具暴露**（`src/shared/types.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`）：
   - 在 `PlatformStatusSummary` 挂载 `flowImageEditMatrix?: FlowImageEditMatrixSummary` 并补充文本摘要。
   - 新增 `HubService.handleFlowImageEditR15(...)`，注册右栏专用 `hub_app_flow_image_edit_r15` 与共享 Agent 入口 `hub_flow_image_edit_matrix`（支持 `matrix` / `inspect_lineage` / `build_argv` / `check_outcome`；`outcome_unknown` 时返回 `ok: false` / `isError: true` / `resubmitBlocked: true`）。
3. **右栏编辑模式矩阵卡片**（`src/panel/views/flow-image-edit-card.ts` + `src/panel/views/flow.ts`）：
   - 仅挂载于 Flow「编辑」模式内（未修改图片、视频、素材模式，减少并行合并冲突）。
   - 清晰披露每项操作的本机/云端归属、是否上传、模型与限次来源、原图永不覆盖徽章、未核实云端不计免费徽章与 `v0 -> v1 -> v2` 谱系列表。
   - **日常界面文案规范**：面板可见文本全部采用自然中文（「尚未执行真实线上验证」），不含字面量 `NOT_RUN`；JSON/报告仍严格标注 `NOT_RUN`。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- `node --import tsx --test tests/unit/r15-flow-image-edit.test.ts tests/integration/r15-flow-image-edit-stdio.test.ts tests/ui/r15-flow-image-edit-panel.test.ts tests/unit/v14-flow-image-edit.test.ts tests/ui/v14-flow-image-edit-panel.test.ts tests/unit/r14-flow-image-generation.test.ts tests/integration/r14-flow-image-generation-stdio.test.ts tests/ui/r14-flow-image-generation-panel.test.ts tests/unit/r03-flow-command-contract.test.ts tests/integration/r03-flow-command-contract-stdio.test.ts tests/ui/r03-flow-command-contract-panel.test.ts` → **31/31 PASS（0 失败）**
  - `tests/unit/r15-flow-image-edit.test.ts`：**6/6 PASS**（真实 `0.124.0` 帮助样例逐项对账、未核实云端绝不计免费、`buildRealFlowImageEditArgv` 过 R03 守卫、`v0 -> v1 -> v2` 原图 SHA-256 不可变、局部编辑硬拒整图重画并验收合法遮罩、图层 PNG 校验/SVG XSS 净化/放大倒退拦截/取消保留、R06 `outcome_unknown` 防重投）
  - `tests/integration/r15-flow-image-edit-stdio.test.ts`：**2/2 PASS**（真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 暴露矩阵/argv 预览/拦截 `local_inpaint`；面板 vs Agent 在 `v0 -> v1 -> v2` 谱系及 `outcome_unknown` 锁定上完全一致）
  - `tests/ui/r15-flow-image-edit-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chrome SEP-1865 桥接验证 Flow 编辑模式渲染矩阵、云端/模型/限次披露、谱系 `v0/v1/v2`、自然中文无字面量 `NOT_RUN`、375px 零横向溢出）
  - 既有回归（V14 / R14 / R03）：**22/22 PASS**

### (b) 本地类型 / 构建 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 915.3 KiB，`ai-hub-server.mjs` 5280.2 KiB，`dist/ai-hub-0.2.0.zip` sha256 `410826c7d53dde57...`）
- `npm run validate:plugin` → PASS（插件目录、ZIP 与 SHA-256 清单均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实登录 Google Flow 账号并在线执行 `image i2i`、`image upscale`（2K/4K/8K）、`image layers`、`image svg` 与实测产物/扣量核对（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主右栏加载与交互（未触碰 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首次使用体验测试：`NOT_RUN`

## 变更文件清单

- `src/adapters/flow/image-edit-contract.ts`（新增）
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/shared/types.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/flow-image-edit-card.ts`（新增）
- `src/panel/views/flow.ts`
- `tests/unit/r15-flow-image-edit.test.ts`（新增）
- `tests/integration/r15-flow-image-edit-stdio.test.ts`（新增）
- `tests/ui/r15-flow-image-edit-panel.test.ts`（新增）
- `docs/tickets/R15-issue-63.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未修改 `src/storage/migrations.ts`；未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
