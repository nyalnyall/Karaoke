"""
GitKaraoke - ボーカル採譜（連続した音程カーブ → 拍にそろった音符）

2 方式を実装:
  - "curve"      : pyin の音程カーブ（pitchTrack.frames）を音程の安定区間＋発音(オンセット)で区切って音符化
  - "basicpitch" : Spotify Basic Pitch（ONNX）でボーカル音源を採譜し、主旋律 1 本（モノフォニック）に整理

共通の後処理:
  - 伴奏から拍(ビート)を検出し、1 拍を 4 分割した 16 分音符の格子に音符の始点・終点をそろえる（クオンタイズ）
  - 音符の長さを拍数で記録（0.5 拍 = 8 分音符、1 拍 = 4 分音符 など）

出力（pitch.json に追加するフィールド）:
  "tempo": 120.0,
  "beats": [0.52, 1.02, ...],              # 拍の時刻（秒）
  "notes": [{"start": 12.31, "end": 12.79, "midi": 62, "beats": 1.0}, ...]
"""

from __future__ import annotations

import numpy as np

GRID_DIV = 4  # 1 拍を 4 分割（16 分音符）
MIN_NOTE_SEC = 0.08
MIDI_RANGE = (40, 88)


# --------------------------------------------------------------------------- beats
def detect_beats(audio_path: str, sr: int = 22050) -> tuple[float, np.ndarray]:
    """伴奏（またはミックス）から拍の時刻を検出する。"""
    import librosa

    y, sr = librosa.load(audio_path, sr=sr, mono=True)
    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr, units="frames", trim=False)
    beats = librosa.frames_to_time(beat_frames, sr=sr)
    tempo = float(np.atleast_1d(tempo)[0])
    if len(beats) < 4:
        # 拍が取れない場合は推定テンポで等間隔の格子
        period = 60.0 / (tempo if tempo > 0 else 120.0)
        beats = np.arange(0.0, len(y) / sr, period)
    return tempo, np.asarray(beats, dtype=float)


def build_grid(beats: np.ndarray, duration: float, div: int = GRID_DIV) -> np.ndarray:
    """拍の間を div 分割した格子。最初/最後の拍の外側は平均拍間隔で延長。"""
    beats = np.asarray(beats, dtype=float)
    period = float(np.median(np.diff(beats))) if len(beats) > 1 else 0.5
    pre = np.arange(beats[0] - period, -period, -period)[::-1] if len(beats) else np.array([])
    post = np.arange(beats[-1] + period, duration + period, period) if len(beats) else np.array([])
    allb = np.concatenate([pre, beats, post])
    grid = []
    for a, b in zip(allb[:-1], allb[1:]):
        grid.extend(a + (b - a) * np.arange(div) / div)
    grid.append(allb[-1])
    return np.asarray(grid, dtype=float)


def refine_grid_phase(grid: np.ndarray, starts: list[float], max_shift: float = 0.07) -> np.ndarray:
    """拍検出の位相誤差を、歌の発音位置に最も合うよう ±70ms の範囲で補正する。"""
    if len(starts) < 8 or len(grid) < 2:
        return grid
    st = np.asarray(starts, dtype=float)
    best_shift, best_cost = 0.0, None
    for shift in np.arange(-max_shift, max_shift + 1e-9, 0.005):
        g = grid + shift
        idx = np.clip(np.searchsorted(g, st), 1, len(g) - 1)
        d = np.minimum(np.abs(st - g[idx - 1]), np.abs(st - g[idx]))
        cost = float(np.mean(np.minimum(d, 0.06) ** 2))  # 外れ値の影響を抑えた二乗誤差
        if best_cost is None or cost < best_cost - 1e-12:
            best_cost, best_shift = cost, float(shift)
    return grid + best_shift


def prepare_note_bounds(notes: list[dict], legato_gap: float = 0.15, release_bias: float = 0.035) -> list[dict]:
    """歌声は次の音の直前で切れるため、短い隙間は次の音符の始点まで伸ばす（カラオケのバーと同じ扱い）。"""
    ns = [dict(n) for n in sorted(notes, key=lambda x: x["start"])]
    for k, n in enumerate(ns):
        nxt = ns[k + 1]["start"] if k + 1 < len(ns) else None
        if nxt is not None and 0 <= nxt - n["end"] < legato_gap:
            n["end"] = nxt
        else:
            n["end"] = n["end"] + release_bias
    return ns


