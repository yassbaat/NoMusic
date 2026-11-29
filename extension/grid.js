// Window grid and STFT parameters for all supported separation models.
// Shared by the content script (session.js) and the workers (tab-worker.js,
// model.js). Each model operates on a fixed grid from media time 0 with
// crossfaded overlap between consecutive chunks so seeks stay deterministic
// and chunk seams never click.

export const RATE = 44100;
export const INPUT_RMS = 10 ** (-24 / 20);
export const MAX_INPUT_GAIN = 10 ** (30 / 20);

// Default Spleeter constants (kept for backwards compatibility with unit tests).
export const N_FFT = 4096;
export const HOP = 1024;
export const FRAMES = 512;
export const BINS = 1024;
export const WINDOW_SAMPLES = FRAMES * HOP;
export const OVERLAP_SAMPLES = 2 * HOP; // 2048 samples (~46.4 ms)
export const STRIDE_SAMPLES = WINDOW_SAMPLES - OVERLAP_SAMPLES;
export const CHUNK_SECONDS = STRIDE_SAMPLES / RATE;
export const WINDOW_SECONDS = WINDOW_SAMPLES / RATE;

const VALID_SPLEETER_FRAMES = new Set([128, 256, 512]);

export function gridFor(modelId = "spleeter-int8", { windowFrames = 128 } = {}) {
  if (modelId === "tiger-dnr") {
    const nFft = 2048;
    const hop = 512;
    const windowSamples = 529200;
    const frames = Math.floor(windowSamples / hop) + 1; // 1034
    const bins = nFft / 2 + 1; // 1025
    const overlapSamples = 4 * hop; // 2048 samples (~46.4 ms)
    const strideSamples = windowSamples - overlapSamples;
    return {
      modelId,
      rate: RATE,
      nFft,
      hop,
      frames,
      bins,
      windowSamples,
      overlapSamples,
      strideSamples,
      chunkSeconds: strideSamples / RATE,
      windowSeconds: windowSamples / RATE,
    };
  }
  if (modelId === "bandsplit-hq") {
    const nFft = 4096;
    const hop = 1024;
    const windowSamples = 512 * hop; // 524,288 samples (~11.89 s)
    const frames = windowSamples / hop + 1; // 513
    const bins = nFft / 2 + 1; // 2049
    const overlapSamples = 2 * hop; // 2048 samples (~46.4 ms)
    const strideSamples = windowSamples - overlapSamples;
    return {
      modelId,
      rate: RATE,
      nFft,
      hop,
      frames,
      bins,
      windowSamples,
      overlapSamples,
      strideSamples,
      chunkSeconds: strideSamples / RATE,
      windowSeconds: windowSamples / RATE,
    };
  }
  // Spleeter 2-stem INT8: supports 128 (~3.0 s, ultra-fast), 256 (~5.9 s), or 512 (~11.9 s) frames.
  const nFft = 4096;
  const hop = 1024;
  const frames = VALID_SPLEETER_FRAMES.has(Number(windowFrames)) ? Number(windowFrames) : 128;
  const bins = 1024;
  const windowSamples = frames * hop;
  const overlapSamples = 2 * hop; // 2048 samples (~46.4 ms)
  const strideSamples = windowSamples - overlapSamples;
  return {
    modelId: "spleeter-int8",
    rate: RATE,
    nFft,
    hop,
    frames,
    bins,
    windowSamples,
    overlapSamples,
    strideSamples,
    chunkSeconds: strideSamples / RATE,
    windowSeconds: windowSamples / RATE,
  };
}

export const chunkIndex = (time, grid = null) =>
  Math.max(0, Math.floor(time / (grid ? grid.chunkSeconds : CHUNK_SECONDS)));
export const chunkStart = (k, grid = null) =>
  (k * (grid ? grid.strideSamples : STRIDE_SAMPLES)) / RATE;

export function applyFades(channels, k, overlapSamples = OVERLAP_SAMPLES) {
  for (const samples of channels) {
    const length = samples.length;
    for (let i = 0; i < overlapSamples; i++) {
      const rise = (i + 0.5) / overlapSamples;
      if (k > 0) samples[i] *= rise;
      samples[length - overlapSamples + i] *= 1 - rise;
    }
  }
}
