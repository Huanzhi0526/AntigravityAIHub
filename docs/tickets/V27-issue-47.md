# V27（Issue #47）验收 0.2 的真实侧栏、能力覆盖与发布包

- **关联父单**：[#20 [Spec] AI Hub 0.2 · 全局工具箱](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)
- **覆盖用户故事**：1、2、3、4、5、6、7、8、15、24、29、35、37、39、41、43、51、53、54、55（并在完整发布报告中完成全部 1–55 条故事与 11 组场景映射）
- **完整发布验收总表**：[RELEASE_ACCEPTANCE_0.2.md](../RELEASE_ACCEPTANCE_0.2.md)
- **安装、升级、回退与卸载手册**：[INSTALL_UPGRADE_ROLLBACK.md](../INSTALL_UPGRADE_ROLLBACK.md)

---

## 1. 本票集成与发布交付内容

1. **全部分支整合与版本号统一升级至 `0.2.0`**：
   - 已整合 `V01–V26`（Issues `#21–#46`）全部 26 张前置子票至本地 `main`，SQLite 核心 `schemaVersion` 稳定锁定在 **v5**（`005_global_toolbox_and_drafts`），所有 0.2 扩展表保持幂等自举，完全兼容 `0.1.0 (v4) → 0.2.0 (v5)` 原地无损升级。
   - 同步更新 `package.json`、`package-lock.json`、`plugin/plugin.json`（更新 0.2 全局工具箱描述与推荐提示词）、`src/server/snapshot.ts`（`HUB_VERSION = "0.2.0"`）、`src/lifecycle/capabilities.ts`（`LIFECYCLE_PLUGIN_VERSION = "0.2.0"` 与完整的 0.2 能力验证矩阵）、`scripts/build.mjs` 与 `scripts/validate-plugin.mjs`。
   - 对齐全部版本绑定测试（`tests/plugin/validate-package.test.ts`、`tests/ui/lifecycle-panel-bridge.test.ts`、`tests/unit/diagnostics-and-cleanup.test.ts`、`tests/unit/lifecycle-manager.test.ts`、`tests/integration/lifecycle-e2e-stdio.test.ts`、`tests/unit/v25-upgrade-rollback-settings.test.ts`、`tests/integration/v25-lifecycle-v4-to-v5-stdio.test.ts`）。
2. **新增 V27 发布验收自动化门禁（`tests/plugin/v27-release-acceptance.test.ts`）**：
   - 程序化核验 `0.2.0` 版本元数据、Schema v5、`dist/ai-hub-0.2.0.zip` 与 `dist/ai-hub-0.2.0.manifest.json` 完整性及零敏感泄露。
   - 程序化核验全部 27 份 0.2 验收报告（`V01-issue-21.md` 至 `V27-issue-47.md`）与 `docs/RELEASE_ACCEPTANCE_0.2.md` 均存在且通过 `detectSensitivePatterns` 零命中扫描。
   - 程序化核验 `docs/RELEASE_ACCEPTANCE_0.2.md` 覆盖全部 55 条用户故事（1–55）与 11 组测试场景，且诚实标明真机桌面、5 人试用、主观语音试听与真实在线平台消费为 `NOT_RUN`。
   - 程序化核验统一能力目录（Colab 4 + Flow 5 + AI Studio 9 = 18 项能力）在默认离线状态下绝不虚报未核实能力为可直连运行，同名模型严格分列，普通推理与 `Gemini Decision` 示例分开标识。
   - 使用真实打包产出的 `dist/ai-hub-0.2.0.zip` 执行隔离 `0.1.0 (v4) → 0.2.0 (v5)` 升级、迁移失败封锁与防重安全回退、以及 `RELEASE_PENDING` 卸载拦截闭环演练（零触碰 `%USERPROFILE%\.gemini\config`）。
3. **同步全部项目与插件文档至 `0.2.0`**：
   - 更新根目录 `README.md`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md`、`docs/INSTALL_UPGRADE_ROLLBACK.md`、`THIRD_PARTY_NOTICES.md`、`AGENTS.md` 与 `HANDOFF.md`。

---

## 2. 分层验证证据汇总

### 2.1 自动化 / 受控验证与严格打包校验

> 以下均在本地隔离沙箱、`127.0.0.1` 离线回环、隔离假 CLI 与无头 Chrome/Edge 环境下执行，未触碰 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`，未发起任何真实外部平台登录、上传、开机或扣费。

- **类型检查**：`npm run typecheck` — **PASS（退出码 0，0 错误）**
- **确定性打包与双次哈希一致**：连续两次执行 `npm run build` 生成 `build/plugin/`（`panel.html` `745.8 KiB`、`ai-hub-server.mjs` `4164.9 KiB`）、`dist/ai-hub-0.2.0.zip`（`1018.4 KiB`，7 文件）与 `dist/ai-hub-0.2.0.manifest.json`，两次 `.zip` 的 SHA-256 字节级一致（`e0c2d86302fa3806bd37f902975fb87c05519031a8686f1b35c6562d167548d9`） — **PASS**
- **宿主严格校验**：`npm run validate:plugin`（`agy plugin validate --strict --json` 对目录与 `.zip` 均 `errors=0, warnings=0, notes=0`，且 manifest 逐文件 SHA-256 校验通过） — **PASS**
- **包白名单与脱敏扫描**：`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.2.0.zip`（`valid: true, sensitiveHits: 0, errors: []`） — **PASS**
- **全量自动化测试套件**：`npm test`（136 个测试文件：全部单元测试 + 打包服务端 stdio/离线 Chromium 集成测试 + 无头 Chrome/Edge SEP-1865 桥接 UI 测试 + 插件包与 V27 发布门禁测试） — **PASS（330 / 330 通过，150 / 150 套件，0 失败，0 跳过）**
- **全量回归额外修复**：捕获并修复 `src/panel/views/aistudio-image.ts` 与 `src/panel/views/aistudio-audio.ts` 中两处返回目录动作与渠道声明一致性缺口，以及 Windows 并发下 UI 测试清理重试与冷启动等待时限，重跑全量 330 项 100% 通过。
- **本机只读对照**：本机 `google-colab-cli 0.8.1` 只读查询脱敏一致性对照（V09 / T02） — **PASS（仅只读，零写入）**

### 2.2 真实桌面宿主、5 人试用与真实外部平台验证（严格保持 `NOT_RUN`）

| 项 | 验证状态 | 说明 |
|---|---|---|
| 真实 Antigravity 桌面 App 交互核验（空参冷启动、连续唤起、重开、账号/工作区切换、输入中刷新、`320–1000 px`、明暗主题、`125%/150%` 缩放） | **`NOT_RUN`** | 仅完成无头 Chromium SEP-1865 桥接自动化验证；真实宿主安装与人工点击核验须由用户在独立工作区或授权主环境亲自完成 |
| 5 位陌生用户试用（10s/30s/90s 指标 + 5/5 辨认演示与真实扣用风险） | **`NOT_RUN`** | 尚未组织真实非开发者试用，严禁以自动化测试代替或宣称通过 |
| AI Studio 主观语音自然度与角色区分度人工试听（V21） | **`NOT_RUN`** | 仅完成容器格式与规划一致性校验 |
| 真实外部三平台单平台与跨平台最小闭环在线消费实测（Colab 真实云端 / Flow 真实 `gflow-cli` / AI Studio 真实在线 9 类工具） | **`NOT_RUN`** | 缺少用户独立小额测试预算与单独消费授权；本票绝不授予任何真实消费权限 |

---

## 3. 发布门禁结论

- **隔离试用与自动化/严格打包门禁**：**通过（PASS）**。全部 27/27 子票已整合至 `0.2.0`，55 条用户故事与 11 组场景已逐条映射到可复现证据，未核实能力均保持诚实降级与明确复测条件。
- **正式发布（GA）与真实在线消费能力宣称**：**受上述 4 项 `NOT_RUN` 实测阻塞**。请由用户按 [RELEASE_ACCEPTANCE_0.2.md](../RELEASE_ACCEPTANCE_0.2.md) 第 5 节与 [INSTALL_UPGRADE_ROLLBACK.md](../INSTALL_UPGRADE_ROLLBACK.md) 完成真机交互、5 人试用及独立小额测试预算核验后再决定是否正式发布。
