// One media element's (<video> or <audio>) music removal. Supports both MSE
// (blob:) streaming players and direct HTTP(S) media files across any website.
// Routes audio through Web Audio (or direct-mute for cross-origin HTTP(S) URLs
// so CORS never taints playback), runs the user's chosen model and mode
// (music-only vs. voices-only), and schedules separated chunks against the
// media clock with fail-closed recovery.

import { resumeAudio, routeDirectElement, routeElement } from "./audio.js";
import { chunkIndex, chunkStart, gridFor, RATE } from "./grid.js";
import { createFailure } from "./failures.js";
import { reloadPage } from "./navigation.js";
import { PlaybackIntent } from "./playback-intent.js";
import { StretchedPlayback } from "./stretch.js";

const AHEAD = 6;
const BEHIND = 2;
const TICK_MS = 250;
const DRIFT_LIMIT = 0.045;
const DRIFT_STEADY = 0.015;
const DRIFT_SAMPLES = 8;
const HOLD_LIMIT_MS = 30000;
const UNKNOWN_SOURCE_MS = 2000;
const STALL_MS = 400;
const SLEEP_MS = 2 * 60 * 1000;
const AUDIO_START_MS = 3000;
const FADE_SECONDS = 0.004;
const CROSSFADE_SECONDS = 0.04; // 40 ms click-free crossfade when toggling on/off
const STRETCH_AHEAD = 2.5;
const STRETCH_FIRST = 0.75;

export const DEBUG = (() => {
  try {
    return chrome.runtime.getManifest().musicless_test === true;
  } catch {
    return false;
  }
})();

const objectNames = new WeakMap();
let objectCount = 0;
function sourceOf(media) {
  const url = media.currentSrc || media.src;
  if (url) return url;
  if (media.dataset?.musiclessSrcObj) return media.dataset.musiclessSrcObj;
  if (!media.srcObject) return "";
  if (!objectNames.has(media.srcObject)) objectNames.set(media.srcObject, `object:${++objectCount}`);
  return objectNames.get(media.srcObject);
}

const isHttpUrl = (url) => url.startsWith("http://") || url.startsWith("https://");

export class Session {
  constructor(video, { capture, engine, settings, onChange = () => {} }) {
    this.video = video;
    this.capture = capture;
    this.engine = engine;
    this.settings = settings;
    this.onChange = onChange;
    this.grid = gridFor(settings.model, { windowFrames: settings.windowFrames });
    this.on = false;
    this.failure = null;
    this.status = "off";
    this.musicDetected = false;
    this.graph = null;
    this.bus = null;
    this.chunks = new Map();
    this.unchecked = new Set();
    this.sources = new Map();
    this.requested = null;
    this.anchor = null;
    this.sourceUrl = null;
    this.directUrl = null; // non-blob HTTP(S) media URL
    this.streamId = null;
    this.workerId = null;
    this.attached = false;
    this.asleep = false;
    this.unknownSince = null;
    this.idleSince = null;
    this.engineLosses = 0;
    this.holdStarted = 0;
    this.blockedClick = null;
    this.lastClock = -1;
    this.lastClockChange = 0;
    this.ticks = 0;
    this.stats = { holds: 0, resyncs: 0, made: 0, timings: [], drift: [], firstAudioMs: null };
    this.events = [];
    this.disposed = false;
    this.internalMute = false;
    this.userMuted = video.muted;
    this.intent = new PlaybackIntent(video, () => this.tick());

    this.listeners = [];
    const on = (type, handler) => {
      video.addEventListener(type, handler);
      this.listeners.push([type, handler]);
    };
    on("seeking", () => {
      this.stopAll();
      this.requested = null;
      this.wake();
    });
    on("seeked", () => this.resync());
    on("playing", () => this.resync());
    on("play", () => {
      resumeAudio();
      this.wake();
    });
    on("pause", () => this.stopAll());
    on("ratechange", () => this.resync());
    on("waiting", () => this.stopAll());
    on("timeupdate", () => {
      if (video.currentTime !== this.lastClock) this.noteClock();
    });
    on("volumechange", () => {
      if (!this.internalMute) this.userMuted = video.muted;
      this.applyVolume();
      this.wake();
    });
    on("loadstart", () => this.checkSource());
    on("loadedmetadata", () => this.checkSource());
    on("canplay", () => this.checkSource());
    on("emptied", () => {
      this.stopAll();
      this.checkSource();
    });
    on("abort", () => this.stopAll());
    on("encrypted", () => this.fail("protected"));
    capture.watch(this);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.checkSource();
  }

