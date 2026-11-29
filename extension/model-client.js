// A tab worker's connection to the shared model. Owns readiness, model
// switching, outstanding requests, and liveness.

const LOAD_TIMEOUT_MS = 120000; // allows on-demand download of Band-Split HQ (47 MB)
const RUN_TIMEOUT_MS = 120000;
const MODEL_PING_MS = 5000;
const MODEL_SILENT_MS = 30000;

export function connectModel(modelPort, { onReady, onFailure }) {
  const pending = new Map();
  let nextId = 1;
  let started = false;
  let failure = null;
  let pinged = 0;
  let activeKey = null;
  let readyPromise = null;
  let settle = null;
  let loadTimer = null;

  const failed = (message) => {
    if (failure) return;
    failure = new Error(message);
    clearTimeout(loadTimer);
    clearInterval(watch);
    if (settle) settle.reject(failure);
    onFailure(`The shared model stopped: ${message}`);
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(failure);
    }
    pending.clear();
  };

  const watch = setInterval(() => {
    if (!started || !pending.size) {
      pinged = 0;
    } else if (!pinged) {
      pinged = performance.now();
      modelPort.postMessage({ type: "ping" });
    } else if (performance.now() - pinged > MODEL_SILENT_MS) {
      failed("it stopped answering");
    }
  }, MODEL_PING_MS);

  modelPort.onmessage = ({ data }) => {
    if (failure) return;
    pinged = 0;
    if (data.type === "ready") {
      started = true;
      clearTimeout(loadTimer);
      settle?.resolve({ seconds: data.seconds, provider: data.provider, modelId: data.modelId });
      onReady({ seconds: data.seconds, provider: data.provider, modelId: data.modelId });
    } else if (data.type === "failed") {
      failed(data.message);
    } else if (data.type === "result" || data.type === "error") {
      const job = pending.get(data.id);
      if (!job) return;
      pending.delete(data.id);
      clearTimeout(job.timer);
      if (data.type === "result") job.resolve({ output: data.output, ms: data.ms, provider: data.provider });
      else job.reject(new Error(data.message));
    }
  };

  function ensureLoaded(modelId = "tiger-dnr", webgpu = true) {
    if (failure) return Promise.reject(failure);
    const key = `${modelId}:${webgpu ? "gpu" : "cpu"}`;
    if (key === activeKey && readyPromise) return readyPromise;
    activeKey = key;
    clearTimeout(loadTimer);
    readyPromise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    loadTimer = setTimeout(() => failed("it took too long to load"), LOAD_TIMEOUT_MS);
    modelPort.postMessage({ type: "load", modelId, webgpu });
    return readyPromise;
  }

  return {
    failed,
    load: (modelId = "tiger-dnr", webgpu = true) => ensureLoaded(modelId, webgpu),
    async run(input, { priority = 0, modelId = "tiger-dnr", webgpu = true, frames = 512, musicWeight = 2.0 } = {}) {
      await ensureLoaded(modelId, webgpu);
      if (failure) throw failure;
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("the shared model stopped answering"));
        }, RUN_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        modelPort.postMessage(
          { type: "run", id, priority, input, modelId, webgpu, frames, musicWeight },
          [input.buffer],
        );
      });
    },
  };
}
