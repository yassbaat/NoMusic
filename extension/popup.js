// Toolbar popup: consent, default switch, Easy (Easy/Medium/Strict) vs Advanced
// settings tabs, fine-tuning controls, and copyable diagnostics.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings, PRESETS, RECOMMENDED_PIPELINE } from "./settings.js";

const $ = (id) => document.getElementById(id);
const presetButtons = [...document.querySelectorAll(".preset-card")];

localizePage();
$("help").href = t("link_help_url");
$("privacy").href = t("link_privacy_url");

const logo = document.querySelector(".popup-header img");
if (document.documentElement.lang === "ar") {
  document.querySelector(".popup-header source").srcset = "icons/musicless-logo-ar-paper.svg";
  logo.src = "icons/musicless-logo-ar-ink.svg";
}
logo.alt = t("extension_name");

function show(consented) {
  $("consent").hidden = consented;
  $("settings").hidden = !consented;
}

function setUiMode(uiMode) {
  const advanced = uiMode === "advanced";
  $("tabEasy").setAttribute("aria-selected", String(!advanced));
  $("tabAdvanced").setAttribute("aria-selected", String(advanced));
  $("easyPanel").hidden = advanced;
  $("advancedPanel").hidden = !advanced;
}

function setActivePreset(preset) {
  for (const btn of presetButtons) {
    const active = btn.dataset.preset === preset;
    btn.setAttribute("aria-checked", String(active));
    btn.classList.toggle("preset-card--active", active);
  }
}

function updateUI() {
  const on = $("autoStart").checked;
  localizeWithGlyph($("oneVideo"), on ? "popup_default_on" : "popup_one_video", { on });
  $("autoStart").setAttribute("aria-describedby", "oneVideo");

  const mode = $("mode").value;
  $("modeHint").textContent = t(mode === "voices-only" ? "popup_mode_voices_hint" : "popup_mode_music_hint");

  const model = $("model").value;
  const modelKey = model === "spleeter-int8"
    ? "popup_model_spleeter_hint"
    : model === "bandsplit-hq"
      ? "popup_model_bandsplit_hint"
      : "popup_model_tiger_hint";
  $("modelHint").textContent = t(modelKey);

  const isSpleeter = model === "spleeter-int8";
  $("windowFramesRow").hidden = !isSpleeter;
  $("musicWeightRow").hidden = !isSpleeter;
  $("keepHighsRow").hidden = !isSpleeter;
  $("ambientFloorRow").hidden = mode === "voices-only";

  $("musicWeightValue").textContent = `${Number($("musicWeight").value).toFixed(1)}×`;
  $("ambientFloorValue").textContent = `${$("ambientFloor").value}%`;
}

function render(stored) {
  $("autoStart").checked = stored.autoStart;
  setUiMode(stored.uiMode ?? "easy");
  setActivePreset(stored.preset ?? "medium");
  $("mode").value = stored.mode;
  $("model").value = stored.model;
  $("windowFrames").value = String(stored.windowFrames ?? 256);
  $("musicWeight").value = String(stored.musicWeight ?? 1.5);
  $("ambientFloor").value = String(stored.ambientFloor ?? 0);
  $("keepHighs").checked = stored.keepHighs !== false;
  $("webgpu").checked = stored.webgpu === true;
  updateUI();
  show(stored.consented);
}

loadSettings().then(render);

async function refreshDiagnostics() {
  try {
    const { lastDiagnostics } = await chrome.storage.local.get("lastDiagnostics");
    if (!lastDiagnostics) return;
    const d = lastDiagnostics;
    if (d.error) {
      $("diagText").textContent = `ERROR: ${d.error}`;
      $("diagText").classList.add("diagnostics-text--error");
    } else {
      const parts = [
        `model=${d.modelId}`,
        `provider=${d.provider ?? "?"}`,
        `mode=${d.mode}`,
        d.windowFrames ? `win=${d.windowFrames}f` : null,
        d.lastChunkMs != null ? `chunk=${d.lastChunkMs}ms (model=${d.modelMs}ms)` : null,
      ].filter(Boolean);
      $("diagText").textContent = parts.join(" | ");
      $("diagText").classList.remove("diagnostics-text--error");
    }
  } catch {
    // Ignore storage read errors.
  }
}

