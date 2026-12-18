'use strict';

/**
 * Web Worker: お手本音程（ボーカル）抽出
 *
 * Input (どちらか):
 *   { left: Float32Array, right: Float32Array, sampleRate, dt }  … ステレオ（推奨・センター抽出あり）
 *   { samples: Float32Array, sampleRate, dt }                     … モノラル（センター抽出なし）
 * Output:
 *   { type: 'progress', percent } | { type: 'done', pitchTrack: { dt, frames } } | { type: 'error', message }
 *
 * 処理:
 *   1. STFT によるセンター抽出: 左右で振幅・位相が一致する成分（センター定位＝主にボーカル）を残し、
 *      左右に振られた楽器や無相関な残響を抑える。同時にボーカル帯域（約260Hz〜2.5kHz、低音は基音が無くても倍音から周期を検出）へ周波数重み付け。
 *      さらにサイド成分（L-R ≒ 伴奏）の大きさ分をセンターから差し引く（スペクトル減算）。
 *   2. 歌唱区間判定: センター固有成分の比率を「約2秒の区間平均」と「瞬間値」で曲全体の歌唱レベルと比較し、
 *      イントロ・間奏など伴奏だけの区間を除外（ずっと歌っている曲では何も除外されない相対判定）。
 *   3. YIN ピッチ検出（伴奏が残る混合音向けに有声判定を緩和したフォールバック付き）
 *   4. 後処理: メディアンフィルタ / 単発・短断片の除去 / オクターブ跳び補正
 */

// 調整用パラメータ（テスト時は message.tuning で上書き可能）
const TUNING = {
  simPower: 8, // 左右一致度マスクの鋭さ（大きいほど厳密にセンターのみ）
  sideBeta: 1.0, // サイド成分(L-R=伴奏の見本)をセンターから差し引く強さ
  voicingGate: true, // 「センター固有成分の比率」による歌唱区間判定
  voicingSmooth: 3, // 瞬間値の平滑化（±STFTフレーム、3≒±0.1秒）
  sectionRadius: 31, // 区間判定の窓（±STFTフレーム、31≒±1秒）
  sectionRel: 0.72, // 区間平均がこの比率(対 曲全体の歌唱レベル)未満なら伴奏区間
  frameRel: 0.45, // 瞬間値がこの比率未満なら非歌唱
  minSectionFrames: 47, // 伴奏区間とみなす最短の連続長（47≒1.5秒。フレーズ間の短い休符は除外しない）
  debug: false,
};

const FFT_SIZE = 2048;
const FFT_HOP = 512;
const MIN_FREQ = 80;
const MAX_FREQ = 1000;

function report(percent) {
  self.postMessage({ type: 'progress', percent: Math.max(0, Math.min(100, Math.round(percent))) });
}

/* ----------------------------- FFT (radix-2) ----------------------------- */
function makeFft(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  // inverse=false: forward, true: inverse (unscaled)
  return function fft(re, im, inverse) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step];
          const wi = sign * sin[k * step];
          const a = start + k;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
  };
}

/** ボーカル帯域の周波数重み（滑らかなバンドパス） */
function bandWeight(freq) {
  if (freq < 260) return 0; // ベース・キック帯を強く除去（ボーカルは倍音から周期を検出）
  if (freq < 450) return (freq - 260) / 190;
  if (freq <= 1500) return 1;
  if (freq <= 3000) return 1 - ((freq - 1500) / 1500) * 0.8;
  return 0.2 * Math.max(0, 1 - (freq - 3000) / 2000);
}

