import { FLOW_VIDEO_MODEL_CAPABILITIES, normalizeFlowImageModelAlias } from "../adapters/flow/constants.js";
import {
  FLOW_VIDEO_0_124_0_MODELS,
  FLOW_VIDEO_0_124_0_RESOLUTIONS,
  FLOW_VIDEO_0_124_0_ASPECTS,
  FLOW_VIDEO_0_124_0_DURATIONS,
} from "../adapters/flow/video-options.js";
import type { PlatformStatusSummary } from "../shared/types.js";
import type { PanelViewState } from "./types.js";
import { escapeHtml } from "./utils.js";

const imageChoices = [
  { value: "Nano Banana", id: "nano-banana", label: "Nano Banana", aliases: ["nano2", "flow-image-default"] },
  { value: "Nano Banana Pro", id: "nano-banana-pro", label: "Nano Banana Pro", aliases: ["nano3", "nano-3", "nano_banana_3"] },
  { value: "nano2-lite", id: "nano2-lite", label: "Nano Banana Lite（nano2-lite）", aliases: [] },
  { value: "nano2.1", id: "nano2.1", label: "Nano Banana 2.1（nano2.1）", aliases: [] },
];

export function imageChoice(raw: string) {
  const id = normalizeFlowImageModelAlias(raw);
  return imageChoices.find(choice => choice.id === id || choice.aliases.includes(id));
}

// A retired draft value must never appear to be the first supported option.
function options(values: readonly string[], current: string, label = (v: string) => v) {
  const stale = values.includes(current) ? "" :
    `<option selected disabled value="${escapeHtml(current)}">${escapeHtml(current)}（请重新选择）</option>`;
  return stale + values.map(v =>
    `<option value="${escapeHtml(v)}" ${v === current ? "selected" : ""}>${escapeHtml(label(v))}</option>`
  ).join("");
}

export function imageOptions(current: string) {
  return options(imageChoices.map(c => c.value), imageChoice(current)?.value ?? current,
    v => imageChoice(v)!.label);
}

export function videoOptions(state: PanelViewState, plat?: PlatformStatusSummary) {
  const summary = plat?.flowVideoContractSummary;
  const models = FLOW_VIDEO_0_124_0_MODELS.filter(m =>
    (!summary || summary.supportedModels.includes(m)) &&
    FLOW_VIDEO_MODEL_CAPABILITIES[m].inputModes.includes(state.flowVideoInputMode));
  const model = models.find(m => m === state.flowVideoT2vModel);
  const resolutions = FLOW_VIDEO_0_124_0_RESOLUTIONS.filter(r => !summary || summary.supportedResolutions.includes(r));
  const aspects = FLOW_VIDEO_0_124_0_ASPECTS.filter(a => !summary || summary.supportedAspects.includes(a));
  const durations = FLOW_VIDEO_0_124_0_DURATIONS.filter(d =>
    (!summary || summary.supportedDurations.includes(d)) &&
    (!model || FLOW_VIDEO_MODEL_CAPABILITIES[model].durations.includes(d))).map(String);
  const error = !model ? "当前输入方式不支持此模型，请重新选择视频模型。"
    : !durations.includes(state.flowVideoT2vDuration) ? "请重新选择该模型支持的时长。"
    : !resolutions.some(r => r === state.flowVideoT2vResolution) ? "请重新选择生成分辨率。"
    : !aspects.some(a => a === state.flowVideoT2vAspect) ? "请重新选择画幅。"
    : null;
  const durationLabel = (d: string) => d + (Number.parseInt(d, 10) > 10 ? "（未知价）" : "");
  return {
    error,
    model: options(models, state.flowVideoT2vModel),
    resolution: options(resolutions, state.flowVideoT2vResolution),
    aspect: options(aspects, state.flowVideoT2vAspect),
    duration: options(durations.map(d => d + "s"), state.flowVideoT2vDuration + "s", durationLabel),
    seconds: options(durations, state.flowVideoT2vDuration, d => durationLabel(d + "s")),
  };
}
