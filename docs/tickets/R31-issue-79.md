# R31（#79）· 跨平台受控成片流水线验收报告

- **工单编号**：R31（GitHub Issue #79 · Spec #48 用户故事 12、13、20、54）
- **分支**：`feat/r31-79`
- **工作树**：`<worktree>/issue-79`
- **数据库 Schema 版本**：严格保持 `schemaVersion = 5`（未修改 `src/storage/migrations.ts`；新增表通过 `CREATE TABLE IF NOT EXISTS` 幂等初始化）

## 1. 变更摘要

1. **核心引擎模块**：新增 [`src/workflow/cross-platform-video-r31.ts`](../../src/workflow/cross-platform-video-r31.ts) 并在 `src/workflow/index.ts` 导出。
   - **Stage 1（Flow 选图选择性移交）**：仅接受显式指定的单个图片文件，复用 `inspectFlowImageBytes`（真实 PNG/JPEG/WebP 容器校验）与 `FLOW_IMAGE_MODEL_QUOTA_RULES`（R14）；拒绝通配符/全量扫盘、符号链接、越界目录、跨账号与跨项目混用；硬性保证 `grantsNewSpendAuth === false`（移交零扩权）。
   - **Stage 2（AI Studio 撰写旁白）**：复用 R04/R20 `canUnlockR20ProductionGate` / `AiStudioMemberConnector` 与 `PROHIBITED_MEMBER_CHANNELS` 禁用通道列表。生产默认模式诚实阻断（`R04_GATE_BLOCKED`、`paidApiFallbackCount: 0`、`loopbackBridgeFallbackCount: 0`、`liveOnlineExecution: "NOT_RUN"`）；显式受控隔离模式下完成账号、渠道与预算核对并落盘 SHA-256。
   - **Stage 3（AI Studio 语音配音）**：复用 R24 `HUMAN_LISTENING_NOT_RUN_DEFAULT` 与 `inspectAudioContainer`（真实 WAV/MP3/OGG 容器校验），严格分离自动化文件校验（`fileValidityStatus`）与人工试听状态（`humanListeningStatus: "NOT_RUN"`）；支持额度不足暂停并保留阶段 1~2 已落盘成果。
   - **Stage 4（Colab 合成成片、原子取回与授权释放）**：复用 R11 `inspectAndValidateScriptFileR11` 校验已批准脚本及 SHA-256，复用 `inspectFlowVideoBytes` 严格校验 ISO BMFF MP4 容器（`ftyp`/`moov`/`mdat` 盒边界精确匹配），`.part` 临时文件原子写入并回读核对 SHA-256。资源处置严格区分：
     - `external_user_owned`：硬红线保护，绝不发出停机指令（`kept_external_protected`）；
     - `hub_owned` + `keep_for_user`：按授权保留（`kept_for_user`）；
     - `hub_owned` + `release_after_run`：核验二次 `sessions` 查询，确认释放为 `released_verified`，未确认则上浮 `RELEASE_PENDING` 告警（`releasePendingAlert: true`）。
   - **断点恢复与零重复提交**：中途断线（`disconnected_stage4`）或额度不足（`QUOTA_EXHAUSTED`）后按原 `pipelineId` 恢复，跳过已完成阶段，验证 `flowImageSubmissions === 1`、`narrationSubmissions === 1`、`ttsSubmissions === 1`。
   - **双端接续与交付**：支持 `panel -> agent` 与 `agent -> panel` 接续同一流水线；导出脱敏成果谱系清单（`provenanceManifest` + `usageSummary` + `reclaimReceipt`，经过 `detectSensitivePatterns` 零命中校验），支持单次复制到已授权工作区目录（防覆盖、SHA-256 回读核验）。
2. **共享类型定义**：在 [`src/shared/types.ts`](../../src/shared/types.ts) 追加 R31 完整类型与常量标签，并在 `HubSnapshot` 暴露可选字段 `crossPlatformVideoR31`。
3. **服务与 MCP 双入口注册**：
   - 在 [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 挂载 `crossPlatformVideoR31Service`，于全局工具箱视图返回最新流水线、于指定工作区项目视图按项目筛选，并暴露共享入口 `handleCrossPlatformVideoR31(...)` 与文本格式化函数 `formatCrossPlatformVideoR31AsText(...)`。
   - 在 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts) 末尾注册 `hub_app_cross_platform_r31`（仅 panel）与 `hub_cross_platform_r31`（agent / model+app），共享同一严格 Zod schema。
