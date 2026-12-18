# GitKaraoke Studio 開発・改善マスタープラン

> **AI / 開発者向け引き継ぎルール（Handoff Protocol）**
> 1. 作業開始前に必ず `git status -sb` と本ファイルの進捗チェックボックス（`[ ]` / `[x]`）を確認し、**未完了の最も若い Phase** から着手すること。
> 2. **1 Phase ずつ**実装・検証・チェックボックス更新（`[x]`）・git コミットを行うこと（途中で止まっても次の担当者が続きから再開できるようにする）。
> 3. **技術制約（厳守）**:
>    - GitHub Pages 静的ホスティング前提（ビルド不要の Vanilla HTML / CSS / ES6 JS、相対パス `./` 維持）。
>    - APIキー・GAS URL・OAuthトークン等の秘密情報はコードにハードコードしない（`localStorage` 保存）。
>    - GAS 通信は CORS プリフライト回避のため、`GET ?action=...` および `POST`（`Content-Type: text/plain;charset=utf-8`、`redirect: 'follow'`）を維持する。
>    - ブラウザ（GitHub Pages）および GAS（`UrlFetchApp`）から YouTube 動画/音声ストリームを直接ダウンロードする実装は禁止（CORS・暗号化・利用規約上の制約）。ローカル音源/動画ファイルの読込・解析・Googleドライブ連携で実現する。

---

## 0. ベースライン現状（Base Commit: `794b271`）

### ファイル構成
* `index.html`: ステージプレイヤー、音程バー Canvas、ボーカルミキサー、検索/お気に入り/履歴タブ、設定モーダル
* `styles.css`: ダークモードUIスタイル
* `app.js`: YouTube IFrame/Data API、Web Audio API（ノイズゲート、ボイスチェンジ5種、エコー詳細、リバーブ、3バンドEQ、ソフトリミッター、録音、自己相関ピッチ検出）、GAS通信
* `gas/Code.gs` / `gas/appsscript.json`: GAS バックエンド（`Favorites` / `History` シート）

### 既知の問題・課題（本プランで解決対象）
1. **スプレッドシート（GAS）連動が設定を入れても動かない / 失敗が見えない**
   - `app.js` の `gasPost()` が `res.ok` のみ確認し、レスポンスJSON内の `data.status === 'ok'` を検証していないため、`{"status":"error", ...}` が返ってもUI上で成功扱いになる。
   - `init()` の `syncFromGas(true)` がサイレント失敗するため、`gasStatusBadge` が実際の成否に関わらず `GAS連携中` 表示になる。
   - PC・スマホ間で `localStorage` の設定（GAS URL / APIキー）を共有する手段がない。
   - （既知バグ）`startMicrophone()` 内で `applyReverbLevel(state.reverbLevel)` が呼ばれていないため、起動直後のリバーブ湿音量が `0.0` になる。
2. **PC利用時のエコーバック遅延（約42ms）による歌いにくさ**
   - スマホは約5〜15msで返せるが、Windows PC のブラウザは OS の WASAPI Shared Mode を経由するため往復約 30〜45ms が物理的限界となる。生声（Dry音）の返しが 42ms 遅れると聴覚遅延効果で歌いづらくなる。
3. **スマホ利用時に BGM 音量調整ができない**
   - iOS Safari 等のモバイルブラウザは OS 制約により YouTube IFrame の `player.setVolume()` を無視する。
4. **音源の事前解析・ボーカル抽出・お手本音程バー・ドライブ/ローカル保存**
   - YouTube 再生だけでなく、音源ファイルを読み込んでボーカル抽出/カット、事前ピッチ解析（お手本バー）、Googleドライブ＋スプレッドシートでの楽曲リスト管理と端末へのローカルDLキャッシュ再生を実現したい。

---

## Phase 1：スプレッドシート(GAS)連動の不具合修正・診断・設定共有
**優先度**: 最優先 / **難易度**: ★☆☆☆☆

### 進捗チェックリスト
- [x] `app.js`: `gasPost()` で `data.status !== 'ok'` の場合に例外を投げるよう修正
- [x] `app.js`: `gasGet()` も含め、同期状態（`idle` / `syncing` / `ok` / `error`）を `gasStatusBadge` に正確に反映
- [x] `app.js`: 設定モーダル「GAS接続テスト」で `action=list` の疎通＋`action=ping`／書き込みテスト（または詳細エラー理由の可視化）を行えるようにする
- [x] `app.js`: 設定モーダルに「設定共有URLをコピー（PC→スマホ引継ぎ用）」機能を追加し、`init()` 時に URL ハッシュ（例: `#cfg=...`）から自動読込＆即座に `history.replaceState` でURLから消去する仕組みを実装
- [x] `app.js`: `startMicrophone()` 内のパラメータ適用に `applyReverbLevel(state.reverbLevel)` を追加
- [x] `gas/Code.gs`: `doGet` / `doPost` でエラー詳細・Spreadsheet連携状況（シート名・行数など）を診断返却できるように `action=diagnose` を追加

