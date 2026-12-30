import type { AiStudioMemberConnectionStatus, AiStudioOverviewDetail } from "../../shared/types.js";
import { escapeHtml } from "../utils.js";

// ============================================================
// R20 (#68): AI Studio 会员连接架构与状态卡片（右栏）
// Browser-safe renderer (ZERO node:* imports, ZERO 假连接/假提交按钮)
// ============================================================

function stateTagClass(mc: AiStudioMemberConnectionStatus): string {
  if (mc.state === "verified_bound" && mc.productionUnlocked) return "tag tag-ok";
  if (mc.state === "r04_blocked" || mc.state.startsWith("paused_")) return "tag tag-danger";
  return "tag tag-warn";
}

export function renderAiStudioConnectionCard(ai?: AiStudioOverviewDetail): string {
  const mc = ai?.memberConnection;
  if (!mc) {
    return `
      <section
        class="card-section"
        data-patch-key="aistudio-member-connection"
        data-testid="aistudio-member-connection-card"
        data-state="r04_blocked"
        data-production-unlocked="false"
        data-requires-server="false"
        data-open-tcp-port="false"
      >
        <div class="row-nowrap">
          <h3>会员连接与零服务架构（R20）</h3>
          <span class="tag tag-danger" data-testid="aistudio-member-connection-badge">R04 阻塞（未解锁生产会员连接）</span>
        </div>
        <p class="sub-text">尚未载入 R20 会员连接状态；默认保持 Fail-Closed 阻塞，不会回退回环测试桥或开发者付费 API。</p>
      </section>
    `;
  }

  const guardsHtml = mc.failClosedGuards
    .map((guard) => `<li class="sub-text">${escapeHtml(guard)}</li>`)
    .join("");

  const bindingSummary = mc.remoteSessionRef
    ? `已持久化绑定引用：${escapeHtml(mc.remoteSessionRef)} · 账号：${escapeHtml(mc.accountAlias ?? "未绑定")} · 模型：${escapeHtml(mc.activeModel ?? "未确认")} · 计费：${escapeHtml(mc.billingConfirmed)}`
    : "尚未建立专用标签页或远端会话绑定。";

  return `
    <section
      class="card-section"
      data-patch-key="aistudio-member-connection"
      data-testid="aistudio-member-connection-card"
      data-state="${escapeHtml(mc.state)}"
      data-production-unlocked="${mc.productionUnlocked ? "true" : "false"}"
      data-r04-verdict="${escapeHtml(mc.r04Verdict)}"
      data-connector-kind="${escapeHtml(mc.connectorKind)}"
      data-requires-server="false"
      data-open-tcp-port="false"
      data-isolated-from-loopback="true"
    >
      <div class="row-nowrap">
        <h3>会员连接与零服务架构（R20）</h3>
        <span class="${stateTagClass(mc)}" data-testid="aistudio-member-connection-badge">${escapeHtml(mc.stateLabel)}</span>
      </div>
      <div class="notice ${mc.productionUnlocked ? "notice-ok" : "notice-danger"}" role="status" data-testid="aistudio-member-connection-summary">
        <div><strong>连接门禁：</strong>state=${escapeHtml(mc.state)} · productionUnlocked=${mc.productionUnlocked ? "true" : "false"} · r04Verdict=${escapeHtml(mc.r04Verdict)}</div>
        <div class="sub-text">${escapeHtml(mc.zeroServerArchitectureSummary)}</div>
        ${mc.pauseReason ? `<div class="sub-text">${escapeHtml(mc.pauseReason)}</div>` : ""}
      </div>
      <div class="flat-item flat-item-subtle" data-testid="aistudio-member-connection-architecture">
        <div class="sub-text"><strong>零自建服务：</strong>无需部署 HTTP 服务，无需开放或手配端口（openTcpPort=false）。</div>
        <div class="sub-text"><strong>通道隔离：</strong>仅限 ${escapeHtml(mc.connectorKind)}，与 127.0.0.1 回环测试桥物理隔离，绝不回退付费 API。</div>
        <div class="sub-text"><strong>会话状态：</strong>${bindingSummary}</div>
      </div>
      <details class="flat-details" data-patch-key="aistudio-member-connection-disclosure">
        <summary><span>受管组件权限、来源与卸载披露</span><span class="tag">仅限 AI Studio</span></summary>
        <div class="flat-item flat-item-subtle">
          <div class="sub-text"><strong>原生宿主：</strong>${escapeHtml(mc.disclosure.nativeHostName)}（type=${escapeHtml(mc.disclosure.transportType)} · ${escapeHtml(mc.disclosure.ipcTransportKind)}）</div>
          <div class="sub-text"><strong>IPC 管道：</strong>${escapeHtml(mc.disclosure.pipePattern)}</div>
          <div class="sub-text"><strong>扩展站点范围：</strong>${escapeHtml(mc.disclosure.allowedHostPattern)}（仅申请 ${escapeHtml(mc.disclosure.requestedPermissions.join(", "))}）</div>
          <div class="sub-text"><strong>分发边界：</strong>须经 Chrome Web Store 审核与本人确认，不承诺静默安装，不引导开启开发者模式。</div>
          <div class="sub-text"><strong>受管卸载：</strong>${escapeHtml(mc.disclosure.managedUninstallSummary)}</div>
          <div class="sub-text"><strong>注册表路径：</strong>${escapeHtml(mc.disclosure.registryKeyPath)}</div>
        </div>
        <div class="flat-item flat-item-subtle">
          <strong>Fail-Closed 暂停守卫</strong>
          <ul class="flat-list">${guardsHtml}</ul>
        </div>
      </details>
    </section>
  `;
}