def quantize_notes(notes: list[dict], grid: np.ndarray, div: int = GRID_DIV) -> list[dict]:
    """音符の始点・終点を格子にそろえる。重なりは後ろの音符を優先して前の音符を切る。"""
    notes = prepare_note_bounds(notes)
    grid = refine_grid_phase(grid, [n["start"] for n in notes])
    out = []
    for n in sorted(notes, key=lambda x: x["start"]):
        si = int(np.argmin(np.abs(grid - n["start"])))
        ei = int(np.argmin(np.abs(grid - n["end"])))
        if ei <= si:
            # 16 分音符未満の短い音は、主に 16 分 1 つ分として残す（ほぼ一瞬のものは捨てる）
            if n["end"] - n["start"] < MIN_NOTE_SEC:
                continue
            ei = si + 1
        if ei >= len(grid):
            ei = len(grid) - 1
        if out and si < out[-1]["_ei"]:
            if out[-1]["_si"] >= si:
                # 前の音符を完全に覆う → 長い方を残す
                if (ei - si) <= (out[-1]["_ei"] - out[-1]["_si"]):
                    continue
                out.pop()
            else:
                out[-1]["_ei"] = si
        out.append({**n, "_si": si, "_ei": ei})
    res = []
    for n in out:
        if n["_ei"] <= n["_si"]:
            continue
        res.append(
            {
                "start": round(float(grid[n["_si"]]), 3),
                "end": round(float(grid[n["_ei"]]), 3),
                "midi": int(n["midi"]),
                "beats": round((n["_ei"] - n["_si"]) / div, 3),
            }
        )
    # 同じ高さで隙間なく続く 16 分刻みの断片は、発音(オンセット)由来でなければ結合
    merged: list[dict] = []
    for n in res:
        if (
            merged
            and merged[-1]["midi"] == n["midi"]
            and abs(merged[-1]["end"] - n["start"]) < 1e-6
            and not n.get("onset", False)
            and merged[-1]["beats"] < 0.5
        ):
            merged[-1]["end"] = n["end"]
            merged[-1]["beats"] = round(merged[-1]["beats"] + n["beats"], 3)
        else:
            merged.append(n)
    return merged


# --------------------------------------------------------------------- method: curve
def notes_from_curve(
    track: dict, onset_times: np.ndarray | None = None, split_same_pitch: bool = True
) -> list[dict]:
    """pyin の音程カーブを音符に区切る。

    区切る条件: 無声 / 音程が区間の中心から 0.75 半音以上 2 フレーム続けて離れる / 発音(オンセット)位置
    区間の音程 = 区間中央値を四捨五入（ビブラート・しゃくりの影響を受けにくい）
    """
    dt = float(track["dt"])
    t0 = float(track.get("t0", 0.0))
    f = np.array([np.nan if v is None else float(v) for v in track["frames"]])
    n = len(f)
    onset_idx = set()
    if onset_times is not None:
        for ot in onset_times:
            k = int(round((ot - t0) / dt))
            if 0 <= k < n:
                onset_idx.add(k)

    notes = []
    i = 0
    while i < n:
        if np.isnan(f[i]):
            i += 1
            continue
        start = i
        vals = [f[i]]
        j = i + 1
        away = 0
        while j < n and not np.isnan(f[j]):
            center = float(np.median(vals[-12:]))
            # 発音位置で区切る（同じ高さの歌い直しも別の音符にする）
            if j in onset_idx and j - start >= 3 and (split_same_pitch or abs(f[j] - center) >= 0.5):
                break
            if abs(f[j] - center) >= 0.75:
                away += 1
                if away >= 2:
                    j -= 1  # 離れ始めたフレームから次の音符
                    break
            else:
                away = 0
            vals.append(f[j])
            j += 1
        end = max(start + 1, j)
        seg = f[start:end]
        seg = seg[~np.isnan(seg)]
        if len(seg) and (end - start) * dt >= MIN_NOTE_SEC:
            midi = int(round(float(np.median(seg))))
            if MIDI_RANGE[0] <= midi <= MIDI_RANGE[1]:
                notes.append(
                    {
                        "start": t0 + (start - 0.5) * dt,
                        "end": t0 + (end - 0.5) * dt,
                        "midi": midi,
                        "onset": start in onset_idx,
                    }
                )
        i = max(end, i + 1)
    return notes