### 実装仕様（Deterministic Spec）
1. **GASエラー検証の徹底（`app.js`）**
   - `gasPost(payload)` 内で `const data = await res.json();` を取得し、`if (!data || data.status !== 'ok') throw new Error(data?.message || 'GAS処理エラー');` を実行する。
   - `gasUrl` 入力時に前後の空白除去および `/dev` URL 警告（末尾が `/dev` の場合は本人以外・CORSで失敗しやすいため `/exec` を促すバリデーション表示）を行う。
   - `updateGasStatusUI(syncState)`: `'local'`（未設定）/ `'syncing'`（同期中）/ `'ok'`（連携OK）/ `'error'`（同期失敗・ホバーやクリックで再試行）を表示。
2. **設定共有（PC ↔ スマホ）**
   - 「設定共有リンクをコピー」ボタン押下時、`btoa(unescape(encodeURIComponent(JSON.stringify({ gasUrl, ytApiKey }))))` を `#cfg=<base64>` としてクリップボードへコピー（※ 注意書きとして「URLを知っている人にキーが読めるため個人間のみで使用すること」を明記）。
   - `init()` の冒頭で `location.hash` が `#cfg=` で始まる場合、デコードして `localStorage` と `state` に保存し、`history.replaceState(null, '', location.pathname + location.search)` でハッシュを消す。
3. **リバーブ初期値バグ修正（`app.js`）**
   - `startMicrophone()` のパラメータ復元ブロックに `applyReverbLevel(state.reverbLevel);` を1行追加する。

### 完了条件（Acceptance Criteria）
* `node --check app.js` がエラーなしで終了し、`index.html` との DOM ID 不一致が 0 件であること。
* 不正な GAS URL や GAS エラーレスポンス時に、誤って成功トーストが出ず、エラー内容とバッジ状態が正しく表示されること。
* `#cfg=` リンクを別ブラウザで開くと設定が復元され、アドレスバーから `#cfg=` が消えること。

---

## Phase 2：PCエコーバック遅延対策（残響のみモニター）＆スマホBGM案内
**優先度**: 高 / **難易度**: ★★☆☆☆

### 進捗チェックリスト
- [x] `index.html` / `styles.css` / `app.js`: マイク返しの出力モードを3択（`フルモニター(声+残響)` / `残響のみ(エコー・リバーブのみ返す)` / `モニターOFF(音程バーのみ)`）へ拡張
- [x] `app.js`: Web Audio ルーティングを「モニター用経路」と「録音用経路（`recorderDest`）」に分離し、残響のみモニター時でも録音にはDry声を含められるようにする
- [x] `app.js`: `audioCtx` の遅延が 25ms 超またはデスクトップ環境の場合に、`残響のみ` モードを推奨するガイド表示を追加
- [x] `index.html` / `app.js`: モバイル環境判定時に YouTube IFrame の OS 音量制限の注意表示を出し、`micVolumeSlider` の上限を `200%` → `300%` に拡張（相対音量バランスを取りやすくする）

### 実装仕様（Deterministic Spec）
1. **オーディオグラフ改修（`app.js`）**
   - 現状: `voiceOut` → `echoDry` + `delayNode` + `reverbConv` → `micMasterGain` → EQ → `limiter` → (`recDest`, `ctx.destination`)
   - 改修後:
     - `voiceOut` の Dry 経路を「モニター用 Dry ゲイン (`monitorDryGain`)」と「録音用 Dry ゲイン (`recDryGain`)」へ分岐、または EQ 後の出力の前段で `monitorMode` を制御する。
     - 具体的には、エフェクト後の混合段を以下のように組むとシンプルかつ確実：
       - `voiceOut` → `dryBranchGain` → `eqLowNode` ...（EQをVoiceOut直後に移動する方がエコー/リバーブにもEQが自然にかかる、または Dry/Wet を別バスでまとめる）
       - 最も既存互換が高い構成:
         - `voiceOut` → `echoDryGain` → `dryBus` → `monitorDryGain` → `monitorSum` → `ctx.destination`
         - `voiceOut` → (`delayNode` / `reverbConv`) → `wetBus` → `monitorWetGain` → `monitorSum` → `ctx.destination`
         - 録音バス: `dryBus` + `wetBus` → `recMasterGain` → EQ → `limiter` → `recDest`
         - モニターバスにも EQ → `limiter` を通す場合は、`monitorDryGain` と `monitorWetGain` の合流先を `micMasterGain → eqLow → eqMid → eqHigh → limiter → ctx.destination` とし、`recDest` へは `dryBus(常に1.0)` + `wetBus` を別ライン（`recMasterGain` → `recLimiter`）で送る。
     - `monitorMode` 値: `'full'`（`monitorDryGain=1, monitorWetGain=1`）、`'wetOnly'`（`monitorDryGain=0, monitorWetGain=1`）、`'off'`（`micMasterGain=0`）。
     - 既存の `monitorToggle` チェックボックスは `monitorMode` セレクタ（セグメントボタン 3種）に置き換え、`localStorage`（`prefsVersion: 5`）で互換マイグレーションする。