  pipelineConfig() {
    return {
      modelId: this.settings.model ?? "bandsplit-hq",
      mode: this.settings.mode ?? "music-only",
      webgpu: this.settings.webgpu === true,
      windowFrames: Number(this.settings.windowFrames ?? 256),
      musicWeight: Number(this.settings.musicWeight ?? 2.0),
      ambientFloor: Number(this.settings.ambientFloor ?? 0),
      keepHighs: this.settings.keepHighs !== false,
    };
  }

  overlapSeconds() {
    return this.grid.overlapSamples / RATE;
  }

  silenceOriginal(silent, { smooth = false } = {}) {
    if (!this.graph) return;
    if (this.graph.directMute) {
      this.internalMute = true;
      try {
        this.video.muted = silent ? true : this.userMuted;
      } finally {
        this.internalMute = false;
      }
    } else if (this.graph.original) {
      const gain = this.graph.original.gain;
      const target = silent ? 0 : 1;
      if (smooth) {
        const now = this.graph.ctx.currentTime;
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(gain.value, now);
        gain.linearRampToValueAtTime(target, now + CROSSFADE_SECONDS);
      } else {
        gain.value = target;
      }
    }
  }

  // ---- what the button calls -------------------------------------------------

  toggle() {
    if (!this.settings.consented) return;
    if (this.status === "blocked") {
      resumeAudio();
      this.blockedClick ??= performance.now();
      return;
    }
    if (this.failure) return;
    if (this.on) this.turnOff();
    else this.turnOn();
  }

  turnOn() {
    resumeAudio();
    this.on = true;
    this.failure = null;
    // Reuse already-separated cached chunks for the same source so re-enabling is instant!
    if (this.graph && (this.streamId || this.directUrl || this.directBuffer) && this.chunks.size) {
      this.asleep = false;
      this.idleSince = null;
      this.holdStarted = performance.now();
      this.silenceOriginal(true, { smooth: true });
      this.applyVolume({ smooth: true });
      this.attach({ keepChecked: true });
      this.resync();
      this.tick();
      return;
    }
    this.startSource();
    this.tick();
  }

  turnOff() {
    this.on = false;
    this.failure = null;
    // Seamless 40 ms crossfade back to original audio while preserving cached separated chunks.
    this.detach();
    this.stopAll({ fadeSeconds: CROSSFADE_SECONDS });
    this.requested = null;
    this.silenceOriginal(false, { smooth: true });
    this.intent.release();
    this.update();
  }

  retry() {
    if (this.failure?.action === "reload") {
      reloadPage(this.video.currentTime);
      return;
    }
    this.failure = null;
    this.startSource();
    this.tick();
  }

  consentChanged() {
    this.failure = null;
    if (this.settings.consented) {
      if (this.on && this.sourceUrl) this.startSource();
    } else {
      this.stopProcessing();
      this.silenceOriginal(false);
      this.intent.release();
    }
    this.tick();
  }

  // Called when the user switches model, mode (music-only vs voices-only),
  // WebGPU, or short-window settings in the popup.
  pipelineSettingsChanged() {
    this.grid = gridFor(this.settings.model, { windowFrames: this.settings.windowFrames });
    if (!this.on || !this.settings.consented || !this.sourceUrl) return;
    this.failure = null;
    this.startSource();
    this.tick();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    for (const [type, handler] of this.listeners) this.video.removeEventListener(type, handler);
    this.capture.unwatch(this);
    this.stopProcessing();
    this.silenceOriginal(false);
    this.intent.dispose({ restore: true });
  }

  // ---- sources ----------------------------------------------------------------

  checkSource() {
    if (this.disposed) return;
    const url = sourceOf(this.video);
    if (url !== this.sourceUrl) {
      this.stopProcessing();
      this.sourceUrl = url;
      this.failure = null;
      this.stats.firstAudioMs = null;
      if (url) this.on = this.settings.autoStart;
      if (this.on && url) this.startSource();
      else if (this.graph && !this.on) this.silenceOriginal(false);
    } else if (this.on && !this.failure && !this.streamId && !this.directUrl && url) {
      this.streamId = this.capture.streamFor(url);
      if (this.streamId) this.unknownSince = null;
    }
    this.tick();
  }

