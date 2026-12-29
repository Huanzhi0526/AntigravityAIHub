# V04（#24）按用途搜索三平台功能并进入可用操作 · 验收报告

- **工单**：[#24 [V04] 按用途搜索三平台功能并进入可用操作](https://github.com/Huanzhi0526/AntigravityAIHub/issues/24)
- **父规格**：[#20 [Spec] AI Hub 0.2 · 全局工具箱](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)
- **分支 / 工作树**：`feat/v02-24`（`.worktrees/issue-24`，基于 `main`）
- **变更概要**：
  - 新增纯 TypeScript 统一三平台能力注册表与搜索引擎：`src/capabilities/catalog.ts`、`src/capabilities/search.ts`、`src/capabilities/index.ts`（同时兼容 Node 服务端与 esbuild 浏览器端打包，零 Node 内置依赖）。
  - 完整覆盖三平台 **18 项**能力描述符：Colab（4：`colab:usage`、`colab:runtime`、`colab:script`、`colab:files`）、Flow（5：`flow:image`、`flow:image_edit`、`flow:video`、`flow:video_edit`、`flow:assets`）、AI Studio（全部 9 类：`aistudio:chat`、`aistudio:image`、`aistudio:reasoning`、`aistudio:speech`、`aistudio:audio`、`aistudio:music`、`aistudio:video`、`aistudio:tools`、`aistudio:experiments`），并支持通过 `extraDescriptors` 扩展复核新能力而不设硬编码上限。
  - 每项记录模型、别名、用途标签、输入/输出、账号条件、额度单位、验证时间、`platformOffers`、`accountAvailable`、`manualExecutable`、`agentExecutable`、`actionKind`、`canRunDirect`、`blockedReason`、`retestCondition`、`nextAction` 及渠道边界说明。
  - 同名模型严格按平台隔离：搜索「生图」「Nano Banana」「Nano Banana Pro」「壁纸」并列返回 `aistudio:image` 与 `flow:image`（附渠道差异与禁止自动切换提示）；`aistudio:reasoning` 明确区分普通推理（Gemini 思考模式）与专用决策模型示例（`Gemini Decision`）。
  - 单平台独立降级：旧快照（`stale`）、缺依赖（`gflow-cli` / `colab`）、视频单独禁用（`flowVideoDisabled`）、上游 DOM 变更（`dom_changed`）与付费 Key 风险（`paid_key_detected`）仅降级受影响条目，不阻断其他平台；未核实/不可用项绝不渲染虚假运行按钮。
  - 共享公开接口扩展：`src/shared/types.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`（`hub_status` `.strict()` 新增 `capabilityQuery` / `capabilityPlatform` / `includeCapabilities`，`HubSnapshot` 携带同源 `capabilityCatalog` 与按需 `capabilitySearchResults`，同步更新 `formatSnapshotAsText`）。
  - 原生侧栏检索与路由：`src/panel/views/overview.ts` 在三平台入口下方增加紧凑跨平台用途搜索（保持 `375x760` 下导航底边 `<= 125px` 且三平台首屏可见）；`src/panel/views/aistudio.ts` 改为基于实时 `snapshot.capabilityCatalog` 渲染目录与工具详情元数据/阻塞原因/复测条件；`src/panel/main.ts` 实现 `open-capability` 路由（含缺依赖进入设置→诊断修复步骤）并在进出 AI Studio 工具时保留搜索词与滚动位置（含 `Escape` 返回）。
  - 未修改 `src/storage/migrations.ts`（核心迁移保持 v5）。

## 1. 自动化 / 模拟 / 受控验证（PASS）

- `tests/unit/v04-capability-search.test.ts`：**5/5 PASS**
  - 校验 18 项能力完整元数据与反虚假运行按钮不变量（`canRunDirect` 严格绑定 `actionKind === "run_direct" && manualExecutable === "direct" && accountAvailable === "yes"`）。
  - 校验同名模型（「生图」「Nano Banana」「Nano Banana Pro」「壁纸」）并列返回与冲突提示，及显式平台过滤。
  - 校验全部三平台用途/别名检索（「配音」「TTS」「推理」「Gemini Decision」「算力」「Notebook」「首尾帧」「Veo」「Lyria」「录音」「转写」「JSON」「Live」「Build」「Agents」）。
  - 校验缺 `gflow-cli`、Flow 视频单独禁用、Colab 陈旧快照、AI Studio `dom_changed`、AI Studio `paid_key_detected` 五类独立降级场景。
  - 校验 `extraDescriptors` 动态扩展新能力复核入口。
- `tests/integration/v04-capability-search-stdio.test.ts`：**1/1 PASS**
  - 打包后 `ai-hub-server.mjs` 隔离离线环境 stdio 实测：`hub_status` 返回完整 18 项目录、`capabilityQuery="生图"` 并列返回两平台并带同名提示、`capabilityPlatform="flow"` 严格过滤、`配音`/`推理`/`算力` 检索正确、`hub_open({ targetToolId: "aistudio:speech" })` 正确同步标签与目标工具、`.strict()` 拒绝未知参数。
- `tests/ui/v04-capability-search-panel.test.ts`：**1/1 PASS**
  - 本机无头 Chromium SEP-1865 桥接验证：`375x760` 下 `nav <= 125px` 且三平台首屏可见；总览搜「生图」并列显示 AI Studio 与 Flow 及同名提示，离线 Flow 显示「修复连接」并路由至设置→诊断；搜「配音」进入工具详情并展示单位、手动/Agent 状态、阻塞原因与复测条件；`320px` 展开结果零横向溢出；AI Studio 工具进出与 `Escape` 返回保留搜索词与滚动位置；零控制台/页面/CSP 错误。
- **Wave 1 回归**：`v01` / `v02` / `v03` 系列回归通过（含 `v03-native-four-tab-panel.test.ts` 几何与稳定性门禁，详见交接记录与日志）。

## 2. 本机只读 / 严格构建校验（PASS）

- `npm run typecheck`：退出码 0，零类型错误。
- `npm run build`：退出码 0，确定性产出 `build/plugin/`、`dist/ai-hub-0.1.0.zip` 与 `dist/ai-hub-0.1.0.manifest.json`。
- `npm run validate:plugin`：`plugin directory` 与 `plugin zip` 均为 `errors=0, warnings=0, notes=0`，SHA-256 清单核对通过。
- 脱敏核查：源码、测试与文档无个人用户名、真实本机路径、账号、凭据或余额。

## 3. 待授权 / 未运行项（NOT_RUN）

- **真实桌面宿主交互验收**：`NOT_RUN`（需在 Antigravity 桌面宿主中重新安装/打开验收，未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）。
- **5 位陌生用户试用**：`NOT_RUN`。
- **真实在线三平台账号核验与消费实测**（Colab 独立开停机/文件收发、Flow 在线图片与视频报价生成、AI Studio 在线多轮对话/生图/配音/Lyria/实验入口）：`NOT_RUN`（本票不授予真实消费权限）。