2. **スマホBGM制限案内＆マイクゲイン上限拡張**
   - `const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);` で判定し、YouTube再生中かつ `isMobile` の場合、BGMスライダー下に「スマホではOS仕様上YouTube側音量を下げられません。本体音量でBGMを調整し、下のマイク音量でバランスを取ってください」と表示。
   - `micVolumeSlider` の `max="300"` に変更し、`applyMicVolume` の上限クランプを `300` に更新。

### 完了条件（Acceptance Criteria）
* `残響のみ` モード選択時、スピーカー/イヤホンからはエコー・リバーブ成分のみが返り、Dry声の二重聴こえが発生しないこと。
* 録音（`MediaRecorder`）結果には Dry 声とエフェクトの両方が含まれること。
* `node --check app.js` および全 DOM ID チェックが通ること。

---

## Phase 3：ローカル音源・動画再生 ＋ スマホBGM音量制御 ＋ 簡易ボーカル分離 ＋ IndexedDB保存
**優先度**: 中 / **難易度**: ★★★☆☆

### 進捗チェックリスト
- [x] `index.html` / `styles.css`: プレイヤー切替タブまたはモード切替（「YouTube」/「ローカル・保存済み音源」）を追加し、ファイル選択 / ドラッグ＆ドロップUIを実装
- [x] `app.js`: ローカル音声/動画（MP3, WAV, M4A, OGG, MP4, WebM）を `<audio>` / `<video>` ＋ `MediaElementAudioSourceNode`（または `AudioBufferSourceNode`）で再生し、`bgmGainNode` 経由で **スマホでも確実に 0〜100% 音量調整** できるようにする
- [x] `app.js`: Web Audio Mid/Side 処理による **リアルタイムボーカルモード切替**（`原曲` / `ボーカルカット(L-R)` / `ボーカル強調(Midバンドパス)`）を実装
- [x] `app.js`: `IndexedDB` ラッパー（DB名: `gitkaraoke_media_db`, Store: `tracks`）を実装し、読み込んだ音源を端末内に保存・一覧表示・再再生・削除できるようにする

### 実装仕様（Deterministic Spec）
1. **統一 BGM オーディオグラフ（ローカル音源用）**
   - `mediaEl`（`<audio>` または `<video>`）→ `mediaSource = ctx.createMediaElementSource(mediaEl)`
   - **ボーカルモード分岐（ChannelSplitter(2) + ChannelMerger(2)）**:
     - `splitter = ctx.createChannelSplitter(2)`
     - `offVocal`（ボーカルカット）: `L * (+1)` + `R * (-1)` を加算したモノラル信号を L/R 両方へ出力（センター定位のボーカルを相殺）。さらに低音（<120Hz）のベースが消えないようローパス側（120Hz以下）の `L+R` を少し足すハイブリッドにするとカラオケ品質が向上する。
     - `vocalFocus`（ボーカル強調）: `(L + R) * 0.5` → `highpass(180Hz)` → `lowpass(4500Hz)` で中音域を強調。
     - `original`（原曲）: バイパス出力。
   - 出力 → `bgmGainNode`（`0.0〜1.0`、`bgmVolumeSlider` で制御）→ `ctx.destination`
   - **重要**: `AudioContext` はユーザー操作（再生ボタン等）で `resume()` し、iOS Safari でも `bgmGainNode` で確実に音量が変わるようにする。
2. **IndexedDB スキーマ（`gitkaraoke_media_db` v1）**
   - ObjectStore `tracks`（`keyPath: 'id'`）:
     ```json
     {
       "id": "local_<timestamp>_<rand>",
       "title": "曲名.mp3",
       "mimeType": "audio/mpeg",
       "blob": "<Blob>",
       "duration": 240.5,
       "sourceType": "local | drive",
       "driveFileId": "",
       "pitchTrack": null,
       "createdAt": "ISO8601"
     }
     ```
   - 既存の再生・一時停止・頭出しボタンおよびシークバーをローカルプレイヤーと共通制御する。

### 完了条件（Acceptance Criteria）
* MP3/M4A/MP4 ファイルを選択して再生でき、シーク・一時停止・頭出しが動作すること。
* `bgmVolumeSlider` 変更時に `bgmGainNode.gain` が変化し、iOS/Android スマホでも音量が上下すること。
* ボーカルカット（`L-R`）でセンターボーカルが減衰し、IndexedDB 保存後にページリロードしても再再生できること。

---

## Phase 4：楽曲の事前ピッチ解析＆カラオケ風「お手本音程バー」表示
**優先度**: 中 / **難易度**: ★★★★☆

