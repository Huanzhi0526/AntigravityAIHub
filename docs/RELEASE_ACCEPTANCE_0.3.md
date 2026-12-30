# Antigravity AI Hub 0.3.0 双入口验收报告（Spec #48 · R01–R32）

## 2026-12-30 收尾复核

用户已安装试用。复核时，安装目录的 7 个文件、重新构建的 7 个文件与清单 SHA-256 逐项一致。ZIP 为 `e71df71cb5c08e5803cc8661547afdf9d2f0130551c91f50733616a34d848f6a`，目录及压缩包严格校验均为 0 错误、0 警告、0 提示，包扫描未命中敏感项。未改日常配置，未执行真实云端任务。

Windows 完整复测使用 Node.js 24.16.0。首次普通环境运行 561/562 通过，R17 在第二次预览完成前读取了仍可见的单帧清单。提交 `821f065` 改为等旧预览失效提示消失，断言新清单恰有两帧并核对两个文件名。单项连续 4 次通过，随后 `npm test` 完整复跑 245 组、562 项全部通过，0 跳过、0 取消。以同一依赖分别打开和关闭 Git 自动换行后重新检出构建，ZIP 均与上述哈希一致。

**下方各表中的 PASS 只适用于表内指定的测试环境。** 本次沿 [服务启动入口](../src/server/index.ts) 和 [Hub 默认依赖](../src/server/snapshot.ts) 复查了实际打包路径。以下操作仍缺少实现接入，单纯补做线上测试无法解决。

| 工单 | 默认启动时的行为 | 验收前需要补齐 |
|---|---|---|
| #55 | [Colab 安装器](../src/adapters/colab/managed-installer.ts) 默认使用 `UnconfiguredColabInstallerTransport`，准备下载时直接报错 | 接入可校验的下载与暂存流程，分别测试新机和已有安装 |
| #61 | [Flow 准备流程](../src/adapters/flow/managed-setup.ts) 默认使用 `DefaultOfflineSafeFlowSetupTransport`，安装、登录失败，认证查询固定返回未登录 | 接通隔离安装、本人登录、身份复查与草稿恢复 |
| #51、#62 | [生图驱动](../src/adapters/flow/image-driver.ts) 默认选择 `legacy_0_2`。服务没有指定新版模式。旧[视频驱动](../src/adapters/flow/video-driver.ts)也保留旧报价和限额参数 | 通过打包服务记录实际命令参数，核实两端均拒绝不兼容调用 |
| #63–67 | 新版改图、文字视频、多素材视频、视频云端编辑、素材恢复分别缺少驱动、执行器、上传器或 CLI 路径 | 从打包入口核验真实依赖来源，覆盖未配置时的提示，分开记录本地操作与在线产物 |
| #68–80 | #52 已完成评估，会员生产执行仍受阻。依赖此通道的维护、成片及总验收无法全部通过 | 核实许可、分发及七项在线证据，保持未放行路径关闭 |

桌面试用没有逐项记录，以下正式桌面矩阵和五人试用仍为 `NOT_RUN`。首次实测先复核 #49 的三个受限场景，再按 #53、#54 核对授权与恢复。真实登录、上传、开机、消费及正式发布须另行授权。

