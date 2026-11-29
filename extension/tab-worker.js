// A tab's separation worker. Supports both MSE captured streams (WebM/MP4) and
// direct HTTP(S) <video>/<audio> URLs, across all selectable models:
//   - "tiger-dnr"     (3-stem INT8: dialogue + effects for music-only, dialogue for voices-only)
//   - "spleeter-int8" (2-stem INT8: supports shorter 256-frame or 512-frame windows)
//   - "bandsplit-hq"  (full-band stereo complex-spectrum model)

import { configKey, createDemuxer } from "./demux.js";
import { canWrap, decodeInFrame } from "./web-audio-decode.js";
import { connectModel } from "./model-client.js";
import {
  analyze,
  analyzeBandSplit,
  analyzeTiger,
  resample,
  synthesize,
  synthesizeBandSplit,
  synthesizeTiger,
} from "./dsp.js";
import { applyFades, chunkIndex, chunkStart, gridFor, RATE } from "./grid.js";

const WARMUP_SECONDS = 0.25;
const GAP_TOLERANCE = 0.005;
const LEAD_TOLERANCE = 0.3;
const KEEP_BEHIND_SECONDS = 900;
const MAX_STREAM_BYTES = 64 * 2 ** 20;

let port = null;
let model = null;
const streams = new Map();
let busy = false;
let current = null;
const supported = new Map();

const send = (message, transfer) => port.postMessage(message, transfer ?? []);

function fetchAndDecodeUrl(url) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => {
      channel.port1.close();
      if (data?.error) reject(new Error(data.error));
      else resolve(data);
    };
    self.postMessage({ type: "fetch-decode-url", url }, [channel.port2]);
  });
}

// ---- captured audio ---------------------------------------------------------

function newStream(id, config = {}) {
  const modelId = config.modelId ?? "bandsplit-hq";
  const mode = config.mode ?? "music-only";
  const webgpu = config.webgpu === true;
  const windowFrames = Number(config.windowFrames ?? 256);
  const musicWeight = Number(config.musicWeight ?? 2.0);
  const ambientFloor = Number(config.ambientFloor ?? 0) / 100;
  const keepHighs = config.keepHighs !== false && mode !== "voices-only";
  const grid = gridFor(modelId, { windowFrames });
  const stream = {
    id,
    modelId,
    mode,
    webgpu,
    windowFrames,
    musicWeight,
    ambientFloor,
    keepHighs,
    grid,
    buffers: new Map(),
    frames: [],
    removed: [],
    bytes: 0,
    ended: false,
    duration: Infinity,
    wanted: [],
    done: new Map(),
    playing: false,
    position: 0,
    carried: new Map(),
    replayed: false,
    pcm: null, // for direct HTTP(S) <video>/<audio> sources: { channels: [L, R], rate, duration }
    pcmLoading: false,
  };
  streams.set(id, stream);
  return stream;
}

function fingerprint(frames) {
  let hash = 0x811c9dc5;
  for (const { time, data } of frames) {
    hash = Math.imul(hash ^ Math.round(time * 1e6), 0x01000193);
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i], 0x01000193);
  }
  return hash >>> 0;
}

const sameFrame = (a, b) =>
  Math.abs(a.time - b.time) < 1e-4 &&
  a.data.length === b.data.length &&
  a.data.every((byte, i) => byte === b.data[i]);

function firstFrom(list, time) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].time < time - 1e-4) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const inWindow = (stream, k, from, to) =>
  chunkStart(k, stream.grid) + GAP_TOLERANCE < to &&
  chunkStart(k, stream.grid) + stream.grid.windowSeconds - GAP_TOLERANCE > from;
const widen = (span, from, to) => (span ? [Math.min(span[0], from), Math.max(span[1], to)] : [from, to]);