### 進捗チェックリスト
- [x] `pitchWorker.js`（またはインライン Blob Worker）: `AudioBuffer` の PCM データを一定フレーム間隔（例: 20ms = 50fps）で自己相関 / YIN 風ピッチ検出し、`[{ t, midi }]` のお手本配列を生成
- [x] `app.js`: 解析前に簡易センター抽出（`(L+R)*0.5`＋ボーカル帯域バンドパス `120Hz〜1200Hz`）を適用して伴奏の影響を軽減した状態でピッチ解析を実行
- [x] `app.js`: 解析結果 `pitchTrack` を IndexedDB の該当トラックへ保存（2回目以降は再解析不要）
- [x] `app.js`: `drawPitchCanvas()` を拡張し、現在再生時刻（`currentTime`）を基準に「過去〜未来（例: 先2.5秒分）」の **お手本音程バー** を半透明のガイドバーとして描画し、その上に自分のリアルタイム声軌跡を重ねて表示

### 実装メモ（Phase 4 完了時）
* UI: ローカル音源一覧の「🎯 お手本解析」ボタンで解析（進捗%をボタンに表示、解析済みは「🎯 お手本あり」タグ＋「再解析」）。音程バー見出し横の `guideScoreBadge` に簡易スコア（一致率）を表示。
* 解析: `prepareVocalBandSamples()` が `OfflineAudioContext` で モノラル化＋HPF/LPF各2段（24dB/oct）→ 16kHz（失敗時 22.05kHz）にリサンプル、RMS 正規化後に `pitchWorker.js` へ Transferable 転送。
* 描画: `buildGuideSegments()` でフレーム列を同一音程の区間バーへ変換（120ms未満は除外、1フレーム欠落は連結）。表示レンジはお手本の音域から自動決定（最低2オクターブ幅）。
* 判定: `recordGuideSample()` が再生時刻に紐付けて自分の声を記録。オクターブ違いはお手本側へ寄せて判定・表示（男女キー差対応）し、±1.5半音以内を金色ヒット表示。マイクOFFでもお手本バーは再生に合わせて流れる。
* 既知の制約: 伴奏の音程楽器も拾うため、市販音源では精度が限定的（Phase 5 のオプション `demucs` 分離済み音源の利用で改善予定）。`file://` では Worker が起動しないため http(s) で開くこと。
* 併せて修正した既存バグ: `restoreMixerPrefs()`（初回訪問時に init が例外停止）と `startMicrophone()`（`prefs is not defined` でマイクが起動しない）への `prefs.vocalMode` 誤挿入を除去。

### 実装仕様（Deterministic Spec）
1. **解析データ形式（軽量JSON）**
   - 時間刻み `dt = 0.04` 秒（25fps、3分の曲で4,500点、JSON約40KB程度と非常に軽量）。
   - `pitchTrack`: `{ dt: 0.04, frames: [null, 60.2, 60.4, ...] }`（MIDIノート番号小数、無音/非有声音は `null`）。配列のみにすることでデータサイズを極小化する（GAS/スプレッドシート連携時の保存にも適する）。
2. **解析パイプライン**
   - 対象 `Blob` を `arrayBuffer()` → `audioCtx.decodeAudioData()` → `OfflineAudioContext` で ボーカル強調フィルタ（120Hz〜1200Hz バンドパス＋モノラル化）をかけて 16kHz〜22.05kHz へダウンサンプリング。
   - ダウンサンプリング後の `Float32Array` を Worker へ Transferable 転送して非同期解析（UIフリーズ防止＋進捗 `%` 表示）。
3. **Canvas 描画仕様**
   - ローカル音源再生中かつ `pitchTrack` がある場合、プレイヘッド位置を画面幅の約 `55%`（中央寄り）に配置。
   - 左側（過去）: 自分の声の軌跡 ＋ お手本バー
   - 右側（未来 2.0〜2.5秒先まで）: これから歌う **お手本音程バー** を先読み表示（DAM/JOYSOUND風）。
   - 自分の `smoothedMidi` と現在フレームのお手本 `guideMidi` の差が `±1.5` 半音以内なら判定ヒット演出（光彩強化）および簡易スコア表示を行う。

### 完了条件（Acceptance Criteria）
* 解析ボタン押下時、UIが固まらずに進捗が表示され、完了後に `pitchTrack` が IndexedDB に保存されること。
* 再生に合わせて未来のお手本音程バーが右から左へ流れ、自分の声の軌跡と重なって比較できること。

---

## Phase 5：Googleドライブ＋スプレッドシート連携（クラウドライブラリ＆DLキャッシュ）
**優先度**: 低〜中（発展フェーズ） / **難易度**: ★★★★★

