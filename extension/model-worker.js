// Shared worker holding one active model session for every tab. Each tab's
// worker gets its own MessagePort and sends separation requests with a priority
// and the user's selected model/backend configuration.

import { createModel } from "./model.js";

const model = createModel();

function serve(port) {
  port.onmessage = async ({ data }) => {
    if (data?.type === "load") {
      model.load(data.modelId ?? "tiger-dnr", { webgpu: data.webgpu !== false }).then(
        ({ seconds, provider, modelId }) => port.postMessage({ type: "ready", seconds, provider, modelId }),
        (error) => port.postMessage({ type: "failed", message: error.message }),
      );
    } else if (data?.type === "ping") {
      port.postMessage({ type: "pong" });
    } else if (data?.type === "run") {
      try {
        const { output, ms, provider } = await model.run(data.input, {
          priority: data.priority,
          modelId: data.modelId,
          webgpu: data.webgpu !== false,
          frames: data.frames,
          musicWeight: data.musicWeight,
        });
        port.postMessage({ type: "result", id: data.id, output, ms, provider }, [output.buffer]);
      } catch (error) {
        port.postMessage({ type: "error", id: data.id, message: error.message });
      }
    }
  };
}

self.onconnect = (event) => {
  const connection = event.ports[0];
  connection.onmessage = ({ data, ports }) => {
    if (data?.type === "client" && ports[0]) serve(ports[0]);
  };
};
