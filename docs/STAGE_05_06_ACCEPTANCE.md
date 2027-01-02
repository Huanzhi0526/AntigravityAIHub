# #82 阶段 05–06 独立复核

2027-01-01，Windows，Node 24.16.0，SQLite v5。基线 189f64d，未推送，阶段 06 已恢复本地开发，完整验收待与用户共同进行。当前包仍沿用 0.3.0，须用 SHA-256 区分构建。

## 01–04 复核

远端 main 为 9d49b49，#82 无评论，无原生 blocked_by。核对 32362a4、1eb99f7、37164ab、189f64d 的提交顺序，原始包重新构建得到 27af1311843057f9… 。核对原型基线、正式打包入口、Colab 安装器、Flow 热绑定和任务账本。前次 606/606 为前任记录。首次独立并发复跑 6/9，出现 Flow 改图产物缺失、Colab 试开按钮超时、Windows 临时目录清理失败。改为项目内临时目录并发 2 时为 8/9，Colab 安装确认失败。这些现象不据此归为同一原因。真实三平台与安装授权未沿用。

## 05 内置浏览器

- 复用 MCP Apps、ScopedTaskLedger 和三个来源选择器。九项用途可直接保存本机草稿。按用途保留输入、参数与所选素材，切换范围清空编辑状态。旧版工具与诊断按需展开，移除 AI Studio 普通外链。会员额度与宿主用量均未知，不显示虚构余额。
- 仅在用户点击和有效策略下发起一次只读检查。默认请求后台新对话，当前对话另选。对话直接建单还需已有 grantId。共用 browser_check / browser_report，三分钟回执期限，报告只接受枚举。宿主消息中无正文、文件和账号。用户停止只会关闭回执，不保证宿主中止。未独立核实宿主是否遵守后台目标或内置环境，宿主用量不明。未引入外部桥，依据见[第三方说明](../THIRD_PARTY_NOTICES.md)。
- 离线覆盖登录、已选密钥、账号变化、超额、身份未知、Drive、升级、内置环境不可用、会员观察，覆盖重复、错令牌、停止及服务重启。通过正式包传递受控观察值，未测真实 DOM 识别。普通派发、伪造成品及把未共享草稿改派到另一平台均被拒绝。不得把宿主观察作为生成许可。
- **BLOCKED** 目前尚无独立可信的内置环境、会员身份、计费、模型与当前工具证明，平台自动操作许可未核实。生产不提交生成，不调用开发者 API。旧版 R04/R20 扩展检查仅作旧路线诊断。后台消息已请求并收到回报，独立新对话及其浏览器环境未证实。同一会话两轮、附件、生成、媒体取回与试听、弹窗恢复、按钮到回传分段耗时及真实用量均为 NOT_RUN。历史短文本试验不能补足这些证据。
- 复测使用 `npm run build` 后运行 `node --import tsx --test tests/integration/stage05*.test.ts tests/ui/stage02*.test.ts`。面板由本机隔离浏览器承载，宿主消息由测试页接收。选定对话、图片、配音、音频，在 320 / 375 / 420 / 860 × 600 检查保存按钮与横向溢出。本轮只读授权已使用，后续实机复测需另获授权。

## 05 桌面只读检查与修复（2027-01-01 UTC+8）

- 使用 Hub05ReadOnly 临时项目，七文件中插件描述和 MCP 配置为隔离标识与专用目录调整，面板及服务端与 b0093e10bd8800ee… 构建逐字节一致。用户自行建立原对话，在隔离库本人核准 v1，仅启用 AI Studio 普通网页分析，default 三项上限为零。没有改变日常主配置。
- **只读回传通过**。右栏点一次「后台检查一次」，未重试、未选当前对话。隔离库仅一条 browser_check，18:10:33.423 建单，18:11:39.696 成功写回，相差 66.273 秒，单次回执令牌已清空。右栏自动显示宿主报告的会员页面观察，原对话前后均两条消息。该耗时仅覆盖建单到入库。未看到独立新对话条目，未独立观察网页或核验实际浏览器、账号、权益、模型、扣量。不据此解锁生成。未授权或执行登录、上传、API 调用或生成。
- 已关闭面板，移出项目插件、移除空目录，停止且复核隔离服务未重启。日常实例保留。仅本地忽略目录 tmp/hub05-tested-20270101 与 tmp/hub05-local-state-closed-20270101 留档。后者保留隔离策略记录，切勿恢复为活动库、复用授权、提交或分发。用户的项目及原对话保留。
- **回传后的离线修复**。请求中说明尚未确认打开网页，超时渲染核对提示，停止或回传后隐藏旧等待文本。增加模拟面板的停止断言。最终 ZIP SHA-256 为 `97cd9e172efbc118ab03b690cb7e0857d57103b356fa64c3cf88b436c96cc408`，通过类型检查、构建、目录及 ZIP 严格校验、七文件清单核验和定向 2/2。最终包重跑 05 集成及 24 个相关 UI 文件，26/26 通过（并发 3，52.4 秒，tmp/05-final26.log）。未重复实机检查。
- 前一全仓回归 258 套 606/607，01–04 相关用例最终通过。唯一失败为 T15 跨平台交付卡片 15 秒超时，见 tmp/06-full.log。此轮未继续阶段 06，也未对最终包再跑全仓。
- 后续先查宿主可提供的独立环境及计费证据。若仍只能得到 Agent 观察，保持生成关闭。未取得另行授权前不再发消息。

