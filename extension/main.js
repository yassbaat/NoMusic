// Entry module: give every <video> and <audio> on any website (including ones
// added dynamically) a Session, and a Button once it has a visible player to
// sit in. The session is attached as soon as the element appears, before it
// can play, so with automatic removal on no music is heard while the first
// audio is prepared.

import { IN_FIREFOX, adopt, renewLeashes } from "./audio.js";
import { Button } from "./button.js";
import { CaptureBus } from "./capture-bus.js";
import { Engine } from "./engine.js";
import { DEBUG, Session } from "./session.js";
import { reloadPage } from "./navigation.js";
import { loadSettings, onSettingsChanged, settings } from "./settings.js";

const MEDIA_SELECTOR = "video, audio";
const isMedia = (node) => node?.tagName === "VIDEO" || node?.tagName === "AUDIO";

const capture = new CaptureBus();
const engine = new Engine();
const controllers = new Map(); // media -> { session, button }

// The media's player: YouTube's player element, else the closest visible
// ancestor big enough to be one (including compact <audio> controls).
function pickHost(media) {
  const box = media.getBoundingClientRect();
  if (media.tagName === "AUDIO") {
    if (box.width >= 100 && box.height >= 20) return media.parentElement ?? document.body;
    return null;
  }
  if (box.width < 200 || box.height < 100) return null;
  const player = media.closest(".html5-video-player");
  if (player) {
    const rect = player.getBoundingClientRect();
    if (rect.width >= 240 && rect.height >= 135) return player;
  }
  let node = media.parentElement;
  while (node && node !== document.body) {
    const rect = node.getBoundingClientRect();
    if (rect.width >= 240 && rect.height >= 135) return node;
    node = node.parentElement;
  }
  return media.parentElement ?? null;
}

function render(controller) {
  const { session } = controller;
  if (session.sourceUrl !== controller.lastSource) {
    controller.lastSource = session.sourceUrl;
    if (controller.button) anchor(controller);
  }
  if (!controller.button && session.failure) anchor(controller);
  if (!controller.button) return;
  controller.button.render();
  if (DEBUG) controller.button.el.dataset.musiclessDebug = JSON.stringify(session.snapshot());
}

function hasBox(media) {
  const box = media.getBoundingClientRect();
  if (media.tagName === "AUDIO") return box.width >= 24 && box.height >= 16;
  return box.width >= 48 && box.height >= 48;
}

function anchor(controller) {
  const { video, session } = controller;
  const host = pickHost(video);
  if (!host) {
    if (session.failure && hasBox(video)) (controller.button ??= new Button(video, session)).float();
    else controller.button?.hide();
    return;
  }
  controller.button ??= new Button(video, session);
  if (host !== document.body && getComputedStyle(host).position === "static") host.style.position = "relative";
  controller.button.position(host);
  controller.button.render();
}

function attach(media) {
  if (controllers.has(media)) return;
  adopt(media);
  const controller = { video: media, session: null, button: null, lastSource: null };
  controllers.set(media, controller);
  controller.session = new Session(media, {
    capture,
    engine,
    settings,
    onChange: (session) => {
      controller.session = session;
      render(controller);
    },
  });
  anchor(controller);
}

function forget(media) {
  const controller = controllers.get(media);
  if (!controller) return;
  controllers.delete(media);
  controller.session.dispose();
  controller.button?.destroy();
}

const observedRoots = new WeakSet();
let rootObserver = null;

function observeRoot(root) {
  if (!root || !rootObserver || observedRoots.has(root)) return;
  observedRoots.add(root);
  rootObserver.observe(root, { childList: true, subtree: true });
}

function scan(root) {
  if (!root) return;
  if (isMedia(root)) attach(root);
  if (root.shadowRoot) {
    observeRoot(root.shadowRoot);
    scan(root.shadowRoot);
  }
  root.querySelectorAll?.(MEDIA_SELECTOR).forEach(attach);
  // Pierce open Shadow DOMs (e.g. Reddit shreddit-player, Lit/Web Component players).
  if (root.querySelectorAll) {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) {
        observeRoot(el.shadowRoot);
        scan(el.shadowRoot);
      }
    }
  }
}

function refresh() {
  scan(document);
  for (const controller of controllers.values()) {
    if (!controller.video.isConnected) forget(controller.video);
    else anchor(controller);
  }
}

let refreshTimers = [];
function scheduleRefresh() {
  for (const timer of refreshTimers) clearTimeout(timer);
  refreshTimers = [0, 150, 400, 800, 1500, 2500].map((delay) => setTimeout(refresh, delay));
}

function clearEarlierCopy() {
  if (!IN_FIREFOX) return;
  Button.removeLeftovers();
  for (const frame of document.querySelectorAll(`iframe[src^="${chrome.runtime.getURL("")}"]`)) frame.remove();
}

function sayAlive() {
  renewLeashes();
  capture.alive();
}

function start() {
  clearEarlierCopy();
  rootObserver = new MutationObserver((mutations) => {
    let removed = false;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) if (node.nodeType === 1) scan(node);
      for (const node of mutation.removedNodes) {
        if (node.nodeType === 1 && (isMedia(node) || node.querySelector?.(MEDIA_SELECTOR))) removed = true;
      }
    }
    if (removed) scheduleRefresh();
  });
  observeRoot(document.documentElement);
  scan(document);
  if (IN_FIREFOX) sayAlive();

  document.addEventListener("fullscreenchange", refresh, true);
  document.addEventListener("yt-navigate-finish", scheduleRefresh, true);
  let lastUrl = location.href;
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refresh, 250);
  });
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      scheduleRefresh();
    }
    engine.tidy();
    capture.consent(consented);
    if (IN_FIREFOX) sayAlive();
  }, 1000);
  setInterval(() => {
    for (const controller of controllers.values()) {
      const { button, video } = controller;
      if (!button || button.el.style.display === "none" || !button.placed(pickHost(video))) anchor(controller);
    }
  }, 2000);
}

let consented = null;
let lastPipelineKey = null;
let lastModelKey = null;

function pipelineKey() {
  return `${settings.model}:${settings.mode}:${settings.webgpu}:${settings.windowFrames}:${settings.musicWeight}:${settings.ambientFloor}:${settings.keepHighs}`;
}

function modelKey() {
  return `${settings.model}:${settings.webgpu}`;
}

function applySettings() {
  const consentChanged = settings.consented !== consented;
  const key = pipelineKey();
  const mKey = modelKey();
  const pipelineChanged = lastPipelineKey !== null && key !== lastPipelineKey;
  const modelChanged = lastModelKey !== null && mKey !== lastModelKey;
  consented = settings.consented;
  lastPipelineKey = key;
  lastModelKey = mKey;
  if (consentChanged) {
    capture.consent(consented);
    for (const { session } of controllers.values()) session.consentChanged();
  } else if (pipelineChanged) {
    // If model or WebGPU backend changed, tear down the worker immediately so
    // any slow/queued job is cancelled instead of blocking the new model.
    if (modelChanged) engine.destroy();
    for (const { session } of controllers.values()) session.pipelineSettingsChanged();
  }
}

onSettingsChanged(applySettings);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "reload") return;
  const current = [...controllers.values()].find(({ video }) => hasBox(video));
  if (current) setTimeout(() => reloadPage(current.video.currentTime));
  sendResponse(!!current);
});

loadSettings().finally(() => {
  applySettings();
  start();
});
