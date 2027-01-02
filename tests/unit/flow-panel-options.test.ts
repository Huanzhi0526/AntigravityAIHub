import assert from "node:assert/strict";
import { test } from "node:test";
import { imageChoice, imageOptions, videoOptions } from "../../src/panel/flow-options.js";
import { createInitialViewState } from "../../src/panel/state.js";
import { ALLOWED_FLOW_IMAGE_MODELS } from "../../src/adapters/flow/constants.js";
import { resolveRealGflowImageModelArg } from "../../src/adapters/flow/image-quota.js";

test("Flow 图片选项均可通过策略白名单并解析为真实命令参数", () => {
  for (const raw of ["nano2", "nano3", "nano2-lite", "nano2.1"]) {
    const choice = imageChoice(raw)!;
    assert.ok(ALLOWED_FLOW_IMAGE_MODELS.some(id => id === choice.id));
    assert.equal(resolveRealGflowImageModelArg(choice.id), raw);
    assert.equal(imageChoice(choice.value)?.id, choice.id);
  }
  assert.equal(imageChoice("imagen-4"), undefined);
  assert.match(imageOptions("imagen-4"), /selected disabled value="imagen-4"/);
  assert.doesNotMatch(imageOptions("<x>"), /<x>/);
});

test("Flow 旧视频草稿必须重选不兼容参数，不能回退为默认值", () => {
  const state = createInitialViewState();
  state.flowVideoT2vModel = "veo-3";
  state.flowVideoT2vResolution = "1080p";
  assert.match(videoOptions(state).model, /selected disabled value="veo-3"/);
  state.flowVideoT2vModel = "veo-lite-lp";
  assert.match(videoOptions(state).error!, /分辨率/);
  state.flowVideoT2vResolution = "360p";
  state.flowVideoT2vDuration = "6";
  assert.match(videoOptions(state).error!, /时长/);
  state.flowVideoT2vDuration = "8";
  assert.equal(videoOptions(state).error, null);
});
