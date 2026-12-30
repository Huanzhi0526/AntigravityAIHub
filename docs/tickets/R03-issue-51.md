# R03 · Issue #51 验收报告：Flow 真实命令检查

- 分支：`feat/r03-51`（基线 `0.2.0` / `0c1530f`）
- 关联规格：Issue #48（用户故事 7、17、33–41）
- 数据库迁移：未修改 `src/storage/migrations.ts`

## 变更摘要

1. **真实未登录隔离版 `gflow-cli 0.124.0` 帮助契约核对**：
   - 在临时目录使用 `uv` + CPython `3.13.16` 独立安装 `gflow-cli==0.124.0`，设置隔离空目录 `GFLOW_CLI_HOME` 与 `GFLOW_CLI_UPDATE_CHECK=0` 执行 `gflow --version` 与 `gflow --help --json`（schema `1`，共 `105` 条命令，`292,818` 字节，退出码 `0`），全程未登录、未上传、未生成、未触碰用户配置；核对完成后已清理临时目录。
   - 提取目标命令组（`auth`、`credits`、`image`、`video`、`data`、`media`、`scene`、`download`、`request-key`、`reconcile`、`cancel`、`models`、`capabilities`，共 `56` 条命令）脱敏精简样例至 `tests/fixtures/gflow-0.124.0-help-sample.json`（零个人路径/邮箱/密钥）。
2. **新增权威契约与防假命令守卫模块**（`src/adapters/flow/command-contract.ts`）：
   - 固化 `GFLOW_0_124_0_CONTRACT`（命令路径、选项集合、枚举值、`spendsCredits` 标记与边界说明）。
   - 固化 `FORBIDDEN_FAKE_FLOW_COMMANDS`（`image quote`、`video quote`、`media status`、`media download`、`video status`、`video scene`）与 `FORBIDDEN_FAKE_FLOW_FLAGS`（`--pool`、`--item-index`、`--idempotency-key`、图片上的 `--max-credits`、`auth status` 上的 `--json`、`video i2v` 上的 `--start-frame` / `--input-mode`、`video` 上的 `--provider`、非 `image layers` 的 `--prompt`）。
   - 实现 `DefaultFlowCommandContractInspector`（强制隔离临时 `GFLOW_CLI_HOME`、`shell: false`、`windowsHide: true`、超时与输出字节上限、仅放行 `--version` / `--help --json` / 子命令 `--help` 并自动清理临时目录），覆盖三种检查状态：`missing`（缺失）、`drifted`（命令/参数/版本/枚举漂移或文本回退）、`verified`（已识别真实帮助契约）。
   - 实现硬性运行时守卫 `assertFlowArgsMatchRealContract(argv)`：拦截全部 0.2 虚构命令、虚构/错配参数、非 Flow `--provider`（`gemini`）、`-o`/`--output` 误作文件路径及虚构视频模型/分辨率/画幅。
   - 所有状态均强制 `helpVerifiedDoesNotImplyOnlineReady: true` 与 `onlineReadyClaimed: false`（`--help` 通过绝不等价于已登录或可线上执行）。
3. **双端共享契约暴露与渲染**：
   - `src/shared/types.ts`：新增 `FlowCommandContractStatus`、`FlowContractActionStatus`、`FlowContractBlockedEntry`、`FlowContractActionCheck`、`FlowCommandContractSummary` 并在 `PlatformStatusSummary` 挂载可选 `flowCommandContract`。
   - `src/adapters/flow/allowlist.ts`、`src/adapters/flow/types.ts`、`src/adapters/flow/index.ts`：导出契约模块并增加 `inspectCommandContract()` / `getLastCommandContract()`，保留旧 `ALLOWED_FLOW_READONLY_ARGV` 以兼容既有 0.2 单测，同时在 `flowCommandContract` 中显式标注 `auth status --json` 存在参数漂移；`getStatus()` 在所有分支（含 `auth_required`、`rate_limited`、`verification_halted`）保留已探测契约事实，绝不掩盖真实漂移或验证结果。
   - `src/server/snapshot.ts`：保证 Flow 平台摘要始终携带 `flowCommandContract`，并在 `formatSnapshotAsText` 中向 Agent 清晰输出状态、漂移/缺失原因、不可执行项明细与被拦截虚构命令/参数。
   - `src/panel/views/flow.ts`：新增 `flow-command-contract-card` 渲染 `missing` / `drifted` / `verified` 徽章、帮助摘要、不可执行项明细、被拦截虚构清单及「绝不代表已登录或可线上执行」边界提示。

## 真实 `gflow-cli 0.124.0` 关键差异核对结论（供 R13–R19 迁改）