/** STFT センター抽出 + 帯域重み付け。progress は 0〜40% を使用 */
function extractCenter(left, right, sampleRate) {
  const n = FFT_SIZE;
  const len = Math.min(left.length, right.length);
  const out = new Float32Array(len);
  const norm = new Float32Array(len);
  const win = new Float64Array(n);
  for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);

  const weights = new Float64Array(n / 2 + 1);
  for (let k = 0; k <= n / 2; k++) weights[k] = bandWeight((k * sampleRate) / n);

  const fft = makeFft(n);
  const lr = new Float64Array(n);
  const li = new Float64Array(n);
  const rr = new Float64Array(n);
  const ri = new Float64Array(n);
  const totalFrames = Math.max(1, Math.ceil(len / FFT_HOP));
  const ratio = new Float32Array(totalFrames + 1);
  const energy = new Float32Array(totalFrames + 1);
  let lastPct = -1;

  for (let f = 0, start = -n / 2; start < len; f++, start += FFT_HOP) {
    let frameVocal = 0;
    let frameTotal = 0;
    for (let i = 0; i < n; i++) {
      const idx = start + i;
      const inRange = idx >= 0 && idx < len;
      lr[i] = inRange ? left[idx] * win[i] : 0;
      rr[i] = inRange ? right[idx] * win[i] : 0;
      li[i] = 0;
      ri[i] = 0;
    }
    fft(lr, li, false);
    fft(rr, ri, false);

    for (let k = 0; k <= n / 2; k++) {
      const w = weights[k];
      let mr = 0;
      let mi = 0;
      if (w > 0) {
        const pl = lr[k] * lr[k] + li[k] * li[k];
        const pr = rr[k] * rr[k] + ri[k] * ri[k];
        const denom = pl + pr;
        if (denom > 1e-12) {
          // 左右の一致度: 同振幅・同位相=1、片寄り/逆相/無相関ほど 0 に近い
          const cross = lr[k] * rr[k] + li[k] * ri[k];
          const sim = Math.max(0, (2 * cross) / denom);
          const midR = 0.5 * (lr[k] + rr[k]);
          const midI = 0.5 * (li[k] + ri[k]);
          const sideR = 0.5 * (lr[k] - rr[k]);
          const sideI = 0.5 * (li[k] - ri[k]);
          const midMag2 = midR * midR + midI * midI;
          const sideMag2 = sideR * sideR + sideI * sideI;
          // サイド(=伴奏)の大きさ分をセンターから差し引くスペクトル減算ゲイン
          const sub = midMag2 > 1e-12 ? Math.max(0, 1 - TUNING.sideBeta * Math.sqrt(sideMag2 / midMag2)) : 0;
          const mask = Math.pow(sim, TUNING.simPower) * sub * w;
          mr = midR * mask;
          mi = midI * mask;
          if (w >= 0.5) {
            frameVocal += (mr * mr + mi * mi);
            frameTotal += midMag2 + sideMag2;
          }
        }
      }
      lr[k] = mr;
      li[k] = mi;
      if (k > 0 && k < n / 2) {
        lr[n - k] = mr;
        li[n - k] = -mi;
      }
    }
    fft(lr, li, true);
    if (f < ratio.length) {
      ratio[f] = frameTotal > 1e-9 ? frameVocal / frameTotal : 0;
      energy[f] = frameTotal;
    }

    for (let i = 0; i < n; i++) {
      const idx = start + i;
      if (idx < 0 || idx >= len) continue;
      out[idx] += (lr[i] / n) * win[i];
      norm[idx] += win[i] * win[i];
    }

    const pct = Math.floor(((f + 1) / totalFrames) * 40);
    if (pct !== lastPct) {
      lastPct = pct;
      report(pct);
    }
  }

  for (let i = 0; i < len; i++) {
    if (norm[i] > 1e-6) out[i] /= norm[i];
  }
  return { vocal: out, ratio, energy };
}

/**
 * STFTフレームごとの「センター固有成分の比率」から歌唱区間マスクを作る。
 * 伴奏のみの区間はこの比率が低くなるため、曲全体の分布から自動で閾値を決めて除外する。
 */