### 進捗チェックリスト
- [x] `gas/Code.gs`: クラウド楽曲リスト用シート `Library`（列: `trackId`, `title`, `artist`, `driveFileId`, `pitchJsonDriveId`, `duration`, `mimeType`, `updatedAt`）と CRUD API（`listLibrary`, `addLibraryTrack`, `deleteLibraryTrack`）を追加
- [x] `README.md`: Google Cloud Console での **Google Drive API 有効化** ＆ OAuth 2.0 クライアントID（JavaScript生成元: GitHub Pages URL）設定手順を追記
- [x] `index.html` / `app.js`: Google Identity Services（GIS）によるブラウザ直接ログイン（Drive API `drive.file` スコープ）を実装
- [x] `app.js`:
  - ローカルで読み込んだ/解析した音源や `pitchTrack` JSON を **Googleドライブへアップロード＆スプレッドシート `Library` へ登録**
  - スプレッドシートの `Library`（または過去の履歴）から曲を選び、**Googleドライブから音源＋解析JSONをダウンロードして端末の IndexedDB へキャッシュ保存＆再生**
- [x] （オプション）`tools/prepare_track.py`: PCローカルで手元動画/音声から AI ボーカル分離（例: `demucs`）＋高精度ピッチJSON生成を行い、Googleドライブ連携用パッケージを出力する補助スクリプト仕様を整理

### 実装メモ（Phase 5 完了時）
* GAS: `GET ?action=listLibrary`（updatedAt 降順）、`POST addLibraryTrack`（`trackId` で upsert。シート上で手入力された `artist` は空送信時に保持）、`POST deleteLibraryTrack`。`diagnose` に `libraryCount` を追加（接続テストで旧GASを検出して再デプロイを案内）。
* 認証: OAuth クライアントIDのみ `localStorage`（`gitkaraoke_google_client_id`、設定共有URLにも含む）。アクセストークンはメモリのみ保持し、`localStorage` へは保存しない。GIS スクリプトはクライアントID設定時に先読み（クリック直後にポップアップを開くため）。
* Drive: アプリ専用フォルダ `GitKaraoke` を自動作成（ID を `gitkaraoke_drive_folder_id` にキャッシュ）。音源・`<曲名>.pitch.json` は resumable upload（XHRで進捗%表示）、DLは `alt=media` をストリーム読みして進捗表示。
* IndexedDB レコード追加フィールド: `pitchJsonDriveId`, `pitchAnalyzedAt`, `pitchUploadedAt`, `cloudSyncedAt`, `artist`。`pitchAnalyzedAt !== pitchUploadedAt` で「☁️ お手本を同期」が必要と判定。クラウド曲のキャッシュは IndexedDB の `id = Library.trackId` で対応付け。
* UI: 「☁️ クラウド」タブ（ログイン/ログアウト・同期・⬇ DLして再生 / ▶ 歌う / ⬇ お手本更新 / 削除）、ローカル一覧に「☁️ アップロード」。クラウド削除時は Drive 上の音源・JSON も削除し、端末キャッシュは残す。
* `tools/prepare_track.py`: `demucs --two-stems=vocals` → `<曲名>_offvocal.mp3`、分離ボーカルを `librosa.pyin`（16kHz, hop=0.04s, center=False）で解析 → `<曲名>.pitch.json`。アプリのローカル取込で音源と同名（`_offvocal` 等の接尾辞は無視）の `.pitch.json` を同時選択するとお手本として取り込む。
* 検証: ヘッドレス Edge 上で GIS/Drive/GAS をモックし、アップロード→別端末想定DL→お手本復元→クラウド削除の一連フローを確認。GAS は SpreadsheetApp モックで upsert/削除/診断を確認。実 Google 環境・`prepare_track.py`（demucs/librosa 未導入）は未実機検証。

### アーキテクチャ設計（なぜ GAS 経由でバイナリ転送しないか）
* GAS Webアプリはレスポンスサイズ制限（50MB）・実行時間制限・CORS/Base64肥大化のため、**数十MBのMP3/MP4を直接中継する用途には不向き**。
* そのため役割を明確に分離する：
  * **スプレッドシート（GAS）**: メタデータ台帳（曲名、Drive File ID、解析JSONのDrive File ID、履歴・お気に入り）。
  * **Googleドライブ（ブラウザから GIS + Drive API REST 直接通信）**: 音声ファイル本体と解析済み `pitchTrack.json` のアップロード／ダウンロード。
  * **端末ローカル（IndexedDB）**: ダウンロードした音源と `pitchTrack` のキャッシュ保存（2回目以降は通信ゼロ・オフライン即再生）。

### 完了条件（Acceptance Criteria）
* スプレッドシートの `Library` シートに保存された楽曲一覧が、PC・スマホ両方のブラウザに表示されること。
* 「DLしてキャッシュ」または「再生」を押すと Googleドライブから音源と解析JSONが取得され、IndexedDB に保存されてオフラインでも再生＋お手本音程バー表示できること。

