# Issue #81 架构重构验收报告（01–06 阶段）

2026-12-31（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5 · 验收代码范围 `4f55bd2..4f94d0f`

## 最新结论 · Codex 离线抽验通过（`4f94d0f`）

本次复查第三轮留下的三组问题，使用新构建的插件和离线测试环境。下文一至八节保留开发、修复与审阅记录。第八节的六轮子代理审阅、全仓 597 项测试、隔离升级回退和 Colab 只读检查来自 Gemini 的记录，本次未全量复跑。

| 实测项目 | 本次结果 |
| --- | --- |
| 构建与校验 | `npm run typecheck`、`npm run build`、`npm run validate:plugin`、`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip` 通过。共 7 个文件，敏感扫描命中 0。 |
| Flow 余额（5 个场景） | 右栏与 Agent 并发各申请 24，余额 30 或 47 时只放行一笔，48 时放行两笔，最终预留均为 0。视频延长在余额 1 时两端拦截，120 时两端通过。 |
| 视频编辑对账（2 个场景） | 结果未知时保留 24。确认未提交后预留归零，恢复后仅结算一次。补挂已核实下载时未重复生成，两条路径最终均结算 24、预留 0。 |
| Colab 验证归属（1 组场景） | 模拟开机后原环境可释放并解锁。CLI 版本或路径变化后仍可释放自建实例，但不解锁新环境。 |
| 两套集成回归 | 10/10 通过，无失败、跳过或取消。 |

可从仓库根目录复跑以下两套集成测试。另有 8 次独立场景运行，脚本在本机 `tmp/issue81-round3/`，日志为 `tmp/review-4f94d0f-*.log`，临时文件不随仓库分发。

```powershell
node --import tsx --test --test-concurrency=2 tests/integration/issue81-round3-budget-reconcile-verify.test.ts tests/integration/issue81-neon-audit-regressions.test.ts
```

本次构建 ZIP 的 SHA-256 为 `c27390e020795f7ff0f22a4e1e6a0a7ba6e16b36af3657ef59ddb97bde93cdb9`。只读核对日常安装目录，7/7 文件匹配旧回退包，5/7 匹配新包。未升级日常插件，未执行线上任务。第三节列出的 `NOT_RUN` 和 `BLOCKED` 仍有效。

## 开发与历次审阅记录

