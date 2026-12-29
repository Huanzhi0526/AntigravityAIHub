# Antigravity AI Hub（v0.2.0）

面向 Windows 桌面版 Antigravity App 的原生全局工具箱插件：**打开即用，无需先建项目，按需关联当前工作区**。既可在原生四页右侧栏手动操作 Google Colab、Flow 与 AI Studio，也可在对话里交由 Agent 在统一授权与预算边界内连续协作，两端共享同一套本地 MCP 服务、任务中心、资源归属与成果账本。

## 核心入口与验收文档

- **0.2 发布验收总表（55 故事 + 11 场景 + 能力缺口）**：[docs/RELEASE_ACCEPTANCE_0.2.md](./docs/RELEASE_ACCEPTANCE_0.2.md)
- **安装、升级（0.1→0.2）、防重回退与卸载手册**：[docs/INSTALL_UPGRADE_ROLLBACK.md](./docs/INSTALL_UPGRADE_ROLLBACK.md)
- **0.2 总规格与设计资料**：[GitHub Spec #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) · [0.2 迭代方案](./AI-Hub-0.2-迭代方案.md) · [27 票派工指南](./AI-Hub-0.2-多Agent派工指南.md) · [离线原生风格稿](./方案附件/AI-Hub-0.2-原生风格体验稿.html)
- **项目交接与开源声明**：[HANDOFF.md](./HANDOFF.md) · [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) · [技术选型依据](./方案附件/技术选型与复用依据.md) · [0.1 历史规格 #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)

## 快速开始（首屏使用路径）

1. **运行前提**：Windows 10/11、Node.js `24+`（内置 `node:sqlite`）、`agy` CLI；Colab 只读需本机 `google-colab-cli 0.8.1`，Flow 需按需在隔离环境安装固定版 `gflow-cli v0.124.0`（两者均不随插件分发）。
2. **打开方式**：在 Antigravity 侧栏点击「＋ → AI Hub」或在对话中让 Agent 调用 `hub_open({})`，无需项目向导即可直接进入全局工具箱总览页，查看三平台能力、按用途搜索（如「开机」「生图」「配音」「推理」）并先做**零消费预估**。
3. **首个示例**：
   - 在 **Flow** 或 **AI Studio** 准备提示词并执行零消费预估（不上传、不预留、不扣费）；
   - 如需保存单张成果到当前代码仓，点击「单次复制到当前工作区」（保留原件且不改后续默认保存位置）；
   - 如需把 4 张参考图中的 2 张或手动启动的 Colab 实例交给 Agent 继续执行，通过选择性交接（`grantsNewSpendAuth = 0`）移交，其余内容保持私密。

## 0.2.0 进展总览（全部 27 / 27 张工单本地闭环：V01–V27 / Issues #21–#47）

当前本地 `main` 已完成 0.2 全部 **27 张子票（`V01–V27` / Issues `#21–#47`，承接 0.1 全部 `T01–T18`）** 的开发、合并、确定性打包、宿主严格校验与全量自动化测试：

| 批次 | 完成工单与验收报告 | 核心交付摘要 |
|---|---|---|
| **Wave 1 基础底座** | [V01/#21](./docs/tickets/V01-issue-21.md) · [V02/#22](./docs/tickets/V02-issue-22.md) · [V03/#23](./docs/tickets/V03-issue-23.md) | SQLite Schema **v5** 全局工具箱（`proj_000000000000`）与 `global_drafts` 会话隔离；5 类执行渠道真值（`CHANNEL_CHANGED` / `CHANNEL_UNAVAILABLE`）防模拟误提交；原生四页侧栏（总览/Colab/Flow/AI Studio + 顶栏任务中心/设置），消除已连接面板 `text_only` 误报，支持 `320–1000 px`、明暗双主题、`125%/150%` 缩放与轮询中 IME/焦点/选区/`scrollTop` 稳定 |
| **Wave 2 统一体验与维护** | [V04/#24](./docs/tickets/V04-issue-24.md) · [V05/#25](./docs/tickets/V05-issue-25.md) · [V06/#26](./docs/tickets/V06-issue-26.md) · [V07/#27](./docs/tickets/V07-issue-27.md) · [V09/#29](./docs/tickets/V09-issue-29.md) · [V25/#45](./docs/tickets/V25-issue-45.md) | 三平台 18 项能力用途目录与同名模型（`Nano Banana`/`Veo`）分列；工具箱默认目录、单次原子复制与按任务绑定可信工作区；双入口共享原子预算、零消费预估与本人核准边界；全局任务中心 4 维筛选与双端控制；Colab 5 态指标与 48 点真实曲线（不足 2 点不画假线）；集中设置与维护区（日常四页零工程墙）及 `0.1.0 (v4) → 0.2.0 (v5)` 无损升级与回退守卫 |
| **Wave 3 核心平台工作流** | [V08/#28](./docs/tickets/V08-issue-28.md) · [V10/#30](./docs/tickets/V10-issue-30.md) · [V13/#33](./docs/tickets/V13-issue-33.md) · [V15/#35](./docs/tickets/V15-issue-35.md) · [V18/#38](./docs/tickets/V18-issue-38.md) | 4 选 2 产物与单条消息受限交接（`grantsNewSpendAuth = 0`、可收回）；Colab 无脚本独立开机、倒计时与后端 `sessions` 释放核验；Flow 图片别名统一与双约束逐张生成；Flow 四输入模式视频生成与 `specKey` 防复用报价及 MP4/WebM 容器检验；AI Studio 四态计费/表面核验、按用途草稿与四重防注入导入 |
| **Wave 4A 深度操作与恢复** | [V11/#31](./docs/tickets/V11-issue-31.md) · [V12/#32](./docs/tickets/V12-issue-32.md) · [V14/#34](./docs/tickets/V14-issue-34.md) · [V16/#36](./docs/tickets/V16-issue-36.md) · [V17/#37](./docs/tickets/V17-issue-37.md) · [V19/#39](./docs/tickets/V19-issue-39.md) | Colab 文件浏览与 `.part`+SHA-256 原子收发（`execCount = 0`、Drive 独立）；手动实例通过 `reuseRuntimeId` 交由 Agent 复用（`newCalls = 0`）及中断/重启诚实探测；Flow 原图不可覆盖谱系、5 类编辑路由与 SVG XSS 防护；Flow 本机 0 积分抽帧/场景编排导出 vs 网页/云端分层；Flow 失联三分支判定与零重生成单张补下载；Gemini 多轮对话、变更干净分支与 V08 单条分享 |
| **Wave 4B AI Studio 全用途** | [V20/#40](./docs/tickets/V20-issue-40.md) · [V21/#41](./docs/tickets/V21-issue-41.md) · [V22/#42](./docs/tickets/V22-issue-42.md) · [V23/#43](./docs/tickets/V23-issue-43.md) · [V24/#44](./docs/tickets/V24-issue-44.md) | AI Studio Nano Banana 连续两次改图谱系（锁定 `aistudio_web`）；单/多人配音（`planHash` 预览、WAV/MP3/OGG 校验、失败保脚本）；录音转写与 `[0, durationMs]` 时间点边界核验（缺界标未知）；普通推理 vs 专门决策示例（`Gemini Decision` 非门槛）与工具禁扩权；音乐（Lyria）/视频/Live/Build/Agents 5 项实验可用性矩阵（硬锁麦克风/摄像头/部署/发布） |
| **Wave 5–6 跨平台闭环与发布验收** | [V26/#46](./docs/tickets/V26-issue-46.md) · [V27/#47](./docs/tickets/V27-issue-47.md) | 跨平台闭环（Flow 4 选 2 → Gemini 分析 → Colab 复用手动实例零重复开机 + 自主 4 图硬门禁 + 四类故障冷重启零重投 + 四层防伪终验裁决）；`0.2.0` 统一打包、55 故事/11 场景全量证据映射、18 项能力诚实分级与发布门禁自动化校验 |

### 诚实分级与待授权实测边界（严禁混淆）

- **已通过验证**：
  - 确定性打包、宿主严格校验（`agy plugin validate --strict --json` 0 错误 0 警告）、包白名单与脱敏零命中校验；
  - 全量自动化单元测试、打包服务端 stdio MCP 与 `127.0.0.1` 离线 Chromium 集成测试、无头 Chrome/Edge SEP-1865 桥接 UI 测试（含 `320–1000 px`、明暗主题、`125%/150%` 缩放与 IME 稳定性）；
  - 本机 `google-colab-cli 0.8.1` 只读脱敏一致性对照（零写入、零开机）。
- **严格保持 `NOT_RUN`（待用户另行操作与独立测试预算授权）**：
  1. **真实 Antigravity 桌面 App 宿主交互验收**：真机空参冷启动、连续唤起、关闭重开、工作区/账号切换、真机输入法与 `320–1000 px` / 明暗 / `125%–150%` 缩放；
  2. **5 位陌生用户可用性试用**：10 秒 / 30 秒 / 90 秒指标与 5/5 辨认演示 vs 真实扣用风险；
  3. **主观语音试听评审**（V21 `voiceQualityAudit`）；
  4. **真实外部三平台最小闭环在线消费实测**：Colab 真实云端算力、Flow 真实 `gflow-cli v0.124.0`、AI Studio 真实在线 9 类工具及三平台自主最小闭环（`realOnlineAutonomousVerified = false`）。

## 目录结构

```text
plugin/                  插件静态清单（v0.2.0）、mcp_config.json、logo.svg、SKILL.md 与插件 README
src/
  shared/                公共类型、统一错误码（含 CHANNEL_CHANGED / HANDOFF_MISMATCH 等）、深度脱敏、项目与全局归属
  storage/               node:sqlite 迁移框架（v1 → v5 全局工具箱）与跨进程原子事务状态库
  capabilities/          V04 三平台 18 项能力用途目录、同名模型分列与单平台独立降级引擎
  workspace/             V05 工具箱默认保存目录、单次原子复制副本与按任务可信工作区绑定
  handoff/               V08 4 选 2 产物与单条消息选择性交接（grantsNewSpendAuth = 0）与收回
  adapters/
    colab/               只读用量与 48 点曲线、无脚本独立开停、文件校验传输、手动实例复用、短/长任务与检查点
    flow/                只读多池解析、按张生图与原图谱系改图、四维核价生视频、本地/网页/云端场景分层、失联三分支补下载
    aistudio/            四态计费/表面核验、网页接手、一次性许可与离线回环桥、Gemini 多轮、Nano Banana、配音、录音转写、推理/工具与 5 项实验矩阵
  policy/                四级分单位预算引擎、统一双入口原子预留、安全路径/脚本校验与零消费预估
  worker/                WorkerEngine、ExecutionChannel 真值守卫、CompositeStepDriver、双端控制、监控与启动对账
  workflow/              三平台串联探测、跨平台编排器、4 图硬门禁、delivery-manifest.json 与四层防伪终验裁决
  diagnostics/           脱敏排错诊断导出（含 global_drafts 黑名单）与两步式安全历史清理
  lifecycle/             隔离安装、v4→v5 迁移前一致性备份、迁移失败封锁与防重安全回退、卸载守卫与能力验证矩阵
  server/                MCP stdio 服务端（10 公开工具 + 13 仅面板可见工具）、状态快照、同源文本摘要与面板加载器
  panel/                 原生四页 MCP Apps 右侧栏前端（总览/Colab/Flow/AI Studio + 顶栏任务中心/设置，打包为单文件 HTML）
docs/                    RELEASE_ACCEPTANCE_0.2.md、INSTALL_UPGRADE_ROLLBACK.md 与 tickets/（T01–T18 + V01–V27 共 45 份验收报告）
scripts/                 确定性 esbuild 打包、agy 严格校验、lifecycle-cli.mjs 与只读核验脚本
tests/                   unit / integration / ui / plugin 四层全量自动化测试套件
build/plugin/            构建产出的独立插件目录（已 gitignore）
dist/ai-hub-0.2.0.zip    确定性版本化插件压缩包与 .manifest.json（已 gitignore）
```

## 本地构建、测试与严格校验

运行前提：Node.js `24+`、已安装 `agy` CLI、本机已安装 Chrome 或 Edge（无头浏览器桥接测试可通过 `AI_HUB_BROWSER_PATH` 指定路径）。

```powershell
# 1. 安装锁定依赖
npm ci

# 2. 静态类型检查
npm run typecheck

# 3. 确定性构建独立插件目录（build/plugin/）、版本包（dist/ai-hub-0.2.0.zip）与 SHA-256 清单
npm run build

# 4. 使用本机 agy 对目录与 ZIP 执行严格校验（要求 0 error / 0 warning）并核对 manifest SHA-256
npm run validate:plugin

# 5. 使用生命周期脚本核验压缩包白名单、脱敏扫描与逐文件 SHA-256
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.2.0.zip

# 6. 运行全量自动化测试（单元 + stdio/离线 Chromium 集成 + 无头浏览器桥接 + 插件包与 V27 发布门禁）
npm test
```

## 桌面环境隔离试用与真机核验指引（当前真机交互 `NOT_RUN`）

本项目脚本严守红线，绝不自行修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。在真实 Antigravity 桌面 App 中人工核验 `0.2.0` 原生四页右侧栏时，建议按以下安全步骤操作（完整升级与回退步骤见 [INSTALL_UPGRADE_ROLLBACK.md](./docs/INSTALL_UPGRADE_ROLLBACK.md)）：

1. 先运行 `npm run build` 与 `npm run validate:plugin`，确认 `build/plugin/` 与 `dist/ai-hub-0.2.0.zip` 为最新且 0 错误 0 警告。
2. 将 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/` 目录（或经本人确认并完成 `prepare-upgrade` 备份后，通过 `agy plugin install .\build\plugin` 安装）。
3. 在 Antigravity 桌面 App 打开测试工作区，对照 [RELEASE_ACCEPTANCE_0.2.md](./docs/RELEASE_ACCEPTANCE_0.2.md) 第 5 节逐项核验空参启动、连续唤起、关闭重开、`320–1000 px` / 明暗 / `125%–150%` 缩放、中文输入法刷新与工作区切换。
4. 验收完成后在 **Customizations / Plugins** 页面禁用/卸载或删除测试工作区内的 `.agents/plugins/ai-hub/`。
