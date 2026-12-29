# Antigravity AI Hub 协作约定

目标是让 Antigravity Agent 管理 Colab、Flow 和 AI Studio 的会员权益，并让用户在右侧栏查看和干预任务。当前 `main` 已完成 **全部 18 / 18 张工单（T01–T18 / Issues #2–#19）** 的本地研发、主干合入与全量自动化/本机只读严格校验闭环：Wave 1（T01/#2 原生插件与右侧栏）、Wave 2（T02/#3 Colab 只读、T03/#4 Flow 只读、T04/#5 AI Studio 计费风险与草稿、T05/#6 授权策略/四级预算/零消费预检）、Wave 3（T06/#7 原子预算自主模拟执行、T07/#8 暂停/恢复/取消/提前停机、T08/#9 失联重启对账与补下载）、Wave 4（T09/#10 Colab 短任务与释放核验、T11/#12 Flow 按张生图与恢复、T13/#14 AI Studio 人工网页接手与四重校验导入、T16/#17 脱敏诊断导出与安全历史清理）、Wave 5A（T10/#11 Colab 长任务监管与检查点、T12/#13 Flow 按报价生视频与容器检验、T14/#15 可核实 Playground 一次性许可自动分析与无损降级）、Wave 5B（T15/#16 三平台串联与交付清单、T18/#19 隔离安装/确定性打包/升级备份/防重回退/卸载交还守卫）以及收官工单 **Wave 6（T17/#18 预算内零人工接手受控三平台闭环与不可伪造双层终验裁决 `AutonomyVerificationVerdict`）**。**诚实边界**：经用户明确授权后，已通过 `agy plugin install .\build\plugin` 完成本机主插件目录（`%USERPROFILE%\.gemini\config\plugins\ai-hub`）安装与启用（`ai-hub 0.1.0, enabled`，语言服务器 `GetAllPlugins` 已发现 `1 skill (ai-hub)` 与 `1 MCP server (ai-hub_hub)`）；但**桌面窗口内 `aux_pane` 右侧栏人工点击交互核验**以及**真实外部三平台（AI Studio 真实在线 `aistudio.google.com` / Flow 真实 `gflow-cli` / Colab 真实 Windows 云端算力）独立小额预算在线消费实测**仍严格保持 **`NOT_RUN`**（待用户进一步操作与单独授权）。

- 先读根目录 [HANDOFF.md](./HANDOFF.md)，再读 [反重力三平台插件制造方案](./反重力三平台插件制造方案.md) 与 [README.md](./README.md)。前者记录交接，主方案是唯一规划基准。`方案附件/` 放调研依据与离线设计稿，不能当成已接入的插件。正式插件源码位于 `plugin/`、`src/`、`scripts/` 与 `tests/`，18 份逐票脱敏验收报告位于 `docs/tickets/T01-issue-2.md` 至 `T18-issue-19.md`，操作手册位于 `docs/INSTALL_UPGRADE_ROLLBACK.md`，构建产物输出至 `build/plugin/` 与 `dist/`（均已忽略，不入库）。
- GitHub 规格与验收入口为 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，分诊标签为 `ready-for-agent`。开始开发前核对线上正文、评论和本地方案的差异。公开内容、源码、测试与新增交接记录严禁包含个人路径、账号数据、凭据和真实余额。
- [Gemini 派工指南](./Gemini派工指南.md)含首单、后续指令和任务索引。以 GitHub 原生 Blocked by 及前置代码实际验收情况选择可执行的子票。标签不代表依赖已解除。每票独立报告验收证据，严格区分模拟/自动化验证、本机只读/严格校验实测与待授权实测（`NOT_RUN`），不能用模拟结果代替实测。
- 用中文和 UTF-8 维护文档。按阶段更新交接，区分历史证据、当前验证和待试验的功能。未经单独授权，严禁修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）。
- 在项目根目录运行 `Get-ChildItem -Force` 和 `Get-Content -Encoding UTF8 -LiteralPath .\HANDOFF.md` 核对现状。常用开发与验证命令：
  - 类型检查：`npm run typecheck`
  - 确定性构建插件目录、ZIP 与 SHA-256 清单：`npm run build`
  - 宿主严格校验与清单核对：`npm run validate:plugin`（内部对 `build/plugin` 和 `dist/ai-hub-0.1.0.zip` 执行 `agy plugin validate <路径> --strict --json` 并核对 `dist/ai-hub-0.1.0.manifest.json`）
  - 生命周期包完整性与脱敏核验：`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`
  - 全量自动化测试：`npm test`（含单元测试、独立打包服务端 stdio MCP 与本地 `127.0.0.1` 离线 Chromium 集成测试、本机无头 Chrome/Edge 的 SEP-1865 桥接 UI 测试与确定性插件包校验）
- 重要选型先查上游仓库、实现、许可与宿主文档，并同步维护 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。独立核验三个平台的权益来源和实际扣用，不将开发者 API 额度等同于网页会员权益。