## 06 本地开发与联测准备（2027-01-01 UTC+8）

- 复用 R30 组件维护、V25/T18 安装与回退、R31 四阶段成片、R32 能力目录与双入口验证。没有改动 SQLite 版本或增加依赖。阶段 05 的实机数据不计入本轮。
- 升级与卸载盘点兼容缺少扩展表的旧库。新增 v5 范围任务的排队、运行及待核对记录，保留尝试标识，不带提示词、选中路径、回执令牌。项目暂停后禁止新派发与成片后续执行，已发任务可以停止接收。相关实现见 `src/lifecycle/uninstall-guard.ts`、`src/storage/dispatch-state.ts`、`src/worker/scoped-task-ledger.ts`。
- `src/workflow/cross-platform-video-r31.ts` 及 Hub 入口按项目和已绑定账号核对，撤销后阻止新步骤。显式选图、接续重验摘要，阻止替换合成脚本、实例、硬件、归属和回收方式。保护同一服务实例内并发接续，重复已完成单步不会误报整片完成，导出独占写入。未证明跨进程并发互斥。生产会员执行仍被拦截，离线音视频仅验证受控流程。
- 右栏总览展示快照内多条成片任务（最近至多十条），按编号核对所选素材名与短摘要，导出返回的脱敏清单可在对应卡片复制。切换范围清空。面板联动测试为离线渲染，真实桌面操作待联测。
- T15 此前全仓回归遇到交付卡片超时，单跑还见过导入等待超时。测试改为定位已启用的核对按钮后发送 Enter，导入及交付等待上限改为 30 秒和 45 秒，保留交付、释放、键盘、窄栏及 CSP 断言。进程和服务器关闭后再清理。工作区临时目录复跑通过，未分离出唯一原因。
- 前一轮 `tmp/06-target.log` 32/32。候选包 `dist/ai-hub-0.3.0.zip` SHA-256 `c92bc46b2ec9b78ead705b053e849f5251580a4dee8bfa31f9bdbbfaa6bf95fa`。类型检查、构建、目录、ZIP 严格校验及七文件清单通过。阶段专项 33/33（14 套，88.05 秒，tmp/06-final.log），覆盖 T15 交付、暂停前后盘点和断线接续。补测 stage02、V01、V08 双入口授权、私有草稿与选中交接 4/4（tmp/06-scope.log）。
- 复跑时在仓库 PowerShell 将本进程 TEMP、TMP 设为已创建的仓库 tmp 绝对路径。执行 `npm run typecheck`、`npm run build`、`npm run validate:plugin`，然后执行

```powershell
node --import tsx --test --test-concurrency=2 tests/integration/stage05*.test.ts tests/unit/r3[01]*.test.ts tests/unit/lifecycle-manager.test.ts tests/unit/v25*.test.ts tests/integration/r3[01]*.test.ts tests/integration/*lifecycle*.test.ts tests/ui/r3[012]*.test.ts tests/ui/lifecycle-panel-bridge.test.ts tests/plugin/r32*.test.ts tests/ui/workflow-three-platform-panel-bridge.test.ts
```

### 与用户联测时

1. 先核对候选包指纹，在另行授权的隔离环境检查安装、升级和回退。保留备份，确认旧任务可核对、不重投。
2. 建两条任务，只选指定素材，查看双入口归属、清单和撤销效果。先用受控数据演练末步断线，恢复后核对上游计数不变。
3. 18 项目录仅有离线核对。逐项记录实机入口、子功能、费用、停止与回收，独立记录网页与宿主用量。真实平台、试听、5 人试用和整版验收均为 NOT_RUN。按 #82 单列外部等待、10/30/90 秒及至少 4/5 独立完成，全部能说明费用和停止方式。未获授权不得登录、上传、开机、消费或更改日常配置。

