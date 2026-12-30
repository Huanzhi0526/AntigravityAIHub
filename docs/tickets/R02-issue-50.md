# R02（Issue #50）验收报告：Colab 本机识别

- **工单编号**：`#50` / `R02`（父规格 `#48`，用户故事 3、21、23）
- **分支 / 基线**：`feat/r02-50`（基线 `703f4d1`，包含 0.2.0 `48f7cb2`）
- **状态**：本地自动化/受控验证、本机真实只读对照核验与严格包校验全部 `PASS`；真实开停/执行/传输（R08）、Antigravity 真实桌面交互与 5 人试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未触发任何真实云端登录、文件上传、Colab 开机/停机、代码执行、消费或 `git push`。
  - 复用用户已有 `colab.exe` 安装，绝不覆盖或重置其配置与登录态。
  - 只读识别成功**绝不**自动解锁执行或开停（`executionUnlocked: false`、`capabilityLevel: "readonly"`）。

## 变更摘要

1. **统一本机识别核心模块（新增）**
   - `src/adapters/colab/native-recognition.ts`（经 `src/adapters/colab/index.ts` 导出）：
     - `COLAB_TARGET_CLI_VERSION = "0.8.1"`：对齐 PyPI 官方 `google-colab-cli==0.8.1` 基线。
     - `recognizeLocalColabCli(options?)`：服务启动、只读适配器、本机核验脚本与后续 R07/R08 共用的统一只读识别入口；无需设置 `AI_HUB_COLAB_CLI_PATH` 等环境变量即可自动发现可信官方 CLI。
     - **五种诊断状态明确分离**（另预留 `verified_executable` 给 R08，R02 绝不自动产出）：
       - `not_found`（未找到 CLI）
       - `log_not_writable`（日志或状态目录不可写/权限受阻，**绝不归类为未安装**）
       - `not_logged_in`（未登录或授权失效，阻断交互登录）
       - `version_incompatible`（版本或参数契约不兼容，含拒绝 `colab version` 子命令与主次版本不匹配）
       - `readonly_only`（官方 CLI 已识别且仅能只读，尚未完成执行开停验证）
     - **脱敏指纹与权限范围绑定**：`computeColabCliFingerprint()` 产出 12 位 `pathFingerprint` 与可选 `binarySha256Prefix`、`fileSizeBytes` 和脱敏 `locationLabel`（绝不输出真实本机路径）；`buildColabPermissionScopeInfo()` 绑定 `authProvider`、脱敏账号别名、`expiresIn`、`hasColaboratoryScope`、`hasEmailScope`。
     - **Windows 实测证据策略**：`buildColabPlatformEvidence()` 如实标注上游 0.8.1 仅声明支持 Linux/macOS，不因 Windows 平台名称一刀切拒绝，同时绝不因只读成功自动解锁执行/开停。
     - **用量三态区分**：`no_record`（无记录）/ `zero`（真实为零）/ `query_failed`（查询失败），另用 `present` 表示已核实非零数值。
2. **共享定位器、解析器与适配器接线**
   - `src/adapters/colab/locator.ts`：新增 `resolveColabLocatorOptions()` 统一构造定位选项；默认文件检测追加 `statSync(...).isFile()` 避免将同名目录误判为可执行文件。
   - `src/adapters/colab/parser.ts`：新增 `detectColabLogNotWritable()`（区分 `EACCES`/`EPERM`/`EROFS`、Python `PermissionError`/`Errno 13`/`WinError 5`/`Read-only file system` 与纯 HTTP 401/403 鉴权错误）与 `detectColabVersionCommandIncompatibility()`。
   - `src/adapters/colab/types.ts`：`ColabReadOnlyAdapterOptions` 增量支持 `expectedVersion`、`platform`、`readFileBytes`。
   - `src/adapters/colab/adapter.ts`：`ColabReadOnlyAdapter` 改为默认使用 `ProcessColabExecRunner({ locateOptions: resolveColabLocatorOptions(), readOnlyStrict: true })`；先行探测官方 `colab version`（**绝不使用 0.8.1 拒绝的顶层 `--version`**，兼容兜底用 `--help`）；向后兼容保留 0.2 的 `dependency` 展示文本与 `colabUsageState`，并新增 `colabRecognition` 与逐指标 `triState`。
