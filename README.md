# GitKaraoke Studio

GitHub Pages（フロントエンド）＋ Google Apps Script（バックエンドAPI）＋ YouTube API の完全無料構成で動作するブラウザカラオケWebアプリです。

## ファイル構成

```text
GitKaraoke/
├── index.html      # アプリ本体 (HTML)
├── styles.css      # ダークモードUIスタイル
├── app.js          # YouTube制御・Web Audioエフェクト・音程バー・GAS/Drive連携
├── pitchWorker.js  # お手本音程の事前解析 Web Worker（YIN）
├── gas/
│   └── Code.gs     # Google Apps Script バックエンドAPI
├── tools/
│   └── prepare_track.py  # (任意) demucs ボーカル分離＋お手本JSON生成
└── README.md       # セットアップ・デプロイ手順書
```

---

## 1. スプレッドシート構成と GAS バックエンドのデプロイ手順

### 1-1. スプレッドシートの準備

1. Google ドライブで新規の **Google スプレッドシート** を作成します（例: `GitKaraoke_DB`）。
2. シートはスクリプト初回アクセス時（または `setupSheets()` 実行時）に自動作成されますが、手動で作成する場合のシート構成は以下の通りです。

#### シート1: `Favorites`（お気に入り曲）
| 列 | A | B | C | D | E |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1行目(ヘッダ) | `videoId` | `title` | `channelTitle` | `thumbnail` | `addedAt` |

#### シート2: `History`（歌唱履歴・最新100件保持）
| 列 | A | B | C | D | E | F |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1行目(ヘッダ) | `id` | `videoId` | `title` | `channelTitle` | `thumbnail` | `sungAt` |

#### シート3: `Library`（クラウド楽曲ライブラリ・Googleドライブ連携用）
| 列 | A | B | C | D | E | F | G | H |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1行目(ヘッダ) | `trackId` | `title` | `artist` | `driveFileId` | `pitchJsonDriveId` | `duration` | `mimeType` | `updatedAt` |

> `artist` 列はスプレッドシート上で自由に手入力できます（アプリから再アップロードしても上書きされません）。

### 1-2. GAS コードの貼り付けと公開設定

1. スプレッドシートの上部メニューから **「拡張機能」＞「Apps Script」** を開きます。
2. 既存の `コード.gs` の中身をすべて消し、[`gas/Code.gs`](gas/Code.gs) の内容を貼り付けて保存（`Ctrl + S`）します。
3. （任意）エディタ上部の実行関数から `setupSheets` を選んで一度「実行」し、アクセス承認を行うと `Favorites` と `History` シートが自動作成されます。
4. 右上の **「デプロイ」＞「新しいデプロイ」** をクリックします。
5. 種類の選択（歯車アイコン）から **「ウェブアプリ」** を選択し、以下のように設定します。
   - **説明**: `GitKaraoke API v1`（任意）
   - **次のユーザーとして実行**: **自分**（スプレッドシートの所有者）
   - **アクセスできるユーザー**: **全員**（※「全員（Googleアカウントを持つ全員）」ではなく、必ず一番下の **「全員」** を選択してください）
6. **「デプロイ」** を押し、表示された **ウェブアプリ URL**（`https://script.google.com/macros/s/.../exec`）をコピーします。

> **CORSエラー回避の仕組み**:
> GASは `Content-Type: application/json` の `OPTIONS` プリフライトリクエストに応答できないため、フロントエンド（`app.js`）からは `Content-Type: text/plain;charset=utf-8` による Simple Request として `POST` 送信し、GAS側の `doPost(e)` で `JSON.parse(e.postData.contents)` しています。
> ※ GASコードを後から修正した場合は、「デプロイ」＞「デプロイを管理」＞「新バージョン」で再デプロイしてください。

---

## 2. Google Cloud Console での YouTube API キー取得と制限設定

YouTube のキーワード検索（1日100回目安の無料クォータ）を使う場合に設定します。
（※ APIキーを設定しなくても、動画URLや動画IDの直接入力で再生できます）

