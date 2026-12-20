// Native RiverFlash memory admission — regression locks for the configuration-derived estimate
// (the independent HIP engine is never admitted against the legacy ComfyUI H3 floor) and for the
// admitRender transport of that estimate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  NATIVE_CONDITIONING_ADDER_MB, NATIVE_HOST_RESERVE_MB, NATIVE_MEASURED_PEAK_MB,
  riverFlashNativeMemoryEstimate, type RiverFlashExecutionPlan,
} from "../server/riverflash-backend.ts";
import { Runner } from "../server/runner.ts";

/** The execution configuration of the blocked job 20261220-135533457-0182 and of the verified
 *  native measurement job 20261219-154718455-9984: T2VA, 864x480, 362 frames, DWD 2 steps,
 *  no references, no upscale. */
const verifiedPlan = (overrides: Record<string, unknown> = {}) => ({
  backend: "riverflash", appId: "h3-fl2va-riverflash", profile: "h3-fl2va-dwd2step-v8",
  parameters: {
    width: 864, height: 480, frames: 362, seed: 42, duration: 15, duration_requested: 15,
    duration_actual: 15.083333333, snapped_duration_seconds: 15.083333333,
    requested_duration_seconds: 15, actual_duration_seconds: 15.083333333,
    aspect: "16:9 (Widescreen)", megapixels: 0.41472,
    steps: 2, mode: "t2va", references: 0, first_frame: false, last_frame: false,
    prompt_chars: 10, prompt_sha256: "0".repeat(64), upscale: "off", upscale_detail: 1,
    output_width: 864, output_height: 480,
    ...overrides,
  },
}) as unknown as RiverFlashExecutionPlan;

test("the verified configuration is estimated from the engine's own measurement plus the reserve class", () => {
  const estimate = riverFlashNativeMemoryEstimate(verifiedPlan());
  // Denoise stage: declared DiT (20018 MiB) + 2-step DWD adapter (2089 MiB) allocations, plus
  // the single-point-calibrated activation term 4.5 MiB/(MP-frame) x 0.41472 MP x 362 frames = 676 MiB.
  assert.equal(estimate.components.stages.denoise.model_mb, 20018 + 2089);
  assert.equal(estimate.components.stages.denoise.activation_mb, 676);
  assert.equal(estimate.components.stages.denoise.peak_mb, 22783);
  assert.equal(estimate.components.peak_stage, "denoise");
  // The estimate never drops below the engine's measured class (22.24 GiB) and adds the 8 GiB
  // host reserve: 8192 + 22783 = 30975 MiB — the configuration of the blocked job (100802 MiB
  // available) is admissible with ~68 GiB of headroom instead of failing the legacy 101417 floor.
  assert.equal(estimate.required_mb, NATIVE_HOST_RESERVE_MB + 22783);
  assert.ok(estimate.required_mb < 100802);
  // The actual configuration is fully echoed for the diagnostic log.
  assert.equal(estimate.components.config.width, 864);
  assert.equal(estimate.components.config.height, 480);
  assert.equal(estimate.components.config.frames, 362);
  assert.equal(estimate.components.config.steps, 2);
  assert.equal(estimate.components.config.mode, "t2va");
  assert.equal(estimate.components.config.upscale, "off");
  assert.equal(estimate.components.measured_peak_mb, NATIVE_MEASURED_PEAK_MB);
});

test("the native estimate never drops below the measured engine-class floor", () => {
  const small = riverFlashNativeMemoryEstimate(verifiedPlan({ width: 170, height: 96, frames: 22 }));
  // A 22-frame clip's activation term is tiny — the measured engine class still governs the gate.
  assert.ok(small.components.stages.denoise.peak_mb < NATIVE_MEASURED_PEAK_MB);
  assert.equal(small.required_mb, NATIVE_HOST_RESERVE_MB + NATIVE_MEASURED_PEAK_MB);
});

test("the native estimate scales with the actual resolution and frame count", () => {
  const base = riverFlashNativeMemoryEstimate(verifiedPlan());
  const larger = riverFlashNativeMemoryEstimate(verifiedPlan({ width: 1728, height: 960, megapixels: 1.65888 }));
  assert.ok(larger.required_mb > base.required_mb, "a 4x-pixel render must demand more headroom");
  const moreFrames = riverFlashNativeMemoryEstimate(verifiedPlan({ frames: 724, duration: 30 }));
  assert.ok(moreFrames.required_mb > base.required_mb, "a longer render must demand more headroom");
});

