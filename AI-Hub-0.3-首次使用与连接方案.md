# AI Hub 0.3 · 右栏直接使用，Agent 自主执行

2026-12-29 第三轮核对 · 已确认 Flow 计量依据、本机 Colab CLI 来源与新用户候选版本、AI Studio 进程分工。接入路线仍须逐项验证，正式插件仍为 0.2.0。本文取代首轮讨论稿中“由用户去网页完成”的建议。

[0.3 规格与工单 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) · [体验 18 项工具](./方案附件/AI-Hub-0.3-首次使用体验稿.html) · [0.2 能力目录](./src/capabilities/catalog.ts) · [原发布验收](./docs/RELEASE_ACCEPTANCE_0.2.md) · [项目交接](./HANDOFF.md)

## 一、已经定下来的产品体验

**用户可以一直留在右栏。** 安装插件后无需先建项目、打开终端、填路径或读文档。第一次使用某项工具时，Hub 先识别本机已有程序与登录状态。缺少什么才在当前任务里提供「安装并连接」。装好自动复查，回到原来的输入位置。另两个平台不用陪着安装。

**同一件事可以自己做，也能交给 Agent。** 自己点按钮即可完成，无需先发对话。Agent 可以从对话直接发起，无需用户预先打开侧栏。在已授权账号、能力、文件范围、额度和期限内，Agent 自己完成准备、检查、提交、监控、恢复、保存和报告。已授权的常规操作不逐步追问。

**本人只处理真正需要本人的事。** 第一次登录、选择账号、同意第三方组件或浏览器权限、验证身份、扩大授权时可能出现系统或浏览器窗口。返回后插件自动继续。日常不要求用户到网页粘贴提示词、点击 Run、查价格、下载再导入、选择机器或关机。后台若依赖浏览器，用户不负责操作它。受限功能显示「当前不可用」和实际原因，保留任务并可重新检查。无法自动完成就记未达标，不能让人代做后宣称打通。

### 可直接试的三个场景

1. **Colab** → 启动和释放机器 → 选 T4 和时间 → 启动 → 运行脚本或管理文件 → 总览 → 管理或释放。已有 CLI 的机器跳过安装。关闭面板不会自动释放。
2. **Flow** → 生成视频 → 选择首尾帧 → 交给 Agent → 准备工具并登录 → 核对本次上限。可勾选同范围再授权一次，完成后点「再做一次」，验证自动执行和次数耗尽。
3. **AI Studio** → 语音合成 → 多人对白 → 输入台词 → 连接并登录 → 检查计费 → 取得结果。再试对话、录音转写或决策，复用账号，分别检查工具资格。

演示只在内存中运行，刷新重置。覆盖全目录、两种执行入口、故障和授权交互。内容、文件、模型可用性、价格与回执均为示例，没接真实平台。正式版本要用文件选择、预览、参数、进度和真实成品替换演示文本。

### 从第一次用到日常使用

| 使用时刻 | 右栏给出的操作 | Hub 负责的事 |
|---|---|---|
| 第一次打开 | 三个平台、常用操作和未完成任务 | 本地探测与恢复，不因打开而下载或消费 |
| 用户说“帮我做四张海报” | 任务已准备，必要时仅要求一次安装和登录 | 先保存输入。已装就复用，缺失时显示来源、下载量、权限及风险。用户可取消、稍后继续 |
| 连接完成 | 回到四张海报，显示模型、画幅、张数和额度 | 在原任务重新确认账号、能力及授权。只估算的任务不能因此开始生成 |
| 日常使用 | 自己生成、交给 Agent、暂停后续、保存、选中部分继续 | 同一任务、共享账本。手动操作会占用相同预算。Agent 不得跨账号或切渠道 |
| 少一张、断线、重开 | 先显示已保存的三张和未确认的一张 | 查原记录。可恢复就补取，无法证明没提交时不重投 |
| 接入失效 | 「重新登录」「修复工具」「重新检查」三者中真正有效的一个 | 能自动修复就先修复。平台能力缺失时明确说明，不引导去无关设置 |