refreshDiagnostics();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "lastDiagnostics" in changes) refreshDiagnostics();
});

$("tabEasy").addEventListener("click", () => {
  setUiMode("easy");
  chrome.storage.sync.set({ uiMode: "easy" });
});

$("tabAdvanced").addEventListener("click", () => {
  setUiMode("advanced");
  chrome.storage.sync.set({ uiMode: "advanced" });
});

for (const btn of presetButtons) {
  btn.addEventListener("click", () => {
    const key = btn.dataset.preset;
    const config = PRESETS[key];
    if (!config) return;
    render({ ...config, autoStart: $("autoStart").checked, consented: true, uiMode: "easy" });
    chrome.storage.sync.set(config);
  });
}

$("resetDefaults").addEventListener("click", async () => {
  await chrome.storage.sync.set(RECOMMENDED_PIPELINE);
  render({ ...RECOMMENDED_PIPELINE, autoStart: $("autoStart").checked, consented: true, uiMode: "advanced" });
  $("resetDefaults").textContent = "Reset!";
  setTimeout(() => { $("resetDefaults").textContent = "Reset defaults"; }, 1500);
});

$("copyDiag").addEventListener("click", async () => {
  try {
    const { lastDiagnostics } = await chrome.storage.local.get("lastDiagnostics");
    const text = lastDiagnostics ? JSON.stringify(lastDiagnostics, null, 2) : $("diagText").textContent;
    await navigator.clipboard.writeText(text);
    $("copyDiag").textContent = "Copied!";
    setTimeout(() => { $("copyDiag").textContent = "Copy"; }, 1500);
  } catch {
    $("copyDiag").textContent = "Failed";
  }
});

$("accept").addEventListener("click", async () => {
  await chrome.storage.sync.set({ consented: true });
  $("done").hidden = false;
  show(true);
  $("autoStart").focus();
});

$("autoStart").addEventListener("change", () => {
  updateUI();
  chrome.storage.sync.set({ autoStart: $("autoStart").checked });
});

$("mode").addEventListener("change", () => {
  const mode = $("mode").value;
  const nextModel = mode === "voices-only" ? "spleeter-int8" : "bandsplit-hq";
  const nextWeight = mode === "voices-only" ? 2.0 : 1.5;
  const nextFloor = 0;
  const nextPreset = mode === "voices-only" ? "strict" : "medium";
  $("model").value = nextModel;
  $("musicWeight").value = String(nextWeight);
  $("ambientFloor").value = String(nextFloor);
  setActivePreset(nextPreset);
  updateUI();
  chrome.storage.sync.set({ mode, model: nextModel, musicWeight: nextWeight, ambientFloor: nextFloor, preset: nextPreset });
});

$("model").addEventListener("change", () => {
  updateUI();
  chrome.storage.sync.set({ model: $("model").value });
});

$("windowFrames").addEventListener("change", () => {
  chrome.storage.sync.set({ windowFrames: Number($("windowFrames").value) });
});

$("musicWeight").addEventListener("input", () => {
  $("musicWeightValue").textContent = `${Number($("musicWeight").value).toFixed(1)}×`;
});
$("musicWeight").addEventListener("change", () => {
  chrome.storage.sync.set({ musicWeight: Number($("musicWeight").value) });
});

$("ambientFloor").addEventListener("input", () => {
  $("ambientFloorValue").textContent = `${$("ambientFloor").value}%`;
});
$("ambientFloor").addEventListener("change", () => {
  chrome.storage.sync.set({ ambientFloor: Number($("ambientFloor").value) });
});

$("keepHighs").addEventListener("change", () => {
  chrome.storage.sync.set({ keepHighs: $("keepHighs").checked });
});

$("webgpu").addEventListener("change", () => {
  chrome.storage.sync.set({ webgpu: $("webgpu").checked });
});