## 2027-01-02 15:36 · Colab 联测修复

- 原候选包的 V100 标注不支持但可选，桌面取消未落库。原隔离提案已通过离线面板取消，开停命令为零。修复在日常及备用表单禁选不支持的规格，拦截异常选择。提案顶部单独显示取消按钮，生成后定位到提案，取消后定位到反馈。面板绑定项目、会话并丢弃跨范围响应，切换提案清除勾选。服务端仅允许取消未批准且未开机的提案，预检后再次核对原提案有效性。
- 涉及 src/panel/views/colab*.ts、src/panel/main.ts、src/panel/state.ts、src/adapters/colab/supervised-verify.ts。补充 stage03 面板与 r08 单元测试。类型检查、构建、严格校验通过，模拟 CLI 17/17 通过（tmp/06-col-tests.log）。复跑用 `node --import tsx --test --test-concurrency=2 tests/unit/r08-colab*.test.ts tests/unit/r09-colab*.test.ts tests/ui/stage03-colab-first-screen-panel.test.ts tests/ui/r08-colab*.test.ts tests/ui/r09-colab*.test.ts`。
- 修复包 SHA-256 `72a32c2fc493c2360338eb5f5c93d2992c707772018d19fd407ffbc037b1ae96`。Hub06Joint 副本仅插件描述及 MCP 配置与 ZIP 有差异，严格校验通过。未改日常配置。未实机开停，未重跑全仓。修复时桌面复测尚未进行，重点检查 V100 禁选、窄栏取消可见、一次取消后隔离库为 cancelled 且开停计数均 0。不得触发批准。

## 2027-01-02 15:42 · Colab 桌面复测

确认 Hub06Joint 两个 bin 文件与 72a32c2fc493c236… 安装包一致。原对话只有日常实例，用户自行发消息后隔离实例启动，打开次数由 3 增至 4。桌面下拉列表 V100 为 disabled，其他五项可选。保留 T4，打开一次验证提案，批准按钮禁用。隔离库确认新增 proposed 后，单击顶部「取消（零开机）」，提案消失，状态和提示均显示已取消。两条记录（含上轮）均 cancelled、未批准，new/stop 次数均为 0，自建、日常实例、远端资源归属及核验证据均 0。两项通过，未解锁日常执行。仅验证此次桌面取消路径，实际开停 NOT_RUN。

## 2027-01-02 15:46 · Flow 首次使用（安装前桌面走查）

- 复用 Hub06Joint 已核实的隔离实例。PATH、常见 uv 安装位置与隔离目录未发现 gflow.exe，面板显示未装，隔离库 compatibleExistingDetected=false。只覆盖未安装分支，已有工具复用 NOT_RUN。
- 图片页可见提示词、参考图、模型、比例、数量及预估。视频页可见文字、图片、首尾帧、角色/素材参考四种输入和核价入口。编辑页无原素材时执行编辑与视频延长等按钮禁用。只查看选项，没有提交。
- 首次点击「安装并连接 Flow」打开说明，显示非官方第三方风险、gflow-cli 0.124.0、Python 3.13、预计约 185 MB、隔离位置及移除方式，提供确认安装和取消保留草稿两个按钮。保留图片页空草稿。隔离库 phase=disclosed、disclosureAcknowledged=false、managedInstalled=false，受管目录文件数 0，图片、批量图片、视频、Flow 范围任务、jobs 记录均为 0。未安装、登录、核价、上传或生成。
- 待修：图片下拉允许选择 imagen-4，限次说明标明 0.124.0 未列出。视频主表单只有 veo-3-fast、veo-3、veo-2，文字生成允许选 1080p，与同页下方及 src/adapters/flow/video-contract-driver.ts 的模型和分辨率不一致。建议检查 src/panel/views/flow.ts、flow-video-limits.ts、src/panel/state.ts 及提交路径，确保只提供对应命令支持的选项并避免静默替换。未尝试实际提交，不能断言服务端结果。

## 2027-01-02 15:55 · Flow 选项修复（仅离线）

