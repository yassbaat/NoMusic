// Signal processing for all supported separation models:
// 1. Spleeter 2-stem INT8 (n_fft 4096, hop 1024, Hann, 128/256/512 frames)
//    Supports ambientFloor (preserves engine/car/crowd ambience) & keepHighs (>11 kHz clarity).
// 2. Band-Split Recurrent HQ (n_fft 4096, hop 1024, sqrt-Hann, 2049 bins, 513 frames)
// 3. TIGER-DnR 3-stem (n_fft 2048, hop 512, Hann, 1025 bins, 1034 frames: dialogue, music, effects)

import { BINS, FRAMES, HOP, INPUT_RMS, MAX_INPUT_GAIN, N_FFT, RATE } from "./grid.js";

class FFT {
  constructor(n) {
    this.n = n;
    this.cos = new Float64Array(n / 2).map((_, k) => Math.cos((2 * Math.PI * k) / n));
    this.sin = new Float64Array(n / 2).map((_, k) => Math.sin((2 * Math.PI * k) / n));
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  run(re, im, inverse) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sign = inverse ? -1 : 1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = start + j;
          const b = a + half;
          const c = cos[k];
          const s = sign * sin[k];
          const tr = re[b] * c + im[b] * s;
          const ti = im[b] * c - re[b] * s;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

const fft4096 = new FFT(4096);
const fft2048 = new FFT(2048);

const hann4096 = new Float64Array(4096).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 4096));
const sqrtHann4096 = new Float64Array(4096).map((_, i) => Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 4096)));
const hann2048 = new Float64Array(2048).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 2048));

const reflect = (i, n) => (i < 0 ? -i : i >= n ? 2 * (n - 1) - i : i);

export function inputGain(left, right) {
  let sum = 0;
  for (let i = 0; i < left.length; i++) sum += left[i] * left[i] + right[i] * right[i];
  const rms = Math.sqrt(sum / (2 * left.length)) + 1e-9;
  return Math.min(MAX_INPUT_GAIN, Math.max(1 / MAX_INPUT_GAIN, INPUT_RMS / rms));
}

// ---- 1. Spleeter 2-stem (dynamic frames: 128, 256, or 512) ------------------
const FULL_BINS = N_FFT / 2 + 1; // 2049

export function analyze(left, right, framesCount = FRAMES, { keepHighs = false } = {}) {
  const windowSamples = framesCount * HOP;
  const gain = inputGain(left, right);
  const frames = framesCount + 1;
  const specBins = keepHighs ? FULL_BINS : BINS;
  const spec = new Float32Array(2 * 2 * frames * specBins);
  const magnitude = new Float32Array(2 * framesCount * BINS);
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  const half = N_FFT / 2;
  const plane = frames * specBins;
  for (let f = 0; f < frames; f++) {
    const origin = f * HOP - half;
    for (let i = 0; i < N_FFT; i++) {
      const at = reflect(origin + i, windowSamples);
      re[i] = left[at] * hann4096[i];
      im[i] = right[at] * hann4096[i];
    }
    fft4096.run(re, im, false);
    for (let k = 0; k < specBins; k++) {
      const m = (N_FFT - k) % N_FFT;
      const lr = 0.5 * (re[k] + re[m]);
      const li = 0.5 * (im[k] - im[m]);
      const rr = 0.5 * (im[k] + im[m]);
      const ri = -0.5 * (re[k] - re[m]);
      const at = f * specBins + k;
      spec[at] = lr;
      spec[plane + at] = li;
      spec[2 * plane + at] = rr;
      spec[3 * plane + at] = ri;
      if (f < framesCount && k < BINS) {
        const magAt = f * BINS + k;
        magnitude[magAt] = Math.hypot(lr, li) * gain;
        magnitude[framesCount * BINS + magAt] = Math.hypot(rr, ri) * gain;
      }
    }
  }
  return { spec, magnitude, specBins };
}