test("reference images and endpoint frames are accounted in the conditioning stage", () => {
  const refs = riverFlashNativeMemoryEstimate(verifiedPlan({ mode: "ref2va", references: 4 }));
  assert.equal(refs.components.stages.encode.activation_mb, 4 * NATIVE_CONDITIONING_ADDER_MB);
  const i2va = riverFlashNativeMemoryEstimate(verifiedPlan({ mode: "i2va", first_frame: true }));
  assert.equal(i2va.components.stages.encode.activation_mb, NATIVE_CONDITIONING_ADDER_MB);
});

test("the 4-step DWD adapter selection stays visible without inflating the allocation model", () => {
  const four = riverFlashNativeMemoryEstimate(verifiedPlan({ steps: 4 }));
  assert.equal(four.components.config.steps, 4);
  // Both adapters declare the same 2.19 GB allocation; sampling iterations reuse the per-step
  // buffers, so the denoise peak is unchanged — the selection is recorded, not invented.
  assert.equal(four.components.stages.denoise.model_mb, 20018 + 2089);
});

test("a chained RelayVSR stage is estimated at the output resolution", () => {
  const x4 = riverFlashNativeMemoryEstimate(verifiedPlan({
    upscale: "x4", upscale_detail: 1, output_width: 3456, output_height: 1920,
  }));
  assert.ok(x4.components.stages.upscale, "the upscale stage must be present");
  assert.equal(x4.components.stages.upscale.model_mb, 4923 + 124);
  // 4.5 MiB/(MP-frame) x 6.63552 MP x 362 frames = 10809 MiB at the 3456x1920 output.
  assert.equal(x4.components.stages.upscale.activation_mb, 10809);
  // The H3 denoise stage still dominates at this input resolution.
  assert.equal(x4.components.peak_stage, "denoise");
});

test("standalone RelayVSR keeps the measured native engine-class floor", () => {
  const relay = riverFlashNativeMemoryEstimate({
    backend: "riverflash", appId: "relayvsr-upscale", profile: "relayvsr-upscale",
    parameters: { factor: "x4", detail: 1, seed: 1, input_sha256: "0".repeat(64), input_name: "in.mp4" },
  } as unknown as RiverFlashExecutionPlan);
  // The plan carries no input-video dimensions, so the output-resolution activation cannot be
  // derived — the measured engine class stays the floor.
  assert.equal(relay.components.stages.relayvsr.model_mb, 4923 + 124);
  assert.equal(relay.required_mb, NATIVE_HOST_RESERVE_MB + NATIVE_MEASURED_PEAK_MB);
});

test("the estimator refuses a non-native execution plan", () => {
  assert.throws(() => riverFlashNativeMemoryEstimate({ backend: "comfyui" } as never),
    /native RiverFlash execution plan/);
});

test("admitRender forwards the native estimate for diagnostic logging and keeps the legacy path untouched", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const runner = new Runner({ baseUrl: base, token: "t" });
    await runner.admitRender("h3-fl2va-riverflash", undefined,
      { required_mb: 30975, components: { host_reserve_mb: 8192, measured_peak_mb: 22774, peak_stage: "denoise" } });
    const nativeUrl = new URL(seen[0], "http://mock");
    assert.equal(nativeUrl.searchParams.get("native"), "1");
    assert.equal(nativeUrl.searchParams.get("native_required_mb"), "30975");
    assert.equal(JSON.parse(nativeUrl.searchParams.get("native_components")!).peak_stage, "denoise");
    await runner.admitRender("h3-dwd-t2v", "build");
    const legacyUrl = new URL(seen[1], "http://mock");
    assert.equal(legacyUrl.searchParams.has("native"), false, "the legacy path carries no native parameters");
    assert.equal(legacyUrl.searchParams.get("profile"), "build");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a native admission refusal keeps the MEMORY_PRESSURE contract", async () => {
  const server = createServer((req, res) => {
    res.writeHead(409, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "MEMORY_PRESSURE", error: "MEMORY_PRESSURE: native RiverFlash h3-fl2va-riverflash: required=30975 MiB (components: {...})." }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const runner = new Runner({ baseUrl: base, token: "t" });
    await assert.rejects(() => runner.admitRender("h3-fl2va-riverflash", undefined, { required_mb: 30975, components: {} }),
      (error: unknown) => (error as { code?: string }).code === "MEMORY_PRESSURE");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
