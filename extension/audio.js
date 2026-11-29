// One AudioContext for every <video> and <audio> element on the page. Browsers
// create it suspended until the page may play sound (a user gesture, or the
// site's autoplay allowance); it is resumed on the next gesture or playback.

let context = null;
const graphs = new WeakMap(); // media element -> its routing
const directGraphs = new WeakMap(); // media element -> direct-mute routing (cross-origin HTTP(S) URLs)

export const IN_FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");

const LEASH_SECONDS = 3;
const FADE_SECONDS = 0.05;
const LEASH_KEY = "musiclessLeash"; // capture.js reads it too

export function audioContext() {
  if (!context) {
    context = new AudioContext({ latencyHint: "playback" });
    for (const type of ["pointerdown", "keydown", "touchend"]) {
      window.addEventListener(type, resumeAudio, { capture: true, passive: true });
    }
  }
  return context;
}

export function resumeAudio() {
  if (context?.state === "suspended" || context?.state === "interrupted") context.resume().catch(() => {});
}

// Route an MSE (blob:) or same-origin media element through Web Audio: its own
// track goes through `original` (muted to silence it) and separated audio plays
// through `output`.
export function routeElement(media) {
  let graph = graphs.get(media);
  if (!graph) {
    const ctx = audioContext();
    const element = ctx.createMediaElementSource(media);
    const original = ctx.createGain();
    const output = ctx.createGain();
    const leash = IN_FIREFOX ? ctx.createGain() : null;
    leash?.connect(ctx.destination);
    const out = leash ?? ctx.destination;
    element.connect(original).connect(out);
    output.connect(out);
    graph = { ctx, element, original, output, leash, directMute: false };
    graphs.set(media, graph);
    if (IN_FIREFOX) {
      renewLeash(graph);
      leaveLeash(media, leash);
      media.addEventListener("play", () => renewLeash(graph));
      if (!media.paused && !media.seeking && media.currentTime > 0) media.currentTime = media.currentTime;
    }
  }
  return graph;
}

// Route a direct HTTP(S) <video> or <audio> element without calling
// createMediaElementSource (which would permanently silence cross-origin media
// lacking CORS headers). Instead, the element is muted directly while separated
// audio plays through `output`, and restored when Musicless is turned off.
export function routeDirectElement(media) {
  if (graphs.has(media)) return graphs.get(media);
  let graph = directGraphs.get(media);
  if (!graph) {
    const ctx = audioContext();
    const output = ctx.createGain();
    output.connect(ctx.destination);
    graph = { ctx, element: null, original: null, output, leash: null, directMute: true, savedMuted: media.muted };
    directGraphs.set(media, graph);
  }
  return graph;
}

export function adopt(media) {
  const earlier = !graphs.has(media) && leashLeftOn(media);
  if (!earlier) return;
  try {
    routeElement(media);
  } catch {
    return;
  }
  try {
    closeLeashIn(earlier, 0, earlier.gain.value);
  } catch {
    // It closes by itself within LEASH_SECONDS.
  }
}

export function renewLeashes() {
  for (const media of document.querySelectorAll("video, audio")) {
    const graph = graphs.get(media);
    if (graph?.leash) renewLeash(graph);
  }
}

const renewLeash = (graph) => closeLeashIn(graph.leash, LEASH_SECONDS);

function closeLeashIn(leash, seconds, level = 1) {
  const { gain, context } = leash;
  const now = context.currentTime;
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(level, now);
  gain.setValueAtTime(level, now + seconds);
  gain.linearRampToValueAtTime(0, now + seconds + FADE_SECONDS);
}

function leaveLeash(media, leash) {
  try {
    Object.defineProperty(media.wrappedJSObject, LEASH_KEY, { value: leash, configurable: true });
  } catch {
    // Best effort in Firefox.
  }
}

function leashLeftOn(media) {
  if (!IN_FIREFOX) return null;
  try {
    const value = Object.getOwnPropertyDescriptor(media.wrappedJSObject, LEASH_KEY)?.value;
    const leash = value && XPCNativeWrapper(value);
    return leash instanceof GainNode ? leash : null;
  } catch {
    return null;
  }
}