---

## 追加改善（2026-12-18 ユーザーフィードバック対応）

- [x] **iPhone/iPad でマイクON時に再生音量が大きく下がる**: iOS はエコーキャンセル（音声処理）有効時に「通話モード」となり再生音を下げるため、iOS では常に `echoCancellation/noiseSuppression/autoGainControl = false` で取得（超低遅延トグルは ON 固定・無効化表示）。Safari 16.4+ の `navigator.audioSession.type` をマイク開始時 `play-and-record`、停止時 `playback` に設定。※ 実機未検証。
- [x] **お手本バーがほとんど出ない**: `pitchWorker.js` を刷新。ステレオのまま 16kHz に落として Worker へ渡し、STFT(2048/512) で左右一致度マスク（`(2Re(L·R*)/(|L|²+|R|²))³`）によるセンター抽出＋帯域重み（260Hz 未満カット〜1.5kHz 平坦〜3kHz 減衰）を適用。YIN は明確な谷(0.15)が無い場合に全体最小(<0.4)へフォールバック、相対無音ゲート、オクターブ跳び補正・5点メディアン・1フレーム補間・120ms未満除去の後処理を追加。合成伴奏入りテスト（`ベース/パッド/左右定位和音/ドラム/残響`）で正答率(±1半音) 0% → 女性音域 71〜85% / 男性音域 67〜71%。
- [x] **歌唱履歴の端末＋GAS 統合表示**: 端末履歴 `gitkaraoke_history_local`（最大100件）と GAS 履歴キャッシュ `gitkaraoke_history_cache` を分離し、`id` で統合して日時順に表示（各行に「📱 端末」「☁️ GAS」タグ、すべて/端末/GAS の絞り込み、クリアは絞り込み対象のみ）。旧版で GAS 未設定時に `history_cache` に保存されていた端末履歴は初回起動時に自動移行。履歴保存対象は従来どおり YouTube 曲のみ。
- [x] キャッシュ対策: `index.html` の CSS/JS と Worker URL に `?v=<version>` を付与（更新時は値を変更すること）。
- [x] **再解析後にローカル音源が再生できなくなる（iPhone 報告）**: IndexedDB から取り出した Blob を同レコードへ書き戻すと iOS Safari で音源ファイルが失われる問題への対策として、DB を v2 に更新し音源本体を `audio` ストア（`{id, data: ArrayBuffer, mimeType}`）へ分離。`dbPutTrack(record, { audio })` は `audio` 指定時（取込・新規DL）か未移行レコードの時のみ音源を書き込み、お手本/クラウド情報の更新はメタデータのみ。`dbGetTrackMeta()` を追加。v1 の `tracks.blob` は次回保存時に自動移行。読めない音源は再取込/再DLを案内し、`<video>` の error も通知。BGM の AudioContext は `interrupted` 状態からも再開。※ 既に破損した音源は復元できないため再取込が必要。
- [x] **伴奏だけの区間（イントロ・間奏）にもお手本バーが出る**: ボーカルカット(L-R)が効く＝サイド成分≒伴奏である点を利用。`pitchWorker.js` で (1) サイド振幅分をセンターから差し引くスペクトル減算、(2) 左右一致度マスクを `sim^8` に強化、(3) STFT フレームごとの「センター固有成分のエネルギー比」を、曲全体の歌唱レベル（長窓平均の75%点）と相対比較し、約2秒平均が 0.72 未満の状態が 1.5 秒以上続く区間（伴奏区間）と、瞬間値が 0.45 未満のフレームを除外。相対判定のため全編歌唱の曲でも過剰に削らない。合成テストの伴奏区間誤検出 55〜76% → 0〜21%、正答率(±1半音) 71〜92%。限界: 歌声に強いステレオリバーブがかかった曲では区間判定が効かない（その場合はボーカルカットでも声が残る曲）。パラメータは `TUNING`（テスト時は message.tuning で上書き可）。
- [x] **音とお手本バーのタイミングずれ**: (1) 解析窓の中心時刻 `t0` を pitchTrack に記録（Worker: 512/sampleRate、prepare_track.py: 1024/16000、旧データは 0.032 とみなす）し、フレーム参照・バー区間を中心基準に修正。(2) 描画・判定の基準を `currentTime` から「耳に届いている位置」= `currentTime − (bgmAudioCtx.baseLatency + outputLatency) − 補正値` に変更し、自分の声はさらにマイク解析遅延（入力 baseLatency + 解析窓/2）ぶん前に合わせて記録。(3) Bluetooth 等ブラウザが把握できない遅延用に「⏱ タイミング補正」スライダー（±500ms、端末ごとに localStorage 保存）と「🎯 自動補正」（直近40秒の歌声とお手本の一致率が最大となるずれを ±600ms で探索）を追加。判定はお手本の ±1 フレームの時間ゆらぎを許容。偽マイクで意図的に 0.35s / −0.25s ずらしたテストで自動補正が +340ms / −200ms を検出（一致率 64→99% / 84→100%）。
- [x] **再生途中から（マイクON/OFF後に）だんだんずれる（Windows PC 報告）**: ヘッドレス Edge で 1 秒ごとのクリック音を BGM 経路（MediaElementSource）に流し、オーディオクロック上の処理時刻と `currentTime` を比較したが、マイク ON 後も差は 41〜63ms で拡大せず再現しなかった（実機の出力経路、特に標準モードで有効になる Chrome/Edge のエコーキャンセルの出力経路が疑わしい）。原因を問わず追従できるよう「自動追従」（既定 ON、localStorage 保存）を追加: 歌唱中 5 秒ごとに直近 10 秒の声で ±300ms のずれを平滑化した一致率曲線から推定し、一致率が 3% 以上改善する場合のみずれの 7 割を補正（セッション中のみ、保存しない）。再生速度 1.005 倍で疑似的に 250ms ずらした 50 秒のテストで +190ms 追従、ずれ無しでは補正 0 回を確認。