- src/adapters/flow/video-options.ts 供驱动和面板共用，src/panel/flow-options.ts 在契约范围内按输入和模型筛选。图片支持 nano2、nano3、nano2-lite、nano2.1，策略补齐 2.1。视频支持 omni-1.2-flash、omni-1.2、veo-lite、veo-lite-lp，直出 360p / 720p。参考图不列 Lite，Lite 时长只列 5s / 8s。保留历史记录兼容，失效选择提示重选。
- flow.ts 和 flow-video-limits.ts 共用模型、时长、分辨率、画幅。main.ts、state.ts、types.ts 移除重复状态，变更后旧核价失效。策略提示不再推荐旧规格。
- npm run typecheck、npm run build、npm run validate:plugin 通过。dist/ai-hub-0.3.0.zip SHA-256 为 48d81f675890c00e60d417a9c0b701ebfcc5b408d73f9c1a9743dd6e7006442d。node --import tsx --test --test-concurrency=2 tests/ui/v13-flow*.test.ts tests/ui/v15-flow*.test.ts tests/ui/r16*.test.ts tests/ui/r17*.test.ts tests/ui/stage04*.test.ts tests/ui/flow-video-panel-bridge.test.ts tests/unit/flow-panel-options.test.ts tests/unit/r14*.test.ts tests/unit/r16*.test.ts 通过 21/21，含旧草稿、双向切换和重新核价，使用模拟执行器。日志 tmp/flow-fix-*.log。全仓本轮 NOT_RUN。
- Hub06Joint 的 panel.html 和 ai-hub-server.mjs 与 tmp/hub06-colab-fix/plugins/ai-hub/bin 哈希一致，未替换。下一轮待授权切换隔离版后检查图片四项、视频两处选项同步、参考图及 Lite 限制，停在安装确认前。桌面复测、实际安装、登录、上传、生成均 NOT_RUN。

## 2027-01-02 16:11 · Flow 选项修复桌面复测

- 经用户同意后仅停止 `Hub06Joint` 旧隔离服务进程（日常主服务保持运行未触碰），将旧 `bin/` 与原隔离库备份至 `tmp/hub06-flow-fix/before-bin` 与 `tmp/hub06-flow-fix/before-state`。复验 `dist/ai-hub-0.3.0.zip`（SHA-256 `48d81f675890c00e60d417a9c0b701ebfcc5b408d73f9c1a9743dd6e7006442d`，`valid: true, sensitiveHits: 0`）并解压至 `tmp/hub06-flow-fix/plugins/ai-hub`，仅替换 `tmp/Hub06Joint/.agents/plugins/hub06joint/bin/ai-hub-server.mjs`（`ce1cc67258d6451b6e34e63fe52f96a2758d2c81bb1676c5f08a856cd2c3b6e8`）与 `bin/panel.html`（`57accd78077e3817c07c9beee9fa077526776635ed1ab5a9d5a0e5b365e4e3a1`），保留定制 `plugin.json`、`mcp_config.json` 与 `tmp/hub06-joint-state`，`agy plugin validate --strict --json` 零发现通过。
- 用户在 `Hub06Joint` 桌面对话打开右栏 AI Hub 并切至 Flow 页；后台核实新隔离服务进程拉起，隔离库 `sessions.open_count` 由 4 增至 5（`active_tab = "flow"`, `state_version` 13 → 14）。因当前会话无桌面窗口级截屏/点击工具，由用户在真实反重力右栏操作核对、Agent 同步审计隔离进程与 SQLite 落库。
- 桌面核对通过项：① 图片模式下拉仅列 `Nano Banana`、`Nano Banana Pro`、`Nano Banana Lite（nano2-lite）`、`Nano Banana 2.1（nano2.1）` 四项，`imagen-4` 已移除；② 视频模式（文字生成）下拉仅列 `omni-1.2-flash`、`omni-1.2`、`veo-lite`、`veo-lite-lp` 四项，旧 `veo-3-fast / veo-3 / veo-2` 已移除；③ 直出视频分辨率仅列 `360p`、`720p`（`1080p` 不在直出列表，卡片注明仅用于放大）；④ 视频主编辑区与下方「5 维独立控费」卡片参数双向实时同步，变更后提示旧核查失效；⑤ `veo-lite / veo-lite-lp` 时长仅列 `5s / 8s`，切到「角色/素材参考」时自动过滤两款 Lite 模型；⑥ 从非 Lite `6s` 切到 Lite 或从 Lite 切到「角色/素材参考」时，下拉保留 `（请重新选择）` 禁用占位、显示黄色重选告警并将「按规格核价」「核查 5 维上限」置灰禁用，无静默回退。
- 复测后隔离库审计：`flow_managed_setup` 仍为 `phase = "disclosed"`、`disclosureAcknowledged = false`、`managedInstalled = false`，`managed-tools` 目录不存在（0 文件）；`jobs`、`task_plans`、`direct_budget_reservations`、`flow_image_items`、`flow_image_batch_items`、`flow_video_items`、`flow_video_draft_previews`、`project_policies`、`authorization_grants` 均为 0。
- 未测与受阻边界：从数据库加载历史持久化淘汰草稿（如 `imagen-4` / `veo-3` / `1080p`）后的桌面重开渲染（离线单测已覆盖）、Flow 实际安装确认、交互登录、在线核价、素材上传、图片/视频真实生成与最新包全仓 `npm test` 仍为 `NOT_RUN`；AI Studio 会员真实执行仍为 `BLOCKED`。

