# V16（#36）编辑 Flow 视频并组织场景交付 — 脱敏验收报告

- 工单：`#36 [V16] 编辑 Flow 视频并组织场景交付`（Parent: `#20` 用户故事 27、29、53、55）
- 分支：`feat/v02-36`（基线 `main` / `ff29572`）
- Schema 策略：核心 `HUB_MIGRATIONS` 保持 **v5**（零修改 `src/storage/migrations.ts`），新增幂等自举表 `flow_video_versions` / `flow_video_scenes` / `flow_scene_clips`（位于 `src/adapters/flow/video-scene-editor.ts`）。

## 实现摘要

1. **Flow 视频编辑与场景交付引擎（`src/adapters/flow/video-scene-editor.ts`）**：
   - 显式分类并核验全部 5 类操作边界：
     - `extend_clip`（延长片段）→ `cloud_regeneration`（云端重新生成·需核价）：强制最新报价、规格指纹与有效期校验；锁定 `--provider flow`，硬拦截未授权第三方端点与非 Flow 模型。
     - `edit_video`（修改视频）→ `web_handoff`（网页编辑器接手）或 `cloud_regeneration`（云端重新生成·需核价）：网页接手模式定位原片段引用（`remoteId` / `remoteArtifactRef` / `originalSha256`）并仅输出官方入口 `https://labs.google/fx/tools/flow`；回导视频执行容器可打开性与非覆盖写入校验。
     - `extract_frame`（提取帧）→ `local_processing`（本机处理·0 积分）：校验源视频容器与 SHA-256，本机生成可解码 PNG 帧产物并写入独立派生路径，原片绝不被覆盖。
     - `arrange_scenes`（排列场景）→ `local_processing`（本机处理·0 积分）：持久化片段顺序、源片段 ID、来源、边界类型与版本血缘（支持新建/重命名/添加/上移/下移/重排/移除/切换版本）。
     - `export_scene_deliverable`（预览并导出场景）→ `local_processing`（本机处理·0 积分）：逐项校验磁盘存在性、容器可打开性与 SHA-256，导出与预览顺序 100% 一致的确定性清单 JSON（`parityHash` 校验）；若任一片段缺失或损坏，精确定位对应 `clipOrder`、`versionId`、`remoteId` / `remoteArtifactRef` 并提示仅补下载（`recommendedAction: "redownload_only"`，`regenerateCalls: 0`）。
   - 原片保护与版本血缘：所有编辑、延长与抽帧均写入新派生路径，原片文件与 SHA-256 永不覆盖。
2. **共用 Hub 公开接口与快照**：
   - 向后兼容扩展 `hub_artifacts`（`.strict()`）：`flow_inspect_video_edit`、`flow_video_edit_op`、`flow_manage_scene`、`flow_export_scene`。
   - `HubSnapshot.flowVideoScenes` 暴露脱敏能力清单、版本血缘、场景顺序、缺失告警数与已导出场景数。
3. **Flow 编辑模式 UI（`src/panel/views/flow.ts`）**：
   - 仅在 `mode === "edit"` 新增 `renderFlowVideoSceneSection`（`data-testid="flow-video-scene-section"`），未修改图片模式、视频生成模式及既有编辑复用入口（保留图片编辑区给 #34）。
   - 展示清晰边界标签、片段上移/下移/移除、缺失片段定位告警（零盲目重生成）与「预览并导出场景」按钮。
   - 为动态槽位与编辑器容器补充稳定 `data-patch-key`，修复 `patchDom` 在新增反馈条时复制相邻未键控 `composer-box` 的 DOM 重复问题。

## (a) 自动化 / 模拟 / 受控验证（PASS）

- `tests/unit/v16-flow-video-scenes.test.ts`：**PASS**（3/3）
  - 核实 `HUB_MIGRATIONS` 保持 v5 及 5 类操作边界标签/计费/渠道锁分类。
  - 核实无报价/过期报价/规格不匹配拦截、第三方供应商与端点硬拦截、`--provider flow` 命令构造、受控延长写入新版本且原片 SHA-256 未变。
  - 核实本机抽帧（0 积分、可解码 PNG）、网页编辑器接手引导与防损坏回导校验、场景排序与预览==导出 100% 一致、删除磁盘片段后精确定位缺失项且 `regenerateCalls === 0`。
- `tests/integration/v16-flow-video-scenes-stdio.test.ts`：**PASS**（1/1）
  - 通过打包后 `build/plugin/bin/ai-hub-server.mjs` stdio MCP 公开接口完整验证登记原片 → 核验 5 类能力 → 无报价/第三方拦截 → 本机抽帧 → 网页回导 → 场景编排 → 导出一致性 → 删盘缺失定位（`regenerateCalls === 0`）。
- `tests/ui/v16-flow-video-scenes-panel.test.ts`：**PASS**（1/1）
  - 本机无头 Chromium + SEP-1865 宿主桥接实测 375×760 视口：切换至 Flow 编辑模式、可见三类边界标签、点击本机抽帧（0 云端积分）、加入场景、导出校验 100% 一致、模拟删盘后展示 `flow-scene-missing-alert`（含 `fv_ui_orig_1`、`rm_ui_1#mp4`、`重生成次数：0`）且横向溢出 ≤ 1px。
- 回归测试：`tests/unit/v15-flow-video-spec-pricing.test.ts`：**PASS**（3/3）。
- 说明：`tests/ui/v15-flow-video-panel.test.ts` 在所有功能断言通过后偶发 Windows 临时目录 `fs.rmSync` `EPERM` 句柄释放竞争（未改动 V15 测试文件，首轮运行 task-110 已全绿通过）。

## (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：exit 0（0 errors）
- `npm run build`：exit 0（`panel.html` 571.5 KiB、`ai-hub-server.mjs` 3479.9 KiB、`dist/ai-hub-0.1.0.zip` sha256 `85a2a536951afd88...`）
- `npm run validate:plugin`：exit 0（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，清单 SHA-256 一致）

## (c) 桌面真机交互 / 陌生用户试用 / 真实在线云端消费（`NOT_RUN`）

- 桌面宿主真实重装与冷启动交互验收：`NOT_RUN`
- 5 位陌生用户可用性试用：`NOT_RUN`
- 真实 Google Flow 在线视频延长/编辑扣费实测：`NOT_RUN`（本票不授出真实消费权限，未触发任何真实云端登录、上传或扣费）

## 安全与脱敏边界

- 零个人用户名、邮箱、真实路径、凭据、Cookie 或账号余额。
- 未修改 `%USERPROFILE%\.gemini\config\plugins`、`config.json` 或主仓库根目录文件。