  startSource() {
    this.stopProcessing();
    this.grid = gridFor(this.settings.model, { windowFrames: this.settings.windowFrames });
    this.holdStarted = performance.now();
    this.blockedClick = null;
    this.engineLosses = 0;
    const url = this.sourceUrl;
    this.stats.started = performance.now();
    if (!url || !this.settings.consented) return;

    if (url.startsWith("blob:") || url.startsWith("srcobj:")) {
      try {
        this.graph = routeElement(this.video);
      } catch (error) {
        this.fail("audio", error.message);
        return;
      }
      this.silenceOriginal(true);
      this.applyVolume();
      this.streamId = this.capture.streamFor(url);
      this.unknownSince = this.streamId ? null : performance.now();
      return;
    }

    if (isHttpUrl(url)) {
      try {
        this.graph = routeDirectElement(this.video);
      } catch (error) {
        this.fail("audio", error.message);
        return;
      }
      this.directUrl = url;
      this.silenceOriginal(true);
      this.applyVolume();
      return;
    }

    const objType = this.video.srcObject?.constructor?.name ?? "none";
    this.fail("source", `src=${url.slice(0, 60)} srcObj=${objType}`);
  }

  stopProcessing() {
    this.detach();
    this.stopAll();
    this.chunks.clear();
    this.requested = null;
    this.streamId = null;
    this.directUrl = null;
    this.directBuffer = null;
    this.blobProbeStarted = false;
    this.unknownSince = null;
    this.idleSince = null;
    this.asleep = false;
  }

  wake() {
    this.asleep = false;
    this.idleSince = null;
    this.tick();
  }

  attach({ keepChecked = false } = {}) {
    if (this.attached || (!this.streamId && !this.directUrl && !this.directBuffer)) return;
    this.attached = true;
    this.idleSince = null;
    this.requested = null;
    this.unchecked = keepChecked ? new Set() : new Set(this.chunks.keys());
    this.workerId = this.engine.attach(this, this.pipelineConfig(), this.directUrl, this.directBuffer);
    if (this.streamId) this.capture.subscribe(this.streamId, this);
  }

