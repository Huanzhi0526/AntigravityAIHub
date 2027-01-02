# Antigravity AI Hub 协作约定

先读 [HANDOFF.md](./HANDOFF.md) 核对接手点，再读目标 Issue 的全文、评论与原生依赖。0.5 统一在 [#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83) 分阶段开发与验收；0.4 规格与阶段记录见 [#82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82)，[0.3 方案](./AI-Hub-0.3-首次使用与连接方案.md) 与旧工单供追溯，归档不代表验收通过。中文、UTF-8。项目以 GitHub Issue 为工单来源，`ready-for-agent` 只表示任务描述可接手。开工前核实前置已完成并合入所用分支。并行任务用各自工作树。

## 产品和安全边界

- Windows 桌面全局工具箱，按需关联工作区。首次使用按需准备，先复用本机兼容工具。Colab、Flow、AI Studio 全部用途保留，右栏可直接完成，Agent 在已有授权内独立执行。除必要登录、验证和授权外，不让用户去网页代操作。
- 账号、渠道、工作区、资源归属与预算分别核实。网页会员、Flow、开发者 API 不互换。关联和交接不扩权。未决提交先核对，不能盲目重投或释放非自建资源。
- 未获单独授权不改日常主配置（含 `%USERPROFILE%\.gemini\config\plugins` 和 `config.json`），不登录、上传、开机或消费。提交、报告和 Issue 禁止个人路径、账号、密钥、Cookie 与真实余额。
- 重要选型先核对上游实现、许可和宿主文档，更新 [第三方说明](./THIRD_PARTY_NOTICES.md)。保留验收事实，区分离线、只读、真实执行和未测。未运行写 `NOT_RUN`，不将模拟、安装或打开网页当作实测。

## 代码与验证

- 工单 `needs-verification` 表示待实测，`blocked` 表示前置条件或实现受阻。先看[默认接入复核](./docs/RELEASE_ACCEPTANCE_0.3.md)，沿打包入口检查实际传入的执行器。测试注入的实现不能证明安装包已接通。

- `plugin/` 为打包输入，`src/` 含面板、MCP 服务、适配器、策略与存储，`scripts/` 构建和维护，`tests/` 含单元、集成、UI 与插件测试。离线稿不参与打包，`build/`、`dist/` 不入库。
- Node.js 24+，按需 `npm ci`。验证用 `npm run typecheck`、`npm run build`、`npm run validate:plugin`、`npm test`。包核验及安装回退见[手册](./docs/INSTALL_UPGRADE_ROLLBACK.md)。
- 优先测两入口共用的 Hub 公开行为，再验真实桌面与各平台结果。每阶段更新交接中的当前状态、验证与下一步，替换过时状态。详细过程归工单或验收报告，历史索引见 [HISTORY](./docs/HISTORY.md)。
