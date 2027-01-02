# 第三方开源组件与许可声明（THIRD_PARTY_NOTICES）

本文件记录 Antigravity AI Hub `v0.3.0` 当前锁定的第三方开源依赖版本、许可类型、上游核对事实及外部工具边界。所有 npm 依赖版本均与根目录 `package.json` 及 `package-lock.json` 保持一致。

## 运行时与内置能力说明

2026-12-30 复核（0.3.0 收口核验）。下表 `@modelcontextprotocol/ext-apps@2.2.0` 的 MIT 来自包元数据；安装包内 `node_modules/@modelcontextprotocol/ext-apps/LICENSE` 与[上游声明](https://github.com/modelcontextprotocol/ext-apps/blob/main/LICENSE)另载 MIT 向 Apache-2.0 过渡及不同贡献的说明，发布前应按锁定版本保留完整许可文本。0.1（18/18）、0.2（27/27）与 0.3（32/32，Issues `#49–#80`）全量实现均**零新增第三方运行时 npm 依赖**。

- **Node.js `node:sqlite`**（Node.js v24+ 内置模块）：用于本地 SQLite 账本与状态持久化（主库保持 `schemaVersion = 5`，0.3 扩展表幂等自举），以及升级前基于 `backup()` 的事务一致性备份，避免 Windows 引入原生 C++ 编译链。
- **Node.js `node:net` / `node:http` / `node:crypto` / `node:fs` / `node:child_process`**（Node.js v24+ 内置模块）：用于原子文件落盘（`.part` + SHA-256 + rename）、确定性打包清单校验、受控隔离 CLI 子进程调用、以及 R20 零自建服务器本机 Windows Named Pipe / POSIX IPC + Chrome 32 位 Native Messaging 协议帧通信。

## 打包至插件运行时的直接与传递依赖

| 包名 | 锁定版本 | SPDX 许可证 | 用途说明 |
|---|---:|---|---|
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 官方 MCP Apps 扩展协议（SEP-1865）：服务端工具/资源注册与前端 `App` 通信及主题样式应用 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 官方 MCP TypeScript SDK v2 服务端实现（`McpServer`、`serveStdio`） |
| `@modelcontextprotocol/client` | `2.6.0` | Apache-2.0 | 官方 MCP TypeScript SDK v2 客户端协议基础（被 `ext-apps` 与集成测试复用） |
| `@modelcontextprotocol/core` | `2.6.0` | Apache-2.0 | 官方 MCP TypeScript SDK v2 核心协议与消息模型 |
| `zod` | `4.6.7` | MIT | 严格入参 Schema 校验（配合 `ext-apps` 默认 `jitless` 模式满足无 `unsafe-eval` 的默认 CSP） |
| `@opentelemetry/api` | `1.9.1` | Apache-2.0 | MCP SDK v2 传递依赖（可观测性接口） |
| `@standard-schema/spec` | `1.1.0` | MIT | `ext-apps` 传递依赖（标准 Schema 类型约定） |
| `cross-spawn` | `7.1.2` | MIT | MCP client 传递依赖（跨平台进程启动） |
| `eventsource` | `3.0.7` | MIT | MCP client 传递依赖 |
| `eventsource-parser` | `3.1.2` | MIT | MCP client 传递依赖 |
| `isexe` | `2.0.0` | ISC | `which` 传递依赖 |
| `jose` | `6.3.1` | MIT | MCP client 传递依赖 |
| `path-key` | `3.1.1` | MIT | `cross-spawn` 传递依赖 |
| `pkce-challenge` | `5.0.2` | MIT | MCP client 传递依赖 |
| `shebang-command` | `2.0.0` | MIT | `cross-spawn` 传递依赖 |
| `shebang-regex` | `3.0.0` | MIT | `shebang-command` 传递依赖 |
| `which` | `2.0.2` | ISC | `cross-spawn` 传递依赖 |

## 仅开发、构建与自动化测试依赖（不打包进插件产物）

| 包名 | 锁定版本 | SPDX 许可证 | 用途说明 |
|---|---:|---|---|
| `esbuild` | `0.28.2` | MIT | 打包单文件自包含右侧栏 HTML 与无外部 `node_modules` 的独立服务端 `.mjs` |
| `fflate` | `0.8.4` | MIT | 生成固定时间戳的可复现正斜杠路径 `.zip` 插件包，并在隔离安装/回退演练及测试中校验与解压压缩内容（不打包进服务端运行时 `.mjs`） |
| `playwright-core` | `1.66.1` | Apache-2.0 | 驱动本机既有 Chrome/Edge 运行无头浏览器 MCP Apps `postMessage` 桥接与响应式测试 |
| `typescript` | `5.9.3` | Apache-2.0 | TypeScript 静态类型检查（`tsc --noEmit`） |
| `tsx` | `4.23.16` | MIT | 配合 `node --test` 运行 TypeScript 单元与集成测试，及运行 `scripts/lifecycle-cli.mjs` |
| `@types/node` | `24.19.5` | MIT | Node.js 24 类型定义（含 `node:sqlite`） |
| `undici-types` | `7.24.6` | MIT | `@types/node` 传递依赖（Node 内置 fetch/undici 类型定义） |
| `@esbuild/*`（各平台二进制包） | `0.28.2` | MIT | `esbuild` 可选平台原生编译二进制 |
| `fsevents`（可选 macOS 依赖） | `2.3.3` | MIT | `tsx` / 文件监听可选平台依赖 |

## 外部本机 CLI 与按需受管组件复用说明（不随插件包分发）

以下外部 CLI 工具与可选受管运行环境**不打包进 `build/plugin/` 或 `dist/ai-hub-0.3.0.zip`**，亦不复制其源码；仅在用户明确触发对应平台首次按需安装或本机复用检查时按锁定版本调用。

**2026-12-30（0.3.0 实测契约复核）**：
1. **`google-colab-cli 0.8.1`**（Apache-2.0，PyPI SHA-256 `ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e`）：本机 Windows 已通过 R02 严格只读实测（`colab version`、`colab usage`、`colab sessions`，`--version` 退出码 2 不可用）。文件浏览真实命令为顶层 `colab ls -s <session> <path>`，输出纯文本（目录以 `/` 结尾），缺失文件大小/哈希/软链接状态一律诚实标未知（R10）。上游未列出 Windows 官方支持承诺，真实云端开停与写入执行仍为 `NOT_RUN`。
2. **`gflow-cli 0.124.0`**（MIT，PyPI Wheel `gflow_cli-0.124.0-py3-none-any.whl` SHA-256 `7d6c60d5fd180d401f00b2ddf0599c9cb23f2026196d2fa84d7c69f8ec2f4850`）：R03 已在独立隔离环境中通过 `uv` + CPython 3.13.16 实跑未登录真实 `gflow-cli 0.124.0 --help --json` 并落盘脱敏契约样本（`tests/fixtures/gflow-0.124.0-help-sample.json`）。核实事实：`auth status` 无 `--json`；不存在 `image quote` / `video quote`、`--pool`、`--item-index`、`--idempotency-key`、`--provider`；`image` 无 `--max-credits`；视频模型为 `omni-1.2-flash` / `omni-1.2` / `veo-lite` / `veo-lite-lp`、分辨率 `360p`/`720p`、画幅 `9:16`/`16:9`；`scene` 为顶层命令；补下载为 `data media <id> --check --json` 与 `data download <id> --out <dir> --json`（限视频，不含图片）。0.4 阶段 04（#82）已在正式打包入口接通按锁定 SHA-256 校验的一键受管隔离安装（`--relocatable` Python 3.13 虚拟环境落盘至 `managed-tools/flow/current`）、本机兼容 `0.124.0` 零重装复用、独立 `GFLOW_CLI_HOME` 与专用 `browser-profile` 的 `gflow auth login --browser chrome` 交互登录及免重启全链路热刷新；真实云端登录与在线消费仍为 `NOT_RUN`。
3. **AI Studio Chrome 扩展与 Native Messaging 宿主规格（R04 / R20）**：仅在仓库内提供协议定义、Manifest 规格与本地零服务器 IPC 连接器（不随插件包自动注册或安装浏览器扩展）。R04 生产门禁保持 `overallVerdict = "blocked"`，待条款合规、Chrome Web Store 分发与 7 项最小在线验证通过后再行评估。

| 工具名 | 锁定/评估版本 | SPDX 许可证 | 复用范围与边界 |
|---|---:|---|---|
| `google-colab-cli`（[上游仓库](https://github.com/googlecolab/google-colab-cli)） | `0.8.1` | Apache-2.0 | 优先复用本机兼容版本；R07 锁定 `0.8.1` 受管隔离安装；R02 只读实测通过；R08–R12 覆盖首次受监督开停验证、日常开停、真实 `0.8.1` `ls -s` 文件往返、已批准 `.py`/`.ipynb` 运行、指定实例复用与长任务断点恢复；硬禁未授权命令与误删外部实例 |
| `gflow-cli`（[上游仓库](https://github.com/ffroliva/gflow-cli)） | `0.124.0` | MIT | R03 隔离未登录真实 `--help --json` 契约已验证；R13 + 0.4 阶段 04（#82）在正式包接通锁定 SHA-256 的一键受管隔离安装、兼容 `0.124.0` 零重装复用、独立 `GFLOW_CLI_HOME` 与专用 `browser-profile` 登录（剥离供应商 Key 与 `.env`，绝不读取日常 Chrome）及免重启热绑定；R14–R19 严格按真实 0.124.0 契约实现按模型限次生图/直连参考改图、四模式生视频、顶层 `scene` 编排与 `data media`/`data download` 补下载 |
| `uv`（[Astral uv](https://github.com/astral-sh/uv)） | `0.12.23`（或优先复用本机兼容 `uv`） | Apache-2.0 / MIT | 仅作为 Windows 干净环境受管隔离安装 `google-colab-cli==0.8.1` / `gflow-cli==0.124.0` 的受控工具链；未安装 `uv` 时按锁定 GitHub Release 二进制归档 SHA-256（`win32-x64`: `75d05de6762778c31ee183398de7dd15093fad0ed90b1f236d8205ea5ec00c90`）校验落盘至插件隔离目录 `managed-tools/uv/`（不执行浮动 `irm \| iex` 脚本），不随插件包分发，不修改用户全局 PATH 或既有 Python 环境 |

## 0.4 AI Studio 调研候选（2026-12-31，未引入）

内置优先方案核对了 [antigravity-aistudio](https://github.com/qq136692547-cmyk/antigravity-aistudio) 0.2.3（README 徽章标示 Apache-2.0，未核实独立 LICENSE）和 [antigravity-builtin-browser](https://github.com/DYY-Studio/antigravity-builtin-browser)（MIT）。前者仅参考 Agent 分工，后者依赖外部浏览器或代理。均未复制、安装或分发。

[OpenCLI 适配器](https://github.com/a179-sanae/opencli-plugin-aistudio/tree/bbba007fe3c9ab6424761a88a75573e53b464fe4) 1.0.0 与 [OpenCLI](https://github.com/jackwener/OpenCLI/tree/bf43f06d4f2eeb2e9aef0e30b346ecfb6a8fa443) 均为 Apache-2.0。本轮只核对源代码及公开资料，未安装、复制代码或分发。若后续采用，核对 LICENSE、NOTICE、修改标记、扩展权限和平台许可。其他候选及不采用原因见[会员接入调研](./docs/AI_STUDIO_0.4_RESEARCH.md)。

## 0.4 阶段 05 · 2027-01-01 复核

沿用已打包的 MCP Apps SDK。按[宿主协议](https://antigravity.google/docs/mcp-apps/)使用 ui/message 的目标 new，受限于宿主消息能力。[浏览器说明](https://antigravity.google/docs/browser/)区分 App 内置环境与 Chrome 后备，消息能力本身无法证明实际执行环境。[会员方案](https://aistudio.google.com/docs/google-ai-plans)区分网页额度与 API，未从[附加条款](https://aistudio.google.com/docs/terms)核实会员网页自动提交许可。

重新查看上述 antigravity-aistudio 与 OpenCLI 适配器仓库。前者只参考任务分工，独立授权文件未核实。后者 Apache-2.0，需 Chrome Bridge，不满足默认内置环境要求。未核实新版本的维护承诺，无新增依赖、复制、安装或分发。
