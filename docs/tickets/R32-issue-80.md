# R32（Issue #80）0.3 · 真实双入口总验收与版本收口报告

- **对应工单**：[Issue #80 — [R32] 0.3 · 真实双入口总验收](https://github.com/Huanzhi0526/AntigravityAIHub/issues/80)
- **父规格**：[Spec #48 — AI Hub 0.3 · 三平台按需连接、右栏直用与 Agent 自主执行](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48)（用户故事 1–57、7 组验收测试、18 项主能力及全部子项）
- **版本与架构基线**：`Antigravity AI Hub v0.3.0` · SQLite `schemaVersion = 5`（无损兼容 0.1.0 v4 与 0.2.0 v5）· 共注册 51 个无重复 MCP 工具

---

## 1. 交付清单

1. **0.3.0 版本号与元数据一致性收敛**：
   - `package.json`、`package-lock.json`、`plugin/plugin.json`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md`
   - `src/server/snapshot.ts`（`HUB_VERSION = "0.3.0"`）、`src/lifecycle/capabilities.ts`（`LIFECYCLE_PLUGIN_VERSION = "0.3.0"` 与 0.3 全量能力边界矩阵）、`src/panel/main.ts`、`scripts/build.mjs`、`scripts/validate-plugin.mjs`
2. **统一双入口总验收报告**：[docs/RELEASE_ACCEPTANCE_0.3.md](../RELEASE_ACCEPTANCE_0.3.md)（完整映射 57 条用户故事、7 组验收测试、18 项主能力及全部子项的双入口结果、回执、扣量、释放、失败恢复、未测/阻塞原因与逐项可发布结论）。
3. **程序化总验收与桌面可读性测试**：
   - `tests/plugin/r32-release-acceptance.test.ts`：程序化核对 `0.3.0` 版本元数据、两次确定性构建产物与 SHA-256 清单、全部 32 份 `docs/tickets/R01-issue-49.md`..`R32-issue-80.md` 存在且零敏感命中、57 条故事 + 7 组验收 + 18 项能力完整映射、R04 生产门禁保持 `blocked`、`agy plugin validate --strict --json` 严格校验及隔离目录 `v4 → v5` / 迁移失败封锁 / 防重回退 / `RELEASE_PENDING` 卸载演练。
   - `tests/ui/r32-desktop-accessibility-matrix.test.ts`：在无头 Chromium + 严格默认 CSP + SEP-1865 桥接下覆盖冷启动、连续唤起、换号、跨工作区、关栏重开、输入中刷新、中文 IME 合成、全键盘导航、`320 / 375 / 420 / 860 / 1000 px` 宽度零横向溢出、明暗双主题与 `125%` / `150%` 缩放，以及日常四页零字面量 `NOT_RUN` 工程墙检查。
4. **核心工程文档同步**：同步更新 `HANDOFF.md`、`README.md`、`THIRD_PARTY_NOTICES.md`、`docs/INSTALL_UPGRADE_ROLLBACK.md`、`docs/HISTORY.md`。

---

## 2. 验证证据分层汇总

### 2.1 受控 / 离线自动化验证（PASS）

- `npm run typecheck`：**PASS**（0 错误）
- 连续两次 `npm run build` 确定性比对：**PASS**（`dist/ai-hub-0.3.0.zip` 与 `dist/ai-hub-0.3.0.manifest.json` 两次 SHA-256 字节级一致）
- `npm run validate:plugin`：**PASS**（`build/plugin/` 与 `dist/ai-hub-0.3.0.zip` 均 `errors=0, warnings=0, notes=0`，manifest 逐文件 SHA-256 匹配）
- `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip`：**PASS**（`valid: true`, `sensitiveHits: 0`）
- `npm test`（全仓 unit + integration + UI + plugin 测试）：**PASS**（包含全部 0.1 / 0.2 / 0.3 测试与新增 `r32-release-acceptance`、`r32-desktop-accessibility-matrix`）
- 隔离目录升级回退与卸载演练：**PASS**（零触碰 `%USERPROFILE%\.gemini\config*`，外部凭据与用户工作区产物 100% 保留）
- 全仓脱敏扫描（`detectSensitivePatterns`）：全部 32 份工单报告、总验收报告与发版文档 **0 命中**

### 2.2 本机只读与真实程序契约实测（PASS）

- **Colab**：本机真实 `google-colab-cli 0.8.1` 严格只读对照通过（`R02` / `scripts/verify-colab-readonly.ts`，`mutatingCommandsExecuted = 0`）。
- **Flow**：隔离未登录真实 `gflow-cli 0.124.0 --help --json` 采样实测通过（`R03` / `tests/fixtures/gflow-0.124.0-help-sample.json`），全仓命令契约已按真实 0.124.0 参数校正。

### 2.3 真实线上 / 真机 / 人工验收（`NOT_RUN` 或 `BLOCKED`）

| 项目 | 状态 | 原因说明 |
|---|---|---|
| AI Studio R04 合规与生产会员连接门禁 | **`BLOCKED`** | `overallVerdict = "blocked"`、`liveMemberExecutionUnlocked = false`；需条款合规、Chrome Web Store 扩展分发与 7 项最小在线验证全部真实通过 |
| Colab / Flow / AI Studio / 跨平台真实在线执行与消费 | **`NOT_RUN`** | 规格 #48 与本工单明确不授权真实登录、上传、开机或消费 |
| 真实 Antigravity 桌面主环境人工验收 | **`NOT_RUN`** | 不授权修改用户日常主配置目录；需用户在独立测试工作区或正式授权后人工核验 |
| 主观语音自然度与角色区分度人工试听 | **`NOT_RUN`** | 容器校验不等同于人工主观听感 |
| 5 位陌生用户可用性试用（10/30/90 秒与 4/5、5/5 指标） | **`NOT_RUN`** | 需未参与开发的真实陌生用户独立执行 |

---

## 3. 失败恢复与安全边界核对

- **双入口防重提交（R06）**：在失联与未决提交下先查原记录，仅允许对已证实未提交项重试；预估请求（`quoteOnly`）不因安装/登录完成自动转为真实提交（R05）。
- **Colab 外部实例保护（R11 / R12）**：`newRuntimeCalls = 0`、`externalReleaseCalls = 0`，释放未证实持续上浮 `RELEASE_PENDING` 告警。
- **Flow 失联补下载与额度诚实（R14 / R19）**：批量生图失败保留已成功项并按项恢复；缺失视频按原编号零重生成补下载，诚实标注上游不提供跨设备实时余量。
- **跨平台断点恢复（R31）**：中途断线或额度不足从失败阶段续跑，已完成选图、旁白、配音零重复提交。
- **升级失败封锁与卸载保护（R30 / V25）**：迁移失败进入 `MIGRATION_LOCKDOWN` 拒绝新提交且禁止盲覆盖未决任务；未确认释放的自建资源阻止静默卸载。

---

## 4. 结论

- **工程与隔离交付状态**：**PASS**（全部 32/32 子工单完成整合，0.3.0 确定性构建、严格校验与全仓自动化测试全部通过）。
- **对外正式发布（GA）结论**：**BLOCKED（不替代发布授权）**，须待上述 `BLOCKED` / `NOT_RUN` 真实外部验证在单独授权下完成后另行裁决。
