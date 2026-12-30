import type {
  AiStudioChatMemberOverviewStatus,
  AiStudioChatMemberTurnRecord,
  AiStudioChatSessionDetail,
} from "../../shared/types.js";
import { escapeHtml } from "../utils.js";

// ============================================================
// R21 (#69): 右栏 Gemini 连续对话双阶段复查、停止与回查恢复控件
// Browser-safe renderer (ZERO node:* imports, ZERO 假发送按钮, 375px 零横向溢出)
// ============================================================

function turnTagClass(state: AiStudioChatMemberTurnRecord["state"]): string {
  if (state === "completed" || state === "reconciled_completed") return "tag tag-ok";
  if (state === "outcome_unknown" || state === "stopped") return "tag tag-danger";
  if (state === "failed_before_submit") return "tag tag-warn";
  return "tag";
}

function renderGateChip(
  label: string,
  check: AiStudioChatMemberTurnRecord["preUploadCheck"],
  testId: string,
): string {
  if (!check) {
    return `<span class="tag" data-testid="${escapeHtml(testId)}" data-gate-state="pending">${escapeHtml(label)}：待检查</span>`;
  }
  return check.passed
    ? `<span class="tag tag-ok" data-testid="${escapeHtml(testId)}" data-gate-state="passed">${escapeHtml(label)}：通过</span>`
    : `<span class="tag tag-danger" data-testid="${escapeHtml(testId)}" data-gate-state="blocked">${escapeHtml(label)}：拦截</span>`;
}

