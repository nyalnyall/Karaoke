'use strict';

/**
 * Web Worker: YIN-based pitch extraction for pre-recorded vocal/center audio.
 * Input: { samples: Float32Array, sampleRate: number, dt: number }
 * Output: { type: 'progress', percent } | { type: 'done', pitchTrack: { dt, frames } }
 */
self.onmessage = function (e) {
  const { samples, sampleRate, dt = 0.04 } = e.data || {};
  if (!samples || !sampleRate) {
    self.postMessage({ type: 'error', message: 'Invalid audio buffer' });
    return;
  }

  const hop = Math.max(1, Math.round(sampleRate * dt));
  const winSize = 1024;
  const halfWin = 512;
  const minTau = Math.max(2, Math.floor(sampleRate / 950));
  const maxTau = Math.min(halfWin - 1, Math.ceil(sampleRate / 95));
  const yinThreshold = 0.22;

  const totalFrames = Math.max(0, Math.floor((samples.length - winSize) / hop) + 1);
  const frames = new Array(totalFrames);
  const diff = new Float32Array(maxTau + 1);
  const cmndf = new Float32Array(maxTau + 1);

  let lastReportedPct = -1;

  for (let f = 0; f < totalFrames; f++) {
    const start = f * hop;

    // RMS silence gate
    let sumSq = 0;
    for (let i = 0; i < winSize; i++) {
      const v = samples[start + i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / winSize);

    if (rms < 0.012) {
      frames[f] = null;
    } else {
      diff[0] = 0;
      cmndf[0] = 1;
      let runningSum = 0;

      for (let tau = 1; tau <= maxTau; tau++) {
        let sum = 0;
        for (let j = 0; j < halfWin; j++) {
          const delta = samples[start + j] - samples[start + j + tau];
          sum += delta * delta;
        }
        diff[tau] = sum;
        runningSum += sum;
        cmndf[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
      }

      // First dip below YIN threshold
      let bestTau = -1;
      for (let tau = minTau; tau <= maxTau; tau++) {
        if (cmndf[tau] < yinThreshold) {
          while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) {
            tau++;
          }
          bestTau = tau;
          break;
        }
      }

      if (bestTau <= 0) {
        frames[f] = null;
      } else {
        // Parabolic interpolation for sub-sample accuracy
        let refinedTau = bestTau;
        if (bestTau > minTau && bestTau < maxTau) {
          const s0 = cmndf[bestTau - 1];
          const s1 = cmndf[bestTau];
          const s2 = cmndf[bestTau + 1];
          const denom = 2 * (2 * s1 - s2 - s0);
          if (denom !== 0) {
            refinedTau = bestTau + (s2 - s0) / denom;
          }
        }

        const freq = sampleRate / refinedTau;
        if (freq >= 90 && freq <= 980) {
          const midi = 69 + 12 * Math.log2(freq / 440);
          frames[f] = Math.round(midi * 100) / 100;
        } else {
          frames[f] = null;
        }
      }
    }

    const pct = totalFrames > 0 ? Math.floor(((f + 1) / totalFrames) * 100) : 100;
    if (pct >= lastReportedPct + 5 || f === totalFrames - 1) {
      lastReportedPct = pct;
      self.postMessage({ type: 'progress', percent: pct });
    }
  }

  // Post-process: remove isolated single-frame blips & smooth single-frame octave jumps
  const cleaned = frames.slice();
  for (let i = 1; i < frames.length - 1; i++) {
    const prev = frames[i - 1];
    const curr = frames[i];
    const next = frames[i + 1];

    if (curr !== null && prev === null && next === null) {
      cleaned[i] = null;
    } else if (
      curr !== null &&
      prev !== null &&
      next !== null &&
      Math.abs(prev - next) <= 2.5 &&
      Math.abs(curr - (prev + next) / 2) > 4.5
    ) {
      cleaned[i] = Math.round(((prev + next) / 2) * 100) / 100;
    }
  }

  self.postMessage({
    type: 'done',
    pitchTrack: { dt, frames: cleaned },
  });
};
