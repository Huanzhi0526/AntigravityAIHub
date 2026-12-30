# AI Hub 项目交接

更新于 2026-12-30（UTC+8） · Windows · `main` · **0.3.0（R01–R32 / Issues #49–#80 全部 32/32 子票已完成并合入本地 `main`）**

## 当前状态

- **工程与打包闭环已完成（32/32）**：Spec [#48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 下全部 32 张子工单 `R01–R32`（`#49–#80`）均已按原生依赖顺序完成实现、合入本地 `main` 并留存脱敏逐票报告（[docs/tickets/R01-issue-49.md](./docs/tickets/R01-issue-49.md) .. [R32-issue-80.md](./docs/tickets/R32-issue-80.md)）。
- **版本与架构基线**：
  - 版本已统一升级至 **`0.3.0`**（`package.json`、`plugin/plugin.json`、`HUB_VERSION`、`LIFECYCLE_PLUGIN_VERSION`、`dist/ai-hub-0.3.0.zip`、`dist/ai-hub-0.3.0.manifest.json`）。
  - 共注册 **51 个无重复 MCP 工具**（右栏与 Agent 共用同一本地 Hub 服务）。
  - SQLite 主库保持 **Schema v5**（全部 0.3 扩展表幂等自举，无损承接 0.1.0 v4 与 0.2.0 v5 账本）。
- **严格校验与全仓验证**：
  - `npm run typecheck`、连续两次 `npm run build` 确定性 SHA-256 比对、`npm run validate:plugin`（`errors=0, warnings=0, notes=0`）、`verify-package`（`valid: true, sensitiveHits: 0`）与全仓 `npm test` 均已通过。
  - **严格未触碰安全边界**：未修改 `%USERPROFILE%\.gemini\config*`，未做真实云端登录/上传/开机/消费，未执行 `git push` 或远程修改/关闭 GitHub Issue。

## 三平台实测与阻塞状态总览

| 平台 / 维度 | 已验证层级 | 当前阻塞 / 待实测（`NOT_RUN` / `BLOCKED`） |
|---|---|---|
| **Colab（R02 / R07–R12）** | 本机 `google-colab-cli 0.8.1` 严格只读对照 **PASS**（`scripts/verify-colab-readonly.ts`，`mutatingCommandsExecuted=0`）；受管安装/开停验证/真实 `0.8.1` `ls -s` 文件往返/脚本 Notebook/复用长任务已隔离自动化验证 | 真实新机安装与真实 Windows 云端算力开停、上传下载、脚本运行、长任务与实际 CU 扣费/释放：**`NOT_RUN`** |
| **Flow（R03 / R13–R19）** | 隔离未登录真实 `gflow-cli 0.124.0 --help --json` 契约采样 **PASS**（`tests/fixtures/gflow-0.124.0-help-sample.json`）；安装登录/按模型限次生图/改图放大/四模式生视频/顶层 `scene` 编排/真实 `data media`/`data download` 补下载已隔离自动化验证 | 真实登录 Flow 账号与实际生图、改图、生视频扣分及远端补下载：**`NOT_RUN`** |
| **AI Studio（R04 / R20–R29）** | R04 5 条路线条款分发核对与 7 项最小验证矩阵完成；R20 无自建服务器 Windows Named Pipe / POSIX IPC + Chrome Native Messaging 协议及 9 类工具会员通道均已隔离自动化验证 | **R04 生产门禁保持 `BLOCKED`**（`overallVerdict = "blocked"`、`liveMemberExecutionUnlocked = false`，待服务条款合规、Chrome Web Store 扩展分发与 7 项在线实测通过）；配音主观试听：**`NOT_RUN`** |
| **跨平台成片与维护（R30 / R31 / R32）** | 四阶段受控成片（零扩权、断线/缺额断点零重复恢复、外部实例保留）、三平台组件维护回退、隔离升级回退与无头 Chromium 320–1000 px / 明暗 / 125%–150% 缩放 / IME / 键盘矩阵均已 **PASS** | 真实三平台在线成片：**`NOT_RUN` / `BLOCKED`**；真实 Antigravity 桌面宿主人工走查：**`NOT_RUN`**；5 位陌生用户试用（10/30/90s）：**`NOT_RUN`** |

## 下一步（仅在用户另行明确授权后执行）

1. 审阅统一双入口总验收报告 [docs/RELEASE_ACCEPTANCE_0.3.md](./docs/RELEASE_ACCEPTANCE_0.3.md) 与 [安装、升级与回退手册](./docs/INSTALL_UPGRADE_ROLLBACK.md)。
2. 若需推进 GA 发布，须由用户本人按顺序单独授权：
   - 独立测试工作区加载 `build/plugin/` 执行真实 Antigravity 桌面人工走查与 5 位陌生用户试用；
   - 在独立小额测试预算下执行 Colab / Flow 真实在线最小闭环验证；
   - 完成 R04 AI Studio 条款合规复核、扩展商店分发核准与 7 项最小在线验证以决定是否解除 `blocked` 门禁；
   - 确认无误后再由用户决定是否 `git push`、更新 GitHub Issue 状态或正式发布。

历史交接与旧版本记录见 [docs/HISTORY.md](./docs/HISTORY.md)。