3. **服务、文本快照与右栏 UI**
   - `src/shared/types.ts`：新增浏览器安全类型 `ColabRecognitionStatus`、`ColabMetricTriState`、`ColabVersionCompatibility`、`ColabCliFingerprint`、`ColabPermissionScopeInfo`、`ColabPlatformEvidenceInfo`、`ColabNativeRecognitionSummary` 及对应标签常量；在 `PlatformMetric` 与 `PlatformStatusSummary` 增量添加可选 `triState` 与 `colabRecognition`。
   - `src/server/index.ts`：服务启动时通过 `resolveColabLocatorOptions()` + `locateColabCli()` 完成统一自动定位，并由 `colabReadOnlyRunner` 与 `colabExecRunner` 共享同一 `sharedColabLocateOptions`；保持 `forceColabCliDriver` 与 Windows 执行核验门禁不变，只读自动识别**不解锁执行**。
   - `src/server/snapshot.ts`：`formatSnapshotAsText()` 输出 `colabRecognition` 的五态诊断、用量三态、版本探测命令、脱敏指纹、权限范围与“执行已解锁：否”，保障 Agent 与右栏语义一致。
   - `src/panel/views/colab.ts`：新增 `colab-recognition-status-chip` 与 `colab-recognition-panel` 诊断区（权限/登录/版本异常自动展开），显示五态标签、版本与脱敏指纹、权限范围、用量三态（`无记录` / `真实为零` / `查询失败` / `已核实`）、保留原配置状态与“执行已解锁：否（仅只读不解锁开停）”；保留既有 `未获取` / `读取失败` / `未知` 兼容文案。
4. **核验脚本与测试套件**
   - `scripts/verify-colab-readonly.ts`：接入 `recognizeLocalColabCli()` 与 `ProcessColabExecRunner(readOnlyStrict)`，严格只执行 `version`、`usage`、`sessions`、`whoami`，输出 100% 脱敏对照 JSON。
   - 新增 `tests/unit/r02-colab-native-recognition.test.ts`、`tests/integration/r02-colab-recognition-stdio.test.ts`、`tests/ui/r02-colab-recognition-panel.test.ts`。

## 面向 R07 / R08 的导出接口

- `resolveColabLocatorOptions` / `locateColabCli`（`src/adapters/colab/locator.ts`）
- `COLAB_TARGET_CLI_VERSION`、`recognizeLocalColabCli`、`classifyColabVersionCompatibility`、`computeColabCliFingerprint`、`buildColabPlatformEvidence`、`buildColabPermissionScopeInfo`、`classifyVerifiedNumericTriState`、`makeColabRecognitionSummary`（`src/adapters/colab/native-recognition.ts`）
- `detectColabLogNotWritable`、`detectColabVersionCommandIncompatibility`（`src/adapters/colab/parser.ts`）
- `PlatformStatusSummary.colabRecognition`、`PlatformMetric.triState`、`ColabRecognitionStatus`、`ColabMetricTriState`（`src/shared/types.ts`）

## 验收分层结果

### (a) 自动化 / 模拟 / 受控验证（`PASS`）

- 类型检查与构建：
  - `npm run typecheck`：退出码 `0`。
  - `npm run build`：退出码 `0`（`panel.html` 749.5 KiB，`ai-hub-server.mjs` 4188.6 KiB，`dist/ai-hub-0.2.0.zip` sha256=`b35304dc7c89054e...`）。
- 综合测试批次（命令：`node --import tsx --test --test-concurrency=4 tests/unit/r02-colab-native-recognition.test.ts tests/unit/colab-adapter.test.ts tests/unit/v09-colab-usage-and-runtimes.test.ts tests/integration/r02-colab-recognition-stdio.test.ts tests/integration/v09-colab-readonly-stdio.test.ts tests/integration/v02-execution-channel-stdio.test.ts tests/ui/r02-colab-recognition-panel.test.ts tests/ui/colab-card-ui.test.ts tests/ui/v09-colab-panel.test.ts`）：
  - **29 / 29 PASS**（`suites 10, pass 29, fail 0, cancelled 0, skipped 0`）：
    - `tests/unit/r02-colab-native-recognition.test.ts`：7 / 7 PASS（五态分类含 `log_not_writable` vs `not_found`、`not_logged_in`、`version_incompatible`、`readonly_only`；`0.8.1` 兼容矩阵；三态 `no_record` / `zero` / `query_failed` / `present`；Windows 实测不解锁执行；既有用户配置哈希零变更）。
    - `tests/integration/r02-colab-recognition-stdio.test.ts`：2 / 2 PASS（打包产物 `build/plugin/bin/ai-hub-server.mjs` 无环境变量时报告 `not_found`/`no_record`；经 `hub_status` stdio 依次验证五态与三态切换、Agent 文本一致、0 非只读命令、0 敏感泄漏）。
    - `tests/ui/r02-colab-recognition-panel.test.ts`：1 / 1 PASS（无头 Chromium SEP-1865 桥接渲染五态诊断芯片、详情区、三态指标属性、脱敏指纹，且 `readonly_only` 下 `btn-colab-launch-runtime` 保持禁用）。
    - 既有回归测试（`colab-adapter`、`v09-colab-usage-and-runtimes`、`v09-colab-readonly-stdio`、`v02-execution-channel-stdio`、`colab-card-ui`、`v09-colab-panel`）：19 / 19 PASS。

