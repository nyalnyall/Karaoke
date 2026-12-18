#!/usr/bin/env python3
"""
GitKaraoke Studio - 楽曲事前準備ツール（PCローカル実行用・任意）

手元の音声/動画ファイルから
  1. AI ボーカル分離（demucs）で「オフボーカル音源」と「ボーカルのみ音源」を作成
  2. ボーカルのみ音源から高精度ピッチ（librosa.pyin）を解析し、アプリと同じ形式の
     お手本音程 JSON（{"dt": 0.04, "frames": [null, 60.2, ...]}）を出力
します。出力された 2 ファイルをアプリの「ローカル音源」タブで同時に選択すると、
音源とお手本が一緒に取り込まれます（その後「☁️ アップロード」でドライブ共有も可能）。

使い方:
    pip install demucs librosa soundfile imageio-ffmpeg   # imageio-ffmpeg は m4a/mp4 等の読み込み用
    python tools/prepare_track.py "曲名.mp3"
    python tools/prepare_track.py "曲名.mp4" --out ./prepared --keep-vocals
    python tools/prepare_track.py "ボーカルのみ.wav" --pitch-only   # 分離済み音源から JSON のみ作成

出力（--out 既定: ./prepared/<曲名>/）:
    <曲名>_offvocal.mp3     … 伴奏（ボーカル除去）音源
    <曲名>.pitch.json       … お手本音程（アプリは「<曲名>_offvocal」と「<曲名>」を同名として照合）
    <曲名>_vocals.mp3       … ボーカルのみ音源（採譜のやり直し --reuse 用）

※ 本ツールは手元に正当に保有する音源ファイルの処理を想定しています。
  YouTube 等からのダウンロード機能は含みません（利用規約上の制約のため）。
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DT = 0.04  # アプリ側 GUIDE_DT と同一（25fps）
ANALYSIS_SR = 16000
FMIN_HZ = 80.0
FMAX_HZ = 1000.0
VOICED_PROB_MIN = float(__import__("os").environ.get("GK_VOICED_PROB_MIN", "0.0"))  # pyin の有声確率の下限（重ねた声・ハモリでは確率が低く出るため既定は無効。音量ゲートで雑音を除外）


NATIVE_AUDIO_EXTS = {".wav", ".flac", ".mp3", ".ogg"}


def ensure_decodable(src: Path, work_dir: Path) -> Path:
    """m4a / aac / mp4 / mov / webm などは ffmpeg で一時 WAV に変換する（demucs・librosa が直接読めないため）。"""
    if src.suffix.lower() in NATIVE_AUDIO_EXTS:
        return src
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        try:
            import imageio_ffmpeg

            ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        except ImportError:
            sys.exit(f"{src.suffix} の読み込みには ffmpeg が必要です: pip install imageio-ffmpeg")
    dst = work_dir / f"{src.stem}.wav"
    print(f"[0/3] {src.suffix} を WAV に変換中 (ffmpeg) ...")
    try:
        subprocess.run(
            [ffmpeg, "-y", "-v", "error", "-i", str(src), "-vn", "-ac", "2", "-ar", "44100", str(dst)],
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        sys.exit(f"ffmpeg での変換に失敗しました (exit {exc.returncode})")
    return dst


def run_demucs(src: Path, work_dir: Path, model: str) -> tuple[Path, Path]:
    """demucs の 2stem 分離を実行し (vocals, no_vocals) のパスを返す。"""
    cmd = [
        sys.executable, "-m", "demucs",
        "--two-stems=vocals",
        "-n", model,
        "--mp3", "--mp3-bitrate", "256",
        "-o", str(work_dir),
        str(src),
    ]
    print("[1/3] ボーカル分離中 (demucs) ...", " ".join(cmd))
    try:
        subprocess.run(cmd, check=True)
    except FileNotFoundError:
        sys.exit("demucs が見つかりません: pip install demucs")
    except subprocess.CalledProcessError as exc:
        sys.exit(f"demucs の実行に失敗しました (exit {exc.returncode})。ffmpeg がインストールされているか確認してください。")

    stem_dir = work_dir / model / src.stem
    vocals = stem_dir / "vocals.mp3"
    no_vocals = stem_dir / "no_vocals.mp3"
    if not vocals.exists() or not no_vocals.exists():
        sys.exit(f"demucs の出力が見つかりません: {stem_dir}")
    return vocals, no_vocals


def analyze_pitch(vocal_path: Path) -> dict:
    """pyin でピッチ解析し、アプリの pitchTrack 形式（MIDI小数/無声は None）を返す。"""
    try:
        import librosa
        import numpy as np
    except ImportError:
        sys.exit("librosa が見つかりません: pip install librosa soundfile")

    print("[2/3] ピッチ解析中 (librosa.pyin) ...")
    y, sr = librosa.load(str(vocal_path), sr=ANALYSIS_SR, mono=True)
    hop = int(round(sr * DT))  # 640 samples @16kHz
    f0, voiced_flag, voiced_prob = librosa.pyin(
        y,
        fmin=FMIN_HZ,
        fmax=FMAX_HZ,
        sr=sr,
        frame_length=2048,
        hop_length=hop,
        center=False,  # frames[i] が時刻 i*DT から始まる窓（アプリ Worker と揃える）
    )

    # 無音ゲート（分離ノイズ・ブレス由来の誤検出を除去）
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=hop, center=False)[0]
    n = min(len(f0), len(rms))
    gate = max(1e-4, float(np.percentile(rms[:n], 95)) * 0.06)

    frames: list[float | None] = []
    for i in range(n):
        hz = f0[i]
        if not voiced_flag[i] or hz is None or not np.isfinite(hz) or rms[i] < gate or voiced_prob[i] < VOICED_PROB_MIN:
            frames.append(None)
            continue
        midi = 69.0 + 12.0 * float(np.log2(hz / 440.0))
        frames.append(round(midi, 2))

    # 単発フレームのノイズ除去（アプリ Worker の後処理と同等）
    cleaned = list(frames)
    for i in range(1, len(frames) - 1):
        prev, cur, nxt = frames[i - 1], frames[i], frames[i + 1]
        if cur is not None and prev is None and nxt is None:
            cleaned[i] = None

    voiced = sum(1 for v in cleaned if v is not None)
    print(f"    フレーム数 {len(cleaned)} / 有声 {voiced} ({(voiced / max(1, len(cleaned))) * 100:.0f}%)")
    # t0: frames[i] は時刻 t0 + i*DT を中心とする窓（frame_length=2048 の中心）の音程
    return {"dt": DT, "t0": round(1024 / sr, 4), "frames": cleaned}


def add_transcription(track: dict, vocal_path: Path, accomp_path: Path | None, method: str) -> dict:
    """音程カーブ/ボーカル音源から拍にそろった音符(notes)を作り、track に追加する。"""
    if method == "none":
        return track
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import melody_transcribe as mt

    print(f"[+] 採譜中 ({method}) ...")
    beat_src = accomp_path or vocal_path
    tempo, beats = mt.detect_beats(str(beat_src))
    duration = len(track["frames"]) * track["dt"] + track.get("t0", 0) + 1.0
    grid = mt.build_grid(beats, duration)
    if method == "basicpitch":
        raw = mt.notes_from_basic_pitch(str(vocal_path))
    else:
        raw = mt.notes_from_curve(track, mt.detect_vocal_onsets(str(vocal_path)))
    notes = mt.quantize_notes(raw, grid)
    track["tempo"] = round(tempo, 2)
    track["beats"] = [round(float(b), 3) for b in beats]
    track["notes"] = notes

    counts: dict[str, int] = {}
    for n in notes:
        k = mt.note_value_name(n["beats"])
        counts[k] = counts.get(k, 0) + 1
    summary = " / ".join(f"{k} {v}" for k, v in sorted(counts.items(), key=lambda kv: -kv[1])[:6])
    print(f"    テンポ {tempo:.1f} BPM / 音符 {len(notes)} 個（{summary}）")
    return track


def main() -> None:
    parser = argparse.ArgumentParser(description="GitKaraoke 楽曲事前準備（demucs 分離 + お手本ピッチJSON + 採譜）")
    parser.add_argument("input", type=Path, help="入力の音声/動画ファイル")
    parser.add_argument("--out", type=Path, default=Path("prepared"), help="出力先ディレクトリ（既定: ./prepared）")
    parser.add_argument("--model", default="htdemucs", help="demucs モデル名（既定: htdemucs）")
    parser.add_argument("--keep-vocals", action="store_true", help="ボーカルのみ音源も出力する")
    parser.add_argument("--pitch-only", action="store_true", help="分離せず、入力（ボーカル音源）からJSONのみ作成")
    parser.add_argument(
        "--transcribe",
        choices=["curve", "basicpitch", "none"],
        default="curve",
        help="採譜方式（既定: curve = 音程カーブ+発音/音量の谷で区切り拍にそろえる。basicpitch は要 onnxruntime）",
    )
    parser.add_argument("--reuse", action="store_true", help="出力先に分離済みの音源があれば demucs を省略（採譜のやり直し用）")
    parser.add_argument("--beats-from", type=Path, default=None, help="--pitch-only 時に拍検出に使う伴奏/ミックス音源")
    args = parser.parse_args()

    src: Path = args.input.expanduser().resolve()
    if not src.exists():
        sys.exit(f"入力ファイルが見つかりません: {src}")

    name = src.stem
    out_dir: Path = (args.out / name).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    off_path = out_dir / f"{name}_offvocal.mp3"
    voc_path = out_dir / f"{name}_vocals.mp3"

    with tempfile.TemporaryDirectory(prefix="gitkaraoke_conv_") as conv_dir:
        if args.pitch_only:
            audio = ensure_decodable(src, Path(conv_dir))
            beats_src = ensure_decodable(args.beats_from.resolve(), Path(conv_dir)) if args.beats_from else None
            track = analyze_pitch(audio)
            track = add_transcription(track, audio, beats_src, args.transcribe)
        elif args.reuse and off_path.exists() and voc_path.exists():
            print("[1/3] 分離済みの音源を再利用します")
            track = analyze_pitch(voc_path)
            track = add_transcription(track, voc_path, off_path, args.transcribe)
        else:
            audio = ensure_decodable(src, Path(conv_dir))
            with tempfile.TemporaryDirectory(prefix="gitkaraoke_") as tmp:
                vocals, no_vocals = run_demucs(audio, Path(tmp), args.model)
                shutil.copyfile(no_vocals, off_path)
                # 採譜のやり直し(--reuse)に備え、ボーカル音源は常に保存する
                shutil.copyfile(vocals, voc_path)
                track = analyze_pitch(vocals)
                track = add_transcription(track, vocals, no_vocals, args.transcribe)

    json_path = out_dir / f"{name}.pitch.json"
    print("[3/3] 書き出し中 ...")
    json_path.write_text(json.dumps(track, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    print("\n完了しました:")
    for p in sorted(out_dir.iterdir()):
        print(f"  {p}")
    print("\nアプリの「📁 ローカル音源」タブで、上記の音源と .pitch.json を同時に選択して取り込んでください。")


if __name__ == "__main__":
    main()