四页和原生风格保留。总览优先提示未释放的机器、可能已消费的请求、等待本人处理的任务。各平台页显示用途，常用操作一层可达，专业选项在具体工具里展开。搜索覆盖全部能力。默认保存到全局工具箱，允许一次复制到工作区或只关联本次任务。输入、日志、凭据和授权均不因关联自动扩大范围。

## 二、接入结论和证据等级

| 平台 | 优先路线 | 本轮已知 | 必须证明的最后一步 |
|---|---|---|---|
| Colab | 复用当前机器上能运行的 CLI。缺失才安装。官方 REST/MCP 另作可选适配 | 本机 CLI 和项目执行器的只读调用已实测。0.2 另有显式配置和核验限制 | 真机开停、执行、传输、复用和异常释放，逐项拿到后端证据 |
| Flow | 固定版 gflow-cli，按真实命令重写图片、视频和恢复适配 | 已查官方计量规则、上游实现与本地差异。未在本机安装或登录 | 账号能用、限额可执行、真实文件与消费可对账、断线不重投 |
| AI Studio | 先验证获准的会员网页会话能否由本地组件驱动。仅允许已核实的工具 | 官方把会员日额度限制在网页。尚未找到向一般插件开放的同额度调用接口 | 服务允许、连接可靠、能核对计费、自动提交和取回结果。失败则该项仍未接通 |

不能将三种证据混用。真实程序的帮助只证明存在该命令，查询成功只证明读取，任务成功要求目标渠道有真实回执或结果，还要说明消费与遗留资源状态。

## 三、Colab · 先用本机现成能力

### 给其他用户安装什么