function addFrames(stream, buffer, frames) {
  const list = stream.frames;
  const spans = { replaced: null, added: null };
  for (const frame of frames) {
    frame.buffer = buffer;
    const end = frame.time + frame.duration;
    const lo = firstFrom(list, frame.time);
    let hi = lo;
    while (hi < list.length && list[hi].time < end - 1e-4) hi++;
    if (hi === lo + 1 && sameFrame(list[lo], frame)) continue;
    let kind = hi > lo ? "replaced" : "added";
    if (kind === "added") {
      const at = firstFrom(stream.removed, frame.time);
      let past = at;
      while (past < stream.removed.length && stream.removed[past].time < end - 1e-4) past++;
      const removed = stream.removed.splice(at, past - at);
      if (removed.length) kind = removed.length === 1 && sameFrame(removed[0], frame) ? null : "replaced";
    }
    if (kind) spans[kind] = widen(spans[kind], frame.time, hi > lo ? Math.max(end, list[hi - 1].time + list[hi - 1].duration) : end);
    for (const replaced of list.splice(lo, hi - lo, frame)) stream.bytes -= replaced.data.length;
    stream.bytes += frame.data.length;
  }
  return spans;
}

function removeFrames(stream, buffer, start, end) {
  const kept = [];
  const gone = [];
  for (const frame of stream.frames) {
    if (frame.buffer !== buffer || frame.time < start || frame.time >= end) {
      kept.push(frame);
    } else {
      stream.bytes -= frame.data.length;
      if ([...stream.done.keys()].some((k) => inWindow(stream, k, frame.time, frame.time + frame.duration))) gone.push(frame);
    }
  }
  stream.frames = kept;
  if (gone.length) stream.removed = [...stream.removed, ...gone].sort((a, b) => a.time - b.time);
}

function invalidate(stream, { replaced, added }) {
  const changes = (k, cut) =>
    (replaced && inWindow(stream, k, ...replaced)) ||
    (added && added[1] > cut + GAP_TOLERANCE && inWindow(stream, k, ...added));
  if (current?.stream === stream && changes(current.k, current.cut)) current.stale = true;
  const changed = [...stream.done].filter(([k, cut]) => changes(k, cut)).map(([k]) => k);
  for (const k of changed) stream.done.delete(k);
  if (changed.length) send({ type: "changed", streamId: stream.id, chunks: changed });
}

function pastCut(stream, k, cut) {
  const end = chunkStart(k, stream.grid) + stream.grid.windowSeconds;
  if (cut >= end) return false;
  const list = stream.frames;
  const at = firstFrom(list, cut);
  const before = list[at - 1];
  return (before && before.time + before.duration > cut + GAP_TOLERANCE) || (at < list.length && list[at].time < end - GAP_TOLERANCE);
}

function check(stream) {
  const checked = [];
  const changed = [];
  for (const [k, { cut, print }] of stream.carried) {
    if (stream.pcm) {
      if (print === 0) {
        stream.done.set(k, cut);
        checked.push(k);
      } else {
        changed.push(k);
      }
      continue;
    }
    const start = chunkStart(k, stream.grid);
    const found = run(stream, Math.max(start - WARMUP_SECONDS, 0), Math.min(start + stream.grid.windowSeconds, cut));
    if (found && !pastCut(stream, k, cut) && fingerprint(stream.frames.slice(found[0], found[1] + 1)) === print) {
      stream.done.set(k, cut);
      checked.push(k);
    } else {
      changed.push(k);
    }
  }
  stream.carried.clear();
  if (checked.length) send({ type: "checked", streamId: stream.id, chunks: checked });
  if (changed.length) send({ type: "changed", streamId: stream.id, chunks: changed });
}

function decodable(config) {
  if (typeof AudioDecoder === "undefined") return Promise.resolve(canWrap(config));
  const key = configKey(config);
  if (!supported.has(key)) supported.set(key, AudioDecoder.isConfigSupported(config).then((result) => result.supported, () => false));
  return supported.get(key);
}

function report(stream, reason, message) {
  if (stream.reported) return;
  stream.reported = reason;
  send({ type: "unsupported", streamId: stream.id, reason, message });
}