export function synthesize(spec, mask, framesCount = FRAMES, { ambientFloor = 0, keepHighs = false } = {}) {
  const windowSamples = framesCount * HOP;
  const frames = framesCount + 1;
  const specBins = keepHighs ? FULL_BINS : BINS;
  const plane = frames * specBins;
  const half = N_FFT / 2;
  const floor = Math.max(0, Math.min(0.6, ambientFloor));
  const outLeft = new Float64Array(windowSamples);
  const outRight = new Float64Array(windowSamples);
  const weight = new Float64Array(windowSamples);
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  for (let f = 0; f < frames; f++) {
    re.fill(0);
    im.fill(0);
    const maskFrame = Math.min(f, framesCount - 1);
    let hiGainL = 0;
    let hiGainR = 0;
    for (let k = 0; k < BINS; k++) {
      const at = f * specBins + k;
      let ml = mask[maskFrame * BINS + k];
      let mr = mask[framesCount * BINS + maskFrame * BINS + k];
      if (floor > 0) {
        ml = floor + (1 - floor) * ml;
        mr = floor + (1 - floor) * mr;
      }
      if (keepHighs && k >= BINS - 128) {
        hiGainL += ml;
        hiGainR += mr;
      }
      const lr = spec[at] * ml;
      const li = spec[plane + at] * ml;
      const rr = spec[2 * plane + at] * mr;
      const ri = spec[3 * plane + at] * mr;
      re[k] = lr - ri;
      im[k] = li + rr;
      if (k > 0) {
        re[N_FFT - k] = lr + ri;
        im[N_FFT - k] = rr - li;
      }
    }
    if (keepHighs) {
      // Carry crisp highs (>11 kHz) scaled by the upper-mid mask envelope + ambient floor.
      const gl = Math.max(floor, hiGainL / 128);
      const gr = Math.max(floor, hiGainR / 128);
      for (let k = BINS; k < FULL_BINS; k++) {
        const at = f * specBins + k;
        const lr = spec[at] * gl;
        const rr = spec[2 * plane + at] * gr;
        const edge = k === half;
        const li = edge ? 0 : spec[plane + at] * gl;
        const ri = edge ? 0 : spec[3 * plane + at] * gr;
        re[k] = lr - ri;
        im[k] = li + rr;
        if (!edge) {
          re[N_FFT - k] = lr + ri;
          im[N_FFT - k] = rr - li;
        }
      }
    }
    fft4096.run(re, im, true);
    const origin = f * HOP - half;
    for (let i = 0; i < N_FFT; i++) {
      const at = origin + i;
      if (at < 0 || at >= windowSamples) continue;
      const w = hann4096[i];
      outLeft[at] += (re[i] / N_FFT) * w;
      outRight[at] += (im[i] / N_FFT) * w;
      weight[at] += w * w;
    }
  }
  const left = new Float32Array(windowSamples);
  const right = new Float32Array(windowSamples);
  for (let i = 0; i < windowSamples; i++) {
    const w = weight[i] > 1e-11 ? weight[i] : 1;
    left[i] = outLeft[i] / w;
    right[i] = outRight[i] / w;
  }
  return { left, right };
}

// ---- 2. TIGER-DnR 3-stem (dialogue, music, effects) -------------------------

const TIGER_N_FFT = 2048;
const TIGER_HALF = 1024;
const TIGER_HOP = 512;
const TIGER_BINS = 1025;
const TIGER_SAMPLES = 529200;
const TIGER_FRAMES = 1034;

export function analyzeTiger(left, right) {
  const mono = new Float32Array(TIGER_SAMPLES);
  for (let i = 0; i < TIGER_SAMPLES; i++) mono[i] = 0.5 * (left[i] + right[i]);
  const plane = TIGER_BINS * TIGER_FRAMES;
  const mixSpec = new Float32Array(2 * plane);
  const re = new Float64Array(TIGER_N_FFT);
  const im = new Float64Array(TIGER_N_FFT);
  for (let f = 0; f < TIGER_FRAMES; f++) {
    const origin = f * TIGER_HOP - TIGER_HALF;
    for (let i = 0; i < TIGER_N_FFT; i++) {
      const at = reflect(origin + i, TIGER_SAMPLES);
      re[i] = mono[at] * hann2048[i];
      im[i] = 0;
    }
    fft2048.run(re, im, false);
    for (let k = 0; k < TIGER_BINS; k++) {
      const at = k * TIGER_FRAMES + f;
      mixSpec[at] = re[k];
      mixSpec[plane + at] = im[k];
    }
  }
  return { mixSpec };
}