  // Fallback for plain Blob/File object URLs (Discord, Telegram Web, WhatsApp, local players)
  // that aren't backed by MediaSource.
  probeBlobUrl(url) {
    if (this.blobProbeStarted) return;
    this.blobProbeStarted = true;
    fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); }).then(
      (buf) => {
        if (this.disposed || this.sourceUrl !== url || this.streamId) return;
        if (!buf.byteLength || buf.byteLength > 150 * 2 ** 20) {
          this.fail("uncaptured", `blob size ${buf.byteLength}`);
          return;
        }
        this.directBuffer = buf;
        this.unknownSince = null;
        this.tick();
      },
      () => {
        if (this.disposed || this.sourceUrl !== url || this.streamId) return;
        this.fail("uncaptured", `no MSE stream for ${url.slice(0, 60)}`);
      },
    );
  }

  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.engine.detach(this.workerId);
    this.workerId = null;
    if (this.streamId) this.capture.unsubscribe(this.streamId);
  }

  onEntries(streamId, entries, replay) {
    if (!this.attached || streamId !== this.streamId) return;
    if (replay?.missed) {
      this.fail("missed");
      return;
    }
    for (const entry of entries) {
      this.engine.post({ type: "entries", streamId: this.workerId, entries: [entry] }, entry.bytes ? [entry.bytes.buffer] : []);
    }
    if (replay) this.engine.post({ type: "replayed", streamId: this.workerId });
  }

  onCaptureClosed(streamId) {
    if (streamId !== this.streamId) return;
    this.stopProcessing();
    this.streamId = this.capture.streamFor(this.sourceUrl);
    this.unknownSince = this.streamId ? null : performance.now();
    this.tick();
  }

  onEngine(message) {
    if (message.type === "chunk") {
      if (this.attached) this.addChunk(message);
    } else if (message.type === "checked") {
      for (const k of message.chunks) this.unchecked.delete(k);
      this.tick();
    } else if (message.type === "changed") {
      for (const k of message.chunks) this.chunks.delete(k);
      if (message.chunks.some((k) => this.sources.has(k))) this.stopAll();
      this.requested = null;
      this.tick();
    } else if (message.type === "unsupported") {
      const reason = message.reason === "protected" ? "protected" : message.reason === "source" ? "source" : "codec";
      this.fail(reason, message.message);
    } else if (message.type === "error") {
      this.fail("error", message.message);
    } else if (message.type === "stats") {
      this.workerStats = message;
    }
  }

  onEngineLost() {
    if (!this.attached) return;
    this.attached = false;
    this.workerId = null;
    if (this.streamId) this.capture.unsubscribe(this.streamId);
    if (++this.engineLosses > 1) this.fail("engine");
    else this.tick();
  }

  saveDiagnostics(extra = {}) {
    try {
      chrome.storage.local.set({
        lastDiagnostics: {
          at: new Date().toISOString(),
          page: location.href,
          ...this.pipelineConfig(),
          provider: this.engine.model?.provider ?? null,
          status: this.status,
          ...extra,
        },
      });
    } catch {
      // Ignore storage errors if extension reloaded.
    }
  }

  fail(reason, detail) {
    if (!this.on || !this.settings.consented || this.failure || this.disposed) return;
    this.failure = createFailure(reason, detail);
    this.failure.diagnostics = [
      `reason=${reason}`,
      `model=${this.settings.model}`,
      `mode=${this.settings.mode}`,
      `provider=${this.engine.model?.provider ?? "none"}`,
      `window=${this.grid.frames}f`,
      detail ? `detail=${detail}` : null,
      `page=${location.href}`,
    ].filter(Boolean).join(" | ");
    this.saveDiagnostics({ error: this.failure.diagnostics });
    this.stopProcessing();
    this.silenceOriginal(true);
    this.intent.hold();
    this.trace({ e: "fail", reason, detail });
    this.update();
  }

  // ---- playback ---------------------------------------------------------------

  addChunk(message) {
    const ctx = this.graph.ctx;
    const buffer = ctx.createBuffer(2, message.left.length, RATE);
    buffer.copyToChannel(message.left, 0);
    buffer.copyToChannel(message.right, 1);
    this.chunks.set(message.k, { buffer, validFrom: message.validFrom, cut: message.cut, print: message.print, musicMap: message.musicMap ?? null });
    this.unchecked.delete(message.k);
    this.stats.made++;
    if (message.timing) {
      this.saveDiagnostics({
        error: null,
        provider: message.timing.provider ?? this.engine.model?.provider ?? null,
        lastChunkMs: Math.round(message.timing.total),
        modelMs: Math.round(message.timing.model),
      });
    }
    if (DEBUG) {
      this.stats.timings.push({ k: message.k, ...message.timing });
      if (this.stats.timings.length > 40) this.stats.timings.shift();
    }
    if (this.sources.has(message.k)) this.resync();
    else if (this.anchor) this.schedule(message.k);
    this.tick();
  }

  applyVolume({ smooth = false } = {}) {
    if (!this.graph) return;
    const muted = this.graph.directMute ? this.userMuted : this.video.muted;
    const target = muted ? 0 : this.video.volume;
    const gain = this.graph.output.gain;
    if (smooth) {
      const now = this.graph.ctx.currentTime;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(target, now + CROSSFADE_SECONDS);
    } else {
      gain.value = target;
    }
  }

  trace(event) {
    if (!DEBUG) return;
    this.events.push({ ctx: +(this.graph?.ctx.currentTime ?? 0).toFixed(3), media: +this.video.currentTime.toFixed(3), ...event });
    if (this.events.length > 120) this.events.shift();
  }

  stopAll({ fadeSeconds = FADE_SECONDS } = {}) {
    if (this.sources.size) {
      this.trace({ e: "stop", n: this.sources.size });
      const now = this.graph.ctx.currentTime;
      const bus = this.bus;
      if (fadeSeconds > FADE_SECONDS) {
        bus.gain.cancelScheduledValues(now);
        bus.gain.setValueAtTime(bus.gain.value, now);
        bus.gain.linearRampToValueAtTime(0, now + fadeSeconds);
      } else {
        bus.gain.setTargetAtTime(0, now, fadeSeconds);
      }
      const stopAt = now + (fadeSeconds > FADE_SECONDS ? fadeSeconds + 0.01 : 8 * fadeSeconds);
      for (const source of this.sources.values()) {
        try {
          source.stop(stopAt);
        } catch {
          // already stopped
        }
      }
      setTimeout(() => bus.disconnect(), Math.max(200, Math.round(fadeSeconds * 1000) + 100));
      this.bus = null;
    }
    this.sources.clear();
    this.anchor = null;
  }

  noteClock() {
    this.lastClock = this.video.currentTime;
    this.lastClockChange = performance.now();
  }

  resync() {
    this.stopAll();
    const video = this.video;
    if (!this.on || this.failure || !this.attached || video.paused || video.seeking || video.readyState < 3) return;
    this.noteClock();
    if (DEBUG) this.stats.resyncs++;
    this.recentDrift = [];
    this.trace({ e: "resync", rate: video.playbackRate });
    this.anchor = { ctx: this.graph.ctx.currentTime, media: video.currentTime, rate: video.playbackRate };
    const k = chunkIndex(video.currentTime, this.grid);
    for (let i = chunkIndex(Math.max(0, video.currentTime - this.overlapSeconds()), this.grid); i <= k + 2; i++) {
      this.schedule(i);
    }
  }

  schedule(k) {
    const chunk = this.chunks.get(k);
    if (!chunk || this.unchecked.has(k) || this.sources.has(k) || !this.anchor) return;
    const time = this.video.currentTime;
    if (k < chunkIndex(Math.max(0, time - this.overlapSeconds()), this.grid) || k > chunkIndex(time, this.grid) + 2) return;
    const { rate } = this.anchor;
    const stretched = rate !== 1 && this.video.preservesPitch !== false;
    const ctx = this.graph.ctx;
    const now = ctx.currentTime + 0.01;
    const startSec = chunkStart(k, this.grid);
    const lead = Math.max(0, chunk.validFrom - startSec) / rate;
    let when = this.anchor.ctx + (startSec - this.anchor.media) / rate + lead;
    let offset = lead * rate;
    if (when < now) {
      offset += (now - when) * rate;
      when = now;
    }
    if (offset >= chunk.buffer.duration) return;
    if (stretched && when > now + STRETCH_AHEAD) return;
    if (!this.bus) {
      this.bus = ctx.createGain();
      this.bus.gain.setValueAtTime(0, when);
      this.bus.gain.linearRampToValueAtTime(1, when + 0.01);
      this.bus.connect(this.graph.output);
    }
    let source;
    if (stretched) {
      try {
        source = new StretchedPlayback(chunk.buffer, offset, rate, when, this.bus);
        source.fill(now + STRETCH_FIRST);
      } catch (error) {
        this.fail("error", `speed change failed: ${error.message}`);
        return;
      }
    } else {
      source = ctx.createBufferSource();
      source.buffer = chunk.buffer;
      source.playbackRate.value = rate;
      source.connect(this.bus);
      source.start(when, offset);
    }
    this.trace({ e: "start", k, in: +(when - ctx.currentTime).toFixed(3), offset: +offset.toFixed(3), dur: +chunk.buffer.duration.toFixed(3), rate, stretched, valid: chunk.validFrom });
    this.sources.set(k, source);
    source.onended = () => {
      if (this.sources.get(k) === source) this.sources.delete(k);
    };
    if (DEBUG && this.stats.firstAudioMs === null) this.stats.firstAudioMs = performance.now() - this.stats.started;
  }

  fillStretched() {
    try {
      for (const source of this.sources.values()) source.fill?.(this.graph.ctx.currentTime + STRETCH_AHEAD);
    } catch (error) {
      this.fail("error", `speed change failed: ${error.message}`);
    }
  }

  unschedule(k) {
    const source = this.sources.get(k);
    if (!source) return;
    try {
      source.stop();
    } catch {
      // already ended
    }
    source.disconnect();
    this.sources.delete(k);
  }

  covers(k, time) {
    const chunk = this.chunks.get(k);
    return !!chunk && chunk.validFrom <= time + 0.05;
  }

  playable(k, time) {
    return this.covers(k, time) && !this.unchecked.has(k);
  }

  hold() {
    if (!this.intent.held) {
      this.holdStarted = performance.now();
      if (DEBUG) this.stats.holds++;
      this.trace({ e: "hold" });
    }
    this.intent.hold();
  }

  bufferedAhead() {
    const time = this.video.currentTime;
    let k = chunkIndex(time, this.grid);
    if (!this.playable(k, time)) return 0;
    while (this.playable(k + 1, chunkStart(k + 1, this.grid))) k++;
    return chunkStart(k + 1, this.grid) - time;
  }

  updateMusicIndicator() {
    const video = this.video;
    if (video.paused || video.ended || !this.chunks.size) {
      this.musicDetected = false;
      this.musicSeenAt = 0;
      return;
    }
    const time = video.currentTime;
    const k = chunkIndex(time, this.grid);
    const chunk = this.chunks.get(k);
    if (!chunk?.musicMap) {
      this.musicDetected = false;
      return;
    }
    const slice = Math.floor((time - chunkStart(k, this.grid)) / 0.5);
    const now = performance.now();
    if (slice >= 0 && slice < chunk.musicMap.length && chunk.musicMap[slice] === 1) {
      this.musicSeenAt = now;
      this.musicDetected = true;
    } else if (this.musicSeenAt && now - this.musicSeenAt < 1500) {
      this.musicDetected = true;
    } else {
      this.musicDetected = false;
    }
  }

  tick() {
    if (this.disposed) return;
    this.updateMusicIndicator();
    if (this.on && this.settings.consented && !this.failure && !chrome.runtime?.id) this.fail("updated");
    if (!this.on || !this.settings.consented || this.failure) {
      if ((!this.on || !this.settings.consented) && this.intent.held) this.intent.release();
      this.update();
      return;
    }
    const video = this.video;
    const isMuted = this.graph?.directMute ? this.userMuted : video.muted;
    const audible = !isMuted && video.volume > 0;
    if (!this.streamId && !this.directUrl && !this.directBuffer) {
      if (!this.sourceUrl) {
        if (this.intent.held) this.intent.release();
      } else if (this.intent.wantsPlay && !video.ended && audible && (video.readyState >= 3 || this.intent.held)) {
        this.hold();
      }
      if (this.unknownSince && performance.now() - this.unknownSince > UNKNOWN_SOURCE_MS) {
        if (this.sourceUrl?.startsWith("blob:") && !this.blobProbeStarted) this.probeBlobUrl(this.sourceUrl);
        else if (!this.blobProbeStarted) this.fail("uncaptured", `no stream for ${this.sourceUrl?.slice(0, 60)}`);
      }
      this.update();
      return;
    }

    if (!this.attached) {
      if (!audible || video.ended || this.asleep) {
        if (this.intent.held) this.intent.release();
        this.update();
        return;
      }
      this.attach();
    } else if (video.paused || video.ended || !audible) {
      this.idleSince ??= performance.now();
      if (performance.now() - this.idleSince > SLEEP_MS && !this.intent.held) {
        this.detach();
        this.asleep = true;
        this.update();
        return;
      }
    } else {
      this.idleSince = null;
    }

    if (DEBUG && ++this.ticks % 8 === 0) this.engine.post({ type: "stats", streamId: this.workerId });
    const time = video.currentTime;
    const k = chunkIndex(time, this.grid);
    const last = Number.isFinite(video.duration) ? chunkIndex(Math.max(0, video.duration - 0.001), this.grid) : Infinity;

    const forget = [];
    for (const i of this.chunks.keys()) {
      if (i < k - BEHIND || i > k + AHEAD + 1 || (i >= k && !this.covers(i, i === k ? time : chunkStart(i, this.grid)))) {
        this.chunks.delete(i);
        forget.push(i);
        this.unschedule(i);
      }
    }
    const want = [];
    for (let i = k; i <= Math.min(k + AHEAD, last); i++) {
      if (!this.chunks.has(i)) want.push({ k: i, from: i === k ? Math.max(0, time - 0.25) : chunkStart(i, this.grid) });
    }
    const playing = this.intent.wantsPlay && !video.ended;
    const key = want.map((w) => w.k).join();
    const asked = this.requested;
    if (!asked || forget.length || key !== asked.key || playing !== asked.playing || !Object.is(video.duration, asked.duration) ||
        Math.abs(time - asked.time) > 30) {
      this.requested = { key, playing, time, duration: video.duration };
      const have = [...this.chunks].map(([i, { cut, print }]) => ({ k: i, cut, print }));
      this.engine.post({ type: "want", streamId: this.workerId, chunks: want, forget, have, duration: video.duration, playing, position: time });
    }

    const blocked = this.graph.ctx.state !== "running";
    if (!blocked) this.blockedClick = null;
    else if (this.blockedClick !== null && performance.now() - this.blockedClick > AUDIO_START_MS) {
      this.fail("audio", "the sound did not start after a click");
      return;
    }
    const lead = this.intent.held ? Math.min(3, this.grid.chunkSeconds * 0.5) : 0.5;
    const needed = !blocked && this.playable(k, time) &&
      (k >= last || time < chunkStart(k + 1, this.grid) - lead || this.playable(k + 1, chunkStart(k + 1, this.grid)));
    if (needed || !playing || !audible) {
      if (this.intent.held) this.intent.release();
    } else if (video.readyState >= 3 || this.intent.held || blocked) {
      this.hold();
    }
    if (blocked) this.holdStarted = performance.now();
    if (this.intent.held && performance.now() - this.holdStarted > HOLD_LIMIT_MS) {
      this.fail("slow");
      return;
    }

    const now = performance.now();
    if (video.currentTime !== this.lastClock) this.noteClock();
    if (this.sources.size && (video.paused || video.readyState < 2)) this.stopAll();
    const stalled = !video.paused && (video.readyState < 3 || now - this.lastClockChange > STALL_MS);
    if (stalled) {
      if (this.sources.size) this.trace({ e: "stall" });
      this.stopAll();
    } else if (!video.paused && !video.seeking) {
      if (!this.anchor) this.resync();
      else {
        const expected = this.anchor.media + (this.graph.ctx.currentTime - this.anchor.ctx) * this.anchor.rate;
        const drift = video.currentTime - expected;
        if (DEBUG) {
          this.stats.drift.push(Math.round(drift * 1000));
          if (this.stats.drift.length > 80) this.stats.drift.shift();
        }
        this.driftStrikes = Math.abs(drift) > DRIFT_LIMIT ? (this.driftStrikes ?? 0) + 1 : 0;
        this.recentDrift = [...(this.recentDrift ?? []), drift].slice(-DRIFT_SAMPLES);
        const steady = this.recentDrift.length === DRIFT_SAMPLES &&
          (this.recentDrift.every((d) => d > DRIFT_STEADY) || this.recentDrift.every((d) => d < -DRIFT_STEADY)) &&
          !(performance.now() - (this.steadyAt ?? -Infinity) < 20000);
        if (this.driftStrikes >= 2 || steady) {
          this.driftStrikes = 0;
          if (steady) this.steadyAt = performance.now();
          this.trace({ e: "drift", ms: Math.round(drift * 1000), steady });
          this.resync();
        } else {
          for (let i = k; i <= k + 2; i++) this.schedule(i);
          this.fillStretched();
        }
      }
    }
    this.update();
  }

  // ---- state for the button ---------------------------------------------------

  computeStatus() {
    if (!this.settings.consented) return "setup";
    if (!this.on) return "off";
    if (this.failure) return "failed";
    const ctx = this.graph?.ctx;
    const isMuted = this.graph?.directMute ? this.userMuted : this.video.muted;
    const { ended, volume } = this.video;
    if (ctx && ctx.state !== "running" && this.intent.wantsPlay && !ended && !isMuted && volume > 0) return "blocked";
    if (this.intent.held) return this.stats.made ? "buffering" : "starting";
    return "on";
  }

  update() {
    const status = this.computeStatus();
    if (status !== this.status) {
      this.status = status;
      this.trace({ e: "status", status });
    }
    this.onChange(this);
  }

  snapshot() {
    return {
      status: this.status,
      on: this.on,
      failure: this.failure,
      streamId: this.streamId,
      directUrl: this.directUrl,
      attached: this.attached,
      currentTime: this.video.currentTime,
      ahead: this.bufferedAhead(),
      chunks: [...this.chunks.keys()].sort((a, b) => a - b),
      holding: this.intent.held,
      wantsPlay: this.intent.wantsPlay,
      context: this.graph?.ctx.state ?? null,
      originalGain: this.graph?.original?.gain.value ?? null,
      outputGain: this.graph?.output.gain.value ?? null,
      model: this.engine.model,
      pipeline: this.pipelineConfig(),
      ...this.stats,
      timings: this.stats.timings.slice(-20),
      worker: this.workerStats ?? null,
      scheduled: [...this.sources.keys()],
      events: this.events.slice(-60),
      stretched: [...this.sources].filter(([, source]) => source.fill).map(([k, source]) => `${k}:${source.rate}`),
    };
  }
}
