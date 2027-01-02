import { CHECK_CHANNEL, DRAFT_CHANNEL } from "../../adapters/aistudio/builtin-browser.js";
import type { HubSnapshot } from "../../shared/types.js";
import { AISTUDIO_TOOLS, type PanelViewState, type SourcePickerTargetId } from "../types.js";
import { escapeHtml as esc } from "../utils.js";
import { renderSourcePickerField } from "./source-picker.js";

export function studioSlot(tool: string): SourcePickerTargetId | undefined {
  if (tool === "chat" || tool === "audio" || tool === "image") return (`aistudio_${tool}` as const);
  return undefined;
}

export function restoreStudio(state: PanelViewState, snapshot: HubSnapshot) {
  for (const task of snapshot.scopedTasks ?? []) {
    const tool = task.toolId;
    if (task.platform !== "aistudio" || task.channel !== DRAFT_CHANNEL || task.status !== "draft" ||
        task.params.editor !== "studio04" || !AISTUDIO_TOOLS.some(t => t.id === tool) ||
        state.studioDrafts[tool] || task.sharedWithAgent) continue;
    const options: Record<string, string> = {};
    for (const [key, value] of Object.entries(task.params)) {
      if (typeof value === "string") options[key] = value;
    }
    state.studioDrafts[tool] = { id: task.taskId, text: task.promptText, options };
    const slot = studioSlot(tool);
    if (slot) state.sourcePickerSelectedByTarget[slot] = task.selectedFiles.flatMap(file =>
      file.authorizedPath ? [{ ...file, authorizedPath: file.authorizedPath,
        sha256Short: file.sha256.slice(0, 16), previewDataUri: null }] : []);
  }
}

export function studioWorkbench(state: PanelViewState, snapshot: HubSnapshot, id: string) {
  const tool = AISTUDIO_TOOLS.find(t => t.id === id);
  if (!tool) return "";
  const draft = state.studioDrafts[id];
  const slot = studioSlot(id);
  const checks = snapshot.scopedTasks?.filter(t => t.channel === CHECK_CHANNEL && t.platform === "aistudio");
  const latest = checks?.find(t => t.status === "running" || t.status === "reconciling") ?? checks?.[0];
  const checking = latest && ["running", "reconciling"].includes(latest.status);
  const expired = checking && latest.expiresAt && Date.parse(latest.expiresAt) <= Date.now();
  const disabled = state.busy || !state.canCallServerTools ? "disabled" : "";
  return `<section class="card-section" data-patch-key="studio-${esc(id)}">
    <div class="row-nowrap"><button type="button" class="btn-link" data-action="aistudio-back-catalog" id="studio-back">返回</button>
    <h3>${esc(tool.title)}</h3><span class="tag">仅本机</span></div>
    <div class="field-stack">
    <textarea id="studio-text" class="field-textarea" maxlength="8000" rows="3" aria-label="${esc(tool.title)}草稿" placeholder="${esc(tool.placeholder)}">${esc(draft?.text ?? "")}</textarea>
    <div class="action-row">${tool.paramGroups.map(g => `<label>${esc(g.label)}
      <select class="field-select" data-studio-option="${esc(g.key)}">${g.options.map(o =>
        `<option ${draft?.options[g.key] === o ? "selected" : ""}>${esc(o)}</option>`).join("")}</select></label>`).join("")}</div>
    <div class="action-row"><button type="button" class="btn-solid" data-action="studio-save" ${disabled}>保存本机草稿</button></div>
    ${state.studioNotice && !((!checking || expired) && state.studioNotice.includes("等待回报")) ? `<div role="status" class="sub-text">${esc(state.studioNotice)}</div>` : ""}
    ${slot ? renderSourcePickerField(state, { target: slot, label: id === "audio" ? "原音" : "参考素材",
      multiple: id !== "audio", defaultMediaFilter: id === "chat" ? "all" : id === "audio" ? "audio" : "image" }) : ""}
    <p class="sub-text">会员网页额度未知，暂不上传或生成。保存草稿不占用额度。</p>
    <div data-patch-key="studio-check">
    <button type="button" class="btn-link" data-action="studio-expand" data-section="check" aria-expanded="${!!state.studioExpanded.check}">内置浏览器 · 只读检查</button>
    ${state.studioExpanded.check ? `
    <p class="sub-text">需要已批准的 AI Studio 分析权限。每次仅派发一条检查消息，可能消耗反重力模型额度，实际用量未知。不会发送草稿和素材，检查不会解锁生成。</p>
    ${checking ? `<button type="button" class="btn-outline" data-action="scoped-task-stop" data-task-id="${esc(latest.taskId)}">停止接收检查结果</button>` :
      state.canSendMessages ? `<div class="action-row">
        <button type="button" class="btn-outline" data-action="studio-check" ${disabled}>后台检查一次</button>
        <button type="button" class="btn-link" data-action="studio-current" ${disabled}>同意使用当前对话检查一次</button></div>` :
      "当前宿主不支持派发消息。"}
    ` : ""}</div>
    ${latest ? `<div role="status" class="sub-text">${esc(expired ? "检查已超时，未收到有效回报。请停止接收并核对宿主，不要重复派发。" : latest.resultText ?? latest.errorMessage ?? latest.statusLabel)}</div>` : ""}
    </div></section>`;
}
