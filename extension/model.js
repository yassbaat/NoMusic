// Multi-model ONNX Runtime Web engine with optional WebGPU acceleration
// (5-second init timeout with automatic fallback to single-thread WASM).
//
// Supported local models:
// - "spleeter-int8": Spleeter 2-stem INT8 (~19 MB, ~440 ms / 3 s window on WASM)
// - "bandsplit-hq":  Band-Split Recurrent HQ (47.3 MB, full-band stereo, ~2.4 s / 11.9 s)
// - "tiger-dnr":     TIGER-DnR 3-stem INT8 (7.3 MB, dialogue/music/effects — needs fast GPU)

const VENDOR_URL = new URL("./vendor/", import.meta.url).href;

const LOCAL_MODELS = {
  "spleeter-int8": new URL("./model/spleeter-2stems.int8.onnx", import.meta.url).href,
  "bandsplit-hq": new URL("./model/bandsplit-hq.onnx", import.meta.url).href,
  "tiger-dnr": new URL("./model/tiger-dnr.int8.onnx", import.meta.url).href,
};

let wasmOrtPromise = null;
let webgpuOrtPromise = null;

function configureOrt(ort) {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = VENDOR_URL;
  ort.env.logLevel = "error";
  return ort;
}

function getWasmOrt() {
  wasmOrtPromise ??= import("./vendor/ort.wasm.min.mjs").then(configureOrt);
  return wasmOrtPromise;
}

async function getWebGpuOrt() {
  webgpuOrtPromise ??= (async () => {
    const probe = await fetch(new URL("./vendor/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href, { method: "HEAD" });
    if (!probe.ok) return null;
    const ort = await import("./vendor/ort.webgpu.min.mjs");
    return configureOrt(ort);
  })().catch(() => null);
  return webgpuOrtPromise;
}

async function hasWebGPU() {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return !!adapter;
  } catch {
    return false;
  }
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("WebGPU init timeout")), ms)),
  ]);
}

async function createSession(source, { webgpu = false, freeDimensionOverrides = undefined } = {}) {
  const baseOptions = {
    graphOptimizationLevel: "all",
    ...(freeDimensionOverrides ? { freeDimensionOverrides } : {}),
  };

  if (webgpu && (await hasWebGPU())) {
    const gpuOrt = await getWebGpuOrt();
    if (gpuOrt) {
      try {
        const session = await withTimeout(
          gpuOrt.InferenceSession.create(source, {
            ...baseOptions,
            executionProviders: ["webgpu", "wasm"],
          }),
          5000,
        );
        return { ort: gpuOrt, session, provider: "webgpu" };
      } catch {
        // Fall back cleanly to WASM if WebGPU fails or takes too long to compile shaders.
      }
    }
  }

  const wasmOrt = await getWasmOrt();
  const session = await wasmOrt.InferenceSession.create(source, {
    ...baseOptions,
    executionProviders: ["wasm"],
    executionMode: "parallel",
  });
  return { ort: wasmOrt, session, provider: "wasm" };
}

export function createModel() {
  const sessions = new Map();
  let busy = false;
  const queue = [];

  function sessionKey(modelId, webgpu) {
    return `${modelId}:${webgpu ? "gpu" : "cpu"}`;
  }

  function load(modelId = "spleeter-int8", { webgpu = false } = {}) {
    const key = sessionKey(modelId, webgpu);
    if (!sessions.has(key)) {
      const promise = (async () => {
        const started = performance.now();
        for (const [otherKey, otherPromise] of [...sessions]) {
          if (otherKey === key) continue;
          sessions.delete(otherKey);
          otherPromise.then(({ session }) => session.release?.()).catch(() => {});
        }
        const source = LOCAL_MODELS[modelId] ?? LOCAL_MODELS["spleeter-int8"];
        const freeDimensionOverrides = modelId === "spleeter-int8" ? { num_splits: 1 } : undefined;
        const { ort, session, provider } = await createSession(source, { webgpu, freeDimensionOverrides });
        return { ort, session, provider, seconds: (performance.now() - started) / 1000, modelId };
      })().catch((error) => {
        sessions.delete(key);
        throw error;
      });
      sessions.set(key, promise);
    }
    return sessions.get(key);
  }

  async function runInference(loaded, job) {
    const { ort, session, modelId } = loaded;
    const started = performance.now();
    if (modelId === "tiger-dnr") {
      const feeds = { mix_spec: new ort.Tensor("float32", job.input, [1, 2, 1025, 1034]) };
      const out = await session.run(feeds);
      return { output: new Float32Array(out.stems_spec.data), ms: performance.now() - started };
    }
    if (modelId === "bandsplit-hq") {
      const feeds = { x: new ort.Tensor("float32", job.input, [1, 4, 513, 2049]) };
      const out = await session.run(feeds);
      return { output: new Float32Array(out.y.data), ms: performance.now() - started };
    }
    const frames = job.frames ?? 128;
    const feeds = { x: new ort.Tensor("float32", job.input, [2, 1, frames, 1024]) };
    if (session.inputNames.includes("music_weight")) {
      feeds.music_weight = new ort.Tensor("float32", new Float32Array([job.musicWeight ?? 1.5]), [1]);
    }
    const out = await session.run(feeds);
    return { output: new Float32Array(out.mask.data), ms: performance.now() - started };
  }

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        let best = 0;
        for (let i = 1; i < queue.length; i++) if (queue[i].priority < queue[best].priority) best = i;
        const [job] = queue.splice(best, 1);
        try {
          const loaded = await load(job.modelId, { webgpu: job.webgpu });
          const { output, ms } = await runInference(loaded, job);
          job.resolve({ output, ms, provider: loaded.provider });
        } catch (error) {
          job.reject(error);
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    async load(modelId = "spleeter-int8", options = {}) {
      const loaded = await load(modelId, options);
      return { seconds: loaded.seconds, provider: loaded.provider, modelId: loaded.modelId };
    },
    run(input, { priority = 0, modelId = "spleeter-int8", webgpu = false, frames = 128, musicWeight = 1.5 } = {}) {
      return new Promise((resolve, reject) => {
        queue.push({ input, priority, modelId, webgpu, frames, musicWeight, resolve, reject });
        pump();
      });
    },
  };
}
