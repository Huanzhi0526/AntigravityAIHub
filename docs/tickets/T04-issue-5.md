# T04（GitHub Issue #5）验收记录：识别 AI Studio 计费风险并准备本地草稿

- **对应工单**：[Issue #5 · [T04] 识别 AI Studio 计费风险并准备本地草稿](https://github.com/Huanzhi0526/AntigravityAIHub/issues/5)（父规格：Issue #1，用户故事 4–7、28、29、31）
- **开发分支**：`feat/issue-5-t04`
- **构建产物基线**：`build/plugin/`（`panel.html` 265.0 KiB、`ai-hub-server.mjs` 1010.6 KiB）与 `dist/ai-hub-0.1.0.zip`（285.4 KiB，7 个白名单文件）
- **真实消耗与外部调用边界**：本票未执行任何 Google / AI Studio 账号登录，未上传任何本地素材，未触发任何网页运行或生成，未切换开发者付费 API（外部上传次数 = `0`、网页运行次数 = `0`、开发者付费 API 回退次数 = `0`）。

## 1. 架构与开源复用说明

- **核心模块集中在 `src/adapters/aistudio/`**：
  - `sanitizer.ts`：普通 Playground 纯净入口 URL 强制校验与净化（固定输出 `https://aistudio.google.com/prompts/new_chat`，剥离任何查询参数/锚点/内嵌凭据并拒绝非官方域名）、观测 URL 模式分类、递归深度脱敏与敏感泄露自检。
  - `attachments.ts`：拟外发本地附件预检引擎，基于真实文件系统路径（`fs.realpathSync`）计算真实字节大小、MIME/扩展名与 SHA-256 摘要，硬性拦截 URL、`..` 目录穿越、非普通文件以及 `.env` / `*.pem` / `*.key` / `cookies*` / 凭据配置 / `.ssh` / `.gemini/config` 等敏感目标（含符号链接目标复查），且不暴露本机个人用户目录路径。
  - `risk-evaluator.ts`：Fail-Closed（故障关闭）计费三态判定器（`free_tier_verified` / `paid_key_detected` / `billing_unknown`）与四类风险硬阻塞识别（付费 Key 或绑定付费项目、页面结构变化或非普通 Playground 模式、账号切换/不一致、登录挑战/会话过期）以及网页可见限额（`platform_verified` / `unknown`）与本机今日按模型计数（`local_counter`）的严格分离。
  - `store.ts`：基于 Node 24 内置 `node:sqlite`（`DatabaseSync`）自举独立原子库 `<dataDir>/aistudio-state.sqlite`（`CREATE TABLE IF NOT EXISTS` + WAL + `BEGIN IMMEDIATE` 事务），**不改动 `src/storage/migrations.ts` 的迁移版本号**，避免与并行工单冲突；所有观测状态、本机计数、本地草稿与预检附件均按 `project_id` 严格隔离。
  - `index.ts`：`AiStudioAdapter` 实现 `PlatformAdapter` 接口并提供完整只读核验、草稿 CRUD、关闭/找回与脱敏诊断导出。
- **共享任务接口与右侧栏交互**：
  - 在 `src/server/mcp-server.ts` 与 `src/server/snapshot.ts` 中新增公开共享工具 `hub_handoff`（`visibility: ["model", "app"]`）及面板专用工具 `hub_app_aistudio_draft`（`visibility: ["app"]`），全部采用 Zod v4 `.strict()` 校验；文字摘要与结构化返回同源一致。
  - 在 `src/panel/` 升级 AI Studio 卡片：清晰展示账号别名、模型、计费核验状态标签、网页可见限额 vs 本机今日计数、风险硬阻塞告警、纯净「打开普通 Playground」入口以及项目内本地草稿工作台（新建/保存/预检附件清单/关闭草稿视图/找回草稿）。
- **开源依赖复用**：沿用已锁定依赖（`@modelcontextprotocol/server@2.6.0`、`@modelcontextprotocol/ext-apps@2.2.0`、`zod@4.6.7`、Node 24 内置 `node:sqlite` 与 `node:crypto`），未引入新增第三方运行时依赖，许可清单与 `THIRD_PARTY_NOTICES.md` 完全一致。

## 2. 复现命令

```powershell
# 1. TypeScript 严格类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 本机 agy 严格校验（目录与 ZIP 均需 0 error、0 warning）
npm run validate:plugin

# 4. 运行全量自动化测试（单元测试 + stdio MCP 集成测试 + 无头 Chromium SEP-1865 桥接测试 + 插件包校验）
npm test
```

## 3. 逐条验收条件（Acceptance Criteria）分级证据

### 3.1 本机只读 / 严格校验实测（PASS）

| 校验目标 | 执行命令 | 实测结果 |
|---|---|---|
| 独立插件目录 | `agy plugin validate build/plugin --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`，`mcpServers=1, skills=1` |
| 版本化插件包 | `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`，7 个白名单文件零敏感泄露 |

### 3.2 模拟 / 自动化测试验证（PASS — 19/19 通过，0 跳过）

| Issue #5 AC | 验证层级 | 自动化测试定位与核心断言 | 状态 |
|---|---|---|---|
| **AC 1**：展示账号别名、模型、计费核验结果和来源；区分网页可见限额与本地次数，不能识别时明确标记 | 单元 + stdio 集成 + 无头 Chromium UI | `tests/unit/aistudio-risk-and-drafts.test.ts`、`tests/integration/aistudio-handoff-mcp.test.ts`、`tests/ui/aistudio-panel.test.ts`：验证账号别名（含邮箱自动脱敏哈希）、所选模型、来源与采样时间；网页不可见限额诚实标为 `未知`（`source: "unknown"`，绝不猜成 `0`），网页可见限额标为 `platform_verified`，并与按模型独立的 `local_counter` 分栏展示；无界面客户端文字摘要与结构化快照完全一致 | **PASS（自动化验证）** |
| **AC 2**：在项目内保存、关闭和找回草稿，查看将来拟发送的附件清单；此票不上传或运行 | 单元 + stdio 集成 + 无头 Chromium UI | 验证在已确认项目内保存草稿与拟外发本地附件（真实 `sizeBytes`、`mimeType`、`sha256`、`uploadState: "local_only_not_uploaded"`）；硬拦截 URL、`..` 穿越与 `.env`/`*.pem`/`*.key`/`cookies.sqlite`/凭据文件；关闭草稿视图后销毁重建 iframe 并重启独立 MCP Server 子进程（同一 `--data-dir`），完整找回草稿与附件清单；项目 A 与项目 B 严格隔离互不可见（跨项目返回 `DRAFT_NOT_FOUND`）；全程 `externalUploadCount=0`、`webRunCount=0`、`paidApiFallbackCount=0` | **PASS（自动化验证）** |
| **AC 3**：付费 Key、页面变化、账号切换和登录挑战均给出阻塞原因，支持打开普通 Playground，URL 不含提示词或凭据 | 单元 + stdio 集成 + 无头 Chromium UI | 验证四类风险硬阻塞（付费 API Key/付费项目、API Key 页/AI Studio Agents 页/DOM 变化、账号切换/不匹配、登录挑战/会话过期）与未知计费阻塞均输出阻塞原因、可能产生账单标记与下一步建议且回退付费 API 为 `0`；`get_playground_entry` 净化剥离查询/凭据/提示词参数，UI 点击「打开普通 Playground」触发 `ui/open-link` 精确发送 `https://aistudio.google.com/prompts/new_chat` | **PASS（自动化验证）** |
| **AC 4**：验证普通、付费和未知状态；诊断与工具返回不含密钥、Cookie 或会话资料 | 单元 + stdio 集成 + 插件包校验 | 验证 `free_tier_verified`、`paid_key_detected`、`billing_unknown` 三态全覆盖；向观测快照、草稿标题/正文、URL 参数注入模拟 `AIza...` Key、`ya29...` OAuth、`SID=`/`__Secure-1PSID=` Cookie、`Bearer ...` Token、邮箱与个人用户目录路径后，工具返回、`hub_status`、`export_diagnostics` 及落盘 SQLite 文件（`ai-hub.sqlite` / `aistudio-state.sqlite`）敏感模式检出数均为 `0` | **PASS（自动化验证）** |
| **UI 无障碍与窄屏兼容（Spec 延续）** | 无头 Chromium UI | `tests/ui/aistudio-panel.test.ts` 与 `tests/ui/panel-bridge.test.ts`：在严格默认 CSP `default-src 'none'` 下验证纯键盘创建/保存/关闭/找回草稿、风险告警与草稿区同时展开时 `320px`/`375px`/`860px` 零水平溢出（`scrollWidth <= innerWidth`），控制台与页面报错数为 `0` | **PASS（自动化验证）** |

### 3.3 待授权实测（NOT_RUN）

| 实测项 | 当前状态 | 说明与前提 |
|---|---|---|
| 真实 Antigravity 桌面主环境安装与 `aux_pane` 人工点击渲染 | **NOT_RUN** | 严守未经单独授权不修改 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json` 的红线，待用户授权后在隔离测试工作区核验 |
| 真实 Google AI Studio 网页账号登录与在线页面 DOM 只读探查 | **NOT_RUN** | 严禁擅自登录个人 Google 账号或连接外部网页；真实普通 Playground 账号/计费标识对齐需用户授权并自行登录后核验 |
| AI Studio 网页填表、附件上传、自动提交与回读 | **NOT_RUN** | 超出 T04 范围（计划于 T13/T14 在明确授权与独立测试预算下推进），本票严格保持零上传、零运行、零付费 API 回退 |

## 4. 未决风险与后续衔接

1. **宿主浏览器真实 DOM 观测对齐（待授权）**：本票已实现完整的计费风险核验器与 `hub_handoff(action="sync_observation")` 同步接口，但不同地区/实验灰度的 AI Studio 网页 DOM 文本可能随 Google 更新而变化；后续真实只读探查时若页面结构变动，核验器会按 Fail-Closed 规则自动降级为 `dom_changed` / `billing_unknown` 并阻止自动提交。
2. **本机计数器联动**：本票已完成按 `(project_id, date_key, model)` 独立持久化的本机计数存储与展示，当前因 T04 零提交恒为 `0`（单元测试已验证非零计数与网页限额的独立隔离）；真实计数自增将在 T13 人工结果导入与 T14 受控自动提交中接入。