---

## Phase 6：採譜（音符化）・お手本の手修正・キー変更
**優先度**: 中 / **難易度**: ★★★★☆

### 進捗チェックリスト
- [x] 6a `tools/melody_transcribe.py` / `prepare_track.py`: ボーカル（demucs 分離）の音程カーブを音符化し、伴奏から検出した拍の 16 分格子にクオンタイズして `pitch.json` に `tempo` / `beats` / `notes[{start,end,midi,beats}]` を追加（`--transcribe curve|basicpitch|none`、`--reuse` で分離済み音源を再利用）
- [x] 6b `app.js`: `notes` があれば半音単位の平らな音符バーで表示・採点（`getGuideMidiAt` は音符を二分探索）、拍の線を表示。旧データ（frames のみ）は従来どおり
- [x] 6c `app.js`: お手本音符エディタ（✏️ 音符を編集）: タップ選択・ドラッグ移動（高さ/位置）・右端ドラッグで長さ・空白ドラッグで前後スクロール、ボタン（半音±/移動/長さ/分割/追加/削除/戻す/保存）、キーボード（↑↓←→, Shift+←→, Delete, Ctrl+Z）。拍の格子にスナップ。保存で IndexedDB の `pitchTrack.notes` を更新しクラウド同期対象に
- [x] 6d `app.js`: キー変更（±6 半音、音声ファイルのみ）: 原曲を keyRatio 倍速で再サンプリングした WAV を作り、`preservesPitch=true` で 1/keyRatio 倍速再生してテンポを戻す。お手本も同じだけ移調、時間は `currentTime × keyRatio` で原曲時間に換算。曲ごとにキーを記憶

### 実装メモ
* 採譜方式の比較（正解付き合成ボーカル 3 曲、mir_eval onset±70ms / pitch±50cent）: 自前カーブ方式 F=0.87〜0.91・音価一致 74〜81% に対し Basic Pitch(ONNX) F=0.76〜0.82（ビブラートで細切れ）。自前方式を既定に採用。Basic Pitch は `pip install --no-deps basic-pitch` + onnxruntime 等で Python 3.13 でも動作（TensorFlow 不要）。
* 自前方式: 無声/0.75 半音以上の持続的な変化/発音位置（librosa onset ＋ 音量の谷 = 同音の歌い直し）で区切り、区間中央値を音高に。クオンタイズ前に短い隙間を次の音符まで伸ばし（レガート）、拍格子の位相を歌の発音位置に合わせて ±70ms 補正。
* キー変更の検証: 440Hz 正弦波で +2 → 493.8Hz、−3 → 370.0Hz、実時間 4 秒で表示 4 秒（テンポ不変）。

---