function onEntry(stream, entry) {
  if (entry.kind === "end") {
    stream.ended = true;
    return;
  }
  if (entry.kind === "append" || entry.kind === "remove") stream.ended = false;
  let buffer = stream.buffers.get(entry.bufferId);
  if (entry.kind === "buffer" || entry.kind === "changeType") {
    try {
      const demuxer = createDemuxer(entry.mime);
      if (!buffer) {
        buffer = {};
        stream.buffers.set(entry.bufferId, buffer);
      }
      Object.assign(buffer, { mime: entry.mime, demuxer, checkedConfig: null });
    } catch {
      report(stream, "codec", "This media's audio format is not supported.");
    }
    return;
  }
  if (!buffer) return;
  if (entry.kind === "abort") {
    buffer.demuxer.reset();
    return;
  }
  if (entry.kind === "remove" || entry.kind === "removeBuffer") {
    removeFrames(stream, buffer, entry.start ?? -Infinity, entry.end ?? Infinity);
    if (entry.kind === "removeBuffer") stream.buffers.delete(entry.bufferId);
    return;
  }
  try {
    const frames = buffer.demuxer.push(entry.bytes, entry.offset || 0);
    if (buffer.demuxer.protected) {
      report(stream, "protected", "This media is copy-protected, so its audio cannot be read.");
      return;
    }
    if (frames.length) {
      const config = buffer.demuxer.config;
      if (config !== buffer.checkedConfig) {
        buffer.checkedConfig = config;
        decodable(config).then((ok) => ok || report(stream, "codec", `This browser cannot decode this audio (${config.codec}).`));
      }
      for (const frame of frames) frame.config = config;
      invalidate(stream, addFrames(stream, buffer, frames));
    } else if (buffer.demuxer.unsupported) {
      report(stream, "codec", `This audio format (${buffer.demuxer.unsupported}) is not supported.`);
    }
  } catch (error) {
    send({ type: "error", streamId: stream.id, message: `Could not read the audio stream: ${error.message}` });
  }
}

function evict(stream) {
  if (stream.pcm) return;
  const list = stream.frames;
  const { position } = stream;
  let first = 0;
  let end = list.length;
  let bytes = stream.bytes;
  while (first < end && list[first].time + list[first].duration < position - KEEP_BEHIND_SECONDS) bytes -= list[first++].data.length;
  while (end > first && bytes > MAX_STREAM_BYTES) {
    if (position - list[first].time > list[end - 1].time - position) bytes -= list[first++].data.length;
    else bytes -= list[--end].data.length;
  }
  if (first || end < list.length) stream.frames = list.slice(first, end);
  stream.bytes = bytes;
}

function run(stream, start, end) {
  const list = stream.frames;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].time + list[mid].duration < end - GAP_TOLERANCE) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= list.length || list[lo].time > end) return null;
  let first = lo;
  while (first > 0 && list[first].time > start) {
    const previous = list[first - 1];
    if (previous.time + previous.duration < list[first].time - GAP_TOLERANCE) break;
    first--;
  }
  return [first, lo, list[first].time];
}

function streamEnd(stream) {
  if (stream.pcm) return stream.pcm.duration;
  const last = stream.frames[stream.frames.length - 1];
  const decodedEnd = last ? last.time + last.duration : 0;
  if (stream.ended) return decodedEnd;
  if (Number.isFinite(stream.duration) && decodedEnd >= stream.duration - 0.25) return decodedEnd;
  return Infinity;
}

function ready(stream, k, from) {
  const start = chunkStart(k, stream.grid);
  const end = start + stream.grid.windowSeconds;
  if (stream.pcm) {
    if (start >= stream.pcm.duration) return null;
    const stop = Math.min(end, stream.pcm.duration);
    return { range: null, validFrom: start, cut: stop < end ? stop : Infinity };
  }
  const stop = Math.min(end, streamEnd(stream));
  if (start >= stop) return null;
  const found = run(stream, Math.max(start - WARMUP_SECONDS, 0), stop);
  if (!found) return null;
  const [first, last, runStart] = found;
  if (runStart > Math.max(from, start, 0) + LEAD_TOLERANCE) return null;
  const late = from > start && runStart > start + GAP_TOLERANCE;
  return { range: [first, last], validFrom: late ? runStart : start, cut: stop < end ? stop : Infinity };
}