本报告为 **Antigravity AI Hub v0.3.0**（[总规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 与全部 32 张原生子工单 `R01–R32` / Issues `#49–#80`）的统一双入口验收总表、证据索引与发布门禁裁决，严格遵守以下工程与安全红线：

1. **严格分层、杜绝混同**：清晰区分 **(a) 离线 / 受控隔离自动化验证**（含打包服务端 stdio、隔离假 CLI、隔离 Named Pipe IPC 与无头 Chromium SEP-1865 桥接）、**(b) 本机只读与真实程序契约实测**（本机 `google-colab-cli 0.8.1` 严格只读对照、隔离未登录真实 `gflow-cli 0.124.0 --help --json` 采样、`agy plugin validate --strict --json` 严格校验）、**(c) 真实 Antigravity 桌面端与 5 人陌生试用（`NOT_RUN`）** 以及 **(d) 真实外部三平台在线执行与消费实测（`NOT_RUN` / `BLOCKED`）**。
2. **禁止替代发布或消费授权**：本报告仅记录客观可复现的验证事实与阻塞项，**不授予真实云端登录、上传、开机、生成或消费权限，不修改用户日常主配置目录（`~/.gemini/config*`），不推送代码，亦不替代正式发布批准**。
3. **全程脱敏**：零个人绝对路径、零真实账号/邮箱、零密钥/Token/Cookie、零真实账户余额。

---

## 1. 发布门禁总结论（Release Gate Verdict）

| 评估维度 | 当前结论 | 依据与阻塞条件 |
|---|---|---|
| **32 张工单整合与代码基线** | **PASS（32/32 全部合入本地 `main`）** | `R01–R32`（Issues `#49–#80`）按原生依赖图分 7 批全部落地并合入 `main`；统一注册 51 个无重复 MCP 工具；SQLite 主库稳定保持 **Schema v5**（全部 0.3 扩展表幂等自举，无损承接 0.1.0 v4 与 0.2.0 v5 账本）。 |
| **静态类型检查与确定性打包** | **PASS** | `npm run typecheck` 0 错误；连续两次 `npm run build` 产出的 `dist/ai-hub-0.3.0.zip` 字节级 SHA-256 100% 一致，与 `dist/ai-hub-0.3.0.manifest.json` 逐文件匹配。 |
| **宿主严格校验与包脱敏核验** | **PASS** | `npm run validate:plugin`（`agy plugin validate --strict --json` 对 `build/plugin/` 与 `dist/ai-hub-0.3.0.zip` 均 `errors=0, warnings=0, notes=0`）；`verify-package` 确认 `valid: true`、`sensitiveHits: 0`。 |
| **全仓自动化测试与隔离升级回退演练** | **PASS** | 覆盖全部单元测试、打包后独立服务端 stdio 协议测试、无头 Chromium 桌面可读性/响应/缩放/IME/键盘矩阵及插件包验收测试；隔离目录 `v4 → v5` 与 `0.2 → 0.3` 备份、迁移失败封锁（`MIGRATION_LOCKDOWN`）、防重回退与 `RELEASE_PENDING` 卸载守卫全部通过。 |
| **本机只读与真实上游程序契约实测** | **PASS（只读/帮助契约）** | R02 本机真实 `google-colab-cli 0.8.1` 严格只读对照通过（`mutatingCommandsExecuted = 0`）；R03 隔离未登录真实 `gflow-cli 0.124.0 --help --json` 采样实测通过并修正全部过时命令假设。 |
| **AI Studio R04 合规与生产会员门禁** | **`BLOCKED`（阻塞 GA 上线）** | R04 裁决 `overallVerdict = "blocked"`、`liveMemberExecutionUnlocked = false`、`r20ProductionGateStatus = "blocked"`：待完成服务条款合规复核、Chrome Web Store 扩展分发核准及 7 项最小在线验证（当前全项 `NOT_RUN`）；已硬锁禁止回环测试桥、网页接力或开发者付费 API 替代。 |
| **真实外部三平台在线执行与消费实测** | **`NOT_RUN`（阻塞宣称线上实测就绪）** | Colab 真实 Windows 云端开停/文件传输/脚本运行/复用长任务、Flow 真实登录账号生图/改图/四模式生视频/远端补下载、AI Studio 真实会员在线 9 类工具与 R31 真实跨平台三平台成片均因无独立测试预算与授权而保持 **`NOT_RUN`**。 |
| **真实 Antigravity 桌面宿主人工验收** | **`NOT_RUN`（阻塞宣称真机桌面就绪）** | 无头 Chromium SEP-1865 桥接已自动化覆盖冷启动、连续唤起、换号、跨工作区、关栏、刷新、中文输入法、键盘与 320–1000 px / 明暗 / 125%–150% 缩放；真实 Antigravity 桌面窗口真机人工走查仍为 **`NOT_RUN`**。 |
| **主观语音自然度与角色区分度试听** | **`NOT_RUN`** | R24 / V21 已通过容器与 SHA-256 校验，主观语音自然度与角色区分度人工真实试听保持 **`NOT_RUN`**。 |
| **5 位陌生用户可用性试用（10/30/90 秒）** | **`NOT_RUN`（阻塞宣称陌生用户可用性达标）** | 10 秒识别用途、30 秒找到下一步、90 秒到准备完成或本人确认（至少 4/5 独立完成、5/5 说清费用及停止方式）须由未参与开发的真实陌生用户完成，当前为 **`NOT_RUN`**。 |

> **逐项可发布 / 阻塞总判断（不替代发布授权）**：
> - **隔离试用与工程交付**：**PASS**（可交付给授权评估人员在独立隔离目录或独立测试工作区验证 0.3.0 安装包）。
> - **正式对外发布（GA）与宣称三平台线上直连可用**：**BLOCKED**（受 R04 AI Studio 生产门禁 `blocked`、真实三平台在线消费实测 `NOT_RUN`、真机 Antigravity 桌面验收 `NOT_RUN`、主观语音试听 `NOT_RUN` 与 5 人陌生试用 `NOT_RUN` 共同阻塞）。

---

## 2. 全部 57 条用户故事（Spec #48）双入口证据映射表

| 故事 | Spec #48 用户故事摘要 | 落地工单 | 双入口共享能力（右栏 / Agent） | 自动化与只读证据 | 真实在线 / 真机状态 |
|---:|---|---|---|---|---|
| 1 | 总览直接选想做的事，不建项目直接开始 | R01, R32 | `hub_open({})` / `hub_next_step` / 总览用途入口 | `tests/unit/r01-next-step-router.test.ts`, `tests/ui/r01-next-step-panel.test.ts` | 离线/受控 PASS；真机/5人 `NOT_RUN` |
| 2 | 只在首次需要某平台时按需准备组件，不预装全部 | R01, R07, R13, R30 | 按平台按需安装入口（`colab` / `flow` / `aistudio` 独立） | `tests/unit/r07-colab-managed-install.test.ts`, `tests/unit/r13-flow-managed-setup.test.ts` | 隔离受控 PASS；真实新机 `NOT_RUN` |
| 3 | 自动发现兼容工具、版本与登录态，不重装不覆盖日常环境 | R02, R07, R13, R30 | `colab` 本机识别与兼容跳过、`flow` 隔离检测 | `tests/unit/r02-colab-native-recognition.test.ts`, `scripts/verify-colab-readonly.ts` | 本机 Colab 只读 PASS；Flow 真机 `NOT_RUN` |
| 4 | 安装前先看清来源、大小、权限、风险与移除方式 | R07, R13, R20, R30 | 披露清单 + 确认前零写入 + 组件移除说明 | `tests/ui/r07-colab-setup-panel.test.ts`, `tests/ui/r13-flow-setup-panel.test.ts`, `tests/ui/r30-settings-components-panel.test.ts` | 离线/受控 PASS；真机 `NOT_RUN` |
| 5 | 原任务取消、重试、重检或修复安装且断网不丢输入 | R01, R07, R13, R30 | 原任务草稿持久化 + 暂存目录失败回滚 | `tests/unit/r01-next-step-router.test.ts`, `tests/unit/r07-colab-managed-install.test.ts`, `tests/unit/r30-component-maintenance-rollback.test.ts` | 离线/受控 PASS；真实断网 `NOT_RUN` |
| 6 | 只在必要时亲自登录、验证、选号或授权，日常不去网页搬运 | R01, R05, R13, R20 | 原位登录/授权闭环 + 完成后返回原用途编辑器 | `tests/unit/r05-grant-continuation.test.ts`, `tests/integration/r13-flow-setup-stdio.test.ts` | 隔离受控 PASS；真实在线 `NOT_RUN` |
| 7 | 看清具体动作能否执行与下一步，分清能查/能开始/能取回/受阻 | R01, R04 | 5 态就绪路由与阻塞条件（零假发送按钮） | `tests/unit/r01-next-step-router.test.ts`, `tests/ui/r01-next-step-panel.test.ts`, `tests/unit/r04-aistudio-feasibility.test.ts` | 离线/受控 PASS；真机 `NOT_RUN` |
| 8 | 按用途搜索三平台全部工具与模型，分清同名模型权益 | R01, R14, R22, R32 | 18 项能力用途索引 + `Nano Banana`/`Veo` 跨平台分列 | `tests/unit/v04-capability-search.test.ts`, `tests/unit/r14-flow-image-quota.test.ts`, `tests/plugin/r32-release-acceptance.test.ts` | 离线/受控 PASS；5人试用 `NOT_RUN` |
| 9 | 保留全局默认保存、单次复制与单任务关联，切工作区不扩权 | R01, R05, R10, R31 | 全局默认目录 + 单次原子复制 + 任务级工作区绑定 | `tests/unit/v05-workspace-and-storage.test.ts`, `tests/unit/r10-colab-file-roundtrip.test.ts`, `tests/unit/r31-cross-platform-video.test.ts` | 离线/受控 PASS；真机 `NOT_RUN` |
| 10 | 在右栏独立编辑、预估、执行与取回结果，不依赖先发对话 | R01, R05, R08–R29 | 右栏 `hub_app_*` 全套手动操作入口 | `tests/ui/r01-*.test.ts`..`tests/ui/r31-*.test.ts` | 无头 Chromium PASS；真机 `NOT_RUN` |
| 11 | 不开面板也能从对话发起任务，让 Agent 在既有权限内连续工作 | R05, R08–R31 | 共享公开 `hub_*` 工具（无须面板常开） | `tests/integration/r05-*.test.ts`..`tests/integration/r31-*.test.ts` | 打包 stdio PASS；真实云端 `NOT_RUN` |
| 12 | 两端共享同一任务、草稿、实例与成果，随时切入口继续 | R01, R05, R06, R12, R31 | SQLite 统一账本与双端状态同步 | `tests/integration/r05-grant-continuation-stdio.test.ts`, `tests/integration/r12-colab-reuse-long-job-stdio.test.ts`, `tests/integration/r31-cross-platform-video-stdio.test.ts` | 打包 stdio PASS；真机 `NOT_RUN` |
| 13 | 只交接选中文件、回复或实例并可撤回，不新增开销 | R05, R12, R21, R31 | 选择性移交（`grantsNewSpendAuth = 0`）与随时撤销 | `tests/unit/r12-colab-reuse-long-job.test.ts`, `tests/unit/r31-cross-platform-video.test.ts`, `tests/unit/v08-selective-agent-handoff.test.ts` | 离线/受控 PASS；真实云端 `NOT_RUN` |
| 14 | 先做零消费预估（不上传、不预留、不提交），看清依据与阻塞 | R01, R05, R14, R16 | `quoteOnly` 屏障 + 零消费审计 | `tests/unit/r05-grant-continuation.test.ts`, `tests/unit/r14-flow-image-quota.test.ts`, `tests/unit/r16-flow-video-t2v.test.ts` | 离线/受控 PASS；真实在线 `NOT_RUN` |
| 15 | 按账号、动作、渠道、文件、时长、次数与累计上限授权（单次/持续） | R05 | `hub_grant` 细粒度范围 + `once` / `standing` 模式 | `tests/unit/r05-grant-continuation.test.ts`, `tests/integration/r05-grant-continuation-stdio.test.ts` | 离线/受控 PASS；真机 `NOT_RUN` |
| 16 | 已有预算内免重复询问，换号/提额/扩权时再确认 | R05, R13 | 原子扣减 + 换号/提额/扩权强制重新确认 | `tests/unit/r05-grant-continuation.test.ts`, `tests/unit/r13-flow-managed-setup.test.ts` | 离线/受控 PASS；真机 `NOT_RUN` |
| 17 | 区分会员网页、Flow、开发者 API、模拟与本机处理，禁隐形扣费 | R03, R04, R18, R20–R29 | 渠道标签 + 禁止付费 API 回退与本机 0 积分分层 | `tests/unit/r04-aistudio-feasibility.test.ts`, `tests/unit/r18-flow-video-edit-scenes.test.ts`, `tests/unit/r20-aistudio-member-connector.test.ts` | 离线/受控 PASS；真实在线 `NOT_RUN` |
| 18 | 关栏、换页、刷新、重启后继续原任务，不依赖页面存活 | R01, R06, R12, R32 | SQLite 状态持久化 + 重开恢复焦点与任务进度 | `tests/unit/r06-submission-guard.test.ts`, `tests/unit/r12-colab-reuse-long-job.test.ts`, `tests/ui/r32-desktop-accessibility-matrix.test.ts` | 离线/受控 PASS；真机 `NOT_RUN` |
| 19 | 总览优先展示运行中机器、未决扣量与需要我做的事 | R06, R09, R11, R12 | P1 > P2 > P3 优先级告警（含 `RELEASE_PENDING`） | `tests/unit/r06-submission-guard.test.ts`, `tests/ui/r06-submission-guard-panel.test.ts` | 无头 Chromium PASS；真机 `NOT_RUN` |
| 20 | 暂停后续、核对失联提交、仅重试确认未提交项防双端双扣 | R06, R19, R31 | 6 阶段提交锁 + `assertEligibleForUnsubmittedRetry` | `tests/unit/r06-submission-guard.test.ts`, `tests/unit/r19-flow-assets-recovery.test.ts`, `tests/unit/r31-cross-platform-video.test.ts` | 离线/受控 PASS；真实平台 `NOT_RUN` |
| 21 | 自动复用本机 Colab 官方 CLI 读余额、速率、曲线与会话归属 | R02 | `hub_colab_native` + 5 态诊断 + 三态用量与归属 | `tests/unit/r02-colab-native-recognition.test.ts`, `scripts/verify-colab-readonly.ts` | **本机 0.8.1 只读 PASS**；云端写入 `NOT_RUN` |
| 22 | 干净 Windows 按需准备官方 0.8.1 与兼容环境，免配 PATH/终端 | R07 | `hub_colab_setup` 锁定 `0.8.1` + SHA-256 + 暂存回滚 | `tests/unit/r07-colab-managed-install.test.ts`, `tests/integration/r07-colab-setup-stdio.test.ts`, `tests/ui/r07-colab-setup-panel.test.ts` | 隔离受控 PASS；干净真机 `NOT_RUN` |
| 23 | 区分日志权限、登录失败、参数不兼容与未安装，便于精准修复 | R02, R07 | `log_not_writable` / `auth_required` / `incompatible` / `not_found` | `tests/unit/r02-colab-native-recognition.test.ts`, `tests/ui/r02-colab-recognition-panel.test.ts` | 本机只读 + 离线 PASS；真机 `NOT_RUN` |
| 24 | 单独批准一次有限额和回收安排的首次开停验证 | R08 | `hub_colab_verify` 独立授权、限额与后端复查 | `tests/unit/r08-colab-supervised-verify.test.ts`, `tests/integration/r08-colab-verify-stdio.test.ts`, `tests/ui/r08-colab-verify-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 25 | 按供应选 CPU/GPU/TPU、内存与时长后单独开机（免先交脚本） | R09 | `hub_colab_runtime` 无脚本独立开机与硬件筛选 | `tests/unit/r09-colab-daily-runtime.test.ts`, `tests/integration/r09-colab-daily-stdio.test.ts`, `tests/ui/r09-colab-daily-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 26 | 核对实际硬件、费率、实例归属与预计释放时间，发现偏差即示警 | R08, R09 | 实际规格回读对比 + 偏差告警与归属标记 | `tests/unit/r08-colab-supervised-verify.test.ts`, `tests/unit/r09-colab-daily-runtime.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 27 | 提前或到时释放自建实例并见后端复查，防后台持续扣 CU | R08, R09, R11, R12 | `verify_release` 复查后端 `sessions` + `RELEASE_PENDING` 持续提醒 | `tests/unit/r09-colab-daily-runtime.test.ts`, `tests/unit/r11-colab-script-notebook.test.ts`, `tests/unit/r12-colab-reuse-long-job.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 28 | 断线、睡眠、超时或重开时找回原实例，不多开不误停他人机器 | R09, R12 | 原编号找回 + 外部实例零误停（`externalReleaseCalls=0`） | `tests/unit/r09-colab-daily-runtime.test.ts`, `tests/unit/r12-colab-reuse-long-job.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 29 | 安全浏览、上传、下载、核验文件并独立授权 Drive 归档 | R10 | 真实 `0.8.1` `ls -s` 纯文本解析（未知元数据不伪造）+ `.part`+SHA-256 + 独立 Drive | `tests/unit/r10-colab-file-roundtrip.test.ts`, `tests/integration/r10-colab-file-roundtrip-stdio.test.ts`, `tests/ui/r10-colab-file-roundtrip-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 30 | 运行已核准 `.py`/`.ipynb`，查日志、错误定位与校验输出 | R11 | `hub_colab_script_r11` SHA-256 核验、脱敏日志、单元格定位与去向处置 | `tests/unit/r11-colab-script-notebook.test.ts`, `tests/integration/r11-colab-script-notebook-stdio.test.ts`, `tests/ui/r11-colab-script-notebook-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 31 | 可靠监督下运行长任务并按检查点断点恢复，防宿主关闭失控 | R12 | `hub_colab_long_r12` 心跳/检查点/余量 + 零重复阶段恢复 | `tests/unit/r12-colab-reuse-long-job.test.ts`, `tests/integration/r12-colab-reuse-long-job-stdio.test.ts`, `tests/ui/r12-colab-reuse-long-job-panel.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 32 | 把正在用的指定机器交给 Agent 并限定能否释放，零另开机 | R12 | 选择性实例移交（`newRuntimeCalls=0`、`keep_for_user` 保护） | `tests/unit/r12-colab-reuse-long-job.test.ts`, `tests/integration/r12-colab-reuse-long-job-stdio.test.ts` | 隔离假 CLI PASS；真实云端 `NOT_RUN` |
| 33 | 从 Flow 创作页按需安装、登录并自动返回编辑器 | R03, R13 | `hub_flow_setup` 隔离 `GFLOW_CLI_HOME` + 独立登录 + 自动返回 | `tests/unit/r03-flow-command-contract.test.ts`, `tests/unit/r13-flow-managed-setup.test.ts`, `tests/ui/r13-flow-setup-panel.test.ts` | 隔离 `--help` 实测 PASS；真实登录 `NOT_RUN` |
| 34 | 查看已核实账号、用量、限额、共享模型池与 24h 重置依据 | R13, R14 | 纯文本 `auth status` + 模型限次/共享池 + 未知跨设备余量诚实标注 | `tests/unit/r13-flow-managed-setup.test.ts`, `tests/unit/r14-flow-image-quota.test.ts`, `tests/ui/r14-flow-image-quota-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 35 | 按画幅、模型、张数生成文字图与参考图并按真实限次取回原件 | R14 | `hub_flow_image_r14` 真实 0.124.0 参数 + PNG/JPEG/WEBP 头与 SHA-256 校验 | `tests/unit/r14-flow-image-quota.test.ts`, `tests/integration/r14-flow-image-stdio.test.ts`, `tests/ui/r14-flow-image-quota-panel.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 36 | 批量生图保留成功张并按项恢复，单张失败不重跑整批 | R14 | 逐项落盘与失败项定向恢复（零整批重跑） | `tests/unit/r14-flow-image-quota.test.ts`, `tests/integration/r14-flow-image-stdio.test.ts` | 隔离假 CLI PASS；真实 Flow `NOT_RUN` |
| 37 | 连续改图、局部修改、放大、提层与导出 SVG，保原图与版本关系 | R15 | `hub_flow_image_edit_r15` 原图不可覆盖谱系 + SVG XSS 净化 | `tests/unit/r15-flow-image-edit-contract.test.ts`, `tests/integration/r15-flow-image-edit-stdio.test.ts`, `tests/ui/r15-flow-image-edit-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 38 | 按模型、时长、分辨率、数量与输入方式单独预估视频，拒未知价 | R16 | `hub_flow_video_t2v_r16` 真实 0.124.0 规格矩阵 + 变价/超预算拦截 | `tests/unit/r16-flow-video-t2v.test.ts`, `tests/integration/r16-flow-video-t2v-stdio.test.ts`, `tests/ui/r16-flow-video-t2v-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 39 | 用文字、图片、首尾帧或角色素材创建视频并校验真实规格成片 | R16, R17 | `hub_flow_video_t2v_r16` + `hub_flow_video_multi_r17` 四模式 + MP4 头校验 | `tests/unit/r16-flow-video-t2v.test.ts`, `tests/unit/r17-flow-video-multi-asset.test.ts`, `tests/ui/r17-flow-video-multi-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 40 | 延长、修改视频、提帧、排镜头并导出场景，分清本机 0 积分与云端 | R18 | `hub_flow_video_edit_r18` 顶层 `scene` 契约 + 本机/云端分层 | `tests/unit/r18-flow-video-edit-scenes.test.ts`, `tests/integration/r18-flow-video-edit-stdio.test.ts`, `tests/ui/r18-flow-video-edit-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 41 | 查找素材、复用角色并按原媒体编号补下载，零重生成不覆盖原件 | R19 | `hub_flow_assets_r19` 真实 `data media --check` / `data download`（区分视频/图片） | `tests/unit/r19-flow-assets-recovery.test.ts`, `tests/integration/r19-flow-assets-stdio.test.ts`, `tests/ui/r19-flow-assets-panel.test.ts` | 隔离受控 PASS；真实 Flow `NOT_RUN` |
| 42 | 在插件内连接 AI Studio 会员会话，零自建服务器，右栏直用 | R04, R20 | R04 生产门禁 + R20 无服务器 Named Pipe/IPC Native Messaging 连接器 | `tests/unit/r04-aistudio-feasibility.test.ts`, `tests/unit/r20-aistudio-member-connector.test.ts`, `tests/integration/r20-aistudio-member-stdio.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 43 | 上传与发送前核对站点、会话、账号、模型与计费，异常即停 | R04, R20, R21 | 发送前实时核对 + 付费项目/换号/未知状态硬阻断 | `tests/unit/r20-aistudio-member-connector.test.ts`, `tests/unit/r21-aistudio-chat-member.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 44 | 设模型与系统指令，在同一对话连续追问、停止与恢复得本轮真回 | R21 | `hub_aistudio_chat_r21` 连续追问、停止、恢复与本轮回读防串轮 | `tests/unit/r21-aistudio-chat-member.test.ts`, `tests/integration/r21-aistudio-chat-stdio.test.ts`, `tests/ui/r21-aistudio-chat-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 45 | 选图片与文档参与多模态对话，只上传指定内容 | R21 | 显式附件清单校验、路径/敏感拦截与零额外上传 | `tests/unit/r21-aistudio-chat-member.test.ts`, `tests/ui/r21-aistudio-chat-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 46 | AI Studio 用 Nano Banana 生图改图，保版本并区分 Flow 来源 | R22 | `hub_aistudio_image_r22` 锁定 `aistudio_web` + 版本谱系不可覆盖 | `tests/unit/r22-aistudio-image-edit-member.test.ts`, `tests/integration/r22-aistudio-image-edit-stdio.test.ts`, `tests/ui/r22-aistudio-image-edit-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 47 | 比较方案或选专用决策模型，见真实评分、依据与所用模型 | R23 | `hub_aistudio_reasoning_r23` 普通推理 vs 专门决策分列（禁伪造评分） | `tests/unit/r23-aistudio-reasoning-decision.test.ts`, `tests/integration/r23-aistudio-reasoning-decision-stdio.test.ts`, `tests/ui/r23-aistudio-reasoning-decision-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 48 | 设角色、音色与风格生成单人旁白与多人对白，试听保存音频 | R24 | `hub_aistudio_speech_r24` 台词保序 + WAV/MP3/OGG 校验 + 失败保原稿 | `tests/unit/r24-aistudio-speech-member.test.ts`, `tests/integration/r24-aistudio-speech-member-stdio.test.ts`, `tests/ui/r24-aistudio-speech-member-panel.test.ts` | 隔离 IPC PASS；**人工试听 `NOT_RUN`；R04 `BLOCKED`** |
| 49 | 录音转文字、纪要与带时间点字幕，回到原音核对并导出 | R25 | `hub_aistudio_audio_r25` `[0, durationMs]` 时间点校验、缺界标未知、SRT/VTT 导出 | `tests/unit/r25-aistudio-audio-member.test.ts`, `tests/integration/r25-aistudio-audio-member-stdio.test.ts`, `tests/ui/r25-aistudio-audio-member-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 50 | 按风格创作原创音乐与变体，试听保存真实音频 | R26 | `hub_aistudio_music_r26` 变体独立谱系 + 音频容器核验 + 零付费 API 回退 | `tests/unit/r26-aistudio-music-member.test.ts`, `tests/integration/r26-aistudio-music-member-stdio.test.ts`, `tests/ui/r26-aistudio-music-member-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 51 | 分析现有视频、提取分镜并生成新视频，分别得时间点与可播放件 | R27 | `hub_aistudio_video_r27` 分析/生成双轨分离 + MP4/WebM 头校验 | `tests/unit/r27-aistudio-video-member.test.ts`, `tests/integration/r27-aistudio-video-member-stdio.test.ts`, `tests/ui/r27-aistudio-video-member-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 52 | 按需使用搜索、JSON 输出、函数调用与代码执行，核验引用与禁扩权 | R28 | `hub_aistudio_tools_r28` 引用核验、Schema 校验、零自动执行本地写入/外联 | `tests/unit/r28-aistudio-tools-member.test.ts`, `tests/integration/r28-aistudio-tools-member-stdio.test.ts`, `tests/ui/r28-aistudio-tools-member-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 53 | 分别使用 Live、Build 与 Agents，得交互会话、原型与任务记录 | R29 | `hub_aistudio_experiments_r29` 三能力独立 + 硬锁设备/部署/发布 | `tests/unit/r29-aistudio-experiments-member.test.ts`, `tests/integration/r29-aistudio-experiments-member-stdio.test.ts`, `tests/ui/r29-aistudio-experiments-member-panel.test.ts` | 隔离 IPC PASS；**生产 R04 `BLOCKED`** |
| 54 | 三平台间用指定图片写旁白、配音、合成、取回并按权限释放 | R31 | `hub_cross_platform_r31` 4 阶段链路 + 断线/缺额零重复提交恢复 | `tests/unit/r31-cross-platform-video.test.ts`, `tests/integration/r31-cross-platform-video-stdio.test.ts`, `tests/ui/r31-cross-platform-video-panel.test.ts` | 隔离受控 PASS；**真实三平台 `NOT_RUN`；R04 `BLOCKED`** |
| 55 | 窄栏、明暗与系统缩放下键盘操作与中文输入不丢焦点草稿按钮 | R01, R32 | 原生四页 CSS + IME/焦点/选区保护 + 320–1000 px / 125%–150% 缩放 | `tests/ui/v03-native-four-tab-panel.test.ts`, `tests/ui/r32-desktop-accessibility-matrix.test.ts` | 无头 Chromium PASS；真机桌面 `NOT_RUN` |
| 56 | 查看脱敏诊断、修复组件、升级回退与卸载，保护工具产物与资源 | R30, R32 | `hub_components_r30` + 设置维护区 + 迁移封锁回退 + `RELEASE_PENDING` 守卫 | `tests/unit/r30-component-maintenance-rollback.test.ts`, `tests/ui/r30-settings-components-panel.test.ts`, `tests/plugin/r32-release-acceptance.test.ts` | 隔离受控 PASS；真机主环境 `NOT_RUN` |
| 57 | 逐项比对手动与 Agent 的真实结果、费用与资源去向，明示不可用项 | R32 | 本报告（18 项能力双入口矩阵 + 7 组验收 + 阻塞裁决） | `tests/plugin/r32-release-acceptance.test.ts`, `docs/tickets/R01-issue-49.md`..`R32-issue-80.md` | 自动化/脱敏核验 PASS；真机与线上 `NOT_RUN` |

---

## 3. 全部 7 组验收测试（Spec #48 Testing Decisions）分层矩阵

| 测试组 | Spec #48 验收范围 | 离线 / 受控自动化（含无头 Chromium） | 本机只读 / 真实契约 / 严格包校验 | 真实桌面 / 5 人试用 | 真实外部三平台在线实测 |
|---:|---|---|---|---|---|
| **第 1 组** | 干净环境、已有版本、依赖缺失、权限拒绝、断网、取消、重开、首次准备、原输入恢复、兼容升级与回退 | **PASS**：`r01-*`, `r02-*`, `r07-*`, `r13-*`, `r30-*`, `v25-*`, `lifecycle-*`, `r32-release-acceptance` | **PASS**：`agy plugin validate --strict --json`（0/0/0）、`verify-package` 0 敏感、`v4→v5` 与 `0.2→0.3` 隔离升级回退 | **`NOT_RUN`**（真机主环境安装升级） | **`NOT_RUN`**（干净真机联网安装） |
| **第 2 组** | 同一任务双端交叉操作、预算并发、撤销、切号、超限、跨工作区、失联重启；未授权/预估/拒绝零真实提交 | **PASS**：`r05-*`, `r06-*`, `v05-*`, `v06-*`, `v07-*`, `r31-*`（SQLite 跨进程并发锁、quoteOnly 屏障、6 阶段去重） | **PASS**：打包服务端 `ai-hub-server.mjs` stdio 多客户端实测 | **`NOT_RUN`** | **`NOT_RUN`** |
| **第 3 组** | Colab 按服务端会话确认创建、复用、文件往返、脚本输出、停止与释放；验证超时、休眠与非自建实例保护 | **PASS**：`r02-*`, `r07-*`..`r12-*`（`newRuntimeCalls=0`、`externalReleaseCalls=0`、`duplicateStageExecutions=0`、真实 `0.8.1` `ls -s` 文本解析） | **PASS**：本机真实 `google-colab-cli 0.8.1` 严格只读对照（`scripts/verify-colab-readonly.ts`，`mutatingCommandsExecuted=0`） | **`NOT_RUN`** | **`NOT_RUN`**（真实云端开停与 CU 扣费） |
| **第 4 组** | Flow 按真实程序定义独立核对生图与生视频、媒体文件校验、批量部分成功、原编号补下载、额度扣量与零重投 | **PASS**：`r03-*`, `r13-*`..`r19-*`（全按真实 `0.124.0` 契约校验，移除上游不存在的报价/分池/防重假参数） | **PASS**：隔离未登录真实 `gflow-cli 0.124.0 --help --json` 采样实测（`tests/fixtures/gflow-0.124.0-help-sample.json`） | **`NOT_RUN`** | **`NOT_RUN`**（真实 Flow 账号生图/生视频与扣分） |
| **第 5 组** | AI Studio 同会话两轮问答、阻止付费项目与切号，及附件、媒体、决策、工具与实验 9 类子项逐项复核 | **PASS（隔离 IPC）**：`r04-*`, `r20-*`..`r29-*`（零自建服务器 Named Pipe IPC + 生产默认 R04 严格 `blocked`） | **PASS（条款与路线核对）**：R04 5 条路线评估与 7 项最小核验矩阵 | **`NOT_RUN`**（人工主观试听亦 `NOT_RUN`） | **`BLOCKED / NOT_RUN`**（R04 门禁阻塞 + 7 项实测 `NOT_RUN`） |
| **第 6 组** | 跨平台执行、故障注入（断线/额度不足）与原任务零重复恢复、成果谱系与回收记录 | **PASS（隔离受控）**：`r31-*`（`flow=1, narration=1, tts=1` 零重复提交；生产默认受 R04 阻塞） | **PASS**：脱敏谱系导出 0 敏感命中 | **`NOT_RUN`** | **`NOT_RUN` / `BLOCKED`**（无独立三平台消费预算且受 R04 阻塞） |
| **第 7 组** | 桌面冷启动、连续唤起、关栏、换号、输入中刷新、320–1000 px、明暗、125%–150% 缩放；5 位陌生用户 10/30/90 秒试用 | **PASS（无头 Chromium）**：`r32-desktop-accessibility-matrix.test.ts` 与 `v03-native-four-tab-panel.test.ts` 完整覆盖视口、主题、缩放、IME、键盘与跨区切号 | **PASS**：`panel.html` 满足严格默认 CSP（`default-src 'none'`）与单文件体积约束 | **`NOT_RUN`**（真机 Antigravity 桌面与 5 位陌生用户 10/30/90s 试用） | N/A |

---

## 4. 18 项主能力及全部子项双入口核对矩阵（手动右栏 vs Agent）

> 说明：每一项均通过共享本地 Hub 服务提供对称能力。下表严格区分 **隔离自动化结果** 与 **真实线上/真机状态**，未测或受阻项一律如实标注。

| # | 平台 | 主能力与子项 | 对应工单 | 右栏手动路径（隔离验证） | Agent 路径（隔离验证） | 回执 / 扣量 / 释放与失败恢复 | 真实线上状态与发布结论 |
|---:|---|---|---|---|---|---|---|
| 1 | Colab | 本机识别、用量余额/速率/曲线与会话归属 | R02 | PASS（5 态诊断、三态用量） | PASS（同源 `hub_status`） | 脱敏只读回执；0 写入；0 扣量；外部实例只读保护 | 本机 `0.8.1` 只读 **PASS**；真机 UI **`NOT_RUN`** |
| 2 | Colab | 按需受管安装（锁定 0.8.1）、首次受监督开停与日常独立开停 | R07, R08, R09 | PASS（SHA-256、独立限额、多档位） | PASS（`hub_colab_setup` / `verify` / `runtime`） | 暂存回滚；实际硬件偏差拦截；全路径 `verify_release` + `RELEASE_PENDING` | 真实新机安装与云端开机 **`NOT_RUN`**（阻塞 GA） |
| 3 | Colab | 真实 0.8.1 文件浏览、上传下载往返与独立 Drive 归档 | R10 | PASS（`ls -s` 未知不伪造、`.part` 原子切换） | PASS（`hub_colab_files_r10`，禁越权开 Drive） | 往返字节 + SHA-256 回执；中断清理 `.part` 保原件；Drive 拒绝不影响本地传输 | 真实云端文件传输 **`NOT_RUN`**（阻塞 GA） |
| 4 | Colab | 已核准 `.py`/`.ipynb` 运行、指定实例复用移交与长任务断点恢复 | R11, R12 | PASS（SHA-256 核验、单元格定位、心跳检查点） | PASS（`hub_colab_script_r11` / `hub_colab_long_r12`） | `newRuntimeCalls=0`、`externalReleaseCalls=0`、`duplicateStageExecutions=0`；覆盖睡眠/重启/撤销/无检查点 | 真实云端运行与复用 **`NOT_RUN`**（阻塞 GA） |
| 5 | Flow | 真实 `0.124.0` 契约校验、按需安装登录与文字/参考图按模型生图 | R03, R13, R14 | PASS（剥离 Key/`.env`、按模型限次与共享池） | PASS（`hub_flow_setup` / `hub_flow_image_r14`） | PNG/JPEG/WEBP 头与 SHA-256 回执；24h 重置依据；未知跨设备余量诚实标注；批量部分失败按项恢复 | 隔离 `--help` **PASS**；真实登录生图 **`NOT_RUN`**（阻塞 GA） |
| 6 | Flow | 连续改图、局部修改、放大、提层与导出 SVG | R15 | PASS（原图谱系不可覆盖、SVG XSS 净化） | PASS（`hub_flow_image_edit_r15`） | 版本链 `v0→v1→v2`；越界修改/恶意 SVG 拦截；失败保原图 | 真实在线改图放大 **`NOT_RUN`**（阻塞 GA） |
| 7 | Flow | 文字/图片/首尾帧/角色参考四模式独立核价生视频 | R16, R17 | PASS（`omni-1.2*`/`veo-lite*`、`360p/720p`、`9:16/16:9`） | PASS（`hub_flow_video_t2v_r16` / `multi_r17`） | 独立规格核价（禁套图价）；变价/超预算拦截；MP4 容器头与 SHA-256 核验 | 真实在线生视频扣分 **`NOT_RUN`**（阻塞 GA） |
| 8 | Flow | 延长修改视频、本机 0 积分抽帧、顶层 `scene` 编排与导出 | R18 | PASS（本机 0 积分与云端步骤清晰分层） | PASS（`hub_flow_video_edit_r18`） | 场景清单 + 抽帧 SHA-256 回执；未核实剪辑命令不默认开放 | 真实在线延长修改 **`NOT_RUN`**（阻塞 GA） |
| 9 | Flow | 素材查找、角色复用与按原编号补下载（防重生成） | R19 | PASS（真实 `data media --check` / `data download`） | PASS（`hub_flow_assets_r19`） | 区分视频可补下与图片限制；`regenerateCalls=0`；不静默覆盖既有文件 | 真实远端媒体补下载 **`NOT_RUN`**（阻塞 GA） |
| 10 | AI Studio | R04 可行性门禁、R20 无服务器会员连接与 Gemini 连续多轮对话 | R04, R20, R21 | PASS（隔离 IPC：多轮/附件/停止/恢复） | PASS（`hub_aistudio_chat_r21`） | 生产默认 `R04_GATE_BLOCKED`；阻止付费项目与换号；零付费 API 回退；本轮回读防串轮 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 11 | AI Studio | Nano Banana 会员网页生图与连续改图（区分 Flow） | R22 | PASS（隔离 IPC：锁定 `aistudio_web`） | PASS（`hub_aistudio_image_r22`） | 不可覆盖原图谱系；与 Flow 同名模型严格分渠；生产默认受 R04 阻塞 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 12 | AI Studio | 普通推理与专门决策对比（真实依据与模型标明） | R23 | PASS（隔离 IPC：分列推理与决策示例） | PASS（`hub_aistudio_reasoning_r23`） | 评分与依据可溯源；不以 `Gemini Decision` 设发布门槛；生产默认受 R04 阻塞 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 13 | AI Studio | 单人旁白与多人对白配音（角色/音色/风格/保序） | R24 | PASS（隔离 IPC：WAV/MP3/OGG 容器校验） | PASS（`hub_aistudio_speech_r24`） | 台词保序；非破坏性版本化保存；失败/取消/换号保原稿；主观试听明确 `NOT_RUN` | **R04 `BLOCKED` / 人工试听 `NOT_RUN`**（阻塞 GA） |
| 14 | AI Studio | 录音转写、纪要与带时间点字幕导出 | R25 | PASS（隔离 IPC：`[0, durationMs]` 校验） | PASS（`hub_aistudio_audio_r25`） | 缺失/越界时间点标未知；支持 SRT/VTT/JSON 导出；原音定位回溯 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 15 | AI Studio | Lyria 原创音乐创作与变体管理 | R26 | PASS（隔离 IPC：变体独立谱系与音频校验） | PASS（`hub_aistudio_music_r26`） | 零付费 API 回退；变体不覆盖母版；失败保留草稿 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 16 | AI Studio | 视频理解分镜提取与视频生成双轨能力 | R27 | PASS（隔离 IPC：分析/生成严格分轨） | PASS（`hub_aistudio_video_r27`） | 时间点校验 + MP4/WebM 容器头校验；与 Flow Veo 严格区分渠道 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 17 | AI Studio | 搜索、JSON 结构化输出、函数调用与代码执行 | R28 | PASS（隔离 IPC：引用/Schema 校验与禁扩权） | PASS（`hub_aistudio_tools_r28`） | 模型提议工具调用不等于授予本地写入/外联权限；不兼容参数自动清理 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 18 | AI Studio | Live、Build 与 Agents 实验能力与硬安全边界 | R29 | PASS（隔离 IPC：三子项独立记录与硬锁） | PASS（`hub_aistudio_experiments_r29`） | 硬锁麦克风/摄像头/自动部署/自动发布；不把链接当作直连通过 | **R04 `BLOCKED` / 在线 `NOT_RUN`**（阻塞 GA） |
| 联动 | 三平台 | Flow 选图 → AI Studio 旁白/配音 → Colab 合成成片与回收 | R31 | PASS（隔离受控 4 阶段 + 总览卡片恢复） | PASS（`hub_cross_platform_r31` 双端接续） | 选图移交零扩权；断线与额度不足断点恢复零重复提交；外部 Colab 保留；完整谱系与回收清单 | **R04 `BLOCKED` / 真实三平台 `NOT_RUN`**（阻塞 GA） |

---

## 5. 桌面可读性矩阵与 5 位陌生用户试用记录

### 5.1 桌面交互、响应式、主题、缩放与输入法核验

| 验证项 | 无头 Chromium SEP-1865 自动化结果（`r32-desktop-accessibility-matrix.test.ts`） | 真实 Antigravity 桌面宿主人工走查 |
|---|---|---|
| 冷启动（空参直入全局工具箱）与连续唤起 | **PASS**（零报错、零重复任务、活动页稳定） | **`NOT_RUN`** |
| 换号与跨工作区切换（防迟到响应串区、保原归属） | **PASS**（草稿按账号隔离、跨区不串目录） | **`NOT_RUN`** |
| 关栏重开与输入中后台刷新（保草稿、保焦点、保选区） | **PASS**（重开恢复标签页与草稿，刷新零吞输入） | **`NOT_RUN`** |
| 中文 IME 合成输入（`compositionstart`/`compositionend`）与全键盘导航 | **PASS**（合成期间延迟 DOM 重绘，Tab/Enter/Escape 全可达） | **`NOT_RUN`** |
| 多宽度零横向溢出（`320 / 375 / 420 / 860 / 1000 px`） | **PASS**（全宽度 `scrollWidth <= clientWidth + 1`） | **`NOT_RUN`** |
| 明暗双主题与 `125%` / `150%` 系统缩放可读性 | **PASS**（明暗样式变量完整切换，缩放下主按钮可见零截断） | **`NOT_RUN`** |
| 日常四页零工程墙洁净度（`overview`/`colab`/`flow`/`aistudio`） | **PASS**（日常页零字面量 `NOT_RUN` 与工程矩阵，维护项集中于设置页） | **`NOT_RUN`** |

### 5.2 5 位陌生用户可用性试用（Spec #48 / Issue #80）

| 指标 | 目标门槛 | 当前状态 | 说明 |
|---|---|---|---|
| 用途识别时间 | ≤ 10 秒识别三平台用途与双入口 | **`NOT_RUN`** | 需 5 位未参与本项目开发的真实陌生用户在真机 Antigravity 桌面完成 |
| 找到下一步时间 | ≤ 30 秒找到目标用途的下一步动作 | **`NOT_RUN`** | 严禁用自动化脚本或开发者自测替代陌生用户认知试用 |
| 完成准备/本人确认时间 | ≤ 90 秒到达准备完成或本人确认（外部等待另计） | **`NOT_RUN`** | 需记录真实耗时与受阻点 |
| 独立完成率 | 至少 4 / 5 独立完成核心任务 | **`NOT_RUN`** | 当前实测人数 0 / 5 |
| 费用与停止辨认率 | 5 / 5 清晰说清费用归属与停止/释放方法 | **`NOT_RUN`** | 当前实测人数 0 / 5 |

---

## 6. 32 张子工单验收证据索引（R01–R32 · Issues `#49–#80`）

全部 32 份脱敏工单验收报告均已落盘至 `docs/tickets/` 并通过 `detectSensitivePatterns` 零命中扫描：

- **Wave 1（基础契约与可行性）**：[R01 (#49)](./tickets/R01-issue-49.md) · [R02 (#50)](./tickets/R02-issue-50.md) · [R03 (#51)](./tickets/R03-issue-51.md) · [R04 (#52)](./tickets/R04-issue-52.md)
- **Wave 2（授权与三平台连接地基）**：[R05 (#53)](./tickets/R05-issue-53.md) · [R07 (#55)](./tickets/R07-issue-55.md) · [R13 (#61)](./tickets/R13-issue-61.md) · [R20 (#68)](./tickets/R20-issue-68.md)
- **Wave 3（防重与组件维护）**：[R06 (#54)](./tickets/R06-issue-54.md) · [R30 (#78)](./tickets/R30-issue-78.md)
- **Wave 4 & 5（Colab 全链路）**：[R08 (#56)](./tickets/R08-issue-56.md) · [R09 (#57)](./tickets/R09-issue-57.md) · [R10 (#58)](./tickets/R10-issue-58.md) · [R11 (#59)](./tickets/R11-issue-59.md)
- **Wave 4 & 5（Flow 全链路）**：[R14 (#62)](./tickets/R14-issue-62.md) · [R15 (#63)](./tickets/R15-issue-63.md) · [R16 (#64)](./tickets/R16-issue-64.md) · [R17 (#65)](./tickets/R17-issue-65.md) · [R18 (#66)](./tickets/R18-issue-66.md) · [R19 (#67)](./tickets/R19-issue-67.md)
- **Wave 4 & 5（AI Studio 9 类工具）**：[R21 (#69)](./tickets/R21-issue-69.md) · [R22 (#70)](./tickets/R22-issue-70.md) · [R23 (#71)](./tickets/R23-issue-71.md) · [R24 (#72)](./tickets/R24-issue-72.md) · [R25 (#73)](./tickets/R25-issue-73.md) · [R26 (#74)](./tickets/R26-issue-74.md) · [R27 (#75)](./tickets/R27-issue-75.md) · [R28 (#76)](./tickets/R28-issue-76.md) · [R29 (#77)](./tickets/R29-issue-77.md)
- **Wave 6（复用长任务与跨平台成片）**：[R12 (#60)](./tickets/R12-issue-60.md) · [R31 (#79)](./tickets/R31-issue-79.md)
- **Wave 7（真实双入口总验收）**：[R32 (#80)](./tickets/R32-issue-80.md)