## 2027-01-02 16:17 · 总览、AI Studio 九类工作台与受控素材选择器桌面走查

- 复用 `Hub06Joint` 已加载 `48d81f675890c00e…` 构建的隔离实例（`sessions.open_count = 5`, `active_tab` 切至 `aistudio`, `state_version` 升至 `18`）。
- 桌面核对通过项：① 总览「直接进入表单」仅展示 `Colab 算力开机`、`Flow 生成图片`、`Flow 生成视频` 三项，不推荐受阻 AI Studio 项；② AI Studio 目录页九类用途均标注「本机草稿」，顶部关键词搜索过滤与清空恢复正常，首屏无外部浏览器跳转链接，旧版通道诊断默认折叠；③ 进入「生成与编辑图片」子工作台显示「仅本机」与主按钮「保存本机草稿」，点击「选择素材」打开受控素材选择器（Source Picker）弹窗，六类媒体筛选标签切换与关闭正常；④ 输入 `联测图片草稿` 并将画幅改为 `16:9` 点击保存后，返回目录重新进入原样保留。
- 隔离库审计：新增 `stask_4412da2a1debb1d2`（`project_id = proj_000000000000`, `account_alias = unbound`, `platform = aistudio`, `tool_id = image`, `model_id = Nano Banana`, `params_json = {"model":"Nano Banana","ratio":"16:9","editor":"studio04"}`, `status = draft`, `shared_with_agent = 0`, `attempt_seq = 0`, `receipt_nonce = null`, `host_model_calls_used = 0`），`hub_scoped_task_receipts = 0`，`jobs = 0`。未展开或触发后台只读检查，零宿主消息，零外部上传。
- 未测与受阻边界：在获准目录已放置真实图片/音频文件下的拖放、粘贴与缩略图内联预览（仅离线 Chromium 测试已覆盖，桌面本次为空候选列表走查），以及 AI Studio 会员真实生成、连续两轮问答与配音试听仍保持 `BLOCKED` / `NOT_RUN`。

## 2027-01-02 16:26 · 设置页诊断/维护桌面走查与独立隔离升级回退演练

- **独立隔离 CLI + 正式包服务端演练**（`tmp/hub06-lifecycle-drill` 与 `tmp/hub06-lifecycle-drill-inflight`，零触碰日常配置与 `Hub06Joint` 活动会话）：安装 `48d81f675890c00e…` 后通过正式包 stdio 建立在途 v5 `hub_scoped_tasks` 任务与含敏感词草稿，执行 `lifecycle-cli.mjs preflight-uninstall` 与 `prepare-upgrade`。实测确认：在途范围任务与尝试标识（`#1`）被完整盘点，输出及备份清单中 0 提示词原文、0 路径、0 回执令牌泄露；项目派发暂停生效，重连正式包服务端验证新派发被 `POLICY_CONFLICT`（`项目已暂停派发，未创建新请求`）拦截而已有任务仍可停止；在途任务未停止时执行 `rollback` 自动采用 `preserve_live_ledger_no_blind_overwrite`，保留 1 个未决任务（`attempt_seq = 1`）、重复执行次数为 0，并保持暂停待启动对账。
- **桌面设置页走查**（`Hub06Joint` 隔离实例，`active_tab = "settings"`, `state_version` 18 → 26）：用户在右栏依次核对「诊断」（面板实时连接已连接、服务 `v0.3.0`、Colab `v0.8.1` 版本匹配、Flow `gflow-cli` 未安装、导出脱敏诊断提示 0 凭据/0 提示词原文/0 跨项目/0 敏感路径）与「维护」（预览安全清理显示磁盘用户素材零删除并取消、刷新维护预检显示 `v0.3.0 · Schema v5` 与外部凭据零触碰、三平台受管组件维护列出 Colab 保留自装且移除受管禁用、Flow 未安装且移除受管禁用、AI Studio R04 阻塞保护）。
- **隔离库审计**：`diagnostics_cleanup_previews` 新增 1 条未消费预览记录（`preview_token = cln_d11af0b17db9bc90`, `consumed_at = null`），`jobs = 0`，无任何磁盘文件或外部凭据被删除。
- **未测边界**：真实 0.1.0（v4）历史生产库到 0.3.0（v5）的真实主环境迁移（主环境未获授权改动，仅隔离演练与单测覆盖）。

## 2027-01-02 16:39 · 跨平台分步成片（R31）双入口归属、撤权与桌面总览续跑联测