| 0.2 既有虚构/错配 | 真实 `gflow-cli 0.124.0` 契约 |
|---|---|
| `image quote` / `video quote` | 不存在；图片按模型限次计量，视频仅靠提交命令 `--max-credits` 拦截（超限退出 45） |
| `auth status --json` | 不支持 `--json`（仅接受 `--profile`） |
| `image t2i/i2i --max-credits` | 图片命令均不接受 `--max-credits` / `--no-max-credits` |
| `--pool` / `--item-index` / `--idempotency-key` | 全部 56 条目标命令均不存在（顶层仅提供本地计算键 `request-key`） |
| `media status` / `video status` | 不存在；`media` 仅含 `trash` / `restore`，查询状态改用 `data media <MEDIA_ID> --check --json` |
| `media download` | 不存在；改用 `data download <MEDIA_ID> --out <DIR> --json`（**仅支持视频**，不支持图片） |
| `video i2v --start-frame` / `--input-mode` | 不存在；首尾帧为 `--initial-frame` / `--end-frame`，参考图生视频走 `video r2v` |
| `video t2v/i2v/r2v --provider` | 视频命令组无 `--provider`；`--provider` 仅在 `image t2i/i2i/generate`（`flow`/`gemini`） |
| `video` 模型 `veo-3-fast`、`1080p`、`1:1` | 实测 `t2v/i2v/r2v` 仅支持模型 `omni-1.2-flash/omni-1.2/veo-lite/veo-lite-lp`、分辨率 `360p/720p`、画幅 `9:16/16:9` |
| `--output <文件路径>` / `--prompt` | `-o`/`--output` 为输出格式（`id\|json\|table`），路径用 `--out`/`--out-dir`/`--out-file`；仅 `image layers` 接受 `--prompt`，其余生成命令提示词为位置参数 |
| `video extend --provider/--source/--model/--resolution/--count/--prompt` | 均不存在；`SOURCE` 与 `PROMPTS` 为位置参数，段数用 `--segments`/`-n` |
| `video scene` | 不存在；`scene create` / `scene show` 为顶层命令组 |

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- 新增 R03 单元测试：`node --import tsx --test tests/unit/r03-flow-command-contract.test.ts` → **7/7 PASS**
- 新增 R03 MCP stdio 集成测试：`node --import tsx --test tests/integration/r03-flow-command-contract-stdio.test.ts` → **2/2 PASS**（含真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio `missing` 状态 + `drifted`/`verified` 双态对齐与「未登录不因 `--help` 通过而解锁」）
- 新增 R03 无头 Chrome/Edge SEP-1865 面板测试：`node --import tsx --test tests/ui/r03-flow-command-contract-panel.test.ts` → **1/1 PASS**（验证 `missing`/`drifted`/`verified` 三态卡片渲染、边界提示、虚构拦截清单及 375px 零横向溢出）
- 既有 Flow 回归测试：
  - `tests/unit/flow-adapter.test.ts`、`flow-image-generation.test.ts`、`flow-video-generation.test.ts`、`v13-flow-image-workflow.test.ts`、`v14-flow-image-edit.test.ts`、`v15-flow-video-spec-pricing.test.ts`、`v16-flow-video-scenes.test.ts`、`v17-flow-reconcile-recovery.test.ts`、`tests/integration/flow-mcp-stdio.test.ts` → **46/46 PASS**
  - `tests/ui/flow-panel-bridge.test.ts`（同步限定 `details[data-patch-key="flow-details"] > summary` 选择器以消除与新增契约 `<details>` 的严格模式冲突）、`v13-flow-image-panel.test.ts`、`v14-flow-image-edit-panel.test.ts`、`v15-flow-video-panel.test.ts`、`v16-flow-video-scenes-panel.test.ts`、`v17-flow-reconcile-panel.test.ts`、`tests/integration/flow-image-stdio.test.ts`、`tests/integration/flow-video-stdio.test.ts` → **8/8 PASS**

### (b) 本机只读 / 帮助契约 / 严格打包校验（PASS）

- 隔离临时目录 `gflow-cli==0.124.0`（CPython 3.13.16，`GFLOW_CLI_HOME` 隔离）真实 `--version` 与 `--help --json`：exit 0，105 条命令，零登录/零上传/零生成，临时目录已删除
- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 748.4 KiB，`ai-hub-server.mjs` 4237.9 KiB，`dist/ai-hub-0.2.0.zip` sha256 `e8eb5a3576d33fa6...`）
- `npm run validate:plugin` → PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实在线 Google Flow 登录、账号可用性探测、余额核对、生图/生视频与扣费回执（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主右栏加载与交互（未修改 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首用体验测试：`NOT_RUN`

## 变更文件清单

- `src/shared/types.ts`
- `src/adapters/flow/command-contract.ts`（新增）
- `src/adapters/flow/allowlist.ts`
- `src/adapters/flow/types.ts`
- `src/adapters/flow/index.ts`
- `src/server/snapshot.ts`
- `src/panel/views/flow.ts`
- `tests/fixtures/gflow-0.124.0-help-sample.json`（新增）
- `tests/unit/r03-flow-command-contract.test.ts`（新增）
- `tests/integration/r03-flow-command-contract-stdio.test.ts`（新增）
- `tests/ui/r03-flow-command-contract-panel.test.ts`（新增）
- `tests/ui/flow-panel-bridge.test.ts`
- `docs/tickets/R03-issue-51.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