function buildVoicingMask(ratio, energy) {
  const n = ratio.length;
  const movingMean = (radius) => {
    const out = new Float32Array(n);
    let sum = 0;
    let lo = 0;
    let hi = -1;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - radius);
      const b = Math.min(n - 1, i + radius);
      while (hi < b) sum += ratio[++hi];
      while (lo < a) sum -= ratio[lo++];
      out[i] = sum / (hi - lo + 1);
    }
    return out;
  };
  const shortMean = movingMean(TUNING.voicingSmooth);
  const longMean = movingMean(TUNING.sectionRadius);

  // 曲全体の「歌っている時」のレベル = 音のある区間の長窓平均の上位(75%点)
  const sortedE = Array.from(energy).sort((x, y) => x - y);
  const eGate = sortedE.length ? sortedE[Math.floor(sortedE.length * 0.9)] * 0.02 : 0;
  const active = [];
  for (let i = 0; i < n; i++) if (energy[i] > eGate) active.push(longMean[i]);
  if (active.length < 20) return null;
  active.sort((x, y) => x - y);
  const ref = active[Math.floor(active.length * 0.75)];
  if (!(ref > 1e-6)) return null;

  // イントロ・間奏など数秒単位の伴奏区間（一定時間以上続く低い区間のみ）
  const sectionLow = new Uint8Array(n);
  for (let i = 0; i < n; ) {
    if (longMean[i] / ref >= TUNING.sectionRel) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && longMean[j + 1] / ref < TUNING.sectionRel) j++;
    if (j - i + 1 >= TUNING.minSectionFrames) sectionLow.fill(1, i, j + 1);
    i = j + 1;
  }
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const frameLow = shortMean[i] / ref < TUNING.frameRel; // その瞬間に明らかにセンター成分が無い
    mask[i] = sectionLow[i] || frameLow ? 0 : 1;
  }
  return mask;
}

/** モノラル入力時の帯域重み付けのみ（センター抽出なし） */
function bandOnly(samples, sampleRate) {
  // モノラルでは左右差が無く判定に使えないため歌唱区間判定は行わない
  const res = extractCenter(samples, samples, sampleRate);
  res.ratio = null;
  return res;
}

function normalizeRms(samples, target) {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  if (rms > 1e-7) {
    const gain = Math.min(200, target / rms);
    for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  }
}

/* ------------------------------ YIN pitch ------------------------------- */
function detectPitches(samples, sampleRate, dt, voicingMask) {
  const hop = Math.max(1, Math.round(sampleRate * dt));
  const winSize = 1024;
  const halfWin = 512;
  const minTau = Math.max(2, Math.floor(sampleRate / MAX_FREQ));
  const maxTau = Math.min(halfWin - 1, Math.ceil(sampleRate / MIN_FREQ));
  const strictThreshold = 0.15; // 単音らしい明確な周期
  const looseThreshold = 0.4; // 伴奏が残る混合音向けフォールバック

  const totalFrames = Math.max(0, Math.floor((samples.length - winSize) / hop) + 1);
  const frames = new Array(totalFrames).fill(null);
  const conf = new Float32Array(totalFrames);
  const rmsArr = new Float32Array(totalFrames);
  const diff = new Float32Array(maxTau + 2);
  const cmndf = new Float32Array(maxTau + 2);

  for (let f = 0; f < totalFrames; f++) {
    let sumSq = 0;
    const start = f * hop;
    for (let i = 0; i < winSize; i++) {
      const v = samples[start + i];
      sumSq += v * v;
    }
    rmsArr[f] = Math.sqrt(sumSq / winSize);
  }
  // 無音ゲートは曲全体の音量分布から相対的に決める
  const sortedRms = Array.from(rmsArr).sort((a, b) => a - b);
  const loud = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.9)] : 0;
  const gate = Math.max(1e-4, loud * 0.12);

  let lastPct = -1;
  for (let f = 0; f < totalFrames; f++) {
    const pct = 40 + Math.floor(((f + 1) / Math.max(1, totalFrames)) * 55);
    if (pct !== lastPct) {
      lastPct = pct;
      report(pct);
    }
    if (rmsArr[f] < gate) continue;
    if (voicingMask) {
      const center = f * hop + winSize / 2;
      const idx = Math.min(voicingMask.length - 1, Math.round(center / FFT_HOP));
      if (!voicingMask[idx]) continue;
    }

    const start = f * hop;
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
      cmndf[tau] = runningSum > 0 ? (sum * tau) / runningSum : 1;
    }

    let bestTau = -1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmndf[tau] < strictThreshold) {
        while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
        bestTau = tau;
        break;
      }
    }
    if (bestTau < 0) {
      // フォールバック: 全体最小（ただし倍周期誤りを避けるため、最小値に近い最初の谷を優先）
      let minVal = Infinity;
      for (let tau = minTau; tau <= maxTau; tau++) {
        if (cmndf[tau] < minVal) minVal = cmndf[tau];
      }
      if (minVal < looseThreshold) {
        const accept = minVal + 0.06;
        for (let tau = minTau; tau <= maxTau; tau++) {
          if (cmndf[tau] <= accept) {
            while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
            bestTau = tau;
            break;
          }
        }
      }
    }
    if (bestTau <= 0) continue;

    let refined = bestTau;
    if (bestTau > minTau && bestTau < maxTau) {
      const s0 = cmndf[bestTau - 1];
      const s1 = cmndf[bestTau];
      const s2 = cmndf[bestTau + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (denom !== 0) refined = bestTau + (s2 - s0) / denom;
    }
    const freq = sampleRate / refined;
    if (freq >= MIN_FREQ && freq <= MAX_FREQ) {
      frames[f] = 69 + 12 * Math.log2(freq / 440);
      conf[f] = 1 - cmndf[bestTau];
    }
  }
  return { frames, conf };
}

