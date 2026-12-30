# Issue #81 架构重构验收报告（01–06 阶段）

2026-12-30（UTC+8） · Windows · Node.js `v24.16.0` · SQLite Schema `v5`（保持不变） · 基线 `4f55bd2` · 实现提交 `fd420b6` · 分支 `main`（本地提交，未推送）

本报告记录 [GitHub Issue #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81)（`[Spec] AI Hub 0.3.x 架构重构 · 统一任务归属、执行资格与双入口行为`）全部六个阶段（01–06）的独立收口结果，供 Codex 独立验收。**严格区分离线自动化、本机只读、`NOT_RUN` 与 `BLOCKED` 四档证据**，不将任何模拟、离线夹具或本机只读检查冒充为真实线上云端执行、真实桌面交互或人工试听体验验收。

> [!IMPORTANT]
> 本次重构全程未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config*` / `config.json`），未执行真实云端登录、上传、开机、生成或扣费，未执行 `git push`，也未改动任何 GitHub Issue。

---

## 一、六阶段重构总表（按规定顺序完成）

| 阶段 | 本地提交 | 统一后的唯一领域入口 / 真相源 | 消除的裂口、绕过或竞态 | 关键验证与结果 |
| :--- | :--- | :--- | :--- | :--- |
| **01** 统一任务归属 | `0656b39` | `src/server/project-scope.ts`（统一解析请求 `projectId` 与按 ID 归属核验） | 消除会话选定项目 A 但省略 `projectId` 时返回「全局列表 + A 概览」的混杂态；收口 `snapshot.ts`、`submission-guard.ts`、`flow/*`、`cross-platform-video-r31.ts` 与面板状态重置 | 15 个套件 35/35 通过；已纳入全量 `npm test` |
| **02** 统一 Colab 普通开机资格 | `3870067` | `src/adapters/colab/start-eligibility.ts`（`ColabStartEligibilityEvaluator` + 7 表 `collectColabReleasePendingAcrossAllTables`） | 消除独立、日常、短/长任务开机入口各自判断资格的偏差；拒绝仅凭 `windowsExecutionVerified=true` 放行；将 `account_mismatch` 精确映射为 `ACCOUNT_MISMATCH`；受控测试证据统一走 `recordControlledVerificationEvidenceForTest` | 新增 6 场景矩阵 `issue81-stage02-colab-eligibility.test.ts`；最终 30/30 通过；已纳入全量 `npm test` |
| **03** 统一 Flow 命令选择与正式入口 | `5504b4b` | `src/adapters/flow/command-selector.ts`（`FlowCommandSelector` + 打包入口 `src/server/index.ts` 默认正式接线 R14–R19） | 默认严格锁定 `gflow_0_124_0`（`legacy_0_2` 仅限显式隔离参数启用）；修复 `image-driver.ts` 在 `gflow_0_124_0` 首次调用时被初始 `outcome_unknown` 锁误拦截的真实缺陷；修正 `auth status`（无 `--json`）与 `data media <id> --check --json`；保留 `.cmd/.bat/.ps1` 拒绝规则 | 新增 `issue81-stage03-flow-command-selector.test.ts`（4/4 通过）；已纳入全量 `npm test` |
| **04** 统一首次准备与下一步 | `b3d0c21` | `src/capabilities/readiness.ts`（`evaluatePlatformReadiness` / `evaluateAllPlatformReadiness`）+ `src/capabilities/next-step-router.ts` | 区分 `capability_unavailable` 与网络中断；默认离线无传输能力时如实引导 `blocked_explain`（查看本机接入说明）；封堵 Flow `install`/`retry_install` 与 `reject_account_switch` 两处 Agent 绕过（强制 `CONFIRMATION_REQUIRED`） | 新增 `issue81-stage04-readiness-and-auth.test.ts`；相关 33/33 通过；已纳入全量 `npm test` |
| **05** 绑定视频草稿、预览与提交 | `2d81644` | `src/shared/flow-video-draft.ts`（零 `node:*` 浏览器安全指纹与 `FlowVideoDraftClientTracker`）+ `flow_video_draft_previews`（Schema v5 幂等建表）+ `previewId` 后端校验 | 消除进程全局 `lastPreview` 跨项目/跨账号污染；修复单帧迟到响应覆盖首尾帧草稿及误清脏提示的竞态；在幂等锁之前完成 `previewId`（归属/过期/指纹/有序 SHA-256）与执行器可用性检查；提示词、预算、草稿、参数编辑均实时标记失效 | `r17` 单元 5/5、stdio 2/2、UI 3/3（含原失败竞态复现、编辑失效与项目切换隔离）及 15 个 Flow 视频套件 39/39 通过；`panel.html` 零 `node:*` 依赖 |
| **06** AI Studio 转写拆分试点 | `5100a03` | `src/adapters/aistudio/audio-service.ts`（7 动作单一服务 + 文本格式化）+ `AISTUDIO_AUDIO_SHARED_FIELDS` + `writeAudioArtifactNoOverwrite` | 消除 `snapshot.ts` 约 460 行（约 20 KB）内联分发与两份重复音频 Zod Schema；严格收窄 Agent 自断言授权（`CONFIRMATION_REQUIRED`）；统一非覆盖原子导出（默认 `-v2`，可选 `fail`）并清理 `.part`；在所有 7 个动作及 `audio_save_transcript` 中统一回填会员纪要与元数据 | `r25` / `v22` 及 AI Studio 36 个回归套件 95/95 通过；已纳入全量 `npm test` |

补充兼容性测试提交（无生产代码变更）：

- `ecf9258`：修复 `tests/integration/v15-flow-video-stdio.test.ts` 假 CLI 脚本未忽略 `--help`/`--version` 探针导致计数器虚增的问题。
- `fd420b6`：修复 6 个旧集成/UI 夹具的 `--help`/`--version` 探针隔离、V26 旧 `imagen-3` 夹具显式 `legacy_0_2` 声明及 V26 Colab 受控测试证据种子。

---

## 二、Stage 06 单规则变更追踪（拆分试点效果）

以本阶段真实落地的三项音频规则变更为例，展示重构后的单点收敛效果：

| 规则变更 | 重构前需要修改的位置 | 重构后实际修改点（单一真相源） |
| :--- | :--- | :--- |
| **Agent 不得自断言上传授权**（`callerRole === "agent"` 且 `audioUserConsentGranted: true` → `CONFIRMATION_REQUIRED`，`uploadCalls=0`，`consentState="pending"`） | 需分别修改 `hub_handoff` 与 `hub_app_aistudio_audio` 两条路径及 `snapshot.ts` 内联分支（`audio_upload_disclosure` / `audio_member_transcribe` 各写一遍） | 仅修改 `src/adapters/aistudio/audio-service.ts` 中的 `executeAiStudioAudioAction`（双入口自动同步生效；右栏 `callerRole="panel"` 仍走原 R04 门禁评估） |
| **原子防覆盖导出策略**（默认 `rename` → `-v2` 保留原文件，可选 `fail` → `POLICY_CONFLICT`，异常必清理 `.part`） | `audio-transcriber.ts`（`saveTranscript`）与 `audio-member-channel.ts`（`exportAudioArtifactAtomically`）各有一套独立写文件与序列化实现，且 `audioExportConflictStrategy` 需手抄进两处 Zod Schema | 序列化收敛至 `buildAudioExportBody`，磁盘写入收敛至 `writeAudioArtifactNoOverwrite`；Schema 字段仅在 `src/server/mcp-server.ts` 的 `AISTUDIO_AUDIO_SHARED_FIELDS` 新增 1 行并同时展开至 `HUB_HANDOFF_INPUT_SCHEMA` 与 `HUB_APP_AISTUDIO_AUDIO_INPUT_SCHEMA` |
| **导出 `minutes_md` 时保留会员纪要** | `snapshot.ts` 的 `audio_save_transcript` 分支漏传已水合的 `minutes`，只有部分列表动作调用了 `attachMemberMetadataToTranscripts` | 在 `audio-service.ts` 内统一调用 `hydrateSingleTranscript` / `listHydratedTranscripts`，覆盖全部 7 个动作并在保存前向 `saveTranscript` 传入 `minutes` |

`src/server/snapshot.ts` 音频分发体已由约 460 行内联代码缩减为薄委托，`formatAiStudioHandoffAsText` 中的音频摘要也委托至 `formatAiStudioAudioResultAsText`。面板端（`src/panel/{types.ts,state.ts,main.ts,views/aistudio-audio.ts}`）已接通 `audioMemberRun` 与 `audioSaveResult` 展示，且可见日常文案不含 `NOT_RUN` 字面量。

---

## 三、四档证据分层记录

### 1. 离线自动化验证（PASS）

- **类型检查与打包**：`npm run typecheck` 通过；`npm run build` 通过（`build/plugin/bin/panel.html` 1065.8 KiB，`build/plugin/bin/ai-hub-server.mjs` 6278.1 KiB，`dist/ai-hub-0.3.0.zip` 1499.8 KiB / 1535787 B / 7 个文件）。
- **包 SHA-256**：`1a3b9de8f6a33fb88855ad32e4b6eff63109492cf5fe012eb846ca27bca14ff6`。
- **浏览器包纯净度**：`build/plugin/bin/panel.html` 检查 `node:crypto|node:fs|node:path|node:sqlite` 零命中。
- **插件严格校验**：`npm run validate:plugin` PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，manifest 7 文件逐项 SHA-256 一致）。
- **安装包校验**：`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip` PASS（`valid: true`，`sensitiveHits: 0`，`errors: []`）。
- **全量自动化测试**：`npm test`（含 `typecheck`、`build` 与 unit / integration / ui / plugin 全部套件）PASS：
  - `tests: 576` · `suites: 248` · `pass: 576` · `fail: 0` · `cancelled: 0` · `skipped: 0` · `todo: 0` · `duration_ms: 387156.6145`。
- **隔离临时目录生命周期演练**（仅使用 `$env:TEMP` 下隔离目录，未触碰 `%USERPROFILE%\.gemini\config*`）：`install` → `prepare-upgrade`（SQLite 一致性备份 + 兼容包归档）→ `rollback`（`preserve_live_ledger_no_blind_overwrite` 不盲覆盖活账本）→ `preflight-uninstall` → `uninstall`（保留私有账本目录、零触碰外部凭据）全部 PASS。
- **双换行设置确定性重构校验**：在两个临时克隆中分别以 `core.autocrlf=true` 与 `core.autocrlf=false` 检出本地 `HEAD`，复制 `node_modules` 后分别执行 `node scripts/build.mjs`，三份 ZIP SHA-256 完全一致：
  - `main`: `1a3b9de8f6a33fb88855ad32e4b6eff63109492cf5fe012eb846ca27bca14ff6`
  - `core.autocrlf=true`: `1a3b9de8f6a33fb88855ad32e4b6eff63109492cf5fe012eb846ca27bca14ff6`
  - `core.autocrlf=false`: `1a3b9de8f6a33fb88855ad32e4b6eff63109492cf5fe012eb846ca27bca14ff6`
  - 说明：若临时克隆改用跨盘 NTFS junction 共享 `node_modules`，`esbuild` 会改写 66 条 `// node_modules/...` 源注释路径（约 +2.0 KiB），但 `true` 与 `false` 克隆之间仍彼此一致；改用真实复制 `node_modules` 后与主工作区逐字节一致。

### 2. 本机只读核对（PASS，严格脱敏）

- `node --import tsx scripts/verify-colab-readonly.ts`（`AuditingReadOnlyRunner` 白名单约束，内存库，仅执行 `version` / `usage` / `sessions` / `whoami`）：
  - `status`: `connected_readonly_parity_pass`
  - `cliVersion`: `0.8.1`（`versionCompatibility: exact_match`，`versionProbeCommand: version`）
  - `connectionStatus`: `connected` · `capabilityLevel`: `readonly` · `recognitionStatus`: `readonly_only`
  - `usageTriState`: `present` · `accountVerifiedRedacted`: `true`
  - `executionUnlocked`: `false` · `existingConfigPreserved`: `true`
  - `mutatingCommandsExecuted`: `0` · `sensitiveLeaksCount`: `0`
  - 未记录任何个人用户名、邮箱、本机路径或真实余额数值。

### 3. `NOT_RUN`（未执行，不得视作已通过）

- Colab、Flow、AI Studio 真实线上账号登录、文件上传、实例开机、图像/视频/语音/音乐生成、实际扣量与实例释放验证：`NOT_RUN`（须单独授权及独立测试预算）。
- 真实 Antigravity Windows 桌面端宿主的完整交互矩阵走查：`NOT_RUN`。
- 语音合成（V21 / R24）主观自然度与角色区分度人工试听评审：`NOT_RUN`。
- 5 位陌生用户可用性试用：`NOT_RUN`。

### 4. `BLOCKED`（按安全与范围边界保持阻塞）

- **AI Studio R04 / R20 生产门禁**：保持 `blocked`（`liveMemberExecutionUnlocked = false`），待条款合规复核、扩展分发核准及 7 项最小在线验证全部真实通过后方可解锁。
- **Colab / Flow 真实下载与交互登录传输实现**：不在 Issue #81 重构范围内，仍由 [#48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48)、[#55](https://github.com/Huanzhi0526/AntigravityAIHub/issues/55)、[#61](https://github.com/Huanzhi0526/AntigravityAIHub/issues/61)、[#52](https://github.com/Huanzhi0526/AntigravityAIHub/issues/52)、[#68](https://github.com/Huanzhi0526/AntigravityAIHub/issues/68)、[#80](https://github.com/Huanzhi0526/AntigravityAIHub/issues/80) 跟踪。

---

## 四、交接给 Codex 独立验收

- 基线：`4f55bd2` → 实现与测试提交：`0656b39`、`3870067`、`5504b4b`、`b3d0c21`、`ecf9258`、`2d81644`、`5100a03`、`fd420b6`（以及本验收文档提交）。
- 建议复核重点：六阶段各自提交边界、`src/server/project-scope.ts`、`src/adapters/colab/start-eligibility.ts`、`src/adapters/flow/command-selector.ts`、`src/capabilities/readiness.ts`、`src/shared/flow-video-draft.ts`、`src/adapters/aistudio/audio-service.ts`、`src/server/index.ts` 默认打包接线与 [0.3 验收总表](./RELEASE_ACCEPTANCE_0.3.md) 的一致性。
