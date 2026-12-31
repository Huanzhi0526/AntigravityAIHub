# AI Hub 项目交接

2027-01-01（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5

**0.4 阶段 01（原型与基线）已完成离线验收，准备进入阶段 02（共用交互与权限）。** 以 [GitHub #82 · 右栏打开即用、Flow 一键安装与 AI Studio 会员网页接入](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 为唯一开发规格，六个阶段在同一张工单依次推进，不拆分工单。基线包含已完成并关闭的[重构 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81)。

**当前进度与阶段 01 验证结论。**
- **0.3 五项基线问题定量复现完成**：在 `375×600` 隔离无头浏览器与打包服务端上实测记录 Colab 重复开机入口（两套表单分别位于 `y=576px` 与 `y=2158px`）、Flow 首屏长报告（`1570px` 命令检查卡与 `1645px` 限额表将提示词挤至 `y=3850px`）、默认安装器 `capability_unavailable`、总览快捷入口指向 9/9 受阻的 AI Studio（配音台词框位于 `y=1414px`）以及 Playground 按钮触发 `ui/open-link` 跳转外部系统浏览器。
- **0.4 四页高保真交互原型与矩阵验收通过**：已交付 [四页高保真交互原型](./方案附件/AI-Hub-0.4-高保真交互原型.html)、自动化验收矩阵 [stage01-prototype-matrix.test.ts](./tests/ui/stage01-prototype-matrix.test.ts) 与 [阶段 01 验收报告](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md)。覆盖总览 / Colab / Flow / AI Studio 四页及任务中心、设置诊断页，支持首次、日常、运行中、受阻、恢复、成功六类全局状态与任务六态区分；通过 `320 / 375 / 420 / 860 × 600` 首屏直达（核心输入与下一步主按钮均无需滚过说明）、明暗主题、键盘 `:focus-visible` 与弹窗焦点陷阱、中文 IME 组词保活、文件选取/拖放/粘贴、`125% / 150%` 缩放零溢出、跨账号深度隔离与撤权锁死验证。
- **产品代码与安全边界保持纯净**：阶段 01 未改动 `src/` 与 `plugin/` 生产代码，离线稿不参与打包；`npm run typecheck`、`npm run build`、`npm run validate:plugin`、包脱敏校验与全量 `npm test` 通过。未修改日常主配置，真实云端登录、上传、开机、生成与消费均为 `NOT_RUN`。

**下一步（阶段 02 开工入口）。** 推进 **02 共用交互与权限**：接续 #49、#53、#54 并直接复用 #81 已落地的 `project-scope.ts`、`readiness.ts`、`next-step-router.ts`、`DirectBudgetCoordinator` 与信任根分离成果，将 0.4 原型确认的导航、任务模型、来源选择器与作用域隔离落入正式面板与共享服务，扩展快速切项目/切号、迟到响应、撤权、重复点击、预算并发、关栏重开与中断恢复用例。旧票关闭不代表已实测，禁止重复造轮子。

**0.3 工单已归档。** GitHub 回读确认 #48 及 30 张子工单均以 `not_planned` 关闭。原 23 张受阻（含总单）、8 张待实测已移除活动标签，票首注明原状态和接续阶段，原文、验收记录及原生依赖保留。#50、#52、#81 仍为 `completed`。GitHub 将 #48 显示为 32/32（100%），其中只有两张子工单按原范围完成。#52 仅完成可行性评估。仓库仅余 #82 开放，标签 `ready-for-agent`，无评论和原生阻塞依赖。

**Gemini 接手资料。** 本次在 `8b4386d` 基础上整理 [项目约定](./AGENTS.md)、本交接、[讨论稿](./AI-Hub-0.4-右栏与首次使用讨论稿.md)、[离线交互示例](./方案附件/AI-Hub-0.4-右栏讨论稿.html)、[会员接入调研](./docs/AI_STUDIO_0.4_RESEARCH.md)与[第三方说明](./THIRD_PARTY_NOTICES.md)。拉取 main 后用浏览器直接打开 HTML，试用四页操作顺序。示例使用模拟数据，刷新即清空。临时验证插件与回执不入库。未修改产品代码，本轮构建、回归、安装及新增平台实测均为 `NOT_RUN`。

交接资料检查通过。六个文件未命中常见凭据或个人路径模式，31 处相对链接目标存在，原型内联脚本语法通过。本次未重新走查交互。

### 2026-12-31 独立验证（截至 18:33）

**独立右栏验证已完成**。用户指定 Helium，授权少量宿主与会员用量，禁止付费 API。用户亲自信任项目。临时插件严格校验和离线回归通过（通用图标提示）。[两项实测](./docs/AI_STUDIO_0.4_RESEARCH.md)通过。纯消息回传 3.445 秒，一次真实 AI Studio 网页短文本经当前对话、内置浏览器、MCP 回写至右栏 87.989 秒。网页结果、对话、文件和面板逐字一致，未选 API Key，精确扣量未核实。回传后用户取消 Drive 保存提示以便核对。临时插件已移除，测试进程确认退出。保留本机 `tmp/hub04-check` 下源码、归档与 receipts，禁止重投。未改日常 AI Hub。独立后台对话和生产适配未验证。

### 2026-12-31 较早的 0.4 调研阶段（截至 18:17，后续验证见上）

- 0.4 已确定 Flow 首次使用一键安装、反重力原生风格与专业工具布局。AI Studio 优先评估内置浏览器使用本人会员网页额度，外部扩展备选。用户接受少量 Flash 用量，本次指定 Helium。独立对话「Browser Test And Status Check」一次请求成功调用内置浏览器，随机码与测试服务记录一致，Playground 只读检查通过。已关闭临时服务，保留测试对话及内置页面。0.3 右栏链接实际打开 Edge，已关闭该新增标签页。详见[实测证据](./docs/AI_STUDIO_0.4_RESEARCH.md)。精确用量未核实，右栏自动派发和接收、会员生成及扣量 NOT_RUN。
- 实机通过 Computer Use 查看总览、Colab、Flow 图片、AI Studio 列表、实验与语音页，已回到总览。复现重复开机表单、Flow 首屏安装不可用及命令明细挤占编辑器、AI Studio 九项受阻。未走查全部子页。
- Chrome + playwright-core 本地打开示例，在 320、375、420、980 × 700 验证模拟连接、图片与视频切换、提示词保留、试开后规格保留、开关机与暂存配音稿，主操作均在视口内。仅为离线示例。本轮项目构建、全量测试、安装与云端执行均为 NOT_RUN。

| 位置 | 本次核对结果 |
| --- | --- |
| GitHub `main` | 已核对远端包含重构代码 `4f94d0f` 和[验收文档 `751f17e`](https://github.com/Huanzhi0526/AntigravityAIHub/commit/751f17e4ee4489b49480e1fd6994c18b4a762a9d)。#81 已按 `completed` 关闭，未发布 Release。 |
| 本地安装包 | `dist/ai-hub-0.3.0.zip` 已构建并校验，SHA-256 以 `c27390e0` 开头。由用户自行安装，构建产物不入库。 |
| 日常安装 | 17:48 只读核对安装目录，ZIP 内 7 个文件的 SHA-256 均与已安装文件一致（新包 `c27390e0…`）。13:04 的旧包记录已过时。 |

## 0.3 与 #81 验收边界（历史记录）

- Codex 本次重建并校验安装包，复跑上轮 Flow 余额、视频编辑对账和 Colab 验证归属三组问题，8/8 场景、10/10 集成测试通过。Gemini 另记录了六轮子代理审阅及全仓 597/597 通过。命令、完整哈希与证据见 [#81 验收报告](./docs/REFACTOR_ACCEPTANCE_ISSUE_81.md)。
- 0.3 正式包的真实登录、上传、开机、生成、扣量、释放、完整桌面走查、试听和 5 人试用当时为 `NOT_RUN`。AI Studio 会员执行当时为 `BLOCKED`（#52、#68）。#55、#61 的真实下载与交互登录，以及 #80 总验收的历史证据见 [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 与[默认接入复核](./docs/RELEASE_ACCEPTANCE_0.3.md)。后续验收转到 #82。

## 新会话接手

1. 读 [AGENTS.md](./AGENTS.md)，运行 `git status -sb`、`git log -n 5 --oneline`，核对 GitHub 与工作区。不要合回 `archive/local-03-before-sync`。
2. 重读 [#82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 全文与 [阶段 01 验收报告](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md)，从 **阶段 02（共用交互与权限）** 继续推进，严格复用 #81 已有领域模块。
3. 按 #82 的顺序实施（02 → 03 Colab → 04 Flow → 05 AI Studio → 06 整体验收），每个平台完成后从实际打包的右栏和 Agent 验收。重点核对安装后免重启、独立后台派发、结果归属和中断恢复。此前验证授权已用完，不沿用到生产开发或新实测。变更日常配置、登录、上传、开机、消费和发布须另行授权。

[安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
