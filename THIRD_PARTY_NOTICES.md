# 第三方开源组件与许可声明（THIRD_PARTY_NOTICES）

本文件记录 Antigravity AI Hub 当前锁定的第三方开源依赖版本、许可类型及用途。所有版本均与根目录 `package.json` 及 `package-lock.json` 保持一致。

## 运行时与内置能力说明

2026-12-29 复核。下表 `@modelcontextprotocol/ext-apps@2.2.0` 的 MIT 来自包元数据。安装包内 `node_modules/@modelcontextprotocol/ext-apps/LICENSE` 与[上游声明](https://github.com/modelcontextprotocol/ext-apps/blob/main/LICENSE)另载 MIT 向 Apache-2.0 过渡及不同贡献的说明。发布前应按锁定版本核对并保留适用的完整许可与声明。0.2 离线体验稿未引入新依赖。

- **Node.js `node:sqlite`**（Node.js v24+ 内置模块）：用于本地 SQLite 账本与状态持久化，以及升级前基于 `backup()` 的事务一致性账本备份，避免 Windows 平台引入原生 C++ 编译链依赖。
- **Node.js `node:http` / `node:crypto` / `node:fs` / `node:child_process`**（Node.js v24+ 内置模块）：用于原子文件落盘（`.part` + SHA-256 + rename）、确定性打包清单校验、受控隔离 CLI 子进程调用以及严格锁定 `127.0.0.1` 的多进程离线测试桥接（生产默认 `bridge: null`）。0.1（18/18 工单）与 0.2（27/27 工单 `V01–V27`）全量实现均保持零额外第三方运行时 npm 依赖。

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

> 说明：上游 `@modelcontextprotocol/sdk` 在 2.x 架构中拆分为 `@modelcontextprotocol/core`、`@modelcontextprotocol/server` 与 `@modelcontextprotocol/client`；本项目选用 `@modelcontextprotocol/ext-apps@2.2.0` 与对应的官方 MCP 2.6.0 包组，以匹配[技术选型与复用依据](./方案附件/技术选型与复用依据.md)中的评估基线并避免 peerDependencies 冲突。

## 外部本机 CLI 适配器复用说明（不随插件包分发）

以下外部 CLI 工具由用户在本机环境按需安装与登录，插件分开管理只读查询与受控执行，**不打包进 `build/plugin/` 或 `dist/*.zip`**，亦不复制其源码。

**2026-12-29 兼容性补充**。下表记录 Hub 侧设计与受控测试范围。[Colab CLI 0.8.1](https://github.com/googlecolab/google-colab-cli/blob/v0.8.1/README.md) 上游没有列出 Windows 支持，本机 Windows 已通过版本、用量与会话只读实测，执行和开停仍待验。[gflow-cli 0.124.0](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/docs/USAGE.md) 图片命令不接受 `--max-credits`，图片及视频独立报价命令也未在该版注册代码中找到。实际兼容性待验证。详见[首次使用方案](./AI-Hub-0.3-首次使用与连接方案.md)，其中提议的 uv 安装管理、Chrome 扩展与原生消息组件、Google Auth Library 备选路线均未加入发行包。Gemini API CLI、JS SDK 和 FlowPilot 仅作比较，未接入。

| 工具名 | 评估/固定版本 | SPDX 许可证 | 复用范围与边界 |
|---|---:|---|---|
| `google-colab-cli`（[上游仓库](https://github.com/googlecolab/google-colab-cli)） | `0.8.1` | Apache-2.0 | T02/V09 只读查询 `version`/`usage`/`sessions`/`status`/`whoami`（含最多 48 点真实采样缓存）；T09/T10/V10–V12 在本人确认开启 `windowsExecutionVerified` 后允许受控无脚本独立开停、文件校验传输（Drive 独立授权）、手动实例复用（`reuseRuntimeId`）、短/长任务检查点监管与全路径强制释放核验，绝不触碰非自建实例；硬禁登录与未核准命令 |
| `gflow-cli`（[上游仓库](https://github.com/ffroliva/gflow-cli)） | `0.124.0` | MIT | T03 只读查询 `--version`/`auth status --json`/`credits user --json`；T11/T12/V13–V17 受控按张生图与原图谱系改图路由、四维独立报价生视频（`specKey`）、本机/网页/云端场景分层与失联补下载白名单（`--provider flow`、`--count 1`、`--max-credits` / `GFLOW_CLI_MAX_CREDITS` 与 `media status`/`media download` 补取原文件）；硬禁未核实编辑/整批重跑命令、图片报价复用给视频、自动续期与替代付费渠道 |
