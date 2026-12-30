# R17 · Issue #65 验收报告：Flow 多素材视频

- 分支：`feat/r17-65`（基于 `main` / `c4f70e3`，已包含 R03 #51、R06 #54、R13 #61、R16 #64）
- 关联规格：Issue #48（用户故事 38、39）
- 数据库迁移：未修改 `src/storage/migrations.ts`（直接复用 R06 `SubmissionGuardLedger` 幂等建表）

## 变更摘要

1. **新增真实 `gflow-cli 0.124.0` 多素材视频驱动与防降级守卫**（`src/adapters/flow/video-multi-asset.ts`）：
   - 支持三种多素材视频模式，并按 `tests/fixtures/gflow-0.124.0-help-sample.json` 核实的真实命令契约路由（**绝不降级成 `video t2v`**）：
     - `i2v`（图片起始帧）：`gflow video i2v <PROMPT> --initial-frame <START> ...`
     - `first_last_frame`（首尾帧过渡）：`gflow video i2v <PROMPT> --initial-frame <START> --end-frame <END> ...`（要求两张互不相同的图片，SHA-256 重复拦截）
     - `r2v`（角色/参考素材）：`gflow video r2v <PROMPT> --ref <IMG1> [--ref <IMG2> ...] [--reference-entity ...] [--reference-entity-name ...] ...`（1–4 张互异参考图）
   - 实现 `verifyAuthorizedAssetPath(...)`：严格校验输入素材路径位于授权目录内，执行 `fs.realpathSync` 与 `lstatSync` 检查，硬性拦截空路径、控制字符、显式 `..` 路径穿越、未授权目录与符号链接逃逸。
   - 实现 `previewFlowMultiAssetVideoInputs(...)`：
     - **严格草稿隔离**：任何携带其他草稿 `draftId` 的素材立即拦截（`DRAFT_BLEED_BLOCKED`），绝不带入预览清单或 CLI 参数；
     - **真实图片二进制检验**：复用 `inspectFlowImageBytes` 解析 PNG/JPEG/WebP 魔数与结构，输出精确待上传清单（文件名、角色、真实宽高尺寸、格式、SHA-256 与短摘要）；
     - **模式切换强制 5 维重查**：调用 R16 `evaluateFlowVideoLimitAndPoolGuard` 按当前 `mode` 重查模型/时长/分辨率/数量/输入方式 5 维规格、独立上限与分池隔离边界，指纹变更强制标为 `staleSpecInvalidated: true`、`recheckRequired: true`；
     - **零生成保证**：任意无效组合、缺失首尾帧、重复帧、串草稿或无权素材均返回 `generateCalls: 0`。
   - 实现 `buildRealFlowMultiAssetVideoArgv(...)`：硬性断言 `argv[0] === "video"` 且 `argv[1] !== "t2v"` 并通过 R03 `assertFlowArgsMatchRealContract(argv)`；严禁传入 `--start-frame`、`--input-mode`、`--provider`、`--pool`、`--item-index`、`--idempotency-key`、`--prompt`、`-o`。
   - 实现 `FlowMultiAssetVideoRunner`：
     - 支持 `FlowMultiAssetUploader` 上传前置钩子：上传失败立即停止并返回 `UPLOAD_FAILED`、`submissionPhase: "unsubmitted"`、`generateCalls: 0`；
     - 接入 R06 `SubmissionGuardLedger` 原子幂等防重：创建超时或未知异常锁入 `outcome_unknown`，后续重试零重复生成（`duplicateGenerationCount: 0`）；
     - **远端防降级与输入来源回执核验**：校验远端返回模式不为 `t2v` 且匹配请求子命令；当回执携带 `referenced_input_sha256s` / `input_sha256s` / `referenced_inputs` / `input_refs` 时逐项比对上传素材哈希，缺失或异常降级立即以 `DOWNGRADE_DETECTED` 拒绝验收并锁定 `outcome_unknown`；
     - 调用 R16 `inspectPlayableVideoFile(...)` 校验真实 MP4/WebM 容器、时长与分辨率，并返回 `mediaId`、`referencedInputSha256s`、`downgradedToT2v: false` 与结算状态。