export function renderAiStudioChatMemberControls(input: {
  memberStatus?: AiStudioChatMemberOverviewStatus;
  activeSession?: AiStudioChatSessionDetail | null;
  busy: boolean;
}): string {
  const ms = input.activeSession?.memberChatStatus ?? input.memberStatus;
  const productionUnlocked = Boolean(ms?.productionUnlocked);
  const r04Verdict = ms?.r04Verdict ?? "blocked";
  const r20State = ms?.r20State ?? "r04_blocked";
  const r20Label = ms?.r20StateLabel ?? "R04 阻塞（未解锁生产会员连接）";
  const preUploadReady = Boolean(ms?.preUploadGateReady);
  const preSubmitReady = Boolean(ms?.preSubmitGateReady);
  const remoteRef = ms?.remoteSessionRef ?? input.activeSession?.remoteSessionRef ?? null;
  const unsettled = ms?.activeUnsettledCount ?? 0;
  const stoppedPending = ms?.stoppedPendingCheckCount ?? 0;
  const turns = (input.activeSession?.memberTurns ?? ms?.memberTurns ?? []).slice(-6);

  const badgeClass = productionUnlocked && ms?.canExecuteLive ? "tag tag-ok" : "tag tag-danger";
  const badgeText =
    productionUnlocked && ms?.canExecuteLive ? "会员通道已核验" : "R04/R20 阻塞（零发送）";

  const turnsHtml =
    turns.length > 0
      ? `
        <div class="section-group" data-testid="aistudio-chat-r21-turns">
          ${turns
            .map((t) => {
              const canStop =
                t.state === "submitting" ||
                t.state === "outcome_unknown" ||
                t.state === "uploading";
              const canReconcile =
                t.state === "outcome_unknown" ||
                t.state === "stopped" ||
                t.state === "submitting";
              return `
                <div class="flat-item flat-item-subtle" data-testid="aistudio-chat-r21-turn-${escapeHtml(t.turnId)}" data-turn-state="${escapeHtml(t.state)}">
                  <div class="row-nowrap" style="flex-wrap:wrap;gap:4px;">
                    <strong>轮次 ${escapeHtml(t.turnSeq !== null ? `#${t.turnSeq}` : `待定（前序 #${t.priorTurnSeq}）`)}</strong>
                    <span class="${turnTagClass(t.state)}" data-testid="aistudio-chat-r21-turn-state-${escapeHtml(t.turnId)}">${escapeHtml(t.stateLabel)}</span>
                  </div>
                  <div class="sub-text" style="overflow-wrap:anywhere;">
                    会话引用：${escapeHtml(t.remoteSessionRef ?? "未绑定")} · 相位：${escapeHtml(t.submissionPhase)}
                  </div>
                  <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;">
                    ${renderGateChip("上传前", t.preUploadCheck, `aistudio-chat-gate-preupload-${t.turnId}`)}
                    ${renderGateChip("提交前", t.preSubmitCheck, `aistudio-chat-gate-presubmit-${t.turnId}`)}
                    ${t.staleReplyRejectedCount > 0 ? `<span class="tag tag-warn" data-testid="aistudio-chat-stale-rejected-${escapeHtml(t.turnId)}">已拦截旧回复 ${t.staleReplyRejectedCount} 次</span>` : ""}
                  </div>
                  ${
                    t.consumptionCheckRequired || t.possibleConsumption
                      ? `<div class="sub-text" style="overflow-wrap:anywhere;" data-testid="aistudio-chat-consumption-note-${escapeHtml(t.turnId)}">${escapeHtml(t.consumptionCheckNote ?? "可能已消耗：停止或失联不代表退款，请先回查原会话。")}</div>`
                      : ""
                  }
                  ${
                    canStop || canReconcile
                      ? `<div class="action-row" style="flex-wrap:wrap;margin-top:6px;">
                          ${
                            canStop
                              ? `<button type="button" class="btn-outline" data-action="aistudio-chat-member-stop" data-session-id="${escapeHtml(t.chatSessionId)}" data-turn-id="${escapeHtml(t.turnId)}" data-testid="aistudio-chat-stop-btn-${escapeHtml(t.turnId)}" ${input.busy ? "disabled" : ""}>停止生成</button>`
                              : ""
                          }
                          ${
                            canReconcile
                              ? `<button type="button" class="btn-outline" data-action="aistudio-chat-member-reconcile" data-session-id="${escapeHtml(t.chatSessionId)}" data-turn-id="${escapeHtml(t.turnId)}" data-testid="aistudio-chat-reconcile-btn-${escapeHtml(t.turnId)}" ${input.busy ? "disabled" : ""}>按会话引用回查</button>`
                              : ""
                          }
                        </div>`
                      : ""
                  }
                </div>
              `;
            })
            .join("")}
        </div>
      `
      : `<div class="sub-text" data-testid="aistudio-chat-r21-empty">暂无会员通道连续对话记录（生产默认受 R04/R20 严格阻塞，不会回退付费 API 或测试桥）。</div>`;

  return `
    <section
      class="card-section"
      data-patch-key="aistudio-chat-r21-card"
      data-testid="aistudio-chat-r21-card"
      data-production-unlocked="${productionUnlocked ? "true" : "false"}"
      data-r04-verdict="${escapeHtml(r04Verdict)}"
      data-r20-state="${escapeHtml(r20State)}"
      data-pre-upload-ready="${preUploadReady ? "true" : "false"}"
      data-pre-submit-ready="${preSubmitReady ? "true" : "false"}"
    >
      <div class="row-nowrap" style="flex-wrap:wrap;gap:6px;">
        <strong>连续对话双阶段复查与恢复（R21）</strong>
        <span class="${badgeClass}" data-testid="aistudio-chat-r21-badge">${escapeHtml(badgeText)}</span>
      </div>
      <div class="sub-text" style="overflow-wrap:anywhere;">
        门禁状态：${escapeHtml(r20Label)} · 远端会话引用：${escapeHtml(remoteRef ?? "未绑定")} · 未决 ${unsettled} · 停止待核对 ${stoppedPending}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;" data-testid="aistudio-chat-r21-gates">
        <span class="${preUploadReady ? "tag tag-ok" : "tag tag-warn"}" data-testid="aistudio-chat-r21-preupload-gate">pre_upload（上传前）：${preUploadReady ? "就绪" : "受阻"}</span>
        <span class="${preSubmitReady ? "tag tag-ok" : "tag tag-warn"}" data-testid="aistudio-chat-r21-presubmit-gate">pre_submit（提交前）：${preSubmitReady ? "就绪" : "受阻"}</span>
        <span class="tag" data-testid="aistudio-chat-r21-zero-fallback">付费 API 回退：0 · 回环桥回退：0</span>
      </div>
      <div class="action-row" style="flex-wrap:wrap;margin-top:6px;">
        <button type="button" class="btn-outline" data-action="aistudio-chat-member-status" data-testid="aistudio-chat-r21-refresh-btn" ${input.busy ? "disabled" : ""}>复查会员对话门禁</button>
      </div>
      ${turnsHtml}
    </section>
  `;
}