4. **右栏总览视图卡片**：新增 [`src/panel/views/overview-cross-platform-r31.ts`](../../src/panel/views/overview-cross-platform-r31.ts)，做最小挂接至 `overview.ts`、`types.ts`、`state.ts`、`main.ts`。
   - 遵循日常面板洁净度规范：可见正文与 HTML 属性**零字面量 `NOT_RUN`**（全部采用自然中文如「线上实测待完成」「人工试听待完成」「待门禁放行」）。
   - 适配 375px 窄栏，零横向溢出。

## 2. 分层验证证据

### 2.1 受控 / 离线自动化验证（已通过）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript 类型检查 | `npm run typecheck` | PASS（0 error） |
| 全量构建与打包 | `npm run build` | PASS（`panel.html` 1027.2 KiB、`ai-hub-server.mjs` 6089.0 KiB、`dist/ai-hub-0.2.0.zip` 1453.8 KiB） |
| 插件包严格校验 | `npm run validate:plugin` | PASS（`errors=0, warnings=0, notes=0`） |
| 单元测试 | `tests/unit/r31-cross-platform-video.test.ts` | PASS（6/6） |
| 打包后 MCP stdio 双端集成测试 | `tests/integration/r31-cross-platform-video-stdio.test.ts` | PASS（1/1） |
| Playwright 窄栏 UI 测试（375px） | `tests/ui/r31-cross-platform-video-panel.test.ts` | PASS（1/1） |
| 日常页洁净度回归测试 | `tests/unit/v25-upgrade-rollback-settings.test.ts` | PASS（3/3） |

**总计测试通过**：11/11（0 失败，0 跳过）。

覆盖的关键不变量：
- `schemaVersion === 5`（未修改 `migrations.ts`）。
- 生产默认模式受 R04 门禁硬阻塞（`R04_GATE_BLOCKED`），零付费 API 回退、零回环测试桥替代、零上游假提交。
- 拒绝通配符路径、越界目录、跨账号选图、跨项目混用及禁用通道（`developer_api`）。
- 受控隔离全链路 PNG/WAV/MP4 真实容器与 SHA-256 校验通过，导出谱系清单脱敏扫描 0 命中。
- 中途断线恢复（`disconnected_stage4`）跳过阶段 1~3，上游提交计数严格保持 `1/1/1`。
- 额度不足暂停（`QUOTA_EXHAUSTED`）保留阶段 1~2 成果，补充预算后自阶段 3 续跑，上游提交计数严格保持 `1/1/1`。
- `external_user_owned` 实例在 `release_after_run` 下仍零停机；`hub_owned` 释放未确认时上浮 `RELEASE_PENDING`。
- 右栏 `hub_app_cross_platform_r31` 与 Agent `hub_cross_platform_r31` 共享同一 SQLite 流水线状态与双端接续（`panel -> agent` 与 `agent -> panel`）。
- 总览页卡片零字面量 `NOT_RUN`、375px 窄栏零横向溢出。

### 2.2 本机只读与边界核验

- 未接触日常主配置目录（`%USERPROFILE%\.gemini\config*` 与 `config.json`）。
- 未执行 `git push` 或合并到主分支。

### 2.3 真实线上执行与人工主观验收（诚实标注）

- **真实 Flow 在线生图 / 网页账号登录**：`NOT_RUN`
- **真实 AI Studio 会员网页连续对话与配音（受 R04 门禁阻塞）**：`NOT_RUN`（`BLOCKED`）
- **真实 Colab 云端虚拟机创建、合成运行与计费释放**：`NOT_RUN`
- **人工主观试听（语音自然度、角色区分度）**：`NOT_RUN`
- **真实桌面宿主端到端视觉交互与多用户实测**：`NOT_RUN`

## 3. 脱敏安全扫描

- 已使用 `detectSensitivePatterns` 扫描 `docs/tickets/R31-issue-79.md` 及本次新增源码与测试文件：**0 命中**。