**首个候选基线为 Google 官方发布的 `google-colab-cli==0.8.1`，复用与新装使用同一发行来源。** 核对日它是 [PyPI 最新版本](https://pypi.org/project/google-colab-cli/)。本机 uv 收据为未锁版本的包名，入口是 `colab_cli.cli:main`，PATH 入口和 uv 工具目录内的启动器哈希一致。与 [PyPI 官方 wheel 及发布证明](https://pypi.org/project/google-colab-cli/0.8.1/#files)核对，下载包 SHA-256 为 `ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e`。排除安装器会更新的 RECORD，包内 29 个文件逐字节一致，含全部 22 个 Python 文件，模块目录无额外 Python 源文件。未发现定制版或补丁。未比对全部传递依赖，不能还原最初下载镜像。不要再分“本机特供版”和“官方版”。

- [上游打包信息](https://github.com/googlecolab/google-colab-cli/blob/v0.8.1/pyproject.toml)要求 Python ≥3.12，wheel 标签为 py3-none-any。Windows 下由安装器生成 colab.exe。能装和官方承诺支持是两个问题。本机 CPython 3.14.8、uv 0.12.23，按 Windows x64、Python 3.14.8、PyPI、仅二进制包做 `uv pip install --dry-run`，解析出含主包在内 68 个包，无实际安装。这是依赖解析证据，不能当成全新电脑实测。
- 已装同版且检查通过则复用，不重装、不替换登录。其他版本先核对命令和行为，不能判断兼容时建议并行准备受管版本，不覆盖用户安装。
- 新装按平台分发经验证的 Python、锁定的 wheel 和依赖哈希，安装到插件独立目录。用户无需提前装 Python 或 uv。Windows x64 先按本机组合做干净环境验收。未通过的系统或架构不得承诺可执行。升级前独立回归，不能永远跟随 latest。用户在自己的账号上授权，严禁分发原机器的虚拟环境、凭据或会话。

### 已复核的本机事实

- 用户的 Windows 环境有原生入口 `colab.exe`，来自用户级工具目录，当前 PATH 可找到。应使用 `colab version`，该版不接受顶层 `--version`。本次识别为 0.8.1。
- 在正常用户权限下，直接运行和通过项目 [ProcessColabExecRunner](./src/adapters/colab/exec-runner.ts) 的 `readOnlyStrict` 模式自动定位后运行 `version`、`usage`、`sessions` 均退出 0。用量字段存在，核对时服务端返回无活动会话。不记录个人路径、账号和余额。初次沙箱执行因 CLI 无法写自己的日志而失败，不能归为未安装。
- 核过 `new`、`stop`、`exec`、`upload`、`download`、`ls`、`whoami` 的帮助。创建和停止命令可解析，不据此声称已开过机器。[上游 0.8.1 支持声明](https://github.com/googlecolab/google-colab-cli/blob/v0.8.1/README.md)仍只列 Linux/macOS。对本机采用实际证据，不能因平台名称一刀切，也不能为其他 Windows 安装担保。
- 0.2 的[定位器](./src/adapters/colab/locator.ts)能发现它，但[服务初始化和渠道裁决](./src/server/index.ts)还要求显式 CLI 配置并检查 Windows 核验状态。[启动驱动](./src/adapters/colab/standalone-runtime.ts)另查授权账号、机器、预算。[设置页](./src/panel/views/settings.ts)没有完成实际开停核验的流程。用户看到的「已连接」仅覆盖读数。
- 本机 `colab files --help` 退出 2，实际是 `colab ls -s <会话> <目录>`。上游[命令实现](https://github.com/googlecolab/google-colab-cli/blob/v0.8.1/src/colab_cli/commands/files.py)按行返回文件名，目录带斜杠。[本地文件浏览](./src/adapters/colab/file-browser.ts)调用 `files ls` 并期待 `AIHUB_FILES_JSON:` 结构化元数据。[白名单](./src/adapters/colab/exec-whitelist.ts)、解析器和测试替身都要改。只改命令名还会失败。

### 实施步骤

1. 服务在启动和安装完成后用同一个定位器选择可信可执行文件，绑定版本、路径指纹、账号和权限范围。核实终端与宿主环境差异，检测失败分别报告缺失、日志不可写、身份失效、版本或参数不兼容。默认复用用户的环境，绝不覆盖其 CLI。用户无需设置环境变量。
2. 无消耗检查只读查询和命令格式。首次真实开机前提示「已找到 Colab。首次验证将开一台机器并释放，可能消耗算力」。选择可用硬件、估算上限、最长时间和失败处置，**另行授权**。建立仅限这一台的受监督验证通道，允许未核验时进行这次明确批准的验证。权限的有效范围和验证成功证据分别存储。正常入口继续受控。不能让用户手改布尔值，不能陷入“先通过验证才能验证”的循环。
3. 先记录现有会话，生成唯一归属名，按 [session.py](https://github.com/googlecolab/google-colab-cli/blob/v0.8.1/src/colab_cli/commands/session.py) 的真实参数创建，例如 `new -s <Hub名> --gpu T4`。核对服务端会话标识、实际硬件和费率，发现不一致先处置自建实例。独立开机不强制上传脚本。对执行、传输另做小文件往返和输出校验。程序失败也要进入释放流程。禁止 `stop --all`。
4. 文件列表仅按实际可见信息展示，未知大小、哈希或链接状态不能伪造。需安全元数据时使用可证明归属的官方文件通道，或经过用户授权的固定只读检查程序，未通过时禁用风险操作。下载先写临时文件，按可获取的证据校验，失败不覆盖现有文件。
5. 停机仅操作归属和标识都吻合的目标，随后查服务端列表。创建超时先对账，不能再发一次 new。断线、系统睡眠、任务取消或宿主退出后优先恢复未清账实例。独立监督进程与到期回收需在 Windows 真测。电脑关机或失联时没有可靠的服务器端限时机制就不能承诺硬性截止，禁用无监管长任务。已有手动实例交给 Agent 时明确是否允许释放，默认不释放别人的机器。
6. **独立备用路线**。[Colab REST](https://developers.google.com/colab/api/reference/rest) 支持规格、创建、查询和删除。[创建请求](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/create)需启用 API 和 `auth/colaboratory` 授权，持久化同一 UUID4 requestId 和操作编号。采用[桌面 OAuth + PKCE](https://developers.google.com/identity/protocols/oauth2/native-app)，应用方准备合规客户端和配额。可评估[官方远程 MCP](https://developers.google.com/colab/api/reference/mcp) 的会话和代码执行，文件用[短时运行时连接](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes)在服务内传输。关闭 kernel 不释放运行时，必须核实删除。订阅档位不能推算 CU。先证明身份、扣量、权限和归属一致，不能中途换通道。本机现有 CLI 无需为此重装。

## 四、Flow · 把图片和视频分开接

**图像限次来自 Google Flow 平台。** [Google 官方图像配额](https://support.google.com/flow/answer/16729550?hl=en)适用于 Flow 服务，使用网页还是 gflow-cli 不改变规则。目前生成和放大图片均为 0 积分。模型、分辨率和放大操作有不同限额，部分模型共享。自首次使用相应模型或共享池起 24 小时重置，不能按本地午夜推断。未见额度耗尽后改扣 Flow 积分或通用 AI 积分购买额外图片的官方路径。不要承诺买积分就能继续，也不能把调用 Gemini API 当作 Flow 续量。

图片页面显示模型、数量、适用的限额与重置依据，不提供积分池和单张积分上限。区分官方上限、本机记录、服务端确认剩余，不能用上限减本机用量冒充跨设备余额。余量未公开时如实标注。耗尽时保留队列，已授权且有独立额度的模型可供选择，不能自行换模型。若官方规则变化，重新核验后再开放受影响路径。

### 首次连接

用户先输入描述或选择素材，然后点「安装并连接 Flow」。插件先查已评估的 gflow、Python、Chrome 和所需浏览器组件。缺失时显示来源、体积、位置、第三方风险和移除方式，确认后在专用目录准备 uv、Python 和锁定依赖，支持断网重试。复用兼容程序时也要隔离账号配置。程序和浏览器配置分别管理，保持工作目录干净，避免读取项目里的 .env 和其他供应商密钥。

按 [gflow 0.124.0 安装文档](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/README.md)和[配置文档](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/docs/CONFIGURATION.md)设置受管 GFLOW_CLI_HOME 和专用配置。安装后取 `gflow --help --json` 和各子命令定义，检查参数和帮助版本。原地发起 `auth login --browser chrome`，本人完成登录后自动核实 `auth status`、`credits user` 与账号。登录动作独立于只读命令白名单。不得让用户抄路径、复制 Cookie 或自己寻找仓库。

### 必须修正的执行逻辑

| 用户任务 | 适配方式 | 实际计量与失败处理 |
|---|---|---|
| 文字生图、参考图 | [图片命令组](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/src/gflow_cli/cli_image.py)的 image t2i / i2i。提示词为位置参数，明确 Flow 来源、模型、比例、单张和输出位置 | [官方图片用量](https://support.google.com/flow/answer/16729550?hl=en)目前将生图、放大列为零积分，按模型每日限次，部分模型共享。只有已核实适用的动作才按零积分处理。逐张占用本地授权张数，不能把官方上限当个人剩余 |
| 修改、放大、提取 | i2i、image upscale、layers、svg 按支持矩阵逐一核对。局部遮罩和多操作编辑需单测 | 保留原件和版本，区分本地编辑和云端生成。不能用整图重画冒充局部编辑 |
| 文字、图片、首尾帧、参考素材视频 | [视频命令组](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/src/gflow_cli/cli_video.py)的 video t2v、i2v、i2v 配首尾两帧、r2v。每次按模型、时长、分辨率、数量和输入方式重查 | [官方视频用量](https://support.google.com/flow/answer/16526234?hl=en)用于解释估算。仅支持且能在提交前拒绝超限的路径才用 --max-credits。显示授权上限与已验证报价的差别，未知或超额就停止 |
| 视频编辑和场景 | video edit、extend、scene、assemble 分别对照版本和账号，提帧、排列、导出优先本机处理 | 按步骤列出是否联网、是否上传和是否消费。续写不能复用原始创建报价 |
| 素材、复用、断线恢复 | 持久化任务及媒体编号，核对 [data media / data download](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/src/gflow_cli/cli_data.py)。原文件校验通过才标已保存 | 有编号查原记录，无编号且结果不明保持待核对。不得整批重跑、用重新生成冒充下载 |

本地[图片驱动](./src/adapters/flow/image-driver.ts)和[视频驱动](./src/adapters/flow/video-driver.ts)调用了 `image quote`、`video quote`。在[固定版注册代码](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/src/gflow_cli/cli.py)、图片和视频命令组中未找到。上游[使用手册](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/docs/USAGE.md)明确图片不接受 `--max-credits`。现有 `--pool`、`--item-index`、`--idempotency-key`、提示词、输出参数及媒体恢复命令都须逐条重新核实。不要将 Hub 的内部字段作为假定的上游参数。request-key 能标识请求，不能证明平台已去重。

[上游余额代码](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/src/gflow_cli/cli_credits.py)的总量不能证明每日、每月、额外购买积分的分池余额。若授权仅允许某一池，必须能阻止动用其他权益。做不到时停止，不把视频总上限当分池保证。真实账号仅在明确预算内做最小验证。

**仍存在平台风险。** [上游说明](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/docs/GOOGLE_FLOW_API.md)和[账号风险说明](https://github.com/ffroliva/gflow-cli/blob/v0.124.0/docs/ACCOUNT_SAFETY.md)将它定位为非官方方案。本次未找到能直接消费个人 Flow 权益的官方通用开发接口。接入前核查适用条款、授权和账号风险。不能以开源许可替代平台许可，不绕过身份验证或风控。无法满足条件时标记受阻，不换用 Gemini API。

## 五、AI Studio · 先验证会员网页能否真正由插件操作

### 用户不需要单独部署服务器

继续使用[现有插件配置](./plugin/mcp_config.json)中由 Antigravity 拉起的 AI Hub 本地 Node.js MCP 服务。右栏和 Agent 都向它发任务。设计目标是零手动启动、零外网监听，不要求用户维护第二个 HTTP 服务、开放端口或租用云服务器。AI Studio 推理仍由 Google 提供。

| 路线 | 已证实的宿主能力 | 还要验证什么 |
|---|---|---|
| 复用反重力内置浏览器 | [浏览器子 Agent](https://antigravity.google/docs/browser/)可操作网页，登录环境按反重力账号独立保存。[MCP Apps](https://antigravity.google/docs/mcp-apps/)可以通过 ui/message 发起后台对话 | 后台对话不等同于可编程浏览器接口。右栏 tools/call 只到自己的 MCP 服务。未找到让插件直接接管内置页面并取得结构化回执的公开接口。先探测能否可靠回传、停止、核算额外 Agent 用量。不得把每次手动操作默认改成消耗模型额度的对话 |
| 复用现有 Hub，配浏览器连接组件 | [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)允许 Chrome 在建立连接时启动本地辅助进程，使用标准输入输出通信 | 若宿主不能直接控制，先核实服务许可、安装确认、站点权限与回读可靠性。可在受控连接期间多一个本地进程，不要求用户打开终端或常驻部署。关闭端口后按 Chrome 生命周期退出，Hub 保留未完成任务 |

两条路线都未真实接通。已有回环 HTTP 测试桥不作为面向用户的安装要求。即使采用扩展，普通任务仍须右栏独立完成。

### 三条容易混淆的路线

1. **会员网页会话是本项目目标。** [Google AI 方案文档](https://aistudio.google.com/docs/google-ai-plans)明确，订阅日额度用于 AI Studio 网页内的 Playground、Build 等适用界面。相同账号也可能切到付费项目。没有找到可直接让任意插件消耗这份日额度的通用 API。
2. **官方开发接口另算。** [Gemini API CLI](https://github.com/google-gemini/gemini-api-cli)和 [JS SDK](https://github.com/googleapis/js-genai)适合程序化调用，使用 API 项目的凭据与额度。会员可领取的月度 Cloud 赠金可能抵扣付费请求，不能据此承诺不扣现金。默认关闭，不代用户申请、绑定、充值或切换。即便以后用户另行选择，也不能算会员接入验收。
3. **第三方编程工具试点不能直接拿来用。** [Google 公布的试点名单](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)面向指定产品、模型和期限，额度也独立。没有证据表明本插件能使用该试点。

### 建议先验证的实现

目标是「右栏写内容 → Hub 驱动专用 AI Studio 页面 → 右栏显示真实结果」。后台可以使用网页界面，用户不操作日常网页。先确认[服务条款](https://aistudio.google.com/docs/terms)、[Google API 访问要求](https://developers.google.com/terms)和发布规则允许所选方式。浏览器能工作不等于已获平台许可。若没有允许且可靠的方式，保留为发布阻塞，不能用未公开接口、导出登录凭据、隐藏自动化身份或付费调用解决。

- **先做最小实验。** 在支持的标准浏览器中，优先评估只限 AI Studio 域名的 Chrome 扩展和 Native Messaging。本地组件按任务同 Hub 通信。浏览器负责登录，扩展只操作明确绑定的专用标签页和公开可见控件，不读日常页面、不索取 Cookie、不需要开发者模式作为正式安装步骤。浏览器需保持可用，可由受管启动流程唤起。先真测登录保持、切号检测、发送、读取、停止与重开。窗口唤起、授权和后台恢复均须在宿主实测。
- **首次用时怎么装。** 点击「连接 AI Studio」后准备本地组件，清楚展示浏览器需要的站点权限。若走 Chrome 扩展，Windows 普通发行涉及[商店分发和本人确认](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions)，不承诺静默安装。只用 [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) 的临时权限不能满足跨次自主运行。由发行方完成扩展审核、固定 ID、签名、安装和卸载逻辑，用户只做必要授权。若无法按需顺利安装，仍未达到首次使用目标。
- **消息和文件。** [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)由浏览器扩展发起连接，限定允许的扩展来源。原生宿主与现有 MCP 服务分别运行，使用按当前用户隔离的本机 IPC 协调，不能争用同一条 stdio。只传受限动作、会话引用、状态和结果。大文件分块、有大小限制和校验，先证明能传入指定附件并接回原文件。远端内容只作数据处理。无授权目录、其它标签、其它会话不可读。
- **备选比较。** [宿主浏览器](https://antigravity.google/docs/browser/)由 Agent 使用，未核实插件能否独立调用，不能作为手动入口的隐性前置。[Playwright 专用配置](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)适合离线测试及允许的试验，但 [Google 可能拒绝受自动化软件控制的浏览器登录](https://support.google.com/accounts/answer/7675428?hl=en)。不能假定能用，不绕过拒绝。两种方式都必须满足相同的计费、授权与回读验收。

### 现有代码该接在哪里

[服务入口](./src/server/index.ts)只注册了[回环测试桥](./src/adapters/aistudio/loopback-http-bridge.ts)。[PlaygroundAutomationBridge](./src/adapters/aistudio/auto-playground-driver.ts)已有页面观察、填充、提交回读和恢复方法，但接口把 liveOnlineVerified 固定为 false，且有真实调用增量恒为 0 的逻辑。不能只改标志、把测试桥指向公网或以开了网页为成功。设计独立生产适配器、运行证据和真实用量审计，测试桥保持隔离。

1. 连接时核对站点、账号、工具、模型、页面模式、会员资格及付费项目状态。没有看到钥匙图标不等于免费。取不到正面证据时暂停。
2. 每次上传前、提交前重查账号、权限、附件清单和计费方式。绑定会话、任务和一次性提交编号。模型与账号改变时旧许可失效。
3. 记录已提交证据，再等待本轮新回答、音频、图片或文件，不能读到历史结果就算成功。保留远端会话引用，重开后按引用查原任务。停止后核对实际执行和可能的消费。
4. 首个实验用普通 Gemini 完成连续两轮，再逐项测附件和媒体。每类工具独立证据，计费状态不继承。Live、Build、Agents 等可能存在独立条件。若某项仅提供 API 访问，明确标注会员路径尚未可用。

## 六、完整功能清单与验收

下列每行都要验证两个入口。手动从右栏开始并取回结果，Agent 从对话开始、独立执行并回写同一任务中心。用户举例的生图和问答只是起点。右栏没有对应操作或 Agent 无法直接调用时，该行不算完成。存在多个子功能时分别记录，不能用其中一个代表整行。

| 能力 ID | 用户能做什么 | 成功至少要看见 |
|---|---|---|
| `colab:usage` | 查 CU、速率、使用曲线和活跃会话 | 来源、时间、真实样本和机器归属 |
| `colab:runtime` | 选 CPU/GPU/TPU、内存、时间，开机、复用、提前释放 | 后端确认实际规格、归属、释放结果，失联时告警 |
| `colab:script` | 运行脚本或 Notebook，短任务、长任务、检查点、停止 | 输出、错误、日志、文件与资源去向 |
| `colab:files` | 浏览、上传、下载、独立授权的 Drive 归档 | 文件内容、版本、位置与校验结果 |
| `flow:image` | 文生图、参考生图、批量、画幅、模型 | 原图、逐张用量、失败项可单独处理 |
| `flow:image_edit` | 连续改图、局部修改、放大、提层、SVG | 原件不变、版本关系和可用导出件 |
| `flow:video` | 文生、图生、首尾帧、角色或素材参考 | 可播放文件、实际规格、积分来源与结算状态 |
| `flow:video_edit` | 延长、改片、提帧、镜头排列、场景导出 | 本地与云端步骤分清，时间线及可播放成片 |
| `flow:assets` | 搜素材、复用角色、找回、补下载、保存与交付 | 原任务和媒体编号正确，无重新生成 |
| `aistudio:chat` | 模型、系统指令、文字、图片、文档与多轮追问 | 同一真实会话连续两次回复，允许停止和选中交接 |
| `aistudio:image` | Nano Banana 生图、参考改图、连续修改 | 原图、版本、来源明确为 AI Studio |
| `aistudio:reasoning` | 普通推理，指定 Gemini Decision 等模型打分 | 真实模型名、评分或比较结果，不能用普通对话冒充指定模型 |
| `aistudio:speech` | 单人旁白、多人配音、音色与风格 | 可试听、下载音频，人工核验角色与自然度 |
| `aistudio:audio` | 录音理解、转写、纪要、字幕与时间点 | 原音定位、文本、可保存字幕 |
| `aistudio:music` | 原创音乐、风格与变体 | 可试听与保存的真实音频，单独核验模型资格 |
| `aistudio:video` | 已有视频理解、分镜提取、视频创作 | 理解有时间点，创作有实际视频，各自验收 |
| `aistudio:tools` | 搜索、JSON、函数、代码执行 | 各自的引用、结构、调用记录或运行结果，工具权限单独约束 |
| `aistudio:experiments` | Live、Build、Agents | 分别验收交互会话、可运行原型、任务执行记录。发布或部署另授权 |

本表是目标清单，[模型文档索引](https://aistudio.google.com/llms.txt)只用于发现候选。模型有开发接口不能证明会员网页可用。所有结果支持任务内查看、保存到全局空间、按需复制到工作区与选择性交给 Agent。音乐、视频、实时交互、应用构建、代理任务等实验能力单列，明确可用与受阻的具体子项。

## 七、让一套实现同时服务右栏和 Agent

保持[单一 Hub 服务](./src/server/mcp-server.ts)。[宿主 MCP Apps 文档](https://antigravity.google/docs/mcp-apps/)说明面板只能调用所属服务，关栏会中止在途调用，页面没有持久浏览器存储。不要把安装进度、授权、提交锁、已创建的实例或会话只保存在面板内。任务是服务端持久记录，右栏随时可重开，Agent 不依赖画面存在。

- **发现与准备**。扩展 hub_status，提供按账号、具体动作、模型、渠道划分的可用性及核验时间。增加受限的准备操作，区分安装、登录、重查、修复、取消和移除。Agent 能提出准备和继续请求，不能替本人确认扩权。服务只执行固定来源、锁定版本、完整性校验通过的安装计划，不接收任意命令。临时目录安装后检查，失败回退，只删除受管组件。
- **执行与预算**。hub_plan 返回所需文件、用量依据、上限、现有授权和唯一下一步。hub_policy 保存账号、平台、动作、渠道、允许的文件、单次及累计上限、期限和是否允许自动继续。初始按次，也可以授权持续执行。仅估算不提交、不上传。已有授权时 hub_submit 复查后直接执行。撤销后立即阻止后续提交。不能用重新安装或换工作区绕过原预算。
- **异步与交付**。服务立即返回任务编号，后台分步执行，记录提交前、已提交、接收、文件校验、结算和回收状态。hub_jobs、hub_artifacts、hub_control 支持观察、暂停、停止、查原结果、仅重试确认未提交项。hub_handoff 用于移交指定内容，日常不依赖人工网页接手。所有可消费适配器需要可核验的外部调用记录，生产失败不得退回模拟成功。
- **最小跨平台验收**。用户在 Flow 选一张图，授权 Agent 让 AI Studio 写两句旁白并配音，再在指定 Colab 实例合成短片、取回、按授权释放。只传选中内容，记录各平台来源、费用及结果。第三步失败不得重跑前两步。任何一个平台只有人工接力就算该案例失败。

## 八、候选技术与实施安排

| 组件与维护核对 | 复用方式、许可与成本 |
|---|---|
| [Colab CLI 0.8.1](https://pypi.org/project/google-colab-cli/0.8.1/)（12 月 5 日，Apache-2.0） | 复用本机和现有子进程执行器，补真实 Windows 参数和输出契约。新装需核对 Python 环境 |
| [Google Auth Library 现行仓库](https://github.com/googleapis/google-cloud-node-core/tree/main/packages/google-auth-library-nodejs)（清单 10.6.2，Node ≥18，Apache-2.0） | 仅作官方接口备选，旧仓库已迁移。增加 OAuth 客户端管理和审核成本 |
| [gflow-cli 0.124.0](https://github.com/ffroliva/gflow-cli/releases/tag/v0.124.0)（12 月 27 日，MIT）与 [uv 0.14.0](https://github.com/astral-sh/uv/releases/tag/0.14.0)（12 月 17 日，MIT 或 Apache-2.0） | 锁 Python 3.13 和依赖，使用[专用环境](https://docs.astral.sh/uv/pip/environments/)。兼容现有结构，需要跟踪账号差异、浏览器与命令变动 |
| [FlowPilot 0.1.7](https://github.com/Rocco3D/FlowPilot/releases)（12 月 16 日，[项目](https://github.com/Rocco3D/FlowPilot)为 MIT，Node ≥22.12、Chrome） | 可比较其登录和诊断体验。同样非官方，额外服务与适配成本较高，未证明更好地约束积分，暂不并行安装 |
| [Chrome 扩展示例](https://github.com/GoogleChrome/chrome-extensions-samples/tree/main/api-samples/nativeMessaging)（Apache-2.0，示例非成品，发布前复核维护和兼容） | 只借鉴消息协议，需开发商店扩展、原生宿主、授权配对、附件与断线恢复。项目已有 [Playwright 1.66.1](https://github.com/microsoft/playwright/releases/tag/v1.66.1)（12 月 18 日，Apache-2.0）继续承担离线测试 |
| [Gemini API CLI 0.8.0](https://github.com/google-gemini/gemini-api-cli/releases)（12 月 17 日，Windows 二进制）及 [JS SDK 3.12.0](https://github.com/googleapis/js-genai/releases)（12 月 18 日，Node，均 Apache-2.0） | 只作可选开发者接口对照。不能作为会员渠道的替代实现，无默认安装 |

### 开发先后与停止条件

1. **先查高风险假设。** 优先确认 AI Studio 会员网页自动化的允许范围和最小可行性。同步核对真实 gflow 帮助、Colab 文件列表与用户权限。禁止在未证明提交和回读前再铺一轮表单。AI Studio 受阻时继续独立平台，保留明确的整体验收阻塞。
2. **打通共用准备与恢复。** 旧用户自动发现已有安装，新用户按需准备。用干净机器、已有 CLI、权限不足、代理或网络中断、取消登录、换号、重开和升级回退逐个测。
3. **分别拿真实结果。** Colab 受监督开停和小文件往返。Flow 一张图及一段独立限额视频。AI Studio 两轮回答及一种媒体。每项事前单独说明账号、动作、额度、停止条件及结果去向，取得预算授权再做。最小案例通过后继续本表所有子项。
4. **正式验收。** 每行记录手动与 Agent 的测试环境、版本、证据、用量、错误恢复、剩余资源及阻塞项。自动化测试、离线演示、本机真实只读、真实在线执行、人工验收分列。真实桌面测冷启动、重复唤起、切号、关栏、明暗和缩放。邀请 5 位陌生用户，10 秒内理解用途，30 秒找到下一步，90 秒到准备完成或本人登录确认，外部等待另计。至少 4/5 独立完成，5/5 说清费用与停止方式。

**调研范围**包括 0.2 宿主单次巡查、本机 Colab 只读复核、文档源码核对和 18 项离线演示。调研未安装新依赖、修改正式插件或调用生成服务。真实开停、文件往返、Flow 连接及生成、会员会话自动操作、双入口真实验收、完整桌面与用户试用均为 `NOT_RUN`。开发进度见[项目交接](./HANDOFF.md)。