本报告记录 [GitHub Issue #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81)（`[Spec] AI Hub 0.3.x 架构重构 · 统一任务归属、执行资格与双入口行为`）全部六个阶段（01–06）的实现收口、前序三轮反例修复及 `Gemini Neon (XHigh)` 六轮独立第三方对抗审计与终验结果。**严格区分离线自动化、本机只读、`NOT_RUN` 与 `BLOCKED` 四档证据**，不将任何模拟、离线夹具或本机只读检查冒充为真实线上云端执行、真实桌面交互或人工试听体验验收。

> [!IMPORTANT]
> 开发与离线验收期间未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config*` / `config.json`），未执行真实云端登录、上传、开机、生成或扣费。后续仓库同步和工单状态见 [项目交接](../HANDOFF.md)。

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

## 四、Codex 首轮独立验收反例修复（提交 `04c135b`）

针对[独立验收报告](./ISSUE_81_INDEPENDENT_REVIEW.md)与本机 `tmp/issue81-review/` 五份复现脚本（均未改动），逐项修复并纳入正式回归测试（未新增功能、未放宽验收标准、Schema 保持 `v5`）：

| 编号 / 阶段 | 原反例与风险 | 修复点（单一真相源） | 正式回归测试与探针结果 |
| :--- | :--- | :--- | :--- |
| **01** 错误快照泄漏 | 无效 `proj_deadbeef0000` 返回 `PROJECT_NOT_FOUND` 但 `snapshot` 带出 G/A/B 三组任务 | `src/adapters/flow/video-edit-pipeline.ts`（`null`/空字符串返回 `[]`）与 `src/server/snapshot.ts`（`!projectId` 时隔离 `globalDrafts`、Flow R16/R17/R18/R19 与 Colab 快照） | `tests/integration/r18-flow-video-edit-stdio.test.ts`（双入口断言零 G/A/B 编号与标题泄漏）；`01-scope.ps1` **PASS**（`[]`） |
| **02** 版本探测未知放行 | 当前 CLI `version` 超时或输出不可解析时仍进入 `colab new` | `src/adapters/colab/start-eligibility.ts`（`evaluateEvidence` 对 `hasLocatedCli && cli_version && !cliVersion && versionProbeAttempted !== false` 失败关闭，`async evaluate()` 始终置 `versionProbeAttempted: true`）、`src/adapters/colab/adapter.ts`（`lastObservedVersion` 记录解析结果与失败 `null`，含 `freshTtlMs=0`）、`src/server/index.ts`（`hub_plan` 接入已观测版本） | `tests/integration/issue81-stage02-colab-eligibility.test.ts`（`version` 超时与不可解析均拦截且允许回收自建资源）；`tests/integration/v02-execution-channel-stdio.test.ts`（假 CLI 响应真实 `Version:` 格式）；`02-version.ps1` **PASS**（`creates: 0`） |
| **03 / 05** Flow 视频门禁与旧报价 | 契约漂移（缺 `video i2v`）、未登录、未批准或缺预览/确认仍发 `video i2v`；通用 `flow:generate_video` 在 0.124.0 下误报 `canDispatch=true` 并发旧 `video quote`；Windows 下 `AI_HUB_FLOW_CLI_SCRIPT` 触发 `spawn EFTYPE` | `src/server/snapshot.ts`（`evaluateFlowVideoExecutionGates` 共享门禁：校验契约 `verified` 与子命令、连接/登录态（仅放行无 `error` 的 0.124.0 单总分 `degraded` 认证态）、有效未撤销策略与 `flow:generate_video`、项目未暂停、积分上限及 `policy.allowedInputDirs`）、`src/adapters/flow/video-multi-asset.ts`（`requireBoundPreview` + `costConfirmed` + `executionApproved` 全在幂等锁前核验）、`src/adapters/flow/video-driver.ts`（默认 0.124.0 禁发旧报价与旧参数，Windows `.mjs/.js/.cjs` 经 `process.execPath` 启动）、`src/server/index.ts`（`hub_plan` 阻塞通用 `flow:generate_video`）、`src/shared/types.ts` 与 `src/server/mcp-server.ts`（补齐确认布尔字段与 `CONFIRMATION_REQUIRED` 错误码） | `tests/integration/r17-flow-multi-asset-video-stdio.test.ts`（双入口 6 项独立阻塞门禁 + `requestKey` 未污染 + 授权正例）、`tests/integration/r16-flow-text-video-stdio.test.ts`、`tests/integration/issue81-stage03-flow-command-selector.test.ts`（通用 `flow:generate_video` 零 `video quote` / 零 `spawn EFTYPE`）；旧 `v15` / `flow-video-generation` 测试显式声明 `legacy_0_2`；`03-video.ps1` **PASS**（`CONTRACT_DRIFTED`, `video argv []`） |
| **04** 离线安装按钮误导 | 无下载/交互登录传输能力时，Flow/Colab 页与准备卡片仍渲染可点安装按钮 | `src/panel/views/flow.ts`（顶部提示与图片/视频编辑器三处统一能力门禁）、`src/panel/views/flow-setup.ts`、`src/panel/views/colab.ts`、`src/panel/views/colab-setup.ts`（改为 `capability_unavailable` + `查看本机接入说明` `blocked_explain`，禁用不可执行的安装/重试/登录按钮） | `tests/ui/r01-purpose-next-step-panel.test.ts`（断言 `flow-install-connect-btn=0` 且 Flow/Colab 均无可用安装按钮）；`04-setup.ps1` **PASS**（`[]`） |
| **05** 切草稿/切项目残留与聚焦保护 | 预览请求未显式传 `projectId`；切草稿保留旧输入；切项目时聚焦中的 `#flow-multi-draft-id` 残留旧编号 | `src/panel/types.ts` & `src/panel/state.ts`（按 `(project, account, draftId)` 隔离 `flowVideoMultiDraftsByScope`，`resetProjectScopedPanelState` 清空全部 Flow 提示词/多素材草稿与预览）、`src/panel/main.ts`（账号变更触发重置、切草稿保存/恢复/清空、预览显式传 `projectId` 并拒绝跨项目响应、`lastRenderedScopeEpoch` 在作用域切换时禁用 `protectFocusedSubtree`） | `tests/ui/r17-flow-multi-asset-video-panel.test.ts`（显式 `projectId`、切草稿清空与回切恢复、切项目完整重置）；`05-draft.ps1` **PASS**（`draft: 'draft-1', dir: false, start: false, manifest: false`） |
| **R12** 窄栏偶发超时 | 宿主先加载 iframe 再 `page.evaluate` 注入 `pendingInitialResult` 引发偶发竞态 | `tests/ui/r12-colab-reuse-long-job-panel.test.ts`（改为服务 `/` HTML 时直接注入 `initial`，保留原 10s 超时断言） | 连续单跑 **3/3 PASS**（2.75 s / 2.76 s / 2.86 s），并纳入全量 `npm test` |

### 第二轮离线验证结果（提交 `04c135b`）

- **五份复现探针**：`tmp/issue81-review/01-scope.ps1` .. `05-draft.ps1`（未修改）**5/5 EXIT=0 PASS**（离线 / 假 CLI / 隔离环境）。
- **浏览器包纯净度**：`build/plugin/bin/panel.html` 检查 `from "node:` / `require("node:` **0 命中**。
- **插件严格校验**：`npm run validate:plugin` PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，manifest 7 文件 SHA-256 一致）。
- **安装包校验**：`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip` PASS（`valid: true`，`sensitiveHits: 0`，`fileCount: 7`，`zipSizeBytes: 1541752`）：
  - `zipSha256`: `3e4e4a1a5b07e333664094a456d3d5f7ae668aa0c9945e68ae426f375b80c27b`
  - `bin/ai-hub-server.mjs`: `f603b26f7b2c79e0d93d81e790302fb5cd522391b73829d6e0b89c38cc1eefde`
  - `bin/panel.html`: `f75f58b3bd88c488b832f7155bb8ebb35dd2ac26eed780a45d8d9842a98e7a81`
- **全量自动化测试**：`npm test`（含 `typecheck`、`build` 与全部 unit / integration / ui / plugin 套件）PASS：
  - `tests: 580` · `suites: 248` · `pass: 580` · `fail: 0` · `cancelled: 0` · `skipped: 0` · `todo: 0` · `duration_ms: 375193.0064`。
- **双换行设置确定性重建校验**：基于提交 `04c135b` 在两个 `$env:TEMP` 克隆（`core.autocrlf=true` 与 `false`，`robocopy` 复制 `node_modules`）执行 `node scripts/build.mjs`，三份 ZIP SHA-256 逐字节一致（`3e4e4a1a5b07e333664094a456d3d5f7ae668aa0c9945e68ae426f375b80c27b`）。
- **隔离临时目录生命周期演练**：从 `backups/packages/0.3.0/` 旧包安装 → `prepare-upgrade` → 安装新包（确认 `panel.html` 与 `ai-hub-server.mjs` 哈希均切换）→ `rollback`（确认双文件哈希还原一致）→ `preflight-uninstall` → `uninstall`，全部 PASS；未触碰 `%USERPROFILE%\.gemini\config*`。

---

## 五、首轮修复后的交接记录（历史）

- 基线：`4f55bd2` → 首轮提交：`0656b39`、`3870067`、`5504b4b`、`b3d0c21`、`ecf9258`、`2d81644`、`5100a03`、`fd420b6`、`b6c692b` → **复核修复提交：`04c135b`**（以及本轮文档同步提交）。
- 建议复核重点：复跑 `tmp/issue81-review/01-scope.ps1`..`05-draft.ps1`、核对 `evaluateFlowVideoExecutionGates` 与 `lastObservedVersion` / `versionProbeAttempted` 的失败关闭边界、确认 `panel.html` 作用域切换不再保护旧输入，以及核对 `0.3.0` ZIP 哈希 `3e4e4a1a5b07e333...`。
- 本轮仍未执行真实云端只读复查、登录、上传、开机、生成、扣量、释放、桌面完整交互验收、语音试听与 5 人试用（均保持 `NOT_RUN`）；AI Studio R04/R20 保持 `BLOCKED`。

---

## 六、Codex 第二轮独立验收反例修复（A/B/C/D 架构级收口）

针对[第二轮独立验收报告](./ISSUE_81_INDEPENDENT_REVIEW_2.md)与本机 `tmp/issue81-round2/` 复现材料（未改动任何评审报告或复现脚本），从业务规则与架构层面逐项修复并排查全部同类执行路径（SQLite Schema 保持 `v5`，仅新增幂等辅助表 `direct_budget_reservations`）：

| 编号 | 原反例与风险 | 架构级修复（单一真相源） | 同类路径排查与正式回归测试 |
| :--- | :--- | :--- | :--- |
| **A（高）** | Flow 独立视频工具仅核对 `taskLimitMinor`，忽略项目上限、账号周期上限、条数、已用/预留、安全边际与并发竞态 | 新增 `src/policy/direct-budget.ts`（`DirectBudgetCoordinator`），与 `WorkerEngine` / `PolicyEngine` 复用同一 `account_cycle_budgets`、`project_budget_usage`、`computeBudgetCycleKey` 与 `computeUnitBudgetAvailability`；`HubService` 统一复用 `this.policyEngine`（移除重复构造） | 已接入 R16（`video-contract-driver.ts`）、R17（`video-multi-asset.ts`）与 R18（`video-edit-pipeline.ts` 云端扩展/编辑）；R16/R17 在同一 `BEGIN IMMEDIATE` 事务内原子组合防重读检查 + 预留 + 锁，失败释放（含上传失败与退出码 45），超时挂起保持预留。新增 `tests/integration/issue81-round2-flow-budget-and-consent.test.ts`（stdio 四入口矩阵、并发竞态、跨项目共享账号周期、视频条数、安全边际、超时挂起与失败释放）；扩展 `tests/integration/r18-flow-video-edit-stdio.test.ts`（云端超额拦截且本地 0 积分步骤不受影响） |
| **B（高）** | 文生视频忽略显式 `costConfirmed=false` / `executionApproved=false`；多素材在数据库预览已记录确认时存在被旧值覆盖的隐患 | 在 `src/server/snapshot.ts`（`evaluateFlowVideoExecutionGates`）、`src/adapters/flow/video-contract-driver.ts`、`src/adapters/flow/video-multi-asset.ts`、`src/shared/types.ts`、`src/server/mcp-server.ts` 中统一：显式 `false` 无条件最先拦截并返回 `CONFIRMATION_REQUIRED`（零上传、零 CLI、不污染 `requestKey`），不得被常设策略或旧预览覆盖 | 已同步覆盖 R16（`hub_flow_video_t2v` / `hub_app_flow_video_t2v`）、R17（`hub_flow_video_multi` / `hub_app_flow_video_multi`）与 R18（`hub_flow_video_edit_r18` / `hub_app_flow_video_edit_r18`）；省略两布尔字段（`undefined`）时仍保留常设策略授权下 Agent 独立执行文生视频能力。已纳入上述两份集成测试（含预置 `cost_confirmed=1, execution_approved=1` 仍被拒绝及同 `requestKey` 获批重试成功） |
| **C（高）** | 历史证据 `cli_version` 为 `NULL` 时，当前 `version` 探测失败仍绕过拦截；首次验证与对账路径存在写入 `NULL` 版本的隐患 | `src/adapters/colab/start-eligibility.ts`（`evaluateEvidence`）移除 `completeRow.cli_version &&` 前置限制，并对历史 `cli_version` 为 `NULL`/空一律失败关闭为 `READ_ONLY_BLOCKED`（`env_drifted`），始终保持 `canReconcileOrReleaseOwned: true`；`src/adapters/colab/daily-runtime.ts` 统一按 `!eligibility.canLaunchNormal` 门控；`src/server/index.ts` 将 `colabAdapter` 观测版本传入 `hub_plan` 资格检查 | `src/adapters/colab/supervised-verify.ts`：`getLatestVerifiedEvidence` 过滤空版本；`approveAndRunFirstVerification` 在 `colab new` 前强制执行 `version` 探测；`reconcileAndStopVerification` 始终先完成核对与释放，释放后才探测实时版本，失败时解除 `RELEASE_PENDING` 但绝不写入空版本解锁证据。已扩展 `tests/integration/issue81-stage02-colab-eligibility.test.ts`（覆盖独立、日常、短任务、长任务全部 4 条创建路径 + `NULL`/超时组合）与 `tests/unit/r08-colab-supervised-verify.test.ts` |
| **D（中）** | 切草稿与切项目时 `flowVideoT2vMaxCredits`（如 `73`）和 `flowPromptDraft` 残留跨作用域串用 | `src/panel/{types.ts,state.ts,main.ts,views/flow-video-multi-asset.ts,views/flow-video-limits.ts}` 将所有可编辑视频草稿字段（`mode`、`prompt`、`maxCredits`、`model`、`duration`、`resolution`、`aspect`、`count`、`onlyPool`、`authorizedDir`、`startFramePath`、`endFramePath`、`refPathsText`）按 `(projectId, accountAlias, draftId)` 隔离缓存，刻意排除确认态与通过清单；`flow-video-check-5dim` 显式携带 `projectId` 并丢弃跨作用域迟到响应 | 支持切草稿重置（默认 `"30"`/`""`）、`A → B → A` 恢复可编辑草稿而不复活旧清单、切账号重置、重开面板仅恢复同作用域可编辑字段（不同作用域保持默认）。已扩展 `tests/ui/r17-flow-multi-asset-video-panel.test.ts`（375 px Playwright 全链路验证） |

### 第三轮离线验证结果（`013a188`）

- **类型检查与构建**：`npm run typecheck`、`npm run build` 均通过；`build/plugin/bin/panel.html` 零 `node:` 依赖（`hits = 0`）。
- **包校验与敏感扫描**：`npm run validate:plugin` PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`）；`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip` PASS（`valid: true`，`sensitiveHits: 0`，`fileCount: 7`，`zipSizeBytes: 1551415`）：
  - `zipSha256`: `8bbe97201a225ac0c8139e3f9ab31bc584a330cb97d2cfbbb3ed0a1acfc41758`
  - `bin/ai-hub-server.mjs`: `2712e66f716506a620ac98c3df805a1005b53e1e41e934c795dd14280f6b40a6`
  - `bin/panel.html`: `024962500f810649e5d542ee2402d8b9c66387d3fe3517c41a96cc189c403471`
- **两轮复现探针**：`tmp/issue81-round2/*`（7/7：`valid`、`task`、`project`、`cumulative`、`deny`、`colab`、`draft`）与 `tmp/issue81-review/*`（5/5：`01-scope`..`05-draft`）共 **12/12 EXIT=0 PASS**（未改动任何探针脚本）。
- **全量自动化测试**：`npm test` PASS（`tests: 587` · `suites: 249` · `pass: 587` · `fail: 0` · `cancelled: 0` · `skipped: 0` · `todo: 0` · `duration_ms: 542733.3232`）。
- **R12 窄栏稳定性**：`tests/ui/r12-colab-reuse-long-job-panel.test.ts` 连续单跑 **3/3 PASS**（2.59 s / 2.81 s / 2.71 s）。
- **隔离临时目录生命周期演练**：`$env:TEMP` 下执行 `verify-package` → `install` → `prepare-upgrade` → `rollback` → `preflight-uninstall` → `uninstall` 全部 PASS，已清理临时目录，未触碰 `%USERPROFILE%\.gemini\config*`。
- **双换行设置确定性重建校验**：提交后于 `$env:TEMP` 双克隆（`core.autocrlf=true` 与 `false`）复测并核对与上述 `zipSha256` 一致。
- **诚实边界保留**：真实线上云端登录、上传、开机、生成、扣量、释放，真实桌面完整交互走查，主观试听与 5 人试用仍为 `NOT_RUN`；AI Studio R04/R20 保持 `BLOCKED`。

---

## 七、Codex 第三轮独立验收反例修复（余额在途核算、编辑对账与 Colab 原始证据归属）

针对[第三轮独立验收报告](./ISSUE_81_INDEPENDENT_REVIEW_3.md)与本机 `tmp/issue81-round3/` 复现材料（全程未改动任何评审报告或复现脚本），逐项完成架构级收口并加入正式回归测试（SQLite Schema 严格保持 `v5`，仅通过幂等列补齐扩展既有辅助表）：

| 编号 | 原反例与风险 | 架构级修复（单一真相源） | 同类路径排查与正式回归测试 |
| :--- | :--- | :--- | :--- |
| **1（高）** | 并发请求下 `computeUnitBudgetAvailability` 未从平台已核实余额中扣减在途占用；`HubService` 未将核实余额传入 R18 付费编辑/延长步骤，低余额下仍派发 `video extend` | `src/policy/budget-math.ts` 在 `computeUnitBudgetAvailability` 中按 `(accountAlias, platform, unitKey)` 从 `platformVerifiedAvailableMinor` 扣减在途未决预留（`accountReservedMinor`）及采样时刻后新结算的占用（`platformUnreflectedSettledMinor`），绝不重复扣除采样前已反映的历史结算；`src/adapters/flow/index.ts` 以 `credits_user` 采样前时刻记录 `sampledAt`；`src/policy/direct-budget.ts` 在 `BEGIN IMMEDIATE` 预留事务中统一核算采样后已结算增量；`src/server/snapshot.ts` 与 `src/adapters/flow/video-edit-pipeline.ts` 将已核实余额与采样时间传入每一个付费 `video_extend` / `video_edit` 步骤（调用方 `plan.availableTotalCredits` 不可虚增上限，0 积分本地步骤保持不受影响） | 同步贯通 R16（`video-contract-driver.ts`）、R17（`video-multi-asset.ts`）、R18（`video-edit-pipeline.ts` `video_extend` + `video_edit`）及 `WorkerEngine`/`PolicyEngine`。`tmp/issue81-round3/concurrent.ps1` 全部 7 档对照（`project` / `account` / `replay` / `low` / `platform` / `short` / `exact`）与 `edit-balance.ps1`（`low` / `normal`）全部 **PASS**；纳入 `tests/integration/issue81-round3-budget-reconcile-verify.test.ts`（含跨项目共享账号、采样后并发结算拦截与有状态平台结算后不重复扣减校验） |
| **2（高）** | 视频编辑步骤进入 `OUTCOME_UNKNOWN` 后，执行 `confirm_unsubmitted` 或 `attach_verified_download` 仅更新步骤状态，未释放或结算 `pending_reconcile` 预算预留 | `src/policy/direct-budget.ts` 新增事务级 `settleReservationInTx`、`releaseReservationInTx`（均支持 `reserved` 与 `pending_reconcile` 并在终态 `settled`/`released` 上严格幂等）与 `findUnsettledReservationIdInTx`；`src/adapters/flow/video-edit-pipeline.ts` 在 `flow_r18_edit_steps` 幂等持久化 `budget_reservation_id` 与尝试级关联键，`reconcileUnknownStep` 在同一 SQLite 事务内完成状态核对与预算释放/结算（损坏视频字节或缺失可信远端证据时提前拒绝并保持预留锁定）；`src/server/snapshot.ts` 公开 `reconcile_step` 同步支持经 R19 校验原编号补回后的安全挂载与无证据拦截 | `tmp/issue81-round3/edit-recovery.ps1`（`unsubmitted` 与 `download` 双分支）全部 **PASS**；正式回归覆盖 `confirm_unsubmitted` 后释放为 `0/0` 并按原授权续跑一次成功、`attach_verified_download` 后结算为 `24/0`（0 重生成）、损坏字节/缺远端引用保持预留、跨进程重开恢复及重复核对零重复扣减 |
| **3（高）** | Colab 首次受监督验证在 `release_pending` 期间发生 CLI 版本或路径变更后，回收阶段按新环境补发解锁证据（如将 `0.8.1` 的开机记到未开过机的 `0.8.2`） | `src/adapters/colab/supervised-verify.ts` 在 `colab new` 前强制核实并持久化 `launch_cli_version`、`launch_cli_path_fingerprint`、`launch_account_alias`、`launch_verification_mode`；`reconcileAndStopVerification` 始终优先无阻碍完成自建实例核对与停机释放（解除 `RELEASE_PENDING`），随后比对当前实时探测的版本、路径指纹、登录账号与验证模式——仅在原始记录完整且四项全部一致时才写入解锁证据并解锁，否则不写证据、保持 `executionUnlocked=false` 并提示重新验证；`src/adapters/colab/start-eligibility.ts` 与 `src/server/snapshot.ts` 同步收紧缺路径指纹/占位账号失败关闭与快照路径指纹透传 | `tmp/issue81-round3/verify-recovery.ps1`（`none` / `version` / `path`）**PASS**；正式回归覆盖进程重开后 `none` / `version` / `path` / `account` / `mode` / `missing_launch_record` 全部 6 组回收对照，并验证 `controlled_fake_cli` 测试证据与生产真实执行的严格隔离 |

### 第四轮复核前验证结果（`24c709e`）

- **三轮全部独立复现探针**：
  - 第一轮 `tmp/issue81-review/01-scope.ps1`..`05-draft.ps1`：**5/5 PASS**
  - 第二轮 `tmp/issue81-round2/*`（`valid`、`task`、`project`、`cumulative`、`deny`、`colab`、`draft`）：**7/7 PASS**
  - 第三轮 `tmp/issue81-round3/*`（`concurrent` 7 档、`edit-balance` 2 档、`edit-recovery` 2 档、`verify-recovery`）：**12/12 PASS**
  - 合计 **24/24 EXIT=0 PASS**（未改动任何探针文件）。
- **类型检查与构建**：`npm run typecheck`、`npm run build` 均通过；`build/plugin/bin/panel.html` 检查 `node:*` 导入 **0 命中**。
- **包严格校验与脱敏核验**：`npm run validate:plugin` PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，清单 7 文件逐项一致）；`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip` PASS（`valid: true`，`sensitiveHits: 0`，`fileCount: 7`，`zipSizeBytes: 1556372`）：
  - `zipSha256`: `acee3575c6b8959dc02f4d654fbaabac321150aba6c4b4244e3a50ccfc523f58`
  - `bin/ai-hub-server.mjs`: `7ed88843a3ccae652baf67e34df9ec1c30a40edd557025f08e54eccf53a57d4b`
  - `bin/panel.html`: `024962500f810649e5d542ee2402d8b9c66387d3fe3517c41a96cc189c403471`
- **全量自动化测试**：`npm test` PASS（`tests: 591` · `suites: 250` · `pass: 591` · `fail: 0` · `cancelled: 0` · `skipped: 0` · `todo: 0` · `duration_ms: 542889.4221`）。
- **本机只读核对**：`node --import tsx scripts/verify-colab-readonly.ts` PASS（`cliVersion: 0.8.1`，`mutatingCommandsExecuted: 0`，`sensitiveLeaksCount: 0`）。
- **隔离临时目录生命周期演练**：`$env:TEMP` 下从 `backups/packages/0.3.0/` 旧包安装 → `prepare-upgrade` → 安装新包 → `rollback`（双文件 SHA-256 精确还原）→ `preflight-uninstall` → `uninstall` 全部 PASS，未触碰 `%USERPROFILE%\.gemini\config*`。
- **双换行设置确定性重建校验**：在 `$env:TEMP` 两个独立克隆（`core.autocrlf=true` 与 `core.autocrlf=false`，复制 `node_modules`）重建 `node scripts/build.mjs`，核对三份 ZIP SHA-256 完全一致（`acee3575c6b8959dc02f4d654fbaabac321150aba6c4b4244e3a50ccfc523f58`）。
- **诚实边界保留**：真实线上云端登录、上传、开机、生成、扣量、释放，真实桌面完整交互走查，主观试听与 5 人试用仍为 `NOT_RUN`；AI Studio R04/R20 生产门禁保持 `BLOCKED`。

---

## 八、`Gemini Neon (XHigh)` 六轮独立第三方对抗审计与终验收口（终审裁决：PASS）

按用户调整后的独立验收流程，取消原 Codex 第四轮复核，改由无预置实现思路的独立第三方子代理（`Gemini Neon (XHigh)`）直接对照 Issue #81 原始规格、`AGENTS.md` 安全边界、`AI-Hub-0.3-首次使用与连接方案.md` 以及打包产物（`build/plugin/bin/ai-hub-server.mjs`、`build/plugin/bin/panel.html`、`dist/ai-hub-0.3.0.zip`）开展六轮对抗式代码审计与隔离实测。前五轮累计发现的 **19 项问题**（第 1 轮 8 项、第 2 轮 5 项、第 3 轮跨入口提权链 1 项、第 4 轮历史边界 4 项、第 5 轮附件同源入口 1 项）已全部按单一真相源架构闭环，第六轮终验裁决为 **PASS**（SQLite Schema 严格保持 `v5`，`src/storage/migrations.ts` 零修改）：

| 类别 / 阶段 | 独立对抗审计发现的裂口与跨入口组合风险 | 架构级收口（单一真相源） | 正式回归与第六轮隔离实测结果 |
| :--- | :--- | :--- | :--- |
| **03 / R18** 正式入口参数与未决预留 | 打包默认 R18 云端执行器漏注 `--out-file`/`--out-dir`/临时输出目录；云端步骤 `outcome_unknown` 时误释放预算预留 | `src/adapters/flow/command-selector.ts` 与 `src/adapters/flow/video-edit-pipeline.ts` 统一补齐输出参数与临时目录注入，并在 `outcome_unknown` 下将预留转为 `pending_reconcile` 锁定不释放、禁止盲目重投 | `tests/integration/issue81-neon-audit-regressions.test.ts` 回归通过；Neon 对 `ai-hub-server.mjs` 实测显式/自动输出路径及失联零重投通过 |
| **02 / R09–R12** Colab 全路径策略、账本防伪与角色边界 | 日常开停缺少 `policyVersion > 0`、`colab:provision_runtime` 与 CU/时长/并发上限预留及脱敏别名兼容；R11 `run` 缺少 `colab:run_script` 与服务端 `runtimeRef` 账本归属核验；`hub_colab_script_r11` 暴露 `challengeToken` 且允许 Agent 调 `approve`/`revoke`；R12 `handoffRuntime` 与 R31 `grant_budget` 未限制为面板专属 | `src/adapters/colab/{start-eligibility.ts,daily-runtime.ts,script-notebook-runner.ts,reuse-long-job.ts}`、`src/policy/security.ts`、`src/workflow/cross-platform-video-r31.ts`、`src/server/{mcp-server.ts,snapshot.ts}` 统一强制校验有效未撤销策略、动作授权、预算预留与服务端实例归属，脱敏 `challengeToken` 并将 `approve`/`revoke`/`handoffRuntime`/`grant_budget` 收口至 `callerRole === "panel"`；`next-step-router.ts` 分离 `colab:script` 的 `evidenceReady` 与 `eligibilityReady` | 纳入 `issue81-neon-audit-regressions.test.ts` 及 `r11`/`r31` 集成测试；Neon 独立验证伪造 `runtimeRef` 拦截、并发预算预留释放与双角色权限隔离全部通过 |
| **03 / 04** 会话中 Flow CLI 契约漂移实时失效 | Flow CLI 在会话运行中被替换为缺子命令版本时，内存缓存未失效，`hub_plan` / `hub_submit` / 生图 / 生视频仍沿用旧 `verified` 结果 | `src/adapters/flow/{index.ts,image-driver.ts}`、`src/adapters/registry.ts`、`src/server/{index.ts,snapshot.ts}`、`src/capabilities/next-step-router.ts` 在 `refresh: true`、`--version` 变化或二进制/脚本 `mtime` 变化时立即失效缓存，并在 `hub_plan`、`hub_submit`、生图与 `evaluateFlowVideoExecutionGates` 前实时执行 `refreshCommandContractIfLive()` | 纳入 `issue81-neon-audit-regressions.test.ts`；会话中热替换漂移脚本后全部计划、提交与目录路由即时拦截 |
| **01 / 04 / 05** 全入口 `resolveScope`、`PROJECT_NOT_FOUND` 零泄露与换号/卸载草稿隔离 | 多处写入口在 `resolveScope` 前可触发 `AI_HUB_TRUSTED_WORKSPACE` 自动建项目；无效 `projectId` 错误快照仍带出全局工具箱草稿或 Flow 账号摘要；Flow 切换账号或执行 `remove` 时残留草稿 | `src/server/snapshot.ts` 全入口前置 `resolveScope`，错误分支统一走 `buildScopeErrorSnapshot`（`activeProject: null`、`globalDrafts: []`、`flowManagedSetup.getRedactedEmptySummary()`），`handleArtifacts` 同步收口；`src/adapters/flow/managed-setup.ts`、`src/panel/{main.ts,views/flow-setup.ts}` 按 `draftsByAccount` 归档并在 `remove` 时清空 `PRE_AUTH_DRAFT_KEY` 与面板草稿 | 纳入 `issue81-neon-audit-regressions.test.ts`、`r13` 与 `v17` 套件；Neon 第六轮复测 `hub_artifacts` / `hub_app_artifacts` 传 `proj_deadbeefcafe` 零泄露 |
| **全局安全边界** 双入口输入/导出信任根分离、撤销即时失效与「关联不扩权」 | Agent 可借共享 `hub_artifacts` 修改 `default_save_dir` 或创建 `task_workspace_bindings` 间接扩权读取任意本地目录；仅关联未批准的项目工作区、`planId`-only 任务绑定或已撤销策略（`revoked_at`）残留目录仍可被部分 Colab/Flow/R31/AI Studio 本地读写与 `hub_handoff` 9 个 `attachmentPaths` 入口消费 | 新增面板专属 `hub_app_artifacts`（`visibility: ["app"]`，注册 MCP 工具共 52 个，面板 `src/panel/main.ts` 9 处调用全部切至 `hub_app_artifacts`），将 `set_default_dir`、`bind_task_workspace`、`revoke_task_binding` 与越界 `save_as`/`copy_to_workspace` 严格限制为 `panel`；`src/workspace/task-binding.ts` 新增零写库预览 `buildPreviewTaskWorkspaceBindingView`；`src/server/snapshot.ts` 彻底分离 `collectServerTrustedInputRoots`（排除 `default_save_dir` 与未批准项目工作区，单任务绑定仅匹配显式 `job_id = ?`）与 `collectServerTrustedOutputRoots`，新增 `assertAgentLocalInputFileAuthorized`、`assertAgentLocalAttachmentsAuthorized`、`resolveAgentLocalExportDirAuthorized` 覆盖 `audio_*`、`speech_import_audio`、`reasoning_export`、`reasoning_member_save_artifact`、`experiment_import_result`、Flow 多素材、R31 及 `hub_handoff` 全部 9 个 `attachmentPaths` 动作（拦截外部目录、NTFS 目录联接/软链与敏感文件）；`file-roundtrip.ts`、`file-browser.ts`、`image-editor.ts` 统一核验 `policyVersion > 0 && !revokedAt` 与严格 `job_id` 匹配 | 新增/更新 `issue81-neon-audit-regressions.test.ts`（含 7A–7H 全链路对抗用例）及 `aistudio-handoff-mcp`、`v05`、`v11`、`v19`、`v21`、`v22`、`v23`、`r17`、`r25`、`r31` 集成套件；Neon 第六轮针对 `ai-hub-server.mjs` 对抗实测 9 个 `attachmentPaths` 入口、无 `projectId` 全局工具箱、NTFS 目录联接、`hub_policy(revoke)` 即时失效、单任务 `jobId` 隔离与面板本人正常选文件均全部 **PASS** |

### 终验交付验证汇总（全部核验通过）

- **独立第三方终审**：`Gemini Neon (XHigh)` 第六轮独立审计与打包产物隔离实测裁决 **PASS**。
- **类型检查与构建**：`npm run typecheck`（0 错误）、`npm run build` 通过；`build/plugin/bin/panel.html` 静态与 `375×812` Playwright 无头 Chromium 核验 `node:*` 导入 **0 命中**、外部网络请求 **0**、控制台/页面异常 **0**、横向溢出 **`0 px`**。
- **插件严格校验与安装包核验**：
  - `npm run validate:plugin` PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，清单 7 文件逐项 SHA-256 一致）。
  - `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip` PASS（`valid: true`，`sensitiveHits: 0`，`fileCount: 7`，`zipSizeBytes: 1571289`）：
    - `zipSha256`: `c27390e020795f7ff0f22a4e1e6a0a7ba6e16b36af3657ef59ddb97bde93cdb9`
    - `bin/ai-hub-server.mjs`: `b453ef72a84ee7594a4f02a5fef7da35612dd01ae9eb9dd1f796e3d02bf52184`（`6605129` B）
    - `bin/panel.html`: `485522fdf8426bdaf4c7190cbf6beec2a6b8a008fea6c36f42cfb8b80690a920`（`1103883` B）
- **全量自动化测试**：`npm test` PASS（`tests: 597` · `suites: 251` · `pass: 597` · `fail: 0` · `cancelled: 0` · `skipped: 0` · `todo: 0`）。
- **前序三轮独立复现探针**：`tmp/issue81-review/`（5/5）、`tmp/issue81-round2/`（7/7）、`tmp/issue81-round3/`（12/12）共 **24/24 EXIT=0 PASS**。
- **本机只读核对**：`node --import tsx scripts/verify-colab-readonly.ts` PASS（`status: connected_readonly_parity_pass`，`cliVersion: 0.8.1`，`mutatingCommandsExecuted: 0`，`sensitiveLeaksCount: 0`）。
- **隔离临时目录生命周期演练**：`$env:TEMP` 下执行 `install` → `prepare-upgrade` → `install`（新包双文件 SHA-256 切换确认）→ `rollback` → `preflight-uninstall` → `uninstall` 全部 PASS 并清理临时目录，零触碰 `%USERPROFILE%\.gemini\config*`。
- **双换行设置确定性重建校验**：提交后于 `$env:TEMP` 两个独立克隆（`core.autocrlf=true` 与 `core.autocrlf=false`，复制 `node_modules`）重建 `node scripts/build.mjs`，核对三份 ZIP SHA-256 完全一致（`c27390e020795f7ff0f22a4e1e6a0a7ba6e16b36af3657ef59ddb97bde93cdb9`）。
- **诚实边界保留**：真实线上云端登录、上传、开机、生成、扣量、释放，真实桌面完整交互走查，主观试听与 5 人试用仍为 `NOT_RUN`；AI Studio R04/R20 生产门禁保持 `BLOCKED`。
