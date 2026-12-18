@echo off
chcp 65001 >nul
rem GitKaraoke: 曲ファイルをこの .bat にドラッグ＆ドロップすると、
rem   AIボーカル分離(demucs) + お手本音程JSON を作成し、元ファイルと同じフォルダの prepared\ に出力します。
rem 初回セットアップ（PowerShell 等で GitKaraoke フォルダから一度だけ実行）:
rem   python -m venv tools\.venv
rem   tools\.venv\Scripts\python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
rem   tools\.venv\Scripts\python -m pip install demucs librosa soundfile
setlocal
set "TOOLS=%~dp0"
set "PY=%TOOLS%.venv\Scripts\python.exe"
rem AIモデル・キャッシュは tools\.cache に保存（Cドライブを使わない）
set "HF_HOME=%TOOLS%.cache\hf"
set "TORCH_HOME=%TOOLS%.cache\torch"
set "PIP_CACHE_DIR=%TOOLS%.cache\pip"
set "PYTHONIOENCODING=utf-8"

if not exist "%PY%" (
  echo [エラー] %PY% がありません。このファイル冒頭の「初回セットアップ」を実行してください。
  pause
  exit /b 1
)
if "%~1"=="" (
  echo 曲ファイル（wav / mp3 / m4a / mp4 など）をこの .bat にドラッグ＆ドロップしてください。
  pause
  exit /b 1
)

:loop
if "%~1"=="" goto done
echo.
echo ==== %~nx1 ====
"%PY%" "%TOOLS%prepare_track.py" "%~1" --out "%~dp1prepared"
shift
goto loop

:done
echo.
echo すべて完了しました。アプリの「📁 ローカル音源」で *_offvocal.mp3 と *.pitch.json を同時に選択して取り込んでください。
pause
