// User settings, mirrored from chrome.storage.sync (the popup and the first-run
// page write them): one mirror per extension context.
export const SETTINGS_VERSION = 2;

// Intuitive Easy-mode presets mapped to benchmark-verified pipeline settings.
export const PRESETS = Object.freeze({
  easy: Object.freeze({
    preset: "easy",
    mode: "music-only",
    model: "bandsplit-hq",
    ambientFloor: 2,
    musicWeight: 1.0,
    windowFrames: 256,
    keepHighs: true,
    webgpu: false,
  }),
  medium: Object.freeze({
    preset: "medium",
    mode: "music-only",
    model: "bandsplit-hq",
    ambientFloor: 0,
    musicWeight: 1.5,
    windowFrames: 256,
    keepHighs: true,
    webgpu: false,
  }),
  strict: Object.freeze({
    preset: "strict",
    mode: "voices-only",
    model: "spleeter-int8",
    ambientFloor: 0,
    musicWeight: 2.0,
    windowFrames: 256,
    keepHighs: false,
    webgpu: false,
  }),
});

export const DEFAULTS = Object.freeze({
  autoStart: true,
  consented: false,
  settingsVersion: SETTINGS_VERSION,
  uiMode: "easy", // "easy" | "advanced"
  preset: "medium", // "easy" | "medium" | "strict"
  mode: "music-only",
  model: "bandsplit-hq",
  webgpu: false,
  windowFrames: 256,
  musicWeight: 1.5,
  ambientFloor: 0,
  keepHighs: true,
});

export const RECOMMENDED_PIPELINE = Object.freeze({
  ...PRESETS.medium,
  settingsVersion: SETTINGS_VERSION,
});

export const settings = { ...DEFAULTS };
const listeners = new Set();
let loading = null;

export function loadSettings() {
  loading ??= (async () => {
    let duringRead = {};
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync") return;
        let changed = false;
        for (const key of Object.keys(DEFAULTS)) {
          if (!(key in changes)) continue;
          const value = changes[key].newValue ?? DEFAULTS[key];
          settings[key] = value;
          if (duringRead) duringRead[key] = value;
          changed = true;
        }
        if (changed && !duringRead) for (const listener of listeners) listener(settings);
      });
      const stored = await chrome.storage.sync.get({ ...DEFAULTS, settingsVersion: 0 });
      if ((stored.settingsVersion ?? 0) < SETTINGS_VERSION) {
        Object.assign(stored, RECOMMENDED_PIPELINE);
        chrome.storage.sync.set(RECOMMENDED_PIPELINE).catch(() => {});
      }
      for (const key of Object.keys(DEFAULTS)) settings[key] = stored[key] ?? DEFAULTS[key];
      Object.assign(settings, duringRead);
    } catch {
      // An updated/removed extension may lose storage access.
    } finally {
      duringRead = null;
    }
    return settings;
  })();
  return loading;
}

export function onSettingsChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
