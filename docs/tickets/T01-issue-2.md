# T01（GitHub Issue #2）验收与交付记录：打开原生右侧栏并核对当前项目

- **对应工单**：[Issue #2 — [T01] 打开原生右侧栏并核对当前项目](https://github.com/Huanzhi0526/AntigravityAIHub/issues/2)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，核心基座与右侧栏入口）
- **主干落地**：首个原生插件骨架提交于本地 `main`（历史完整记录见根目录 [`HANDOFF.md`](../../HANDOFF.md) `2026-12-28 21:45 +08:00` 节）
- **安全与脱敏红线声明**：
  - 全程未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）；
  - 未登录任何真实 Google / Colab / Flow / AI Studio 账号，未外发任何本地素材，未触发任何云端实例或生成扣费，对外提交次数为 `0`；
  - 公开源码、测试、打包产物与本文档零个人绝对路径、零账号邮箱、零凭据、零 Token 与零真实余额。

---

## 1. 架构设计与开源复用说明

### 1.1 锁定开源依赖与内置能力复用

严格遵循先查上游与复用优先原则，与根目录 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 完全一致：

| 组件 | 锁定版本 | SPDX 许可 | 在 T01 中的用途 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 版本化 SQLite 迁移（初版 schema v1）、项目注册表、会话绑定与单调递增 `stateVersion` 持久化，免 Windows 原生 C++ 编译链 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 官方 SEP-1865 MCP Apps 协议：服务端 `registerAppTool` / `registerAppResource`、`_meta.ui.visibility` 与前端 `App` 通信及宿主主题变量联动 |
| `@modelcontextprotocol/server` / `client` / `core` | `2.6.0` | Apache-2.0 | 官方 MCP TypeScript SDK v2 stdio 服务端与协议模型 |
| `zod` | `4.6.7` | MIT | 严格入参 Schema 校验，配合无 `unsafe-eval` 的默认 CSP |
| `esbuild`（开发/构建依赖） | `0.28.2` | MIT | 打包单文件自包含右侧栏 `panel.html` 与无外部 `node_modules` 的独立服务端 `ai-hub-server.mjs` |
| `fflate`（开发/构建依赖） | `0.8.4` | MIT | 打包与校验标准正斜杠路径版本化插件压缩包 `dist/ai-hub-0.1.0.zip` |
| `playwright-core`（开发/测试依赖） | `1.66.1` | Apache-2.0 | 驱动本机既有 Chrome/Edge 运行无头浏览器严格 CSP + SEP-1865 `postMessage` 桥接与响应式测试 |

### 1.2 核心交付模块清单

- **`plugin/`**：严格遵循 Antigravity 插件清单规范的 `plugin.json`（零未知顶层字段）、`mcp_config.json`（使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`）、高对比度深浅色适配 `assets/logo.svg`、`skills/ai-hub/SKILL.md` 及 `plugin/README.md`。
- **`src/shared/`**：统一公共类型、错误码（`AUTH_REQUIRED`、`COST_UNKNOWN`、`BUDGET_BLOCKED`、`SUBMISSION_UNKNOWN`、`RELEASE_PENDING`、`PROJECT_REQUIRED`、`PROJECT_NOT_FOUND`、`INVALID_INPUT` 等）、敏感信息脱敏与工作区路径严格校验（拒绝 URL、相对路径与穿越段）。
- **`src/storage/`**：基于 `node:sqlite` 的版本化 SQL 迁移引擎、项目注册表（仅存脱敏别名与路径指纹）、会话项目绑定、单调递增 `stateVersion` 与按 `project_id` 严格隔离的审计记录。
- **`src/adapters/`、`src/policy/`、`src/worker/`**：解耦的 `PlatformAdapter` 接口、单平台故障隔离注册表与三平台初始未连接默认适配器（未核实数据一律诚实标记为「未知」，零虚假余额），为 Wave 2–6 并行演进提供清晰接口契约。
- **`src/server/`**：MCP stdio 服务端，声明 `resources` 与 `tools` 能力，握手检测 `io.modelcontextprotocol/ui` 与 `com.google.antigravity/ui`（`aux_pane`），注册单文件资源 `ui://ai-hub/panel.html`（`text/html;profile=mcp-app`）、全参数可选的共享公开工具 `hub_open` / `hub_status` 与仅面板可见工具 `hub_app_poll` / `hub_app_select_project` / `hub_app_set_tab`，保证结构化快照与中文文字摘要同源一致（兼容无界面客户端降级）。
- **`src/panel/`**：单文件自包含 MCP Apps 右侧栏前端（严格遵守默认 CSP `default-src 'none'`），支持「总览 / 任务 / 预算」三标签页、空参数项目选择与别名登记、深浅色主题联动、全键盘导航与 `320px`/`375px`/`860px` 零水平溢出。
- **`scripts/` 与 `tests/`**：打包脚本 `scripts/build.mjs`、宿主严格校验脚本 `scripts/validate-plugin.mjs` 及单元/stdio 集成/无头 Chromium 桥接/插件包安全校验测试套件。

---

## 2. 完整复现命令

```powershell
npm run typecheck
npm run build
npm run validate:plugin
npm test
```

---

## 3. 分级验收证据（严格区分三类证据）

### 3.1 本机只读 / 严格校验实测（PASS）

- `npm run typecheck`：退出码 `0`（0 错误）。
- `agy plugin validate build/plugin --strict --json`：退出码 `0`，`mcpServers: 1`、`skills: 1`、`findings: []`（`errors=0, warnings=0, notes=0`）。
- `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`，`mcpServers: 1`、`skills: 1`、`findings: []`（`errors=0, warnings=0, notes=0`）。
- 初版构建产物基线：`build/plugin/bin/ai-hub-server.mjs`（914.9 KiB）、单文件 `build/plugin/bin/panel.html`（246.7 KiB）、`dist/ai-hub-0.1.0.zip`（262.3 KiB，7 个白名单文件，零源码/测试/交接文档/敏感信息）。

### 3.2 模拟 / 自动化测试验证（PASS — T01 初版 11/11 通过，后续全仓 158/158 持续零回归）

- **单元测试（`tests/unit/`）**：SQLite 迁移幂等、重开保持与 `stateVersion` 单调递增、双项目审计事件严格隔离、非法 URL/越界路径拦截、敏感路径/凭据脱敏、三平台零虚假余额与单平台故障隔离。
- **独立打包服务端 stdio MCP 集成测试（`tests/integration/mcp-stdio.test.ts`）**：从隔离空目录直接启动 `build/plugin/bin/ai-hub-server.mjs`，实测带 UI 扩展 vs 无 UI 客户端握手诊断、Agent 打开与重复打开复用同一会话、空参数 `{}` 首次启动返回 `selection_required` 且零跨项目泄露、项目切换隔离、未知字段/非法路径拒绝，以及子进程重启后从同一 `--data-dir` 恢复状态。
- **无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（`tests/ui/panel-bridge.test.ts`）**：实测 `ui/initialize` 握手、空参数项目选择、键盘选择与登记新项目别名、方向键切换三标签页、暗色主题通知、关闭重建 iframe 恢复服务端项目与标签状态、切换项目零泄露，以及 `320×700`/`375×700`/`860×700` 全视图零水平溢出与零控制台/CSP 报错。
- **插件包白名单与脱敏校验（`tests/plugin/validate-package.test.ts`）**：核实打包内容白名单与零敏感信息泄露。

### 3.3 待授权实测（`NOT_RUN`）

- **真实 Antigravity 桌面主配置目录安装、`aux_pane` 渲染、侧栏「＋」空参数启动与重复打开交互**：**`NOT_RUN`**（严守未经单独授权不写入 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json` 红线；手动隔离与主环境安装步骤见 [`docs/INSTALL_UPGRADE_ROLLBACK.md`](../INSTALL_UPGRADE_ROLLBACK.md)）。
- **三平台账号登录、余额实测、算力开机及生成调用**：**`NOT_RUN`**（超出 T01 范围，当前对外提交次数恒为 `0`）。

---

## 4. 未决风险与说明

- 真实桌面宿主 `aux_pane` 握手与点击渲染仍须在获得用户明确授权后于隔离测试工作区或正式目录完成人工核验，绝不以无头浏览器桥接测试代替真实桌面 App 实测。
