# Issue #81 第二轮独立验收

> 历史记录 · 下文结论只适用于当轮提交。后续修复及 `4f94d0f` 离线抽验结果见 [#81 最终验收报告](./REFACTOR_ACCEPTANCE_ISSUE_81.md)。

2026-12-30（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5 · 本地 `main` · 复核 `b6c692b..e57354a`，代码提交 `04c135b`

**暂不通过。** [首轮报告](./ISSUE_81_INDEPENDENT_REVIEW.md)中的五份原始脚本全部通过。第二轮另查了同一规格中的授权、项目预算、环境证据和草稿隔离。下列四项仍需修复。建议在 [#81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81) 内完成，不改旧工单，不进入下一版本。

## 已修复及保留项

| 阶段 | 本轮复核 |
| --- | --- |
| 01 项目归属 | 通过。错误响应两端均为 `PROJECT_NOT_FOUND`，流水线列表均为空。正常会话、显式全局与按编号访问回归通过 |
| 02 Colab | 原记录有 0.8.1、本次探测超时时，普通创建为 0。历史版本也缺失时仍放行，见 C |
| 03 Flow | 版本漂移双端拦截且无视频命令。通用任务已提前拒绝不受支持的报价，不再发送 `video quote`。专用视频工具仍有 A、B 两项 |
| 04 首次准备 | 原始新机复测通过，缺少传输能力时两个平台均不再推荐安装。真实下载和登录仍属 #55、#61 |
| 05 视频草稿 | 迟到的单帧预览被丢弃，切项目后路径、目录和清单均清空。积分上限仍沿用，见 D |
| 06 AI Studio | 转写离线回归通过。#52 会员通道继续受阻 |

## 待修复与通过条件

### A · 高优先级 · 视频任务能超过项目总预算

用打包的 `ai-hub-server.mjs` 与临时 SQLite，按正式策略接口确认测试授权。Flow 命令全部发往隔离记录器，按仓库 0.124.0 采样应答，报告余额 120，返回合成 MP4 和每笔 24 积分的模拟结算回执。依次从 Agent 与面板工具执行图生视频、文生视频，共四次不同请求。每轮新建账本，同轮共享项目，账号上限 500，单次请求的授权上限 40。

| 场景 | 项目上限 | 单任务上限 | 预期调用 | 实际调用 |
| --- | ---: | ---: | ---: | ---: |
| `valid` 正常授权 | 500 | 100 | 4 | 4，全部保存 |
| `task` 任务受限 | 500 | 1 | 0 | 0，均为 `BUDGET_BLOCKED` |
| `project` 项目受限 | 1 | 100 | 0 | 4，全部保存 |
| `cumulative` 累计用量 | 40 | 100 | 最多 1 | 4，模拟回执合计 96 |

[视频提交判断](../src/server/snapshot.ts) 第 2393–2411 行只对比单任务上限。两个专用入口在第 2522、3033 行复用该判断。修复时接入[已有预算计算](../src/policy/budget-math.ts)和共用账本，对账号、项目、任务、张数或条数、已用、预留及安全余量取有效上限。派发前原子预留，按结果结算或保留未决。复验上表和并发争抢最后一笔额度，超限时上传及生成均为零，不能通过切入口重复获得额度。

### B · 高优先级 · 文生视频忽略明确拒绝

`deny` 场景使用充足预算，显式传 `costConfirmed=false` 和 `executionApproved=false`。[工具输入](../src/server/mcp-server.ts) 第 3386–3387 行接受这两个字段。图生视频两端均返回 `CONFIRMATION_REQUIRED`，文生视频两端都发出 `video t2v`（含 `--max-credits 24`）并保存模拟视频。[文生视频分派](../src/server/snapshot.ts) 第 2522–2558 行未处理这两个字段。

复验时分开测试拒绝费用、拒绝执行、两者均拒绝和有效批准。显式拒绝不得被已有策略覆盖，不得占用请求键。保留合法持续授权内的 Agent 独立执行与原公开接口兼容性。

### C · 高优先级 · 历史版本为空时跳过本次版本校验

复用 [Colab 隔离矩阵](../tests/integration/issue81-stage02-colab-eligibility.test.ts) 第六例，模拟历史证据行 `cli_version=NULL`，同时让当前 `version` 超时。日常开机返回 `launched=true, creates=1`，原对照为 0。只使用受控假 CLI。[监督验证](../src/adapters/colab/supervised-verify.ts) 第 1077、1992 行存在产生空版本的路径。[资格判断](../src/adapters/colab/start-eligibility.ts) 第 764–768 行要求历史版本非空才会拦截本次未知版本。

普通创建须在执行环境无法确定时提示重新验证。补测独立、日常、创建新实例的任务三条路径，并保留首次监督验证和自建实例的核对、释放能力。

### D · 中优先级 · 切草稿和项目后仍继承旧预算

375 px 打包面板中，在 A 输入独立视频积分上限 73 和专用提示词。切到另一草稿，路径已清空，积分上限仍为 73，提示词仍为 A 的内容。切到项目 B，提示词清空，积分上限仍为 73。为 B 重新选择另一张合成 PNG 并只点预览，实际请求的项目是 B，`authorizedMaxCredits` 仍为 73，清单通过。未执行生成。

检查[草稿切换](../src/panel/main.ts) 第 6600 行、[项目重置](../src/panel/state.ts) 第 516 行和[预览输入](../src/panel/views/flow-video-multi-asset.ts) 第 44–84 行。新范围使用自身已保存的值或默认值，复验 A → B → A、切账号、重开及预览请求实际提交的预算。相同范围内的原稿可恢复，旧确认不能沿用。

## 复跑入口

以下脚本和日志在本机 Git 忽略目录，不随仓库同步。在仓库根目录用 PowerShell 7 运行。首轮五份脚本原样保留于 `tmp/issue81-review/`，本轮结果后缀为 `.round2.log`。第二轮脚本依赖当前测试夹具，修复时将相同行为断言纳入正式测试。

```powershell
npm run build
& ./tmp/issue81-round2/flow.ps1 -Scenario valid
& ./tmp/issue81-round2/flow.ps1 -Scenario task
& ./tmp/issue81-round2/flow.ps1 -Scenario project
& ./tmp/issue81-round2/flow.ps1 -Scenario cumulative
& ./tmp/issue81-round2/flow.ps1 -Scenario deny
& ./tmp/issue81-round2/colab.ps1
& ./tmp/issue81-round2/draft.ps1
```

## 工程验证

- `npm test` 完成类型检查、构建与 248 套件，580/580 通过，零跳过、取消或失败。日志 `tmp/issue81-recheck-e57354a.log`。R12 窄栏在全仓通过后另做 3 次独立复跑，均通过。第二轮自建用例不计入仓库这 580 项。
- `npm run validate:plugin` 和 `verify-package` 通过，7 文件，敏感项命中 0。主包及两种 `core.autocrlf` 设置的独立重建结果相同，SHA-256 为 `3e4e4a1a5b07e333664094a456d3d5f7ae668aa0c9945e68ae426f375b80c27b`。
- 隔离旧包安装、升级准备、新包安装、回退、卸载预检和卸载通过，逐一核对面板与服务的替换和还原。日常安装的两份文件仍与旧备份一致。新旧包都标为 0.3.0。
- 真实平台登录、上传、开机、生成、计费、释放和人工桌面走查均为 `NOT_RUN`。上文全部命令计数和积分都是隔离实验结果，未观察到真实消费。未修改产品、正式测试、日常配置、远端代码或 Issue 状态。