- **独立隔离双入口安全矩阵**（`tmp/hub06-r31-drill`，正式包 stdio）：同目录放置 `shot_a.png`、`shot_b.png` 与未选中的 `unselected_secret.png`，分别创建两条流水线。验证跨项目读取被 `PROJECT_NOT_FOUND` 拒绝；调用 `hub_policy (action: "revoke")` 撤销授权后，`hub_app_cross_platform_r31` 与 `hub_cross_platform_r31` 双端执行 `resume` 均被 `AUTH_REQUIRED` 阻断且前 3 步成果保留；恢复授权续跑后四步提交计数为 `[1, 1, 1, 1]`，导出清单仅含 `shot_a.png`（`shot_b.png` 与 `unselected_secret.png` 零出现）；切换项目绑定账号至 `acct_beta` 后，双端访问原账号任务均返回 `ACCOUNT_MISMATCH` 且不泄露原素材名。
- **桌面总览双任务展示、断点续跑与脱敏清单核对**（`Hub06Joint` 隔离实例，`active_tab = "overview"`, `state_version` 26 → 27）：在 `tmp/hub06-joint-state/outputs/` 放置本地合成测试图 `shot_01_selected.png`、`shot_02_selected.png` 与未选中的 `shot_03_unselected_private.png`，建立 `r31_joint_demo_a`（`executionTier = "isolated_controlled"`，Agent 推进阶段 2~3 后在阶段 4 模拟断线暂停 `3/4`）与 `r31_joint_demo_b`（`1/4`）。用户在桌面右栏总览页核对两张卡片同时呈现、明确标注「受控隔离演练 · 线上实测待完成 · 人工试听待完成」，展开「核对已选素材」各自仅含选定单图；在桌面点击 `r31_joint_demo_a` 的「从断点继续」完成 `4/4`，点击「导出谱系清单」在卡片内展开可复制脱敏 JSON 文本框。
- **隔离库审计**：`r31_joint_demo_a` 落库 `status = "completed"`，`actors_used_json = ["panel","agent"]`（阶段 1 `panel`、阶段 2~3 `agent`、阶段 4 `panel`），四阶段 `submission_count` 严格为 `1 / 1 / 1 / 1`（上游零重跑），受控 MP4 `final_video_openable = 1`（SHA-256 `26fb0158d40cb3b95f0c572687d435ffcf43645345b3deda6e9422aaeb0c5b23`），`paidApiFallbackCount = 0`，全表检索 `shot_03_unselected_private.png` 为 `false`。
- **未测与受阻边界**：生产默认层级（`production_default`）因 AI Studio R04 会员门禁保持 `BLOCKED`；真实三平台在线生图移交、会员网页旁白/配音生成、配音人工试听与真实云端 Colab 合成及回收保持 `NOT_RUN`。

## 2027-01-02 16:58 · 最新包全仓离线回归（610/610）与 18 项能力真实可用边界核对

- **构建与全仓回归**：在仓库 PowerShell 将进程 `TEMP`、`TMP` 指向 `tmp/full-test-temp`，依次执行 `npm run typecheck`、`npm run build`、`npm run validate:plugin` 与 `node --import tsx --test --test-concurrency=2 tests/unit/*.test.ts tests/integration/*.test.ts tests/ui/*.test.ts tests/plugin/*.test.ts`（日志 `tmp/06-latest-full.log`）：
  - 确定性重构建 `dist/ai-hub-0.3.0.zip` SHA-256 仍为 `48d81f675890c00e60d417a9c0b701ebfcc5b408d73f9c1a9743dd6e7006442d`（与 `Hub06Joint` 已装入的两个 `bin/` 文件逐字节一致），目录、ZIP 与清单校验 `0 error / 0 warning / 0 notes`。
  - **258 套 / 610 项测试全部通过（610 pass, 0 fail, 0 skipped, 0 cancelled，耗时 1062.0s）**，此前曾出现交付卡片等待超时的 `T15` 在全仓回归中一次通过。

### 18 项能力及跨平台维护真实可用边界表（基于 `48d81f675890c00e…`）

