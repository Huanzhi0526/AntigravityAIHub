# AI Hub 项目交接

## 当前接手点 · 2027-01-02 17:12（UTC+8）

`v0.4.0`（[#82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82)）已完成全仓 `258` 套 / `610` 项自动化测试全绿、7 步隔离桌面零消费联测、18 项能力边界核对及正式 `0.4.0` 版本号对齐与打包校验（`dist/ai-hub-0.4.0.zip` SHA-256 `2d99236bc36bbe83d7d8a319e6e17141bd10309917861ed01b37ac424fe983bb`）。经用户明确调整范围，AI Studio 内置浏览器会员网页真实可用生成及三平台真实线上闭环/5 人试用已拆入 **0.5 规格 [#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83)**。新会话接手 `0.5` 时，请先读 [AGENTS.md](./AGENTS.md)、[#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83) 全文与[阶段 05–06 验收报告](./docs/STAGE_05_06_ACCEPTANCE.md)。

- **0.4.0 交付物与证据。** SQLite 保持 `schemaVersion = 5`。Colab `0.8.1` 受管安装与合并开机、Flow `0.124.0` 一键 `uv` 隔离安装/专用浏览器登录/免重启热绑定与四图四视频契约收敛、AI Studio 九类本机草稿工作台与内置浏览器一次性只读检查、v5 范围任务暂停盘点与防盲覆盖回退（`preserve_live_ledger_no_blind_overwrite`）、跨平台分步成片（R31）双入口归属/撤权保护与总览多卡片断点续跑均已合入并通过验证。
- **0.5 接续重点（[#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83)）。** ① 阶段 01：复用 `ScopedTaskLedger` 与 `Source Picker`，在本人确认会员登录态与未选付费 API Key（严禁回退开发者付费 API、严禁外部系统浏览器、严禁自动开启 Drive）的前提下，打通 AI Studio 内置浏览器对话/多模态、Nano Banana 生图改图、配音与带时间点转写的真实可用执行与结果取回；② 阶段 02：在获准账号与预算下完成 Colab 与 Flow 的真实线上最小闭环实测；③ 阶段 03：完成跨平台成片线上串联、配音人工试听与 5 人试用（10/30/90s）。
- **安全边界不变。** 未获单独明确授权不改 `%USERPROFILE%\.gemini\config*`、不消费云端额度；所有提交、报告与 Issue 评论严禁包含个人路径、账号、密钥、Cookie 与真实余额。

## 联测及开发记录

**2027-01-02 17:12（UTC+8） · v0.4.0 版本号对齐打包与 0.5 工单 [#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83) 拆分收口。** 按用户确认方案将版本统一升为 `0.4.0`，重跑 `typecheck`、`build`、`validate:plugin`（`0 error / 0 warning / 0 notes`）、`verify-package`（`sensitiveHits = 0`）及 10 套版本/打包/生命周期套件 `30/30` 通过，生成 `dist/ai-hub-0.4.0.zip`（SHA-256 `2d99236bc36bbe83d7d8a319e6e17141bd10309917861ed01b37ac424fe983bb`），并建立 0.5 统一规格 [#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83)。

**2027-01-02 16:58（UTC+8） · 联测第 8 步最新包全仓回归 610/610 全绿与 18 项能力边界核对完成。** 使用仓库内隔离临时目录 `tmp/full-test-temp`（`--test-concurrency=2`）对当前工作区执行 `npm run typecheck`、`npm run build`、`npm run validate:plugin` 与全套 `unit / integration / ui / plugin` 测试：确定性构建 ZIP SHA-256 仍为 `48d81f675890c00e60d417a9c0b701ebfcc5b408d73f9c1a9743dd6e7006442d`（`0 error / 0 warning / 0 notes`），**258 套 / 610 项测试全部通过（0 失败、0 跳过，日志 `tmp/06-latest-full.log`）**，含此前偶发超时的 T15。已在[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)补齐 Colab 4 项、Flow 5 项、AI Studio 9 项共 18 项能力及跨平台成片/维护的离线、桌面只读、`BLOCKED` 与 `NOT_RUN` 真实边界表。未改日常配置、未消费云端资源、未提交或推送。

**2027-01-02 16:39（UTC+8） · 联测第 7 步跨平台分步成片 R31 双入口安全矩阵与桌面断点续跑通过。** 后台在独立隔离目录 `tmp/hub06-r31-drill` 验证正式包双入口：跨项目访问返回 `PROJECT_NOT_FOUND`，切换绑定账号后双端均返回 `ACCOUNT_MISMATCH` 且零文件名泄露，调用 `hub_policy (action: "revoke")` 撤权后双端续跑均被 `AUTH_REQUIRED` 拦截并保留前序成果，同目录未选中文件 `unselected_secret.png` 零扫入零泄露。随后在 `Hub06Joint` 隔离库用本地受控合成 PNG 建立 `r31_joint_demo_a`（Agent 执行至阶段 3、阶段 4 模拟断线暂停 `3/4`）与 `r31_joint_demo_b`（`1/4`）；用户在桌面右栏总览页核对两张卡片同时展示、各自仅包含指定图片（同目录 `shot_03_unselected_private.png` 零出现），并在桌面点击 `r31_joint_demo_a` 的「从断点继续」与「导出谱系清单」，当场完成 `4/4` 并展开可复制脱敏 JSON 清单。后台审计隔离库：`r31_joint_demo_a` 状态 `completed`，`actors_used_json = ["panel","agent"]`，四阶段 `submission_count` 均为 `1`（`[1,1,1,1]`，上游零重跑），受控 MP4 `final_video_openable = 1`（SHA-256 `26fb0158d40c…`），`paidApiFallbackCount = 0`。见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。

**2027-01-02 16:26（UTC+8） · 联测第 6 步设置页诊断/维护桌面走查及独立隔离升级回退演练通过。** 后台在独立隔离目录 `tmp/hub06-lifecycle-drill*` 启动正式包服务端建立在途 v5 范围任务后运行 `lifecycle-cli.mjs`：`preflight-uninstall` 与 `prepare-upgrade` 准确盘点在途 `hub_scoped_tasks` 与尝试标识 `#1`，0 提示词原文、0 路径、0 回执令牌泄露，自动暂停项目派发并生成一致性 SQLite + 兼容包（`48d81f675890c00e…`）备份；暂停期重连正式包服务端验证新派发被 `POLICY_CONFLICT` 拦截、已有任务可正常停止；在途任务未停止时执行 `rollback` 自动采用 `preserve_live_ledger_no_blind_overwrite`，保留 1 个未决任务（`attempt_seq=1`）且重复执行次数为 0。桌面侧用户在 `Hub06Joint` 设置页核对「诊断」（实时连接、Colab `v0.8.1` 版本匹配、Flow 未安装、导出脱敏诊断 0 凭据/0 原文/0 跨项目/0 敏感路径）与「维护」（预览安全清理显示磁盘用户素材零删除并取消、刷新维护预检 `v0.3.0 · Schema v5`、三平台受管组件盘点保留用户自装且移除受管置灰禁用、AI Studio 显示 R04 阻塞保护）均符合预期。隔离库 `state_version` 升至 26，新增 1 条未消费 `diagnostics_cleanup_previews`（`consumed_at=null`），`jobs=0`。见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。

**2027-01-02 16:17（UTC+8） · 联测第 5 步总览、AI Studio 九类工作台与 Source Picker 桌面走查通过。** 用户在 `Hub06Joint` 隔离右栏依次切到总览与 AI Studio 核对：总览「直接进入表单」仅列 Colab 开机、Flow 生图、Flow 生视频 3 项，无受阻 AI Studio 推荐项；AI Studio 九类用途右侧均诚实标注「本机草稿」，搜索过滤正常，首屏无外部系统浏览器跳转链接，诊断区默认折叠；进入「生成与编辑图片」子工作台显示「仅本机」与「保存本机草稿」，点击「选择素材」正常打开 Source Picker 弹窗、分类筛选与关闭无异常；填入「联测图片草稿」并改选 `16:9` 保存后，返回目录重进原样保留。后台审计隔离库新增 `stask_4412da2a1debb1d2`（`platform=aistudio`, `tool_id=image`, `model_id=Nano Banana`, `ratio=16:9`, `status=draft`, `shared_with_agent=0`, `attempt_seq=0`, `receipt_nonce=null`, `host_model_calls_used=0`），`receipts=0`，`jobs=0`，未触发后台检查或发送宿主消息。见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。

**2027-01-02 16:11（UTC+8） · 联测第 4 步 Flow 选项修复隔离替换与桌面复测通过。** 仅停止旧隔离服务进程（日常进程未动），将旧 `bin/` 与隔离库备份至 `tmp/hub06-flow-fix/` 后，按清单仅替换 `tmp/Hub06Joint/.agents/plugins/hub06joint/bin/ai-hub-server.mjs`（`ce1cc672…`）与 `bin/panel.html`（`57accd78…`），`agy plugin validate --strict` 零告警通过。用户在 `Hub06Joint` 打开隔离版右栏 Flow 页，后台核实新隔离服务进程启动、`sessions.open_count` 由 4 增至 5（`state_version` 13 → 14）。桌面逐项确认符合预期：图片仅列 `Nano Banana` / `Nano Banana Pro` / `Nano Banana Lite（nano2-lite）` / `Nano Banana 2.1（nano2.1）` 四项（无 `imagen-4`）；视频文字生成仅列 `omni-1.2-flash` / `omni-1.2` / `veo-lite` / `veo-lite-lp` 四项；直出分辨率仅 `360p` / `720p`；上方视频生成区与下方「5 维独立控费」卡片双向实时同步并触发旧核查失效提示；Lite 时长仅限 `5s / 8s` 且切到「角色/素材参考」自动过滤 Lite；从不兼容时长或输入方式切换时停在 `（请重新选择）` 禁用占位、提示重选并置灰核价/核查按钮，无静默回退。复测后复查隔离库：`managedInstalled=false`、`disclosureAcknowledged=false`、受管目录 0 文件，`jobs`、`task_plans`、预算预留及 Flow 图/视频记录均为 0。持久化历史淘汰草稿落库重开、实际安装、登录、核价、上传与生成保持 `NOT_RUN`。见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。

**2027-01-02 15:55（UTC+8） · 联测第 4 步 Flow 选项已离线修复，待桌面复测。** 图片模型、视频模型及直出分辨率按 0.124.0 契约收敛，视频两处选择共用状态。类型、构建、插件校验、定向离线 21/21 通过。新包 dist/ai-hub-0.3.0.zip（48d81f675890c00e…）尚未装入 Hub06Joint，隔离 bin 两文件仍为 72a32c2fc493c236… 包对应版本。下次获准后待隔离服务停止，备份再换隔离 bin，保留隔离配置和数据，核对入口后复测选项。未安装 Flow、登录、上传或实际生成。见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。下方 15:46 为修复前记录。

**2027-01-02 15:46（UTC+8） · 联测第 4 步 Flow 安装前走查。** Hub06Joint 隔离版 72a32c2fc493c236… 仍在运行，停在 Flow 图片页的「已披露待确认」。未找到兼容工具，未确认安装、登录、上传、核价或生成。隔离库仅保存准备说明和空草稿。主表单与 0.124.0 命令定义冲突，涉及图片 imagen-4、视频旧模型和直出 1080p。建议先统一表单选项和校验再联测。详见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。本轮只测试，未修改产品代码。未经另行授权勿点「确认风险并隔离安装」。

**2027-01-02 15:42（UTC+8） · Colab 两项桌面零开机复测通过。** Hub06Joint 修复包 72a32c2fc493c236… 。已有对话最初仅加载日常版，用户自行发消息后隔离进程启动，第二个入口使隔离库 open_count 从 3 到 4。V100 在桌面硬件列表已禁用，保留 T4。新提案未批准，顶部取消单击生效，面板反馈已取消，隔离库由一条旧 cancelled 加一条 proposed 变成两条 cancelled，开停次数、验证通过证据及资源记录均 0。日常启动继续锁定。隔离版仍停在 Colab 页供接续，日常配置未改。后续按用户指示联测 Flow，真实开机、登录与生成均未授权。详见[阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)。

**15:36 修复记录（复测前）。** 已在隔离服务未运行时替换两个 bin 文件，旧版留在 tmp/hub06-colab-fix/before-bin。类型、构建、插件校验和 17 项离线测试通过。此前取消失败的唯一根因未确认。

2027-01-02 15:31（UTC+8） · 联测第 3 步 · Colab 只读检查，未开机

- 1 月 1 日 Hub06Joint 真实桌面诊断复用本机 google-colab-cli 0.8.1，只读，日常启动禁用。安装元数据吻合。独立命令行 --version 不支持，version 在沙箱因日志写权限失败。T4 标准 30/60 分钟估算 0.98/1.96 CU，T4 高内存 60 分钟 2.60 CU，L4 标准 30/60 分钟 2/4 CU，L4 禁用内存切换。V100 标注暂不支持但可选，费率不可用、首次验证按钮仍可点，未用它生成提案。恢复 T4 标准 30 分钟。首次验证独立提案为 T4 最长 10 分钟、0.5 CU 上限，展示回收和失败说明，未勾选，批准按钮禁用。
- 桌面尝试取消后仍为 proposed。1 月 2 日重接时仅日常服务运行，未在日常版执行测试。使用与隔离安装一致的面板、服务端及原隔离库，在断网模拟宿主内点「取消（零开机）」，界面消失且隔离库唯一提案 cancelled、未批准、开停命令均 0，实例和远端资源记录均 0。没有真实开机、停机、安装、登录或新增宿主消息。模拟宿主已退出。下一步在隔离版重新加载后复测桌面取消及 V100 禁用提示，未经授权不得开机。此前桌面停留位置已过时。

**此前记录**

2027-01-01（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5

**18:35 联测第 2 步 · 同一桌面对话内两次关栏重开通过。** Hub06Joint 先从总览切到 AI Studio 后关闭，重开恢复 AI Studio。再在「对话与分析」把输出格式从文本改为 JSON，仅保存本机草稿后关栏。第二次重开恢复工具列表，手动进入该工具后 JSON 仍在。隔离库同一会话打开次数 1 → 2 → 3，策略 0，仅留 1 条私有 draft，未共享、派发次数 0。自动化焦点无法确认，未输入正文。未测未保存输入、重启宿主或换对话恢复。面板留在该编辑器，供后续联测。未发宿主消息或调用真实平台。

**18:32 联测第 1 步 · 隔离安装与桌面首次加载通过。** 用户要求逐步联测，先由用户定位页面再接管。已用生命周期 CLI 安装下方 06 候选包（0.3.0，SHA-256 c92bc46b2ec9b78e…）至 `tmp/hub06-install/plugins/ai-hub`，七文件与 ZIP 一致。独立项目 `tmp/Hub06Joint` 的 `.agents/plugins/hub06joint` 副本仅修改 plugin.json 和 mcp_config.json 的标识及数据位置，使用独立 `tmp/hub06-joint-state`，不复用 05 库。两目录 agy 严格校验通过，服务端 --version 为 0.3.0。桌面已确认选中 Hub06Joint，新对话页插件菜单仅一项 AI Hub，只有日常服务在运行，隔离库尚未生成。未点击日常入口、改配置或发消息。用户自行建立对话后，出现两个同名 AI Hub，日常与隔离服务各一个。本次打开第二项，隔离库 sessions 从空到 1（overview，open_count=1），策略及范围任务均 0。右栏四标签及 06 跨平台成片新文案加载成功，当时停在总览。菜单次序不可作为版本依据。已知问题：无障碍 live-region 仍报正在加载。关栏重开结果见第 2 步。

**2027-01-01 18:26（UTC+8）阶段 06 本地开发，完整验收与桌面联测按用户要求后置，会员生产执行仍 BLOCKED。** 本地 main 在 189f64d 上继续开发，远端 main 为 9d49b49，#82 开放，评论与原生 blocked_by 均为空。前四阶段已合入本地，原始 ZIP 复建指纹以 27af1311 开头。独立首次并发复跑 6/9，另用工作区临时目录复跑 8/9，出现 Flow 产物、Colab 安装/验证及临时目录问题。下文前任记录为历史证据，不能代替本轮复核。当前改动在工作区，未推送。

**06 开发与验证。** 复用 #78–#80。升级、回退、卸载和维护的盘点新增 v5 范围任务，项目暂停拦截新派发并保留核对。成片双入口按项目与绑定账号过滤，接续前校验原素材、脚本、实例和回收方式，右栏可核对多条任务与脱敏清单。T15 原超时已在隔离目录复跑通过，未确认唯一根因。初轮 32/32，补强后候选包 c92bc46b2ec9b78e… 已通过类型检查、构建和严格校验，阶段专项 33/33（tmp/06-final.log），交接及共享范围 4/4（tmp/06-scope.log），合计 37/37。见[阶段报告和联测顺序](./docs/STAGE_05_06_ACCEPTANCE.md)。未改日常配置、未上传或消费。未重新跑全仓，未开展实机验收。

**05 实际交付（历史）。** [阶段报告](./docs/STAGE_05_06_ACCEPTANCE.md)记录真实边界。新增内置只读检查与九类本机草稿工作台，复用已授权范围账本、选择器、受限枚举回执和宿主后台消息。服务端拒绝通过通用任务伪造会员生成，移除普通外链。侧构建 8efbd917f22e60d1… 的目录、ZIP 严格校验与七文件清单通过，专项 25/26，V20 等待具体版本后仍失败，列表计数 3 却缺 v1。修复增量 DOM 更新时被移除的列表项未重新挂回的问题，逐项核对三个版本后侧构建 2ef4c79e5b4858be… 专项 26/26 通过。中断前最后一次全仓 npm test 已结束，258 套 606/607，唯一失败 T15 跨平台交付卡片超时（tmp/06-full.log），阶段 05 和前置 01–04 专项均通过。中断前已改动 R31、通用对账与相关测试，当时按要求暂停，已在上方 06 继续。实机用包 b0093e10bd8800ee… 严格校验通过。

**05 实机只读回传通过，授权已用完。** 用户在隔离库本人核准后只点一次后台检查，18:10:33.423 至 18:11:39.696 建单到回执 66.273 秒。原对话未增加消息。收到会员页面观察，独立后台对话、执行环境、身份、计费及模型仍无独立证明，未解锁真实生成。临时项目插件已移除，隔离进程已停止，隔离库及副本仅在 tmp 留档，禁止复用。未改日常配置。随后修复停止后的等待提示并增加超时说明，最终 97cd9e172efbc118… 包通过类型检查、构建、插件校验、定向 2/2 及阶段专项 26/26（tmp/05-final26.log），未再次实机操作。下一步按阶段报告核实独立证据来源，未另获授权不再派发。

以 [GitHub #82 · 右栏打开即用、Flow 一键安装与 AI Studio 会员网页接入](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 为唯一开发规格，六个阶段在同一张工单依次推进，不拆分工单。基线包含已完成并关闭的[重构 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81)。

**前任记录 · 阶段 01–04（接手前）**
- **阶段 01（原型与基线，`32362a4`）完成**：在 `375×600` 隔离无头浏览器与打包服务端复现 0.3 五项基线缺陷，交付 [四页高保真交互原型](./方案附件/AI-Hub-0.4-高保真交互原型.html)、[stage01-prototype-matrix.test.ts](./tests/ui/stage01-prototype-matrix.test.ts) 与 [阶段 01 验收报告](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md)。
- **阶段 02（共用交互与权限，`1eb99f7`）完成**：
  - **持久化范围任务账本与防伪回执**：新增 [scoped-task-ledger.ts](./src/worker/scoped-task-ledger.ts)（SQLite v5 幂等扩展表 `hub_scoped_tasks` 与 `hub_scoped_task_receipts`，保持主库 `schemaVersion = 5`），接通 `hub_app_scoped_task` 与 `hub_scoped_task` 双入口、总览待核对置顶告警与任务中心六态（草稿 / 排队 / 执行 / 等待核对 / 成功 / 失败）控制。统一绑定 `taskId`、`draftVersion`、`attemptSeq`、`receiptNonce`、`(projectId, accountAlias)`、授权、共享 `DirectBudgetCoordinator` 预留（含 `quoteOnly` 只读可用性核查）与单次有效回执；严拒错号、跨项目/跨账号、过期（自动转入 `reconciling` 并冻结在途预留）、重复、旧版本/停止后迟到写回，以及未派发草稿伪造中断对账。
  - **面板作用域纪元防串写与缩放修复**：在 [main.ts](./src/panel/main.ts) 客户端单一工具调用接缝接入全局 `activeScopeEpoch`、宿主权威跨项目推送 `stateVersion` 重置及 `(projectId, accountAlias)` 迟到响应拦截，切换范围时在 [state.ts](./src/panel/state.ts) 统一清空草稿、上传路径与选择器状态；修复 `.hub-shell` `100dvh` 在 `125% / 150%` 缩放下的底部裁切；移除总览页受阻的 AI Studio 推荐快捷项与重复的未配置状态侧栏，替换为零消费直达表单入口。
  - **通用受控素材选择器**：新增 [source-picker.ts](./src/panel/views/source-picker.ts)，支持选取、缩略图预览、移除、拖放与粘贴（面板专属原子 `.part` 暂存与 `-v2` 防覆盖重命名，按 `(projectId, accountSegment)` 隔离，严格排除未分区的全局 `outputs / toolbox-outputs` 目录，拦截 UNC/保留设备名/软链接/目录联接与敏感文件，Agent 侧仅见脱敏标识并支持按 `cand_*` 引用）；已在 Flow（文生参考图、视频首帧/尾帧/多素材参考、改图参考）与 Colab（文件上传）挂载完毕，并已预置 `aistudio_chat`、`aistudio_image`、`aistudio_audio` 三个插槽供阶段 05 直接挂载。
  - **自动化回归与红线检查**：新增 [stage02-shared-scope-auth-receipt.test.ts](./tests/integration/stage02-shared-scope-auth-receipt.test.ts) 与 [stage02-shared-interaction-panel.test.ts](./tests/ui/stage02-shared-interaction-panel.test.ts) 并全绿通过。
- **阶段 03（Colab，`37164ab`）完成**：
  - **正式包受管安装器与免重启实时发现**：新增 [managed-uv.ts](./src/adapters/shared/managed-uv.ts)（锁定 `uv 0.12.23` 官方归档 SHA-256、纯 Node ZIP 防越界解压与隔离 `UV_CACHE_DIR` / `UV_PYTHON_INSTALL_DIR`）与 [managed-installer.ts](./src/adapters/colab/managed-installer.ts) 中的 `NodeColabManagedInstallerTransport`（先校验 `google_colab_cli-0.8.1-py3-none-any.whl` SHA-256 再创建 `--relocatable` 隔离虚拟环境与只读 `colab version` 自检，失败或取消自动回滚清理暂存目录），并在正式入口 [index.ts](./src/server/index.ts) 与统一发现器 [locator.ts](./src/adapters/colab/locator.ts) 接通受管目录发现：优先复用本机兼容 `0.8.1` CLI，并行准备时不覆盖不兼容原环境，安装及登录复查后无需重启反重力即可立即刷新只读识别。
  - **Colab 首屏单一合并开机工作区与受控素材选择器**：重构 [colab.ts](./src/panel/views/colab.ts)、[colab-daily-runtime.ts](./src/panel/views/colab-daily-runtime.ts) 与 [colab-file-roundtrip.ts](./src/panel/views/colab-file-roundtrip.ts)，在正式生产环境中消除重复的第二套独立开机表单，将硬件、内存、快捷/自定时长（`30 / 60 / 120 分钟`）、预计 CU、明确区分「可查余额（只读）」与「可开机」的状态徽标置于首屏（`320 / 375 / 420 / 860 × 600` 均零横向溢出且首屏直达），把算力历史曲线与识别细节下移按需查看；原位单次试开验证释放后保留用户已选规格且绝不自动连开第二台机器；文件往返挂载 `colab_upload` 受控素材选择器自动回填上传与远端路径。
  - **阶段 03 验证与边界**：新增 [stage03-colab-e2e.test.ts](./tests/integration/stage03-colab-e2e.test.ts) 与 [stage03-colab-first-screen-panel.test.ts](./tests/ui/stage03-colab-first-screen-panel.test.ts) 并全绿通过。
- **阶段 04（Flow）完成**：
  - **正式包一键受管隔离安装、专用登录与免重启全能力热绑定**：在 [managed-setup.ts](./src/adapters/flow/managed-setup.ts) 实现 `NodeFlowManagedSetupTransport`（锁定 PyPI `gflow_cli-0.124.0-py3-none-any.whl` SHA-256 `7d6c60d5...`、复用 `managed-uv.ts` 创建 `--relocatable` Python 3.13 隔离环境并原子切换至 `managed-tools/flow/current`，支持断网重试、取消回滚、本机兼容 `0.124.0` 零重装复用且仍强制隔离核实账号，以及登录过期直接重登免重装）；统一 [executor.ts](./src/adapters/flow/executor.ts)、[image-driver.ts](./src/adapters/flow/image-driver.ts)、[video-driver.ts](./src/adapters/flow/video-driver.ts) 与 [command-contract.ts](./src/adapters/flow/command-contract.ts) 的隔离环境（共享 `GFLOW_CLI_HOME` 与专用 `browser-profile`，100% 剥离 `GEMINI_API_KEY` / `OPENAI_API_KEY` 等非 Flow 密钥与 `.env`）；在 [snapshot.ts](./src/server/snapshot.ts) 实现 `refreshFlowRuntimeBindings()` 并补齐 [command-selector.ts](./src/adapters/flow/command-selector.ts) 中的 `createNodeFlowImageEditorDriver` 与 [image-editor.ts](./src/adapters/flow/image-editor.ts) 全局工具箱产物目录对齐，使安装/登录/移除后**无需重启反重力**即可立即激活或解绑只读探测、生图、直连参考改图、文生/图生/首尾帧/多素材视频、视频延长编辑与按原编号补下载全链路。
  - **Flow 编辑器优先首屏与全模式素材选择器**：重构 [flow.ts](./src/panel/views/flow.ts) 与 [flow-video-multi-asset.ts](./src/panel/views/flow-video-multi-asset.ts)，将图片、视频、改图三模式的输入编辑器与主动作置于首屏（`320 / 375 / 420 / 860 × 600` 均零横向溢出、首屏 `<= 600px`，未连接即可先写提示词并选素材，一键安装并登录后自动回到原草稿且绝不自动提交生成），将逐模型限额长表、编辑矩阵表与 35 条未支持命令明细下移/折叠按需查看，并在 `flow_image_refs`、`flow_video_start`、`flow_video_end`、`flow_video_refs`、`flow_edit_refs` 全量挂载受控素材选择器。
  - **全仓验证与红线核对**：新增 [stage04-flow-e2e.test.ts](./tests/integration/stage04-flow-e2e.test.ts) 与 [stage04-flow-editor-first-panel.test.ts](./tests/ui/stage04-flow-editor-first-panel.test.ts)；全仓 `npm run typecheck`、`npm run build`、`npm run validate:plugin`（`errors=0, warnings=0, notes=0`）、`verify-package`（`dist/ai-hub-0.3.0.zip` SHA-256 `27af1311...`，`valid: true, sensitiveHits: 0`）与全量 `npm test`（**258 套 / 606 项测试全部通过，0 失败，0 跳过**）。未触碰 `%USERPROFILE%\.gemini\config` 与日常配置，未执行 `git push`，真实云端登录、上传、开机与消费均保持 `NOT_RUN`。

**接手前的 05–06 范围说明（历史）**
1. **阶段 05（`05 AI Studio`，Stories 40–54，接续 #52、#68–#77）**：
   - **优先复用既有基础设施**：直接复用阶段 02 已落地的 [scoped-task-ledger.ts](./src/worker/scoped-task-ledger.ts)（`hub_app_scoped_task` / `hub_scoped_task` 范围任务、单次 `receiptNonce`、过期转 `reconciling` 与 `DirectBudgetCoordinator` 共享预留）以及 [source-picker.ts](./src/panel/views/source-picker.ts) 已预置的 `aistudio_chat`、`aistudio_image`、`aistudio_audio` 受控素材插槽，避免重复造账本或选择器。
   - **核心实现与验收**：内置浏览器优先、会员网页为目标渠道（右栏建单 → 宿主协调内置浏览器 → Hub 工具校验回写 → 右栏读取，同时保留对话 Agent 直接发起；严禁普通外链打开系统浏览器或付费 API 回退）；分列反重力模型用量与 AI Studio 会员网页额度；在受控页面完整覆盖已选付费密钥、账号变化、超额、身份不明与 Drive/升级弹窗拦截（拒绝时零上传零提交，不替用户开启 Drive）；按证据逐项开放对话、多模态分析、生图改图、可试听配音、带时间点转写及其他子用途，未具备完整证据的子功能准确标注限制（如「保存草稿」）且不占据总览推荐位。
2. **阶段 06（`06 整体验收`，Stories 55–62，接续 #78–#80）**：
   - 覆盖升级回退、跨平台分步成片（只交接明确选中内容，末步失败保留前两步成果零重跑）、双入口一致性、18 项能力真实可用范围核对，以及获准环境下的桌面走查与首次试用标准（10s/30s/90s 与 5 人中至少 4 人独立完成）。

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
2. 重读 [#82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) 全文、[阶段 01 验收报告](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md) 与 [会员接入调研](./docs/AI_STUDIO_0.4_RESEARCH.md)，本轮 **阶段 06** 开发后与用户共同测试，严格复用 #81、阶段 02（`ScopedTaskLedger` 范围任务账本、`Source Picker` 预置插槽）及阶段 03–04 已落地的模块。
3. 按 #82 的顺序实施（已完成 01 → 02 → 03 Colab → 04 Flow；**05 AI Studio** 实装部分能力，尚未通过会员执行验收，06 待联测），每个平台完成后从实际打包的右栏和 Agent 验收。重点核对安装后免重启、独立后台派发、结果归属和中断恢复。此前验证授权已用完，不沿用到生产开发或新实测。变更日常配置、登录、上传、开机、消费和发布须另行授权。

[安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