async function decode(frames, counts) {
  const first = frames[0].time;
  if (typeof AudioDecoder === "undefined") {
    const { channels, rate } = await decodeInFrame(frames);
    counts.outputs += frames.length;
    return [{ channels, rate, start: first }];
  }
  const last = frames[frames.length - 1];
  const seconds = last.time + last.duration - first;
  const byRate = new Map();
  let failure = null;
  const decoder = new AudioDecoder({
    output: (data) => {
      try {
        const rate = data.sampleRate;
        if (!byRate.has(rate)) {
          const length = Math.ceil(seconds * rate) + 4096;
          byRate.set(rate, { channels: [new Float32Array(length), new Float32Array(length)], placed: [] });
        }
        const { channels, placed } = byRate.get(rate);
        const at = Math.round((data.timestamp / 1e6 - first) * rate);
        const count = Math.min(data.numberOfFrames, channels[0].length - at);
        placed.push([at, at + count]);
        if (count > 0 && at >= 0) {
          const plane = new Float32Array(data.numberOfFrames);
          for (let c = 0; c < 2; c++) {
            data.copyTo(plane, { planeIndex: Math.min(c, data.numberOfChannels - 1), format: "f32-planar" });
            channels[c].set(plane.subarray(0, count), at);
          }
        }
      } catch (error) {
        failure ??= error;
      } finally {
        data.close();
      }
    },
    error: (error) => { failure ??= error; },
  });
  try {
    decoder.configure(frames[0].config);
    for (const frame of frames) {
      decoder.decode(new EncodedAudioChunk({
        type: "key",
        timestamp: Math.round(frame.time * 1e6),
        duration: Math.round(frame.duration * 1e6),
        data: frame.data,
      }));
    }
    await decoder.flush();
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
  if (failure) throw failure;
  for (const [rate, { placed }] of byRate) {
    placed.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < placed.length; i++) counts.holes += Math.max(0, placed[i][0] - placed[i - 1][1]) / rate;
    counts.outputs += placed.length;
  }
  return [...byRate].map(([rate, { channels }]) => ({ channels, rate, start: first }));
}

async function decodeWindow(stream, frames, windowStart, windowSamples) {
  if (stream.pcm) {
    const resampled = resample(stream.pcm.channels, stream.pcm.rate, 0, windowStart, windowSamples);
    return { channels: resampled, holesMs: 0, outputs: 1 };
  }
  const counts = { holes: 0, outputs: 0 };
  let out = null;
  for (let i = 0; i < frames.length;) {
    const config = frames[i].config;
    let j = i + 1;
    while (j < frames.length && configKey(frames[j].config) === configKey(config)) j++;
    if (!(await decodable(config))) {
      report(stream, "codec", `This browser cannot decode this audio (${config.codec}).`);
      throw new Error(`cannot decode ${config.codec}`);
    }
    for (const decodedRun of await decode(frames.slice(i, j), counts)) {
      const resampled = resample(decodedRun.channels, decodedRun.rate, decodedRun.start, windowStart, windowSamples);
      if (!out) out = resampled;
      else for (let c = 0; c < 2; c++) for (let n = 0; n < windowSamples; n++) out[c][n] += resampled[c][n];
    }
    i = j;
  }
  return { channels: out ?? [new Float32Array(windowSamples), new Float32Array(windowSamples)], holesMs: counts.holes * 1000, outputs: counts.outputs };
}