1. [Google Cloud Console](https://console.cloud.google.com/) にログインし、プロジェクトを新規作成（または既存プロジェクトを選択）します。
2. 左メニュー **「APIとサービス」＞「ライブラリ」** を開き、**「YouTube Data API v3」** を検索して **「有効にする」** をクリックします。
3. 左メニュー **「APIとサービス」＞「認証情報」** を開き、**「＋認証情報を作成」＞「APIキー」** をクリックします。
4. 作成された API キーの編集画面を開き、不正利用防止のため **必ず以下の2つの制限** を設定します。
   - **アプリケーションの制限**: **「ウェブサイト」（HTTPリファラー）** を選択し、公開URLを追加します。
     - GitHub Pages 本番用: `https://<あなたのGitHubユーザー名>.github.io/*`
     - ローカル動作確認用（必要な場合のみ）: `http://localhost:*/*`
   - **APIの制限**: **「キーを制限」** を選択し、**「YouTube Data API v3」** のみにチェックを入れます。
5. **「保存」** をクリックし、APIキーをコピーします。

---

## 3. GitHub Pages への公開手順

1. GitHub で新しいリポジトリを作成します（例: `git-karaoke`、Public 推奨）。
2. このプロジェクトのファイル（`index.html`, `styles.css`, `app.js`, `README.md` など）をリポジトリに push します（`gas/Code.gs` はサーバー用参考ファイルなので含めても問題ありません）。
   ```bash
   git init
   git add .
   git commit -m "Initial commit: GitKaraoke Studio"
   git branch -M main
   git remote add origin https://github.com/<あなたのユーザー名>/git-karaoke.git
   git push -u origin main
   ```
3. GitHub リポジトリページの **「Settings」＞「Pages」** を開きます。
4. **Build and deployment** の **Source** を `Deploy from a branch` にし、Branch を `main` / `/ (root)` に設定して **「Save」** をクリックします。
5. 数十秒〜数分後、画面上部に公開URL（`https://<あなたのユーザー名>.github.io/git-karaoke/`）が表示されます。
6. 公開URLにアクセスし、右上の **「⚙️ 設定」** ボタンから「YouTube APIキー」と「GAS Webアプリ URL」を保存して利用開始します。

---

## 4. ローカル環境での動作確認方法

`getUserMedia`（マイク入力）や YouTube IFrame API は `file://` 直開きでは正常に動作しないため、簡易HTTPサーバー経由で開いてください。

```bash
# Python 3 がインストールされている場合
python -m http.server 8080
```
ブラウザで `http://localhost:8080` を開きます（`localhost` はブラウザ上セキュアコンテキストとして扱われるためマイク許可が動作します）。

---

## 5. Googleドライブ連携（クラウドライブラリ）の設定

ローカル音源とお手本音程データを Googleドライブに保存し、PC・スマホのどちらからでもスプレッドシート `Library` 経由で一覧・ダウンロード（端末キャッシュ）できるようにする機能です。**使わない場合は設定不要です。**

> **仕組み**: 音源ファイル本体はブラウザから Google Drive API へ直接アップロード／ダウンロードし、GAS（スプレッドシート）には曲名や Drive のファイルID などのメタデータのみ保存します（GAS のサイズ・時間制限を避けるため）。ダウンロードした曲は端末の IndexedDB にキャッシュされ、2回目以降は通信なし・オフラインで再生できます。

### 5-1. Google Drive API の有効化
1. [Google Cloud Console](https://console.cloud.google.com/) で、YouTube APIキーと同じプロジェクト（または新規プロジェクト）を選択します。
2. **「APIとサービス」＞「ライブラリ」** で **「Google Drive API」** を検索し、**「有効にする」** をクリックします。

### 5-2. OAuth 同意画面の設定
1. **「APIとサービス」＞「OAuth 同意画面」**（または「Google Auth Platform」＞「ブランディング」）を開きます。
2. User Type は **「外部」** を選択し、アプリ名（例: `GitKaraoke`）・サポートメール・デベロッパー連絡先を入力して保存します。
3. **スコープ（データアクセス）** に `.../auth/drive.file`（このアプリで作成・開いたファイルのみへのアクセス）を追加します。
4. 公開ステータスが **「テスト」** の場合は、**「テストユーザー」** に自分の Google アカウントを追加してください（追加したアカウントのみログインできます）。

### 5-3. OAuth 2.0 クライアントID の作成
1. **「APIとサービス」＞「認証情報」＞「＋認証情報を作成」＞「OAuth クライアント ID」** をクリックします。
2. アプリケーションの種類: **「ウェブ アプリケーション」**
3. **承認済みの JavaScript 生成元** に以下を追加します（パスは含めず、オリジンのみ）。
   - GitHub Pages 本番用: `https://<あなたのGitHubユーザー名>.github.io`
   - ローカル動作確認用（必要な場合のみ）: `http://localhost:8080`
4. 「作成」を押し、表示された **クライアントID**（`xxxxxxxx.apps.googleusercontent.com`）をコピーします。（クライアントシークレットは不要です）
5. アプリ右上の **「⚙️ 設定」** で **「Google OAuth クライアントID」** に貼り付けて保存します。
   - スマホへは「🔗 設定共有URLをコピー」で GAS URL・APIキーと一緒に引き継げます。

### 5-4. GAS の更新（既にデプロイ済みの場合）
`Library` シート用 API（`listLibrary` / `addLibraryTrack` / `deleteLibraryTrack`）を追加しているため、[`gas/Code.gs`](gas/Code.gs) を貼り直し、**「デプロイ」＞「デプロイを管理」＞ 編集（鉛筆）＞ バージョン「新バージョン」＞「デプロイ」** で更新してください（URL は変わりません）。設定画面の「GAS接続テスト」で `ライブラリ n件` と表示されれば更新済みです。

### 5-5. 使い方
1. **「📁 ローカル音源」** タブで音源を取り込み、必要なら「🎯 お手本解析」を実行します。
2. **「☁️ アップロード」** を押すと（初回は Google ログイン画面が開きます）、Googleドライブの `GitKaraoke` フォルダに音源と `.pitch.json` が保存され、スプレッドシートの `Library` に1行登録されます。
3. 別の端末で **「☁️ クラウド」** タブを開き、「🔄 同期」→「⬇ DLして再生」で取得・キャッシュされます。キャッシュ済みの曲は「▶ 歌う」で即再生できます。
4. 片方の端末で再解析した場合は「☁️ お手本を同期」→ もう一方で「⬇ お手本更新」で反映できます。

> **注意**: `drive.file` スコープでは、**このアプリ（同じ OAuth クライアントID）で作成したファイルのみ**読み書きできます。ドライブに手動でアップロードしたファイルは参照できません。また、クライアントIDを作り直すと以前のファイルにアクセスできなくなります。

---

## 6. (任意) AI ボーカル分離＋高精度お手本の事前作成ツール

ブラウザ内の簡易解析（センター抽出）は伴奏の楽器音も拾うため、市販音源では精度が限られます。PC に Python がある場合は [`tools/prepare_track.py`](tools/prepare_track.py) で、AI ボーカル分離（[demucs](https://github.com/facebookresearch/demucs)）＋ 分離したボーカルからの高精度ピッチ解析（`librosa.pyin`）を行えます。

**初回セットアップ（Windows、GitKaraoke フォルダで一度だけ）** — PyTorch などで約1.5GB 使うため、仮想環境とキャッシュはプロジェクト内（`tools/.venv`, `tools/.cache`、いずれも git 管理外）に作ります。ffmpeg は不要です（demucs 4.1 以降）。

```bash
python -m venv tools/.venv
tools\.venv\Scripts\python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
tools\.venv\Scripts\python -m pip install demucs librosa soundfile
```

**使い方**: 曲ファイル（wav / mp3 / m4a / mp4 など、複数可）を [`tools/prepare_track.bat`](tools/prepare_track.bat) に**ドラッグ＆ドロップ**するだけです。元ファイルと同じフォルダの `prepared\<曲名>\` に出力されます（CPU で 1〜2 分程度 / 1曲 90 秒の場合）。

```text
prepared/曲名/曲名_offvocal.mp3   … AI 分離した伴奏
prepared/曲名/曲名.pitch.json     … お手本音程
```

`.pitch.json` には音程カーブに加えて、**拍にそろえた音符（採譜結果）** も入ります（`tempo` / `beats` / `notes`）。アプリではカラオケ風の半音単位の音符バーで表示・採点されます。採譜だけやり直したいときは `--reuse` で分離をスキップできます（例: `tools\.venv\Scripts\python tools\prepare_track.py 曲.wav --reuse`）。採譜 AI の Basic Pitch を試す場合は `--transcribe basicpitch`（要 `pip install --no-deps basic-pitch` と `onnxruntime pretty_midi mir_eval "resampy<0.4.3" scikit-learn`）。

出力された **2ファイルを「📁 ローカル音源」タブで同時に選択** すると、伴奏音源とお手本音程が一緒に取り込まれます（`曲名_offvocal` と `曲名.pitch.json` は自動で対応付けされます）。取り込んだ曲で「🎯 再解析」を押すとブラウザ版の解析で上書きされるので注意してください。

---

## 画面の構成

- **ステージ（常に表示）**: 動画/再生画面、シーク・ボーカル分離・キー、再生・マイク・録音・お気に入り・履歴ボタン、音程バー
- **パネル**: 「🎵 曲を探す（検索/お気に入り/履歴/ローカル/クラウド）」「📝 歌詞」「🎛️ ミキサー」を切り替えて表示
  - PC: 画面右側にタブで表示
  - スマホ・タブレット（縦）: 画面下のメニューをタップすると下からシートが開きます（もう一度タップ・✕・背景タップで閉じる）
  - スマホ（横）: 動画と音程バーを横並びにし、右端のメニューからパネルを開きます
- ミキサーの各項目は折りたたみ式で、開閉状態は記憶されます

## 7. 歌詞表示

- 曲を再生して「📝 歌詞」カードの **「🔍 歌詞を検索」** を押すと、YouTube のタイトル（またはローカルのファイル名）から曲名とアーティストを推定し、[LRCLIB](https://lrclib.net)（無料の公開歌詞データベース）から歌詞を取得します。見つからない・違う曲のときは、曲名/アーティスト欄を直して「検索」、または「他の候補」から選び直してください。
- **時間同期歌詞**（LRC）が見つかった場合は、再生に合わせて今の行が光り、**「🎬 動画に重ねる」** をオンにすると動画の下部に字幕のように表示されます。動画とずれる場合は「−0.5秒 / ＋0.5秒」で調整できます（MV とフル音源で前奏の長さが違う場合など）。行をクリックするとその位置から再生します。
- 選んだ歌詞とずれ調整は曲ごとにブラウザへ保存され、次回からは自動で表示されます。
- ※ YouTube の全画面表示中は、埋め込みプレイヤーの仕様上、字幕は重ねて表示できません。

## 8. お手本の手修正・キー変更

> お手本（音程ガイド）機能は現在 **非表示** にしています。試す場合はアプリの URL の末尾に `?guide=1` を付けて開いてください（`?guide=0` で再び非表示）。キー変更は常に使えます。

- **✏️ 音符を編集**（音程バーの下、お手本がある曲で表示）: バーをタップで選択、ドラッグで高さ・位置、右端ドラッグで長さ、空白部分のドラッグで前後へ移動。ボタンまたはキーボード（↑↓ 半音、←→ 移動、Shift+←→ 長さ、Delete 削除、Ctrl+Z 戻す）でも操作でき、拍の格子にスナップします。「💾 保存」で端末に保存され、クラウドの「☁️ お手本を同期」の対象になります。
- **🎹 キー**（ローカル音源の再生パネル）: 伴奏を ±6 半音で移調し、お手本バーも一緒にずれます。テンポは変わりません。曲ごとにキーを記憶します（音声ファイルのみ。動画は非対応）。

## 注意事項
- **ハウリング防止**: マイクON時は、必ず **イヤホンまたはヘッドホン** を装着してください。スピーカーから音が出ている状態でマイクをONにすると音声がループしてハウリングが発生します。
- **埋め込み再生制限**: YouTube動画によっては、投稿者の設定により外部サイトでの埋め込み再生が禁止されている場合があります。エラーが表示された場合は別のカラオケ動画をお試しください。
