# T02（GitHub Issue #3）验收报告：用本机 Colab CLI 查看算力和实例

- **关联规格**：[Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)（用户故事 4–7、19、23）
- **子任务工单**：[Issue #3](https://github.com/Huanzhi0526/AntigravityAIHub/issues/3) · `[T02] 用本机 Colab CLI 查看算力和实例`
- **开发分支**：`feat/issue-3-t02`
- **核验日期**：2026-12-28
- **安全边界声明**：本票仅开放严格只读查询，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未登录或切换账号，未外发本地素材，未创建、执行或停止任何云端实例，未触发任何计费或开发者付费 API。公开记录已严格脱敏（不含个人本机路径、原始邮箱、凭据或真实账户余额数值）。

---

## 一、实现概览与架构说明

### 1.1 核心模块（集中于 `src/adapters/colab/`）

1. **严格只读命令白名单（`src/adapters/colab/whitelist.ts`）**：
   - 采用闭集白名单（`assertReadOnlyColabArgs`）+ 显式变更动词拦截（`login`、`logout`、`run`、`new`、`start`、`exec`、`repl`、`ssh`、`upload`、`download`、`edit`、`rm`、`ls`、`install`、`auth`、`drivemount`、`stop`、`restart-kernel`、`pay`、`update`、`url`、`log` 等），并在适配器与子进程执行器中做双层校验，确保只读阶段创建/执行/停机调用次数恒为 `0`。
   - 拒绝空参数、Shell 元字符与未授权附加参数。
2. **本机 CLI 自动探测（`src/adapters/colab/locator.ts`）**：
   - 动态检索 `PATH` 与标准用户本地工具目录（如 `~/.local/bin/colab.exe`、Windows `uv/tools/google-colab-cli` 目录），不硬编码任何用户名或个人绝对路径；对外仅输出脱敏后的位置说明（如 `PATH 中的 colab.exe`）。
   - 版本探测优先调用本机 `colab version`（Colab CLI 0.8.1 支持 `version` 子命令而不支持 `--version`），并在缺失时回退至 `-h`。
3. **带严格超时与子进程树清理的执行器（`src/adapters/colab/runner.ts`）**：
   - 抽象 `ColabCliRunner` 接口以支持单元测试和故障注入；默认 `ProcessColabCliRunner` 使用 `stdio: ["ignore", "pipe", "pipe"]` 立即关闭标准输入，避免未授权时阻塞在 OAuth 授权码交互提示或自动拉起登录流程。
   - 子进程超时后执行 `SIGTERM`、Windows `taskkill /T /F` 进程树清理与 `SIGKILL` 兜底，防止挂起或僵尸进程遗留。
4. **结构化解析与强脱敏（`src/adapters/colab/parser.ts`）**：
   - 解析 `version`、`usage`、`sessions`、`status`、`whoami`（兼容 benign `[colab]` 提示行及未来 JSON 格式）。
   - `whoami` 原始邮箱在解析器内立即转换为掩码+短哈希别名（如 `sa***@e***（#xxxx · oauth2）`），原始邮箱绝不进入快照、日志或缓存文件。
   - 对上游输出格式变化采用“安全拒猜”策略：缺失或格式异常字段一律标记为 `未知`（`value: null`）并输出格式异常告警，绝不伪造 `0` 或拿旧数值充当新实测值。
5. **三态实例归属与扩展点（`src/adapters/colab/ownership.ts`）**：
   - 预留 `KnownOwnedRuntimeLookup` 接口（T02 默认 `EmptyOwnedRuntimeLookup`，后续 T09 / Issue #10 接入 Hub 自建运行时表），结合跨项目边界与本机元数据明确区分三态：
     - `hub_owned`（`本任务自建`）
     - `external_owned`（`其他来源`）
     - `ownership_unknown`（`归属未知（禁停）`）
   - T02 只读阶段所有实例的 `stopAllowed` 恒为 `false`。
6. **独立只读缓存与陈旧数据降级（`src/adapters/colab/cache.ts`）**：
   - 按 `projectId` 作用域保存在适配器内存及 `--data-dir/colab-readonly-cache.json`（**不新增 SQLite schema migration v2**，避免与并行分支冲突），落盘前执行敏感信息扫描。
   - 刷新超时或临时失败时，若存在同作用域已核实快照，保留上次核实读数、活动实例列表与**原始 `sampledAt` 时间戳**，将 `freshness` 标为 `stale`（`陈旧数据`）并展示本次刷新失败原因。
7. **余额与能力边界声明及同源展示（`src/shared/types.ts`、`src/server/snapshot.ts`、`src/panel/state.ts`、`src/panel/styles.css`）**：
   - 账户总 CU 明确标注“账户混合总余额（含订阅与各类可用额度，非纯赠额）”。
   - Windows 只读查询成功后能力级别固定为 `readonly`（`仅只读`），明确声明“Windows 只读查询成功不代表算力创建/执行/释放能力已验证（待 T09 / Issue #10 独立核验）”。
   - 右侧栏 Colab 卡片与 `hub_open` / `hub_status` 中文文字摘要同源呈现依赖状态、脱敏账号、总 CU（非纯赠额说明）、总 CU/h、实例列表及归属标签、精确采样时间与陈旧标记。

### 1.2 开源复用与依赖许可说明

- 本票未新增任何 npm 第三方依赖，继续复用项目既定锁定的官方 MCP SDK（`@modelcontextprotocol/server@2.6.0`、`@modelcontextprotocol/client@2.6.0`、`@modelcontextprotocol/ext-apps@2.2.0`、`zod@4.6.7`）与 Node.js 24 内置模块（`node:child_process`、`node:crypto`、`node:fs`、`node:path`、`node:os`、`node:sqlite`）。
- 外部本机 CLI 复用用户已安装的官方 `google-colab-cli`（本机实测版本 `0.8.1`，许可证 `Apache-2.0`），仅通过只读子进程调用，不随插件包二次分发。

---

## 二、完整复现命令

在仓库（或本 worktree）根目录依次执行：

```powershell
# 1. TypeScript 静态类型检查
npm run typecheck

# 2. 打包插件目录与版本化 ZIP
npm run build

# 3. 宿主官方严格校验（目录 + ZIP）
npm run validate:plugin

# 4. 全量自动化测试（单元测试 + 独立 stdio MCP 集成测试 + 无头 Chromium UI 桥接测试 + 插件包安全校验）
npm test

# 5. 本机 Colab CLI 只读对照核验（可选，只读、零修改、输出已全脱敏）
node --import tsx scripts/verify-colab-readonly.ts
```

---

## 三、分级验收证据

### 3.1 模拟 / 自动化测试验证（`PASS` — 22/22 通过，0 跳过）

| 测试套件 | 覆盖重点 | 结果 |
|---|---|---|
| `tests/unit/colab-adapter.test.ts`（10 项） | ① 白名单放行只读命令并拦截全部 22 个变更/交互动词及 Shell 注入；② 无硬编码路径自动探测；③ 正常余额+速率+三态实例归属（`hub_owned`/`external_owned`/`ownership_unknown`）+跨项目隔离+脱敏别名与文字摘要同源；④ 零实例跳过冗余 `status`；⑤ CLI 未安装给出安装指引且全指标为 `未知`；⑥ OAuth2 EOF / ADC 缺失 / 401 返回 `AUTH_REQUIRED` 且零 `login` 调用；⑦ `usage` 与 `sessions` 上游格式变化拒猜并标记 `未知`；⑧ 刷新超时保留原读数与原 `sampledAt` 并标记 `stale`，且跨重启从 `--data-dir` 独立 JSON 缓存恢复；⑨ `ProcessColabCliRunner` 真实子进程超时清理与白名单阻断；⑩ Colab 异常崩溃时 Flow 与 AI Studio 卡片完全不受影响 | **PASS (10/10)** |
| `tests/ui/colab-card-ui.test.ts`（1 项） | 本机无头 Chromium + 严格默认 CSP + SEP-1865 `postMessage` 桥接加载真实打包 `panel.html`：验证已连接 Colab 卡片（`仅只读`、总 CU 非纯赠额说明、CU/h、三态实例归属徽章、原邮箱零露出）、点击刷新超时后切换 `陈旧数据` 并保留旧读数与原 `sampledAt`、切换 `AUTH_REQUIRED` 告警且其余两卡正常、以及 `320px`/`375px`/`860px` 零水平溢出与零控制台/CSP 报错 | **PASS (1/1)** |
| `tests/ui/panel-bridge.test.ts`（1 项） | 原生右侧栏完整生命周期（隔离无 CLI 环境下 Colab 优雅展示未连接/未安装、`未知` 指标、键盘导航、关页重开恢复与响应式零溢出） | **PASS (1/1)** |
| `tests/integration/mcp-stdio.test.ts`（2 项） | 独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP 集成测试（隔离环境、空参数隔离、项目切换、重启恢复、无界面文字摘要） | **PASS (2/2)** |
| `tests/unit/snapshot-consistency.test.ts`、`storage-and-isolation.test.ts`、`tests/plugin/validate-package.test.ts`（8 项） | SQLite 迁移幂等（保持 schema v1）、项目事件隔离、路径校验与脱敏、插件包白名单与零敏感信息泄露 | **PASS (8/8)** |

### 3.2 本机只读 / 严格校验实测（`PASS`）

1. **插件包官方严格校验**：
   - `agy plugin validate build/plugin --strict --json`：`PASS`（`errors=0, warnings=0, notes=0`，`mcpServers=1, skills=1`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：`PASS`（`errors=0, warnings=0, notes=0`，7 个白名单文件，无源码/测试/敏感信息）。
2. **本机 Colab CLI 只读对照核验（`node --import tsx scripts/verify-colab-readonly.ts`）**：
   - 本机环境探测到 `google-colab-cli` 版本 `0.8.1`（位置：`PATH 中的 colab.exe`）。
   - 执行的只读子命令严格限定为 `["version", "usage", "sessions", "whoami"]`，变更/创建/执行/停机命令调用次数为 `0`。
   - **逐字段一致性核验结果**：已与本机同账号 CLI 原始只读输出在运行内存中逐字段比对一致（涵盖 `dependency.installed`、`dependency.version=0.8.1`、`capabilityLevel=readonly`、`metrics.total_cu`、`metrics.burn_rate`、`metrics.active_runtimes`、`runtimes.length=0`、`sampledAt`），原始查询耗时 `9385 ms`，Hub 适配器查询耗时 `7356 ms`；经 `detectSensitivePatterns` 及原始邮箱反查，快照与文字摘要敏感泄露数为 `0`。具体账户标识与真实 CU 余额数值已按规范脱敏，不写入公开记录。

### 3.3 待授权实测（`NOT_RUN`）

- **Windows 本机 Colab 算力创建、上传、执行、下载与实例释放（`NOT_RUN`）**：超出 T02 只读范围且未获消耗授权；Windows 只读查询通过绝不代表执行能力已验证，待 T09（Issue #10）在独立测试预算与明确授权下核验。
- **真实云端多活动实例实时对照（`NOT_RUN`）**：本机实测时刻账户当前活动实例数为 `0`，多实例（含本任务自建、其他来源、归属未知三态）解析与展示已通过脱敏固定样本与 UI 桥接自动化测试验证，真实云端多实例对照待 T09 授权后补测。
- **Antigravity 桌面 App 主环境安装与人工点击渲染（`NOT_RUN`）**：遵守不修改用户主配置目录的红线，待用户授权后在隔离桌面测试流程中核验。

---

## 四、Issue #3 Acceptance Criteria 逐条对照

| Acceptance Criterion | 验证方式与状态 | 证据说明 |
|---|---|---|
| 使用用户已有的 CLI 和授权，显示依赖状态、账号核实情况、总 CU、总 CU/h、实例列表和采样时间。总余额不标成纯赠额。 | **自动化 PASS + 本机只读实测 PASS** | 适配器输出 `dependency`、脱敏 `accountAlias`、`total_cu`（显式标注“非纯赠额”及 `balanceDisclosure`）、`burn_rate`、`runtimes`、`sampledAt`；卡片与文字摘要同源一致 |
| 区分本任务自建、其他来源和归属未知。只读阶段没有创建、执行或停机副作用。 | **自动化 PASS + 本机只读实测 PASS** | `KnownOwnedRuntimeLookup` + `classifyColabRuntime` 实现三态区分，`stopAllowed=false`；双层白名单拦截 22 个变更动词，所有实测与测试中变更调用数为 `0` |
| 用脱敏样本验证正常、未授权、格式变化、超时和陈旧数据。单个平台失败时其他卡片仍可用。 | **自动化 PASS** | `tests/unit/colab-adapter.test.ts` 与 `tests/ui/colab-card-ui.test.ts` 全覆盖上述场景并断言 Flow / AI Studio 卡片无损 |
| 对照同账号原始查询核验读数。Windows 只读成功不代表执行能力已验证。 | **本机只读实测 PASS** | `scripts/verify-colab-readonly.ts` 内存逐字段比对一致；`capabilityLevel` 固定为 `readonly` 并附 `capabilityDisclaimer` 提示待 T09 / #10 验证 |
| 提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算。 | **完成** | 本文档按三层分级记录，含完整复现命令，零敏感信息泄露，零真实消耗 |

---

## 五、未决风险与后续衔接

1. **Colab CLI 在无缓存时冷刷新耗时约 7–10 秒**（由多次 Python CLI 进程启动与网络往返决定）：当前已通过 15 秒短 TTL 内存缓存、并行执行 `version+usage` 及 `sessions+whoami`、零活动实例跳过 `status` 将常规轮询延迟控制在 0 ms（缓存命中），手动刷新约 7.4 s；若本机网络极慢触发 15 秒超时，将自动清理子进程并降级为带原采样时间的 `stale` 视图。
2. **上游 `google-colab-cli` 非稳定输出格式变更风险**：`colab sessions`/`usage` 目前为纯文本输出，若上游版本修改文案，解析器会触发格式异常告警并安全降级为 `未知`（不伪造 0），同时已预留 JSON 解析兼容分支。
3. **T09（Issue #10）衔接点**：后续实现受控 Colab 短任务时，只需向 `ColabReadOnlyAdapter`（或其演进适配器）注入持久化账本驱动的 `KnownOwnedRuntimeLookup`，即可自动把本任务自建运行时从 `ownership_unknown`/`external_owned` 精确提升为 `hub_owned`。