/* ---------------------------- Post-processing --------------------------- */
function median(values) {
  const s = values.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function postProcess(raw) {
  const n = raw.length;
  let frames = raw.slice();

  // 1) オクターブ跳び補正: 前後の文脈中央値から ±12 近く離れた点を寄せる
  for (let i = 0; i < n; i++) {
    if (frames[i] === null) continue;
    const ctx = [];
    for (let j = Math.max(0, i - 4); j <= Math.min(n - 1, i + 4); j++) {
      if (j !== i && frames[j] !== null) ctx.push(frames[j]);
    }
    if (ctx.length < 3) continue;
    const m = median(ctx);
    const d = frames[i] - m;
    if (Math.abs(d) > 9) frames[i] -= Math.round(d / 12) * 12;
  }

  // 2) 5点メディアンフィルタ（有声フレームのみで計算）
  const smoothed = frames.slice();
  for (let i = 0; i < n; i++) {
    if (frames[i] === null) continue;
    const win = [];
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      if (frames[j] !== null && Math.abs(frames[j] - frames[i]) < 3) win.push(frames[j]);
    }
    smoothed[i] = median(win);
  }
  frames = smoothed;

  // 3) 1フレームの欠落を前後の平均で補間
  for (let i = 1; i < n - 1; i++) {
    if (frames[i] === null && frames[i - 1] !== null && frames[i + 1] !== null && Math.abs(frames[i - 1] - frames[i + 1]) < 1.5) {
      frames[i] = (frames[i - 1] + frames[i + 1]) / 2;
    }
  }

  // 4) 短すぎる有声区間（3フレーム=120ms未満）を除去
  let i = 0;
  while (i < n) {
    if (frames[i] === null) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && frames[j + 1] !== null && Math.abs(frames[j + 1] - frames[j]) < 2.5) j++;
    if (j - i + 1 < 3) {
      for (let k = i; k <= j; k++) frames[k] = null;
    }
    i = j + 1;
  }

  return frames.map((v) => (v === null ? null : Math.round(v * 100) / 100));
}

/* -------------------------------- Entry --------------------------------- */
self.onmessage = function (e) {
  try {
    const { left, right, samples, sampleRate, dt = 0.04, tuning } = e.data || {};
    if (tuning && typeof tuning === 'object') Object.assign(TUNING, tuning);
    if (!sampleRate || (!samples && !(left && right))) {
      self.postMessage({ type: 'error', message: 'Invalid audio buffer' });
      return;
    }

    report(0);
    const { vocal, ratio, energy } =
      left && right ? extractCenter(left, right, sampleRate) : bandOnly(samples, sampleRate);
    normalizeRms(vocal, 0.1);
    const voicingMask = TUNING.voicingGate && ratio ? buildVoicingMask(ratio, energy) : null;

    const { frames } = detectPitches(vocal, sampleRate, dt, voicingMask);
    report(97);
    const cleaned = postProcess(frames);
    report(100);

    // t0: frames[i] は時刻 t0 + i*dt を中心とする窓の音程（YIN 窓 1024 サンプルの中心）
    const t0 = Math.round((512 / sampleRate) * 10000) / 10000;
    self.postMessage({ type: 'done', pitchTrack: { dt, t0, frames: cleaned } });
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
  }
};
