# V21 (#41) 验收报告：在 AI Studio 完成单人与多人语音合成

- **工单编号**：GitHub Issue #41（`[V21] 在 AI Studio 完成单人与多人语音合成`）
- **分支 / 基线**：`feat/v02-41`（基于 `6fe2121`）
- **数据库 Schema**：保持 v5 不变（未修改 `src/storage/migrations.ts`；新增幂等表 `aistudio_speech_runs` 由 `ensureAiStudioSpeechSchema` 维护）
- **敏感信息声明**：本报告、源码、测试与提交信息不含任何个人用户名、本机绝对路径、账号凭据、Token、Cookie、邮箱或真实余额。

## 1. 交付范围与架构摘要

1. **后端领域模块（新增）**：`src/adapters/aistudio/speech-studio.ts`（经 `src/adapters/aistudio/index.ts` 导出）
   - 幂等创建 `aistudio_speech_runs` 表，记录 `run_id`、`job_id`、`mode`（`single` / `multi_speaker`）、`model_id`、`speakers_json`、`script_text`、`style_prompt`、`billing_state`、`execution_origin`、`audio_path`（仅暴露受限相对路径 `speech-outputs/<projectId>/<fileName>`）、`format`、`duration_ms`、`size_bytes`、`playable_verified`、`sha256`、`status` 与错误原因。
   - 覆盖 `gemini-2.5-flash-preview-tts`、`gemini-2.5-pro-preview-tts`、`gemini-tts` 三个模型规格、角色/音色列表、输入字符/时长上限与计费条件说明。
   - `previewSpeechPlan` 通过基于 `roleName` 的确定性 `roleId` 与规范化排序计算稳定 `planHash`，保证**手动面板与 Agent 预览完全一致的角色/音色分配**，且始终输出 `paidApiFallbackCount: 0`、`thirdPartyVendorCalls: 0` 与 `voiceQualityAudit: { status: "NOT_RUN", note: "实际语音自然度与音质需人工真实试听单独记录" }`。
   - `inspectAudioContainer` 对 WAV（RIFF/WAVE + `fmt ` + PCM/IEEE Float + 非空 `data`）、MP3（ID3v2 负载或 MPEG 帧同步）与 OGG（`OggS`）执行真实容器头校验；提供 `encodeValidWav` 供受控离线测试生成标准 16-bit PCM WAV 样本。
   - 任何失败（计费阻断、字符/角色超限、驱动缺失或异常、音频损坏）均落盘 `failed` 记录并**严格保留脚本、角色音色与风格设置**。
   - `importSpeechAudio` 严格核验 `projectId`、`runId` 与 `jobId` 归属（跨任务/不匹配一律以 `HANDOFF_MISMATCH` 拒绝，不覆盖原记录），且拒绝损坏/非音频字节（`HANDOFF_VALIDATION_FAILED`）。
2. **共享类型与错误码（最小增量，标记 `// V21 (#41)`）**：
   - `src/shared/errors.ts`：新增 `HANDOFF_MISMATCH`。
   - `src/shared/types.ts`：新增 V21 语音合成视图类型与 `HubSnapshot.aistudioSpeechRuns`。
3. **MCP 接口（最小增量，标记 `// V21 (#41)`）**：
   - `src/server/snapshot.ts`：`HubService` 挂载 `speechStudio`、`setAiStudioSpeechControlledDriver` 与 `HubSnapshot.aistudioSpeechRuns`；`hub_handoff` 扩展 `speech_catalog`、`speech_preview`、`speech_synthesize`、`speech_import_audio`、`speech_list_runs`。
   - `src/server/mcp-server.ts`：扩展 `.strict()` 的 `HUB_HANDOFF_INPUT_SCHEMA` 并注册仅面板可见的 `hub_app_aistudio_speech`（`visibility: ["app"]`）。
