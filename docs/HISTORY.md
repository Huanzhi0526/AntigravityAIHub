# 版本记录与历史资料

只用于追溯。当前状态看 [项目交接](../HANDOFF.md)，日常开发约定看 [AGENTS](../AGENTS.md)。

## 0.3.0 · 2026-12-30

- [规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 与全部 32 张原生子工单 `R01–R32`（Issues `#49–#80`）按 7 批依赖波次完成实现、合并入本地 `main` 与收口验收。
- 主库保持 SQLite **Schema v5**（无损承接 0.1.0 v4 与 0.2.0 v5 账本，0.3 扩展表幂等自举），统一注册 **51 个无重复 MCP 工具**，零新增第三方运行时 npm 依赖。
- **关键实测事实**：本机 `google-colab-cli 0.8.1` 严格只读对照通过（R02，`mutatingCommandsExecuted = 0`）；隔离未登录真实 `gflow-cli 0.124.0 --help --json` 采样实测通过（R03）并全量校正了 0.2 遗留的过时参数假设；R04 AI Studio 生产会员门禁明确裁定并保持 `BLOCKED`（零回环桥/网页接力/付费 API 替代）；确定性构建 `dist/ai-hub-0.3.0.zip` 与 `agy plugin validate --strict --json` 0 错误 0 警告通过。
- 详细 57 条故事、7 组验收与 18 项能力双入口证据见 [0.3 真实双入口总验收报告](./RELEASE_ACCEPTANCE_0.3.md) 与 [32 份逐票报告](./tickets/)。真实线上消费、真实桌面宿主走查、主观语音试听与 5 位陌生用户试用仍严格保持 `NOT_RUN`（AI Studio 生产门禁保持 `BLOCKED`）。

## 0.3 前期核对 · 2026-12-29

- 在 Windows 桌面已打开的 AI Hub 0.2.0 中查看总览、Colab、Flow、设置与 AI Studio。Flow 指南只到诊断，Colab 已连接仍缺开机核验入口，AI Studio 的本地草稿按钮混入发送语义。只做导航，已回到 Colab。未完成整套桌面验收。
- 22:28–23:09 的初稿、网页代操作和替换本机 CLI 的建议已由[第三轮方案](../AI-Hub-0.3-首次使用与连接方案.md)取代。用户确定按需一键安装、已有工具优先复用。正常使用须在右栏完成，Agent 可按授权独立操作，不能让用户在网页搬运结果。
- Colab 官方 0.8.1 主包内容比对和只读调用通过。Windows x64 依赖解析预演成功。Flow 和 AI Studio 只核对官方文档、上游实现与本地代码。具体证据、版本、链接及限制见方案第三至五节。
- [交互演示](../方案附件/AI-Hub-0.3-首次使用体验稿.html)核对过 18 项能力与 36 个主入口，Chrome 离线检查宽度 320、375（暗色）、420、1100 px，含中断重试、授权耗尽、暂停和释放。所有结果均为示例。

## 0.2.0 · 2026-12-29

[规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) 和 27 张子工单 #21–47（V01–V27）均已按完成关闭，已移除待接手标签。代码基线为 `0c1530f`，Schema v5。历史记录有 330 项自动化测试、严格校验与确定性打包通过。以[验收总表](./RELEASE_ACCEPTANCE_0.2.md)和[逐票报告](./tickets/)区分受控测试与线上实测。旧代码使用的模拟报价、文件清单和网页桥不能证明真实兼容性。

## 0.1.0 · 2026-12-28 至 29 日

[规格 #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1) 与 #2–19 对应 T01–T18，历史基线 `f877e3d`。保留[逐票报告](./tickets/)及 [v4 到 v5 升级回退说明](./INSTALL_UPGRADE_ROLLBACK.md)。

## 找回历史文档

- [规划资料快照 438eb58](https://github.com/Huanzhi0526/AntigravityAIHub/tree/438eb5812cacee01dd0df7372a284f70eb071506) 包含 0.1、0.2 旧方案、Gemini 提示词、多 Agent 派工指南、三份旧原型和预览图。旧派工顺序不再有效。
- 本地执行 `git show 0c1530f:HANDOFF.md` 可查看瘦身前已提交的完整开发流水。查看旧设计可用 `git show 438eb58:AI-Hub-0.2-迭代方案.md`。无需切换工作树或覆盖当前文件。