async function separate(stream, job) {
  const { grid, modelId, mode, webgpu, musicWeight, ambientFloor, keepHighs } = stream;
  const t0 = performance.now();
  const frames = job.range ? stream.frames.slice(job.range[0], job.range[1] + 1) : [];
  const print = job.range ? fingerprint(frames) : 0;
  const windowStart = chunkStart(job.k, grid);
  const end = streamEnd(stream);
  const decoded = await decodeWindow(stream, frames, windowStart, grid.windowSamples);
  const [left, right] = decoded.channels;

  const runStart = Math.round((job.validFrom - windowStart) * RATE);
  if (runStart > 0) {
    left.fill(0, 0, Math.min(runStart, grid.windowSamples));
    right.fill(0, 0, Math.min(runStart, grid.windowSamples));
  }
  if (Number.isFinite(end)) {
    const cut = Math.max(0, Math.round((end - windowStart) * RATE));
    left.fill(0, Math.min(cut, grid.windowSamples));
    right.fill(0, Math.min(cut, grid.windowSamples));
  }

  const t1 = performance.now();
  let vocals;
  let ms = 0;
  let provider = "wasm";
  let t2;
  let t3;

  if (modelId === "tiger-dnr") {
    const { mixSpec } = analyzeTiger(left, right);
    t2 = performance.now();
    const res = await model.run(mixSpec, { priority: job.priority, modelId, webgpu });
    ms = res.ms;
    provider = res.provider;
    t3 = performance.now();
    vocals = synthesizeTiger(res.output, mode, { effectsGain: mode === "voices-only" ? 0 : 1.0 });
  } else if (modelId === "bandsplit-hq") {
    const { spectrum } = analyzeBandSplit(left, right);
    t2 = performance.now();
    const res = await model.run(spectrum, { priority: job.priority, modelId, webgpu });
    ms = res.ms;
    provider = res.provider;
    t3 = performance.now();
    vocals = synthesizeBandSplit(res.output, { origLeft: left, origRight: right, ambientFloor: mode === "voices-only" ? 0 : ambientFloor });
  } else {
    const { spec, magnitude } = analyze(left, right, grid.frames, { keepHighs });
    t2 = performance.now();
    const res = await model.run(magnitude, { priority: job.priority, modelId, webgpu, frames: grid.frames, musicWeight });
    ms = res.ms;
    provider = res.provider;
    t3 = performance.now();
    vocals = synthesize(spec, res.output, grid.frames, { ambientFloor: mode === "voices-only" ? 0 : ambientFloor, keepHighs });
  }

  // Detect clear music per 0.5 s slice by comparing original vs separated audio.
  const sliceSamples = Math.round(0.5 * RATE);
  const sliceCount = Math.ceil(grid.windowSamples / sliceSamples);
  const musicMap = new Uint8Array(sliceCount);
  for (let s = 0; s < sliceCount; s++) {
    const start = s * sliceSamples;
    const stop = Math.min(start + sliceSamples, grid.windowSamples);
    let origSum = 0;
    let diffSum = 0;
    for (let i = start; i < stop; i++) {
      const dl = left[i] - vocals.left[i];
      const dr = right[i] - vocals.right[i];
      origSum += left[i] * left[i] + right[i] * right[i];
      diffSum += dl * dl + dr * dr;
    }
    const count = 2 * (stop - start);
    const origRms = Math.sqrt(origSum / count);
    const musicRms = Math.sqrt(diffSum / count);
    musicMap[s] = musicRms > 0.008 && musicRms / (origRms + 1e-6) > 0.15 ? 1 : 0;
  }

  applyFades([vocals.left, vocals.right], job.k, grid.overlapSamples);
  const t4 = performance.now();
  return {
    vocals,
    musicMap,
    print,
    timing: {
      decode: t1 - t0, stft: t2 - t1, model: ms, wait: t3 - t2 - ms, istft: t4 - t3, total: t4 - t0,
      provider, modelId, mode, holesMs: decoded.holesMs, frames: `${decoded.outputs}/${frames.length}`,
    },
  };
}

function nextJob() {
  let best = null;
  for (const stream of streams.values()) {
    if (stream.reported || stream.failed || stream.pcmLoading) continue;
    const here = chunkIndex(stream.position, stream.grid);
    for (const { k, from } of stream.wanted) {
      if (stream.done.has(k)) continue;
      const found = ready(stream, k, from);
      if (!found) continue;
      const priority = (stream.playing ? 0 : 10) + Math.max(0, k - here);
      if (!best || priority < best.priority) best = { stream, k, priority, ...found };
      break;
    }
  }
  return best;
}

async function pump() {
  if (busy || !model) return;
  busy = true;
  try {
    for (let job = nextJob(); job; job = nextJob()) {
      const { stream } = job;
      stream.done.set(job.k, job.cut);
      current = job;
      try {
        const { vocals, musicMap, print, timing } = await separate(stream, job);
        if (streams.get(stream.id) !== stream || job.stale) continue;
        send(
          { type: "chunk", streamId: stream.id, k: job.k, validFrom: job.validFrom, cut: job.cut, print, left: vocals.left, right: vocals.right, musicMap, timing },
          [vocals.left.buffer, vocals.right.buffer, musicMap.buffer],
        );
      } catch (error) {
        if (streams.get(stream.id) !== stream || job.stale) continue;
        stream.failed = true;
        if (!stream.reported) send({ type: "error", streamId: stream.id, message: `Separation failed: ${error.message}` });
      } finally {
        current = null;
      }
    }
  } finally {
    busy = false;
  }
}

