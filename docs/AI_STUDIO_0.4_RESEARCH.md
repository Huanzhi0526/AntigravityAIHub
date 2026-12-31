# AI Studio 会员额度接入调研 · 0.4

2026-12-31 · 先复核 GitHub 与 Google 文档，后在反重力 App 实测内置浏览器和独立右栏验证插件。没有安装或运行第三方候选项目。本轮授权内提交一次 AI Studio 网页文本任务。

目标是用户或 Agent 从右栏所属 Hub 发起操作，使用指定账号的 AI Studio 网页会员额度，返回当次真实结果。即使已绑定付费密钥，也不能让请求走付费项目。没有找到能原样接入并满足这些要求的现成项目。按用户最新偏好，先评估反重力内置浏览器，独立 Chrome 扩展保留为备选。

## 右栏按钮到真实文本回传（12 月 31 日 18:19–18:31，UTC+8）

Windows 桌面，反重力独立对话 Temporary Plugin Verification，主模型 Gemini Helium 中。用户同意少量宿主与会员用量，禁止付费 API。项目级验证插件 Hub 04 Check 和日常 AI Hub 0.3.0 相互独立。使用当前对话的 ui/message，未验证新建后台对话的派发。用户在受限模式下亲自确认项目信任，旧对话菜单未显示新插件。在新对话中 Helium 初次表示未加载，但右栏「新标签页 → 插件」能打开，后续工具调用成功。以实际工具回执为准。

| 检查 | 证据 |
| --- | --- |
| 无生成的消息回传 | 18:29:14.571 点击「验证消息回传」建单，18:29:18.016 收到 Helium 调用 roundtrip_finish 的 LOCAL-CD68D11B。耗时 3.445 秒，右栏自动显示。 |
| 网页生成 | 18:29:27.417 点击「生成一次并回传」。内置 AI Studio Verifier 打开 Playground，输入要求带编号且包含星与海的原创短句。Computer Use 看到同一页模型 Gemini Hydrogen、提示词及 No API key selected，随后点击 Run 的步骤和 Response ready。出现 Drive 保存提示，没有启用 Drive。 |
| 自动回写 | 18:30:55.406 收到「STUDIO-80D4BC1D 繁星轻吻着沉睡的大海」，建单至持久化 87.989 秒。对话、回执文件和面板一致。未手动复制、补写或再次生成。另启一个 stdio 客户端只读调用 check_open，复取两份回执并核对编号通过。 |
| 网页独立比对 | 右栏收到结果后，用户取消 Drive 保存提示，保留临时会话。Computer Use 直接核对网页本轮模型输出的编号和短句与三处回传逐字相同，会员标识和 No API key selected 均可见。网页显示生成用时 6.2 秒，余下约 82 秒包含派发、导航、网页检查、等待、取回和工具调用，未单独分解。 |