export function synthesizeTiger(stemsSpec, mode = "music-only", { effectsGain = 1.0 } = {}) {
  const plane = TIGER_BINS * TIGER_FRAMES;
  const sfxGain = mode === "voices-only" ? 0 : effectsGain;
  const out = new Float64Array(TIGER_SAMPLES);
  const weight = new Float64Array(TIGER_SAMPLES);
  const re = new Float64Array(TIGER_N_FFT);
  const im = new Float64Array(TIGER_N_FFT);

  for (let f = 0; f < TIGER_FRAMES; f++) {
    for (let k = 0; k < TIGER_BINS; k++) {
      const at = k * TIGER_FRAMES + f;
      let r = stemsSpec[at];
      let g = stemsSpec[plane + at];
      if (sfxGain > 0) {
        r += sfxGain * stemsSpec[4 * plane + at];
        g += sfxGain * stemsSpec[5 * plane + at];
      }
      const edge = k === 0 || k === TIGER_HALF;
      re[k] = r;
      im[k] = edge ? 0 : g;
      if (!edge) {
        re[TIGER_N_FFT - k] = r;
        im[TIGER_N_FFT - k] = -g;
      }
    }
    fft2048.run(re, im, true);
    const origin = f * TIGER_HOP - TIGER_HALF;
    for (let i = 0; i < TIGER_N_FFT; i++) {
      const at = origin + i;
      if (at < 0 || at >= TIGER_SAMPLES) continue;
      const w = hann2048[i];
      out[at] += (re[i] / TIGER_N_FFT) * w;
      weight[at] += w * w;
    }
  }
  const left = new Float32Array(TIGER_SAMPLES);
  const right = new Float32Array(TIGER_SAMPLES);
  for (let i = 0; i < TIGER_SAMPLES; i++) {
    const sample = out[i] / (weight[i] > 1e-11 ? weight[i] : 1);
    left[i] = sample;
    right[i] = sample;
  }
  return { left, right };
}

// ---- 3. Band-Split Recurrent HQ (full-band stereo complex spectrum) ---------

const BS_FRAMES = 513;
const BS_BINS = 2049;
const BS_SAMPLES = 512 * 1024;
const BS_PLANE = BS_FRAMES * BS_BINS;

let bsInverseWeight = null;
function getBsInverseWeight() {
  if (bsInverseWeight) return bsInverseWeight;
  bsInverseWeight = new Float64Array(BS_SAMPLES);
  for (let f = 0; f < BS_FRAMES; f++) {
    for (let i = 0; i < 4096; i++) {
      const at = f * 1024 - 2048 + i;
      if (at >= 0 && at < BS_SAMPLES) bsInverseWeight[at] += sqrtHann4096[i] * sqrtHann4096[i];
    }
  }
  for (let i = 0; i < BS_SAMPLES; i++) bsInverseWeight[i] = bsInverseWeight[i] > 1e-11 ? 1 / bsInverseWeight[i] : 1;
  return bsInverseWeight;
}

export function analyzeBandSplit(left, right) {
  const x = new Float32Array(4 * BS_PLANE);
  const re = new Float64Array(4096);
  const im = new Float64Array(4096);
  for (let f = 0; f < BS_FRAMES; f++) {
    const origin = f * 1024 - 2048;
    for (let i = 0; i < 4096; i++) {
      const at = reflect(origin + i, BS_SAMPLES);
      re[i] = left[at] * sqrtHann4096[i];
      im[i] = right[at] * sqrtHann4096[i];
    }
    fft4096.run(re, im, false);
    for (let k = 0; k < BS_BINS; k++) {
      const m = (4096 - k) % 4096;
      const at = f * BS_BINS + k;
      x[at] = 0.5 * (re[k] + re[m]);
      x[BS_PLANE + at] = 0.5 * (im[k] - im[m]);
      x[2 * BS_PLANE + at] = 0.5 * (im[k] + im[m]);
      x[3 * BS_PLANE + at] = -0.5 * (re[k] - re[m]);
    }
  }
  return { spectrum: x };
}