4. **侧栏面板 UI（独立模块 + 最小挂载）**：
   - 新增浏览器安全模块 `src/panel/views/aistudio-speech.ts`（零 Node 内置依赖，全部按钮使用 `type="button"` + `data-action="..."` 兼容严格沙盒 iframe，采用稳定 `data-patch-key` 槽位与 375px 自适应无横向溢出布局）。
   - `src/panel/views/aistudio.ts` 仅添加最小 `if (tool.id === "speech")` 分支，完整保留 V04 能力元数据槽位与 V18 兼容草稿/接手导入区块。
   - `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`、`src/panel/styles.css` 增量接入 V21 语音状态、事件与响应式样式。

## 2. 验收分层记录

### (a) Automated / Simulated / Controlled Verification — `PASS`

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| V21 单元测试（目录路由“配音”→`aistudio:speech`、幂等建表、手动/Agent 预览一致性、WAV/MP3/OGG 容器检验与损坏拦截、单人/多人原子保存与 SHA-256、失败保留脚本与设置、跨任务 `HANDOFF_MISMATCH` 拒绝） | `node --import tsx --test tests/unit/v21-aistudio-speech.test.ts` | PASS（7/7） |
| V21 打包服务端 stdio MCP 集成测试（`hub_status` 搜索“配音”、`speech_catalog`、`speech_preview` 顺序无关一致性、失败保留脚本、待导入创建、`HANDOFF_MISMATCH` 拒绝、合法 WAV 导入与 `HubSnapshot.aistudioSpeechRuns`） | `node --import tsx --test tests/integration/v21-aistudio-speech-flow.test.ts` | PASS（1/1） |
| V21 无头 Chromium SEP-1865 面板测试（搜索“配音”进入工作台、`type="button"` 校验、单人/多人预览 `planHash` 与 Agent 完全一致、错误保留脚本与风格、导入真实 WAV 后显示“可播放已核验”、375px 零横向溢出） | `node --import tsx --test tests/ui/v21-aistudio-speech-panel.test.ts` | PASS（1/1） |
| V04 & V18 回归测试（全部 6 个单元/集成/UI 测试文件） | `node --import tsx --test tests/unit/v04-capability-search.test.ts tests/integration/v04-capability-search-stdio.test.ts tests/ui/v04-capability-search-panel.test.ts tests/unit/v18-aistudio-session-handoff.test.ts tests/integration/v18-aistudio-handoff-stdio.test.ts tests/ui/v18-aistudio-handoff-panel.test.ts`（UI 测试在最终构建后再次复核通过） | PASS（13/13） |

### (b) Local Read-Only / Strict Package Validation — `PASS`

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript 严格类型检查 | `npm run typecheck` | PASS（exit 0） |
| 确定性插件目录、ZIP 与 SHA-256 清单构建 | `npm run build` | PASS（`panel.html: 656.1 KiB`，`ai-hub-server.mjs: 3880.4 KiB`，`files=7`，`zipSha256=4978ee28d588e3a4...`） |
| 宿主严格校验与清单核对 | `npm run validate:plugin` | PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`） |

### (c) 待授权与人工实测项 — `NOT_RUN`

- **Antigravity 桌面宿主冷启动与真实交互验收**：`NOT_RUN`
- **5 用户真实试用验收**：`NOT_RUN`
- **真实在线 Google AI Studio `generate-speech` 网页登录与合成调用 / 小额消费实测**：`NOT_RUN`（本票不授予任何真实消费权限，未调用任何付费 API 或第三方 TTS 供应商）
- **实际语音自然度、情感表现与音质人工真实试听审计（`voiceQualityAudit`）**：`NOT_RUN`（已单独记录字段与提示，不得用容器检验替代主观听感评审）

## 3. 合并说明

- 本票未修改 `src/storage/migrations.ts` 与 `HANDOFF.md`。
- 所有共享文件变更均以 `// V21 (#41)` 注释隔离且保持向后兼容，可与 Wave 4B/5 其余工单正交合入。
- 未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`，未执行 `git push` 或任何 GitHub 写操作。