# ---------------------------------------------------------------- method: basicpitch
def notes_from_basic_pitch(vocal_path: str) -> list[dict]:
    """Basic Pitch（ONNX）で採譜し、同時に鳴る音は最も強い 1 音だけ残す（主旋律化）。"""
    import logging

    logging.getLogger().setLevel(logging.ERROR)
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import predict

    _, _, events = predict(
        vocal_path,
        ICASSP_2022_MODEL_PATH,
        onset_threshold=0.5,
        frame_threshold=0.3,
        minimum_note_length=80,  # ms
        minimum_frequency=80.0,
        maximum_frequency=1100.0,
        multiple_pitch_bends=False,
        melodia_trick=True,
    )
    raw = [
        {"start": float(s), "end": float(e), "midi": int(p), "amp": float(a), "onset": True}
        for (s, e, p, a, *_rest) in events
        if MIDI_RANGE[0] <= int(p) <= MIDI_RANGE[1]
    ]
    raw.sort(key=lambda x: (-x["amp"], x["start"]))
    chosen: list[dict] = []
    for n in raw:  # 強い音から順に、既に選んだ音と時間が重ならない部分だけ採用
        segs = [(n["start"], n["end"])]
        for c in chosen:
            nxt = []
            for a, b in segs:
                if c["end"] <= a or c["start"] >= b:
                    nxt.append((a, b))
                    continue
                if a < c["start"]:
                    nxt.append((a, c["start"]))
                if c["end"] < b:
                    nxt.append((c["end"], b))
            segs = nxt
        for a, b in segs:
            if b - a >= MIN_NOTE_SEC:
                chosen.append({**n, "start": a, "end": b})
    chosen.sort(key=lambda x: x["start"])
    chosen = _clean_fragmented(chosen)
    # オクターブ跳び（倍音誤検出）の補正: 前後の音から 1 オクターブ近く離れた孤立音を寄せる
    for k in range(1, len(chosen) - 1):
        p, c, q = chosen[k - 1]["midi"], chosen[k]["midi"], chosen[k + 1]["midi"]
        if abs(c - p) >= 10 and abs(c - q) >= 10 and abs(p - q) <= 5:
            chosen[k]["midi"] = c - 12 * round((c - (p + q) / 2) / 12)
    return chosen


def _clean_fragmented(notes: list[dict]) -> list[dict]:
    """ビブラート・しゃくりによる細切れを整理: 120ms 未満で隣と ±1 半音以内の短い音符は隣へ吸収。"""
    notes = [dict(n) for n in notes]
    changed = True
    while changed and len(notes) > 1:
        changed = False
        for k, n in enumerate(notes):
            if n["end"] - n["start"] >= 0.12:
                continue
            cands = []
            for m in (k - 1, k + 1):
                if 0 <= m < len(notes):
                    o = notes[m]
                    gap = max(o["start"] - n["end"], n["start"] - o["end"])
                    if gap < 0.05 and abs(o["midi"] - n["midi"]) <= 1:
                        cands.append((o["end"] - o["start"], m))
            if cands:
                _, m = max(cands)
                o = notes[m]
                o["start"] = min(o["start"], n["start"])
                o["end"] = max(o["end"], n["end"])
                notes.pop(k)
                changed = True
                break
    return notes


def notes_hybrid(track: dict, vocal_path: str) -> list[dict]:
    """区切り位置は Basic Pitch の発音、音程は pyin カーブの中央値で決める。"""
    bp = notes_from_basic_pitch(vocal_path)
    onsets = np.array([n["start"] for n in bp])
    return notes_from_curve(track, onsets, split_same_pitch=True)


# ------------------------------------------------------------------------ helpers
def detect_vocal_onsets(vocal_path: str, sr: int = 16000) -> np.ndarray:
    """音節の区切り候補: 発音(オンセット)検出 ＋ 音量の谷（同じ高さの歌い直しを区切るため）。"""
    import librosa

    y, sr = librosa.load(vocal_path, sr=sr, mono=True)
    onsets = librosa.onset.onset_detect(y=y, sr=sr, units="time", backtrack=True, delta=0.12)

    hop = int(sr * 0.01)
    rms = librosa.feature.rms(y=y, frame_length=512, hop_length=hop, center=True)[0]
    rms = np.convolve(rms, np.ones(3) / 3, mode="same")
    win = 15  # ±150ms
    dips = []
    last = -1e9
    floor = float(np.percentile(rms, 95)) * 0.02
    for i in range(win, len(rms) - win):
        v = rms[i]
        if v != rms[i - 3 : i + 4].min():
            continue
        left = rms[i - win : i].max()
        right = rms[i + 1 : i + win + 1].max()
        peak = min(left, right)
        if peak > floor and v < 0.55 * peak:
            t = i * hop / sr
            if t - last >= 0.1:
                dips.append(t)
                last = t
    return np.unique(np.round(np.concatenate([onsets, np.asarray(dips)]), 3))


def note_value_name(beats: float) -> str:
    table = {
        0.25: "16分",
        0.5: "8分",
        0.75: "付点8分",
        1.0: "4分",
        1.5: "付点4分",
        2.0: "2分",
        3.0: "付点2分",
        4.0: "全",
    }
    return table.get(round(beats * 4) / 4, f"{beats:g}拍")