2. **双端共享接口挂载**：
   - `src/shared/types.ts`：新增 R17 类型并挂载 `PlatformStatusSummary.flowMultiAssetVideoSummary`。
   - `src/adapters/flow/index.ts`、`src/adapters/index.ts`：统一导出 R17 常量、纯函数守卫与 `FlowMultiAssetVideoRunner`。
   - `src/server/snapshot.ts`：挂载 `HubService.flowVideoMultiAssetRunner`、`HubService.handleFlowVideoMultiAsset(...)`、`formatFlowVideoMultiAssetAsText(...)`，并在 `hub_status` 快照暴露 `flowMultiAssetVideoSummary`；**MCP 文本命令预览通过 `sanitizeDisplayText` 脱敏本机用户路径**。
   - `src/server/mcp-server.ts`：新增面板工具 `hub_app_flow_video_multi`（`visibility: ["app"]`）与 Agent 工具 `hub_flow_video_multi`（`visibility: ["model", "app"]`），共用同一 `HubService.handleFlowVideoMultiAsset` 入口。
3. **右栏视频模式卡片挂载**：
   - 新增 `src/panel/views/flow-video-multi-asset.ts` 并挂载于 `src/panel/views/flow.ts` 的视频模式分支（不触碰图片/编辑模式），提供三种模式切换、草稿编号隔离输入、授权目录与素材路径输入、禁降级徽章、模式切换失效重查告警与精确上传清单（文件名/尺寸/格式/SHA-256 短摘要）；
   - 日常界面可见文本均为自然中文，**不含字面量 `NOT_RUN`**；
   - 使用浏览器安全函数 `sanitizeArgvTokenForPanel` 对命令预览中的用户路径脱敏，避免在浏览器端引入 Node 内置模块。
   - `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`：补充最小化多素材预览状态与参数变更失效监听。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- 新增 R17 单元测试：`tests/unit/r17-flow-multi-asset-video.test.ts` → **4/4 PASS**（覆盖 `i2v` / `first_last_frame` / `r2v` 真实 0.124.0 argv 与 R03 契约校验、模式切换强制 5 维重查、串草稿拦截、未授权目录/路径穿越/符号链接逃逸拦截、缺失首尾帧/重复帧拦截、上传失败 `generateCalls=0`、可播放 MP4 + `mediaId` + 输入哈希来源回执、远端 `t2v` 降级与漏传哈希拒绝、R06 超时防重）
- 新增 R17 MCP stdio 集成测试：`tests/integration/r17-flow-multi-asset-video-stdio.test.ts` → **2/2 PASS**（含真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 核验、`hub_status` 摘要暴露、串草稿零生成拦截、离线不伪造成功、路径脱敏扫描 0 命中、Agent 与面板双入口防降级与一致性）
- 新增 R17 无头 Chrome SEP-1865 面板测试：`tests/ui/r17-flow-multi-asset-video-panel.test.ts` → **1/1 PASS**（验证多素材预览清单、尺寸/格式/SHA-256 显示、`video i2v --initial-frame` 命令预览、模式切换失效重查告警、禁降级徽章、日常文案零 `NOT_RUN` 与 375px 零横向溢出）
- 回归测试（R03 / R16 / R17 / V15 单元 + stdio + 无头 Chrome UI）：共 **9 suites / 26/26 PASS**（耗时 33.3s，0 失败、0 跳过）

### (b) 本地只读 / 类型 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 920.6 KiB，`ai-hub-server.mjs` 5267.2 KiB，`dist/ai-hub-0.2.0.zip` 1270.4 KiB，sha256 `b7cc00db6825430d...`）
- `npm run validate:plugin` → PASS（插件目录、ZIP、SHA-256 清单均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实在线 Google Flow 登录、真实参考图上传、`gflow video i2v` / `video r2v` 真实生成与扣费结算回执（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主右栏加载与交互（未修改 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首用体验测试：`NOT_RUN`

## 变更文件清单

- `src/shared/types.ts`
- `src/adapters/flow/video-multi-asset.ts`（新增）
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/flow-video-multi-asset.ts`（新增）
- `src/panel/views/flow.ts`
- `src/panel/types.ts`
- `src/panel/state.ts`
- `src/panel/main.ts`
- `tests/unit/r17-flow-multi-asset-video.test.ts`（新增）
- `tests/integration/r17-flow-multi-asset-video-stdio.test.ts`（新增）
- `tests/ui/r17-flow-multi-asset-video-panel.test.ts`（新增）
- `docs/tickets/R17-issue-65.md`（新增）

## 安全与隐私核验

- 已修复验证期间捕获的 MCP 文本与面板命令预览中的路径脱敏（统一隐藏 Windows 与 POSIX 用户目录路径前缀），并在 stdio 集成测试与面板 UI 测试中直接断言 `detectSensitivePatterns` = 0 命中。
- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