**证据边界**：本次沿会员网页路径，未调用开发者 API。依据[官方方案说明](https://aistudio.google.com/docs/google-ai-plans)，网页订阅与付费密钥可切换。没有独立的逐笔额度账单，不能给出确切会员或宿主扣量。Helium 为反重力主模型，浏览器子模型未独立核实。此次以任务号匹配和单份回执拒绝重复落盘，不能由此推断生产级防重或会员资格已完整实现。正式版本仍需处理首次保存弹窗、提交未知时查回、长文本、媒体文件、后台任务、停止、切号及平台许可。不得据此解除 0.3 正式门禁。

本机临时源码位于 `tmp/hub04-check`（不入库）。从该目录运行 `node build.mjs` 和 `node offline.mjs`，后者使用单独的 fixture 目录和模拟宿主，验证按钮派发、回读、重复与错号拒绝。真实回执在 `tmp/hub04-check/receipts`。保留历史任务，禁止清空后重投。离线测试不会发起真实任务。18:33 已将四个哈希一致的项目插件文件移回 `tmp/hub04-check/tested-20261231`，核对测试进程已退出，插件目录已移除。未修改日常全局配置，保留用户选择的项目信任和网页临时会话。

## Windows 桌面验证（12 月 31 日 18:08–18:17，UTC+8，以下为首次只读阶段）

**通过到反重力对话为止。** 用户同意少量 Flash 用量并指定 Helium。通过 Computer Use 在独立对话「Browser Test And Status Check」中选择 Gemini Helium 中，发送一次请求。看到一个 Built-in Browser Tester，展开记录有打开页面、点击、只读访问 Playground 三步。子智能体按默认 Flash 请求，实际子模型和精确用量在本次界面中未核实。

| 检查 | 实际结果 |
| --- | --- |
| 本机对照 | 仅回环监听的临时服务在首次沙箱内访问超时，移到沙箱外后可用。GET 仅显示 Show code 按钮，POST 才随机产生 10 位十六进制码。先用 Computer Use 手动点击，页面与服务端同为 696735A756。 |
| Agent 独立执行 | 给 Helium 的提示不含校验码。18:15:44 服务端收到 GET，18:15:49 收到一次 POST，产生 86B55E0B37。内置标签页、服务端和最终主对话三处一致，与手动值不同。测试服务已退出。 |
| AI Studio 页面 | 子智能体在内置标签页打开 Playground。另用 Computer Use 核对页面显示会员标识、Gemini Hydrogen、提示词框、空输入下禁用的 Run 和 No API key selected。当前页面可读，不证明实际扣量渠道或其他工具可用。没有登录操作、输入、上传或点击 Run。 |
| 安装包 0.3.0 现有入口 | 链接偏好选中内置浏览器时，右栏「打开普通 Playground」实际打开系统 Edge，已关闭新增标签页。[现有按钮](../src/panel/views/aistudio.ts)走 [app.openLink](../src/panel/main.ts)，不能将其作为指定内置浏览器的可靠入口。 |

**尚未验证**：右栏自动发起后台对话、Hub 接收绑定任务的结果、停止与重开、真实会员生成和扣量、附件与媒体。未改配置或安装包。下一步建议用隔离验证包和本机随机页测试「右栏按钮 → 宿主对话 → 内置浏览器 → Hub 工具回写 → 右栏显示」。由服务端核对任务引用、提交次数和回传码，重复或迟到的结果不能覆盖其他任务。不得将 Agent 读到的会员文字直接写为消费授权。测试前另定宿主用量预算。

## 内置浏览器优先（12 月 31 日 18:04 调研记录，实测进度见上）

- 在本机反重力 App 的「设置 → 浏览器 → 浏览器操作规则」看到浏览器子智能体明确使用内置浏览器。已关闭设置，未改选项。链接打开偏好与子智能体执行环境是两回事。[官方浏览器说明](https://antigravity.google/docs/browser/)说明登录状态按反重力账号隔离保存，用户可接管登录。浏览器子智能体默认用 Gemini Flash，有额外模型用量。其他版本或账号可能使用本机 Chrome，不能静默切换。
- 本机设置、[插件文档](https://antigravity.google/docs/plugins/)及 [MCP Apps 接口](https://antigravity.google/docs/mcp-apps/)未发现给内置浏览器安装 Chrome 扩展或由第三方插件直接控制标签页的公开方法。面板只能直接调用所属服务的工具。打开网址也拿不到生成结果。不能假定能照搬 OpenCLI 扩展。
- [antigravity-aistudio 0.2.3](https://github.com/qq136692547-cmyk/antigravity-aistudio)（12 月 7 日，84edd9fc8）通过 [Skill](https://github.com/qq136692547-cmyk/antigravity-aistudio/blob/main/skills/aistudio-offload/SKILL.md)指导主 Agent 使用浏览器子智能体。仅借鉴任务分工。它没有证明面板直控、会员计费或桌面零用量。另一个 [antigravity-builtin-browser](https://github.com/DYY-Studio/antigravity-builtin-browser)（11 月 8 日，ab5225d6a，MIT）实际借助外部 Chromium 或代理，不符合首选要求。
- 待验证方案：复用 [面板已有的消息能力](../src/panel/main.ts)，由 Hub 建立受限任务，面板通过 ui/message 请求同项目新对话，仅传任务引用。主 Agent 调用内置浏览器，再通过 Hub 工具回传与任务绑定的结果。不得把 Agent 自述当作会员证明。先用无敏感数据的测试页验证能否回传随机标记、停止、重开和核对用量。需要单独确认可使用宿主模型额度。若必须消耗 Agent 才能使用手动按钮，按原先双入口验收仍有缺口，不能默认为用户已接受。
- 内置浏览器测试通过后，仍须核实平台许可和会员选择。先读状态，再单独授权最小真实对话，媒体取回另测。外部扩展仅在用户选择后启用。此轮没有运行子智能体、打开 AI Studio、安装扩展或验证回传。

## 先看当前请求用的额度

[官方说明](https://aistudio.google.com/docs/google-ai-plans#limitations)将订阅日额度限定于 AI Studio 网页。同一账号可在会员与付费密钥之间切换。月度 Cloud 赠金抵扣的是付费 API 账单。[Ultra 第三方编程工具试点](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)另计额度且限定应用，无法证明 AI Hub 拥有同等接入资格。

区分四件事：网页已登录、账号是会员、当前工具和模型能使用会员权益、本次请求确实选中会员模式。只有前两项或没有看到付费标识都不足以放行。不能承诺可读取剩余次数。若平台没有提供计量明细，必须说明无法独立对账。

[AI Studio 条款](https://aistudio.google.com/docs/terms)及 [Google APIs 条款第 2 节](https://developers.google.com/terms#section_2_using_our_apis)要求 API 按文档所述方式访问。未找到明确允许本插件自动操控会员网页的官方依据。页面操作与私有协议代理要分别评估，开源许可无法证明平台许可。

## 项目对照

日期按检查到的默认分支提交 UTC 日期记录。没有把 GitHub 作者描述当成已验收结果。

| 项目与提交 | 查到的实现 | 与项目的差距 |
|---|---|---|
| [a179-sanae/opencli-plugin-aistudio](https://github.com/a179-sanae/opencli-plugin-aistudio/tree/bbba007fe3c9ab6424761a88a75573e53b464fe4) · 12-27 · Apache-2.0 | Node ≥20.18.1、OpenCLI ≥2.1、Chrome 扩展，提供 Windows 安装说明。覆盖对话、附件、生图、配音、视频、模型与账号查询。[配音代码](https://github.com/a179-sanae/opencli-plugin-aistudio/blob/bbba007fe3c9ab6424761a88a75573e53b464fe4/audio.js)对比提交前后的音频，核对时长再保存 | [状态](https://github.com/a179-sanae/opencli-plugin-aistudio/blob/bbba007fe3c9ab6424761a88a75573e53b464fe4/status.js)仅返回就绪、登录、模型和 URL。[模型](https://github.com/a179-sanae/opencli-plugin-aistudio/blob/bbba007fe3c9ab6424761a88a75573e53b464fe4/lib/models.js)按付费标签分类。[对话](https://github.com/a179-sanae/opencli-plugin-aistudio/blob/bbba007fe3c9ab6424761a88a75573e53b464fe4/ask.js)每次新开，未指定模型时可能换模型。需另做计费识别、会话续接与停止恢复 |
| [kowloonzh/aistudio-draw](https://github.com/kowloonzh/aistudio-draw/tree/642f096db9d87bed8715d033177a327afe4ed75b) · 12-14 · 未确认授权许可 | Python、Playwright、独立 Chrome 配置，主打会员生图和改图。[脚本](https://github.com/kowloonzh/aistudio-draw/blob/642f096db9d87bed8715d033177a327afe4ed75b/scripts/draw.py)提示本人确认 PRO 和未选 API Key | 仍依赖人工核对，默认部分失败重试，包含本项目不采用的登录处理。只参考专用浏览器与并发隔离思路，不复制代码 |
| [MohammadAbuSalamah/aistudio-browser-image](https://github.com/MohammadAbuSalamah/aistudio-browser-image/tree/bec3feefcc3785f6afe1c92f6105fb9a4fad603e) · 12-23 · Apache-2.0 | [Skill](https://github.com/MohammadAbuSalamah/aistudio-browser-image/blob/bec3feefcc3785f6afe1c92f6105fb9a4fad603e/SKILL.md)指导浏览器 Agent 在付费提示时停止，含图片提取脚本 | 依赖 Agent 操作，仅生图。未证明每次能识别所选计费方式，不适合直接承担手动入口 |
| [Mag1cFall/AIStudio2API](https://github.com/Mag1cFall/AIStudio2API/tree/511fab610164955e1b58edfd63586c893fb49ae2) · 12-30 · MIT | Go 代理，区分 Playground 和 Build 代码助手，识别不同账户等级，提供 Windows 方案 | 依赖网页内部协议、账号材料及跨账号调度。[该提交](https://github.com/Mag1cFall/AIStudio2API/commit/511fab610164955e1b58edfd63586c893fb49ae2)加入断线换号重新生成。[失败计量反馈](https://github.com/Mag1cFall/AIStudio2API/issues/404)仅是个例，不能据此断言已扣量。不采用 |
| [chrysoljq/aistudio-api](https://github.com/chrysoljq/aistudio-api/tree/f2c51b816910007fe143e14626bba5cbac7cb0de) · 06-20 · README 标 MIT，未核实独立许可证 | 声称支持 Pro/Ultra，使用 Playground 网页协议、浏览器和本地网关 | 非公开接口和会话处理不符项目边界，不采用 |
| [iBUHub/AIStudioToAPI](https://github.com/iBUHub/AIStudioToAPI/tree/aa95e779820d286ddd83ef90f969fcdcdd734498) · 10-24 · CC BY-NC 4.0 | 有 Windows 部署说明，依赖旧 Build App 路径 | [维护者公告 #302](https://github.com/iBUHub/AIStudioToAPI/issues/302)确认该项目原有生成路径失效。不能由此推断整个 Playground 或 Build 网页均已关闭 |

## 建议下一步，尚未批准执行

1. 优先核对上文内置方案和平台允许范围。外部备选只参考 OpenCLI 的页面状态识别、单次点击和媒体校验。[OpenCLI 扩展清单](https://github.com/jackwener/OpenCLI/blob/bf43f06d4f2eeb2e9aef0e30b346ecfb6a8fa443/extension/manifest.json)申请所有站点、调试和 Cookie 等权限，超出 AI Studio 专用需求。不要在用户日常浏览器直接安装整套工具。
2. 先离线测会员模式、已选付费密钥、额度耗尽、账号变化、状态不明五种页面。付费或不明时不得上传和提交。确认可行且另获授权后，只读检查真实页面是否有稳定的会员模式证据。没有则停止，不做消费试验。
3. 若通过，再单独授权在同一会话完成两轮短对话，核对当前回合、额度来源、停止与重开。配音单独跑一段可播放样本，检查实际模型、文件和计费状态。生图、视频等逐项判断，不能继承对话的结论。断线查原请求，禁止盲目重投、换号或改用 API。
4. [现有判断逻辑](../src/adapters/aistudio/feasibility.ts)仍要求平台许可、分发与安装证据及七项实测。目前保持 BLOCKED。若决定更换连接方式，需先讨论与该方式相符的验收证据。