export function synthesizeBandSplit(y, { origLeft = null, origRight = null, ambientFloor = 0 } = {}) {
  const invW = getBsInverseWeight();
  const outLeft = new Float64Array(BS_SAMPLES);
  const outRight = new Float64Array(BS_SAMPLES);
  const re = new Float64Array(4096);
  const im = new Float64Array(4096);
  for (let f = 0; f < BS_FRAMES; f++) {
    for (let k = 0; k < BS_BINS; k++) {
      const at = f * BS_BINS + k;
      const lr = y[at];
      const rr = y[2 * BS_PLANE + at];
      const edge = k === 0 || k === 2048;
      const li = edge ? 0 : y[BS_PLANE + at];
      const ri = edge ? 0 : y[3 * BS_PLANE + at];
      re[k] = lr - ri;
      im[k] = li + rr;
      if (!edge) {
        re[4096 - k] = lr + ri;
        im[4096 - k] = rr - li;
      }
    }
    fft4096.run(re, im, true);
    const origin = f * 1024 - 2048;
    for (let i = 0; i < 4096; i++) {
      const at = origin + i;
      if (at < 0 || at >= BS_SAMPLES) continue;
      outLeft[at] += (re[i] / 4096) * sqrtHann4096[i];
      outRight[at] += (im[i] / 4096) * sqrtHann4096[i];
    }
  }
  const left = new Float32Array(BS_SAMPLES);
  const right = new Float32Array(BS_SAMPLES);
  const floor = Math.max(0, Math.min(0.6, ambientFloor));
  const dry = origLeft && origRight && floor > 0;
  for (let i = 0; i < BS_SAMPLES; i++) {
    const l = outLeft[i] * invW[i];
    const r = outRight[i] * invW[i];
    left[i] = dry ? (1 - floor) * l + floor * origLeft[i] : l;
    right[i] = dry ? (1 - floor) * r + floor * origRight[i] : r;
  }
  return { left, right };
}

// ---- Windowed-sinc resampler ------------------------------------------------

const TAPS = 16;
const PHASES = 512;
const kernels = new Map();

function kernelFor(fromRate) {
  if (kernels.has(fromRate)) return kernels.get(fromRate);
  const cutoff = Math.min(1, RATE / fromRate) * 0.97;
  const table = new Float32Array((PHASES + 1) * 2 * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let j = 0; j < 2 * TAPS; j++) {
      const x = j - TAPS + 1 - frac;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
      const window = Math.abs(x) >= TAPS ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / TAPS);
      table[p * 2 * TAPS + j] = cutoff * sinc * window;
      sum += cutoff * sinc * window;
    }
    for (let j = 0; j < 2 * TAPS; j++) table[p * 2 * TAPS + j] /= sum;
  }
  kernels.set(fromRate, table);
  return table;
}

export function resample(channels, fromRate, fromStart, toStart, count) {
  const table = kernelFor(fromRate);
  const out = channels.map(() => new Float32Array(count));
  const length = channels[0].length;
  for (let n = 0; n < count; n++) {
    const position = (toStart + n / RATE - fromStart) * fromRate;
    const base = Math.floor(position);
    const phase = Math.round((position - base) * PHASES);
    const kernel = phase * 2 * TAPS;
    const first = base - TAPS + 1;
    for (let c = 0; c < channels.length; c++) {
      const input = channels[c];
      let sum = 0;
      for (let j = 0; j < 2 * TAPS; j++) {
        const at = first + j;
        if (at >= 0 && at < length) sum += input[at] * table[kernel + j];
      }
      out[c][n] = sum;
    }
  }
  return out;
}
