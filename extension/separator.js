// Hidden frame that hosts a tab's separation worker in the extension's own
// origin, where WebAssembly and WebGPU are allowed and the page cannot reach
// them. Also handles direct HTTP(S) media fetch+decode for non-MSE <video> and
// <audio> elements across any website.
let taken = false;
const MAX_FETCH_BYTES = 150 * 2 ** 20; // 150 MiB cap for direct media files

window.addEventListener("message", async (event) => {
  if (taken || event.data?.type !== "musicless-port" || typeof event.data.token !== "string" || !event.ports[0]) return;
  const { engineToken } = await chrome.storage.local.get("engineToken");
  if (taken || !engineToken || event.data.token !== engineToken) return;
  taken = true;
  const worker = new Worker(new URL("./tab-worker.js", import.meta.url), { type: "module", name: "musicless" });

  let decoder;
  const decodeBuffer = async (arrayBuffer) => {
    decoder ??= new OfflineAudioContext(2, 1, 48000);
    const audio = await decoder.decodeAudioData(arrayBuffer);
    const left = audio.getChannelData(0);
    const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : left;
    return { left, right, rate: audio.sampleRate, duration: audio.duration };
  };

  worker.onmessage = async ({ data, ports }) => {
    const [reply] = ports;
    if (!reply) return;
    if (data.type === "decode-audio") {
      try {
        const { left, right, rate } = await decodeBuffer(data.file);
        reply.postMessage(
          { channels: [left, right], rate },
          left === right ? [left.buffer] : [left.buffer, right.buffer],
        );
      } catch (error) {
        reply.postMessage({ error: error.message });
      } finally {
        reply.close();
      }
      return;
    }
    if (data.type === "fetch-decode-url") {
      try {
        const url = new URL(data.url);
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          throw new Error("Unsupported media URL protocol");
        }
        let response = await fetch(url.href, { credentials: "omit" }).catch(() => null);
        if (!response || !response.ok) {
          response = await fetch(url.href, { credentials: "include" });
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentLength = Number(response.headers.get("content-length") || 0);
        if (contentLength > MAX_FETCH_BYTES) throw new Error("Media file exceeds 150 MiB limit");
        const buf = await response.arrayBuffer();
        if (buf.byteLength > MAX_FETCH_BYTES) throw new Error("Media file exceeds 150 MiB limit");
        const { left, right, rate, duration } = await decodeBuffer(buf);
        reply.postMessage(
          { channels: [left, right], rate, duration },
          left === right ? [left.buffer] : [left.buffer, right.buffer],
        );
      } catch (error) {
        reply.postMessage({ error: error.message });
      } finally {
        reply.close();
      }
    }
  };

  const channel = new MessageChannel();
  worker.postMessage({ type: "port" }, [event.ports[0], channel.port1]);
  try {
    const shared = new SharedWorker(new URL("./model-worker.js", import.meta.url), { type: "module", name: "musicless-model" });
    shared.addEventListener("error", () => worker.postMessage({ type: "shared-model-failed" }));
    shared.port.postMessage({ type: "client" }, [channel.port2]);
  } catch {
    worker.postMessage({ type: "shared-model-failed" });
  }
});
