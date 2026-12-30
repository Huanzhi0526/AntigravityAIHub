# 版本记录与历史资料

只用于追溯。当前状态看 [项目交接](../HANDOFF.md)，日常开发约定看 [AGENTS](../AGENTS.md)。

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