### (b) 本机真实只读对照与严格包校验（`PASS`）

- `npm run validate:plugin`：退出码 `0`（插件目录、ZIP、manifest SHA-256 均 `errors=0, warnings=0, notes=0`）。
- 实测本机 `colab.exe` 版本探测行为：`colab version` 退出 `0`（输出 `Version: 0.8.1`）；顶层 `colab --version` 退出 `2`（不被接受）。
- 本机真实只读对照核验（`node --import tsx scripts/verify-colab-readonly.ts`，**零修改、零开机/执行/上传/登录**）：

```json
{
  "mode": "local_readonly_parity",
  "status": "connected_readonly_parity_pass",
  "cliVersion": "0.8.1",
  "locationLabel": "PATH 中的 colab.exe",
  "connectionStatus": "connected",
  "capabilityLevel": "readonly",
  "recognitionStatus": "readonly_only",
  "versionCompatibility": "exact_match",
  "versionProbeCommand": "version",
  "fingerprint": {
    "binarySha256Prefix": "8fe3675840f8",
    "pathFingerprint": "35eeb6309c8a",
    "source": "path",
    "locationLabel": "PATH 中的 colab.exe",
    "fileSizeBytes": 47104
  },
  "usageTriState": "present",
  "permissionScopeSummary": {
    "authProvider": "oauth2",
    "accountVerified": true,
    "hasColaboratoryScope": true,
    "hasEmailScope": true,
    "readOnlyCheckOnly": true
  },
  "platformEvidence": {
    "platform": "win32",
    "upstreamOfficialSupport": false,
    "evidenceBasedAccepted": true,
    "executionUnlocked": false,
    "note": "上游 google-colab-cli 0.8.1 支持声明仅列 Linux/macOS；本机 Windows 基于实测只读证据予以识别，但绝不因只读成功自动解锁执行/开停。"
  },
  "executionUnlocked": false,
  "existingConfigPreserved": true,
  "accountVerifiedRedacted": true,
  "activeRuntimeCount": 0,
  "ownershipBreakdown": {
    "hub_owned": 0,
    "external_owned": 0,
    "ownership_unknown": 0
  },
  "fieldsCompared": [
    "dependency.installed",
    "dependency.version",
    "capabilityLevel=readonly",
    "metrics.total_cu (in-memory exact match, redacted)",
    "metrics.burn_rate (in-memory exact match)",
    "metrics.active_runtimes (in-memory exact match)",
    "runtimes.length",
    "accountAlias_redacted_no_raw_email",
    "sampledAt_present",
    "colabRecognition.status_parity",
    "colabRecognition.fingerprint_sanitized",
    "colabRecognition.usageTriState_parity",
    "colabRecognition.executionUnlocked=false"
  ],
  "rawQueryMs": 6217,
  "adapterQueryMs": 6020,
  "rawReadonlyCommands": ["version", "usage", "sessions", "whoami"],
  "recognitionReadonlyCommands": ["version", "usage", "sessions", "whoami"],
  "adapterReadonlyCommands": ["version", "usage", "sessions", "whoami"],
  "mutatingCommandsExecuted": 0,
  "sensitiveLeaksCount": 0,
  "sampledAt": "2026-12-30T01:53:12.879Z"
}
```

### (c) 真实在线执行 / 桌面真实交互 / 5 人试用（`NOT_RUN`）

- Colab 真实开停、脚本执行、小文件往返与受监督释放验证（R08）：**`NOT_RUN`**
- 全新无 CLI Windows 机器受管安装（R07）：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏冷启动/重开交互验收：**`NOT_RUN`**
- 5 位陌生用户可用性试用：**`NOT_RUN`**

## 脱敏说明

本报告、源代码、测试及构建产物均不包含任何个人用户名、本机绝对路径、邮箱、OAuth 令牌、Cookie 或真实账户余额；已通过 `detectSensitivePatterns` 扫描确认命中数为 `0`。