## Phase 7：歌詞表示（LRCLIB）＆ お手本機能のマスク
- [x] お手本（音程ガイド）機能を UI から非表示に（`FEATURE_GUIDE`、既定 OFF。`?guide=1` で有効化・`?guide=0` で無効化し localStorage に記憶）。コード・保存データ（pitchTrack/notes）は残す。`body.no-guide` で関連 UI を隠し、`isGuideActive()` は常に false
- [x] 「📝 歌詞」カード: 「🔍 歌詞を検索」で YouTube タイトル/チャンネル名・ローカルのファイル名から曲名とアーティストを推定（【MV】/Official Music Video 等を除去、「曲名」、「アーティスト - 曲名」/「曲名 / アーティスト」に対応、Official髭男dism 等は壊さない）し、LRCLIB（https://lrclib.net、CORS 可・キー不要）を検索。時間同期歌詞を優先し、再生中の長さに近い候補を上位に
- [x] 時間同期歌詞: 再生位置（YouTube `getCurrentTime()` / ローカルはキー変更も考慮した原曲時間）に合わせて現在行を強調・自動スクロール（手動スクロール後 4 秒は停止）、行クリックでその位置へシーク、±0.5 秒のずれ調整
- [x] 「🎬 動画に重ねる」: 動画/再生画面の下部に現在行＋次の行を字幕表示（YouTube 埋め込みの全画面表示時は iframe 内のため表示されない）
- [x] 曲ごとに選んだ歌詞とずれ調整を localStorage（`gitkaraoke_lyrics_v1`、最大 60 曲）に保存し、次回は通信なしで自動表示
- [x] 自分の声の音程バーを「音符表示」（既定）に: 音程履歴を半音単位の横長バーに区切って表示（中心から 0.6 半音以上外れた状態が 4 フレーム続いた時だけ次の音符へ＝ビブラートでちらつかない、5 フレーム未満の断片・一瞬の誤検出は非表示、歌い出し 8 フレームで音高を確定）。最新の音符は発光、今の細かな高さは白い点で表示。見出しの「🎼 音符表示 / 〰 なめらか表示」で切替（localStorage に記憶）
- [x] UI 整理（レイアウト v2）: 動画・再生操作・マイク・音程バーを「ステージ」として常時表示し、それ以外を「🎵 曲を探す / 📝 歌詞 / 🎛️ ミキサー」のパネル切替に集約。ミキサーは「音量 / エコー・リバーブ / ボイスチェンジ・EQ / 遅延・モニター」のアコーディオン（開閉状態を記憶）。PC（幅 > 1024px）は右カラムのタブ、スマホ・タブレット縦は下部メニュー＋ボトムシート、スマホ横は動画と音程バーを横並びにして右レール＋ドロワー。曲を読み込むとシートは自動で閉じる。狭い画面ではボタンをアイコンのみに、ノッチ（safe-area）にも対応
- [x] 認証をクライアントIDに統一: YouTube キーワード検索を OAuth（`youtube.readonly`）のアクセストークンで実行し、1回の Google ログインで YouTube 検索とドライブ（`drive.file`）をまとめて許可。片方だけ許可された場合は必要時に同意画面で追加許可。APIキーは「旧方式（任意）」としてクライアントID未設定時のみ使用。クライアントシークレットは不要（JavaScript 生成元で保護）
- [x] カラオケ風字幕: 「🎤 カラオケ / 💬 シンプル」切替（`gitkaraoke_lyrics_style`、既定カラオケ）。2段交互表示（上段左寄せ・下段右寄せ、歌唱中の行と次の行／間奏明けは 3.5 秒前から次の2行を表示）、歌唱部分を左から塗り替え（白文字＋紺フチ → 青文字＋白フチ、requestAnimationFrame＋YouTube の粗い getCurrentTime を経過時間で補間）。拡張LRC（`<mm:ss.xx>` 単語時刻）は単語単位で塗り、行単位 LRC は文字数×0.42 秒＋0.6 秒（次行の開始まで）で歌い終わりを推定。全角換算 20 文字を超える行は句読点・空白を優先して分割し時間を按分、それでもはみ出す場合は文字を縮小。音声のみの曲ではジャケット表示を上に寄せる
- [x] YouTube（検索・URL・お気に入り・履歴から）で読み込んだ曲は自動で端末履歴に記録（同じ動画は先頭へ移動して重複なし、最大 50 件）。URL 直接読込の仮タイトルは再生開始時に本来の曲名へ更新。「📝 履歴に保存」は GAS への保存用として継続
- [x] 歌詞のずれ調整を改善: 候補選択時（自動選択含む）に「動画の長さ − 歌詞データの長さ」（1秒以上の差のみ）を初期のずれに設定し候補一覧にも表示。調整は −1/−0.1/＋0.1/＋1 ボタン・秒数の直接入力・今の値±10秒のスライダー。スマホでボタン連打時のダブルタップ拡大（touch-action: manipulation）と、16px 未満の入力欄タップ時の iOS 自動拡大を防止
- [x] スマホでの誤操作対策と PWA 化: `overscroll-behavior: none`（バウンス・引っ張って再読み込み抑止）、シート/設定画面を開くと history に1段積み「戻る」で閉じる（UI で閉じたら消費、シート→設定の遷移は引き継ぎ）。`manifest.webmanifest`（standalone・アイコン 192/512/maskable・apple-touch-icon）と iOS 用 meta を追加しホーム画面から全画面で起動可能に（Service Worker はキャッシュ更新の混乱を避けるため未導入）。iOS のホーム画面アプリは Safari と保存領域が別のため、設定画面に「設定共有URLを貼り付けて取り込む」欄を追加
- [x] 歌詞のずれ初期値を 0 に戻す: 長さの差を自動適用すると、差がエンドロール側にある動画で大きく外れる（実例: 差 −37 秒の候補で正解は +2 秒）。差は候補一覧に表示し、「長さの差を適用」「0に戻す」ボタンで任意に使う形に変更