| 平台 / 能力 ID | 能力名称 | 离线自动化与正式包隔离验证（`610/610`） | 真实 Windows 桌面零消费联测（`Hub06Joint`） | 真实云端执行 / 人工验收状态 | 费用计量与停止/回收方式 |
| --- | --- | --- | --- | --- | --- |
| `colab:usage` | 算力与会话查看 | PASS（`0.8.1` 5 态只读解析、防误报可开机） | **PASS**（识别本机 `google-colab-cli 0.8.1`，只读展示余额与规格费率，日常开机锁定） | 真实本机只读 **PASS**（零变更命令） | 0 CU（纯只读）；不创建实例 |
| `colab:runtime` | 独立启动与释放运行时 | PASS（受管安装、首次试开释放、日常开停、`RELEASE_PENDING` 守卫） | **PASS（零开机）**（T4/L4 估算、V100 禁用、首次验证提案生成与单击顶部取消落库 `cancelled`，`new/stop=0`） | 真实新机下载安装与云端开关机：**`NOT_RUN`** | 按硬件 CU/h 预估与上限拦截；提案未批可零开机取消，开机后执行 `colab stop -s` 并复查 `sessions` |
| `colab:script` | 脚本与 Notebook 运行 | PASS（R11 已批准 SHA-256 `.py`/`.ipynb`、R12 外部实例只读/保留交接与断点恢复） | 桌面入口就绪（无运行中实例时禁止盲投） | 真实云端脚本/Notebook 执行：**`NOT_RUN`** | 按实例时长 CU 计量；支持停止任务并按归属决定保留外部实例或释放自建实例 |
| `colab:files` | 运行时文件浏览与传输 | PASS（真实 `0.8.1 ls -s` 解析、`.part` 原子往返、Source Picker `colab_upload` 挂载） | 桌面入口与选择器挂载就绪 | 真实远端实例文件上传下载：**`NOT_RUN`** | 依附已启动实例 CU；支持中断保留 `.part` 清理与不覆盖原件 |
| `flow:image` | 文生图与参考生图 | PASS（`0.124.0` 四模型 `nano2/nano3/nano2-lite/nano2.1`、24h 滚动限次、逐项防重） | **PASS（安装前）**（首次风险披露页保留草稿、四模型下拉收敛、移除 `imagen-4`） | 真实受管安装、交互登录与在线生图：**`NOT_RUN`** | Flow 独立积分池 / 按模型每日 0 积分限次（不自动补扣其他 AI 积分）；批量中途停止保留已成图 |
| `flow:image_edit` | 原图编辑与放大提取 | PASS（直连参考改图、局部/SVG 诚实路由网页接手与 SVG XSS 净化、版本谱系） | **PASS（无原图保护）**（无已完成原图时执行编辑禁用，零假提交） | 真实在线改图与网页导入：**`NOT_RUN`** | Flow 积分 / 每日编辑次数；原图不可覆盖，随时停止后续版本 |
| `flow:video` | 视频生成 | PASS（`0.124.0` 四模型、`360p/720p`、四输入模式、5 维独立上限与分池诚实阻断） | **PASS（安装前）**（四模型与 `360p/720p` 收敛、上下两处双向同步、Lite `5s/8s` 与参考图过滤、不兼容项禁用重选并置灰核查） | 真实在线核价、上传与生视频：**`NOT_RUN`** | 按 5 维规格独立核算 Flow 积分并下发 `--max-credits`；在途排队/渲染取消后先查原 `mediaId` 不盲重投 |
| `flow:video_edit` | 视频编辑与场景交付 | PASS（本机 0 积分抽帧/场景导出 vs 云端延长分离、断点零重生成恢复） | **PASS（无原素材保护）**（无原视频时延长按钮禁用） | 真实在线视频延长：**`NOT_RUN`** | 本机抽帧/编排 0 积分，云端延长独立计费；中断按检查点恢复 |
| `flow:assets` | 素材与交付管理 | PASS（账号隔离目录、角色复用、视频 `data download` 零重生成补下载、图片诚实不误调） | 桌面入口就绪 | 真实远端补下载：**`NOT_RUN`** | 查询与补下载 0 新增生成积分 |
| `aistudio:chat` | 对话与分析 | PASS（本机草稿工作台 + Source Picker `aistudio_chat` + 受控只读检查回执校验） | **PASS（草稿与恢复）**（JSON 参数保存、同对话两次关栏重开恢复、只读检查历史 1 次回传已耗尽） | 生产会员真实问答：**`BLOCKED`**（缺独立可信环境/身份/计费证明） | 本机草稿 0 额度；只读检查单列宿主模型潜在消耗且可停止接收；严禁付费 API 回退 |
| `aistudio:image` | Nano Banana 生图与改图 | PASS（本机草稿 + `aistudio_image` 选择器 + V20 列表增量 DOM 修复 + 禁串 Flow） | **PASS（草稿与选择器）**（「仅本机」标识、Source Picker 六类筛选弹窗、`16:9` 草稿保存往返落库 `stask_4412da2a...`） | 生产会员真实生图改图：**`BLOCKED`** | 本机草稿 0 额度；与 Flow 同名模型严格分账，绝不跨平台补扣 |
| `aistudio:reasoning` | 推理与决策 | PASS（本机草稿 + 普通思考与专用决策分开标识、结构化评分校验） | **PASS（目录诚实标注）**（标注「本机草稿」、零外部浏览器跳转） | 生产会员真实执行：**`BLOCKED`** | 本机草稿 0 额度；禁止付费 API 回退 |
| `aistudio:speech` | 语音合成 | PASS（本机草稿 + 单/多人台词规划与 WAV/MP3/OGG 容器校验） | **PASS（目录与搜索）**（关键词过滤可达、标注「本机草稿」） | 生产会员真实配音：**`BLOCKED`**；主观人工试听：**`NOT_RUN`** | 本机草稿 0 额度；禁止付费 API 回退 |
| `aistudio:audio` | 音频理解 | PASS（本机草稿 + `aistudio_audio` 选择器 + 时间点区间校验） | **PASS（目录诚实标注）**（标注「本机草稿」） | 生产会员真实转写：**`BLOCKED`** | 本机草稿 0 额度；默认不自动上传录音 |
| `aistudio:music` | 音乐创作 | PASS（Lyria `draftOnly` 创作草稿护栏） | **PASS（目录诚实标注）**（标注「本机草稿」） | 生产会员真实生成：**`BLOCKED`** | 本机草稿 0 额度 |
| `aistudio:video` | 视频创作与理解 | PASS（`draftOnly` 护栏、严禁自动切 Flow 扣积分） | **PASS（目录诚实标注）**（标注「本机草稿」） | 生产会员真实执行：**`BLOCKED`** | 本机草稿 0 额度；绝不跨切 Flow |
| `aistudio:tools` | 开发与工具 | PASS（JSON Schema/搜索/代码执行草稿护栏，模型建议不扩权写本地） | **PASS（目录诚实标注）**（标注「本机草稿」） | 生产会员真实执行：**`BLOCKED`** | 本机草稿 0 额度；函数/代码输出不自动执行外部副作用 |
| `aistudio:experiments` | 实时交互与开发实验 | PASS（Live/Build/Agents `draftOnly` 边界硬锁，不扩权设备或部署） | **PASS（目录诚实标注）**（标注「本机草稿」） | 生产会员真实执行：**`BLOCKED`** | 本机草稿 0 额度 |
| 跨平台与维护（R30/R31/V25） | 四阶段成片、组件维护与升级回退 | PASS（双入口项目/账号隔离、撤权即停、v5 范围任务暂停盘点、防盲覆盖回退） | **PASS（桌面 + 隔离演练）**（设置页脱敏诊断、清理预览零删件、三平台组件盘点；总览双成片卡片、仅选指定图、末步断线续跑 `[1,1,1,1]` 零重跑与可复制脱敏清单） | 成片 `production_default`：**`BLOCKED`**；真实三平台在线成片、主配置安装与 5 人试用（10/30/90s）：**`NOT_RUN`** | 撤权或项目暂停立即阻止新步骤并保留已有成果；卸载/维护保留用户产物与外部工具凭据 |