function stats(stream) {
  const runs = [];
  for (const frame of stream?.frames ?? []) {
    const last = runs[runs.length - 1];
    if (last && frame.time <= last[1] + GAP_TOLERANCE) last[1] = Math.max(last[1], frame.time + frame.duration);
    else runs.push([frame.time, frame.time + frame.duration]);
  }
  const list = stream?.frames ?? [];
  return {
    type: "stats",
    streamId: stream?.id,
    modelId: stream?.modelId,
    mode: stream?.mode,
    runs: runs.slice(0, 20).map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]),
    wanted: stream?.wanted ?? [],
    done: [...(stream?.done.keys() ?? [])],
    frames: list.length,
    bytes: stream?.bytes ?? 0,
    first: list[0]?.time ?? null,
    last: list.length ? list[list.length - 1].time + list[list.length - 1].duration : null,
    ended: stream?.ended ?? false,
    streams: streams.size,
  };
}

function onMessage({ data }) {
  const stream = streams.get(data.streamId);
  switch (data.type) {
    case "stream":
      newStream(data.streamId, data.config);
      break;
    case "stream-buffer": {
      const s = newStream(data.streamId, data.config);
      s.pcmLoading = true;
      new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data: reply }) => {
          channel.port1.close();
          if (reply?.error) reject(new Error(reply.error));
          else resolve(reply);
        };
        self.postMessage({ type: "decode-audio", file: data.buffer }, [channel.port2, data.buffer]);
      }).then(
        ({ channels, rate }) => {
          if (streams.get(s.id) !== s) return;
          const duration = channels[0].length / rate;
          s.pcm = { channels, rate, duration };
          s.duration = duration;
          s.ended = true;
          s.pcmLoading = false;
          model.load(s.modelId, s.webgpu).then(pump, () => {});
        },
        (error) => {
          if (streams.get(s.id) !== s) return;
          s.pcmLoading = false;
          report(s, "source", `Could not decode blob audio: ${error.message}`);
        },
      );
      return;
    }
    case "stream-url": {
      const s = newStream(data.streamId, data.config);
      s.pcmLoading = true;
      fetchAndDecodeUrl(data.url).then(
        ({ channels, rate, duration }) => {
          if (streams.get(s.id) !== s) return;
          s.pcm = { channels, rate, duration };
          s.duration = duration;
          s.ended = true;
          s.pcmLoading = false;
          model.load(s.modelId, s.webgpu).then(pump, () => {});
        },
        (error) => {
          if (streams.get(s.id) !== s) return;
          s.pcmLoading = false;
          report(s, "source", `Could not load media audio: ${error.message}`);
        },
      );
      return;
    }
    case "drop":
      streams.delete(data.streamId);
      return;
    case "entries":
      if (!stream) return;
      for (const entry of data.entries) onEntry(stream, entry);
      evict(stream);
      break;
    case "replayed":
      if (!stream) return;
      stream.replayed = true;
      check(stream);
      break;
    case "want":
      if (!stream) return;
      stream.wanted = data.chunks;
      stream.playing = !!data.playing;
      stream.position = data.position ?? stream.position;
      if (Number.isFinite(data.duration)) stream.duration = data.duration;
      for (const k of data.forget ?? []) {
        stream.done.delete(k);
        stream.carried.delete(k);
      }
      for (const { k, cut, print } of data.have ?? []) if (!stream.done.has(k)) stream.carried.set(k, { cut, print });
      if (stream.replayed && stream.carried.size) check(stream);
      stream.removed = stream.removed.filter((frame) => [...stream.done.keys()].some((k) => inWindow(stream, k, frame.time, frame.time + frame.duration)));
      evict(stream);
      break;
    case "stats":
      send(stats(stream));
      return;
    case "ping":
      send({ type: "pong" });
      return;
    default:
      return;
  }
  const active = streams.get(data.streamId);
  model.load(active?.modelId ?? "bandsplit-hq", active?.webgpu === true).then(pump, () => {});
}

self.onmessage = (event) => {
  if (event.data?.type === "shared-model-failed") {
    model?.failed("the shared model could not start");
    return;
  }
  if (event.data?.type !== "port") return;
  [port] = event.ports;
  model = connectModel(event.ports[1], {
    onReady: (info) => send({ type: "model", ...info }),
    onFailure: (message) => send({ type: "error", fatal: true, message }),
  });
  port.onmessage = onMessage;
  send({ type: "connected" });
};