## 2027-01-02 17:12 · v0.4.0 正式版本号对齐与范围收口（转接 #83）

- 经用户明确确认范围调整：将当前已完成 01–06 开发、全仓 `610/610` 回归与 7 步隔离桌面零消费联测的基线正式作为 **`v0.4.0`** 收口；AI Studio 内置浏览器会员网页真实可用执行及三平台真实线上闭环/5 人试用拆入新工单 [#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83)（`0.5`）。
- 同步对齐 `package.json`、`package-lock.json`、`plugin/plugin.json`、`HUB_VERSION`、`LIFECYCLE_PLUGIN_VERSION` 与面板版本号为 `0.4.0`（SQLite 主库保持 `schemaVersion = 5`）。
- 重新执行 `npm run typecheck`、`npm run build`、`npm run validate:plugin`（`0 error / 0 warning / 0 notes`）、`verify-package`（`valid: true, sensitiveHits: 0`）与全部 10 套版本/打包/生命周期回归（`30/30` 通过）：
  - `dist/ai-hub-0.4.0.zip` SHA-256：`2d99236bc36bbe83d7d8a319e6e17141bd10309917861ed01b37ac424fe983bb`（1,627,009 bytes，7 文件）
  - `bin/ai-hub-server.mjs` SHA-256：`1ea4057aed9ca204e6bf7b50ab987c9accdff5d7e551d25291901ab4e25e27c7`
  - `bin/panel.html` SHA-256：`36b809d80bfea1a60249d18deb48399effd11138f331342f2a1037e2a187098f`
