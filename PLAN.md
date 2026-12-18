# GitKaraoke Studio 開発・改善マスタープラン

> **AI / 開発者向け引き継ぎルール（Handoff Protocol）**
> 1. 作業開始前に必ず `git status -sb` と本ファイルの進捗チェックボックス（`[ ]` / `[x]`）を確認し、**未完了の最も若い Phase** から着手すること。
> 2. **1 Phase ずつ**実装・検証・チェックボックス更新（`[x]`）・git コミットを行うこと（途中で止まっても次の担当者が続きから再開できるようにする）。
> 3. **技術制約（厳守）**:
>    - GitHub Pages 静的ホスティング前提（ビルド不要の Vanilla HTML / CSS / ES6 JS、相対パス `./` 維持）。
>    - APIキー・GAS URL・OAuthトークン等の秘密情報はコードにハードコードしない（`localStorage` 保存）。
>    - GAS 通信は CORS プリフライト回避のため、`GET ?action=...` および `POST`（`Content-Type: text/plain;charset=utf-8`、`redirect: 'follow'`）を維持する。
>    - ブラウザ（GitHub Pages）および GAS（`UrlFetchApp`）から YouTube 動画/音声ストリームを直接ダウンロードする実装は禁止（CORS・暗号化・利用規約上の制約）。ローカル音源/動画ファイルの読込・解析・Googleドライブ連携で実現する。
> 4. **作業上の注意**:
>    - `app.js` / `styles.css` を変更したら `index.html` の `?v=` と `meta[name=build-version]`、`app.js` 内の `pitchWorker.js?v=` を同じ値に更新（キャッシュ対策）。
>    - 作業ファイルは LF で保存（Windows の Python テキスト書き込みは CRLF になるため注意）。`.bat` のみ CRLF。
>    - デプロイはユーザーが `git push origin main`（GitHub Pages）で行う。こちらはローカルコミットまで。
>    - GAS（`gas/Code.gs`）を変更した場合の `clasp push` / 再デプロイは**ユーザーの承認を得てから**行う（PowerShell から `D:\` 大文字パスで実行）。
>    - 検証はヘッドレス Edge（`--headless=new --dump-dom` / `--screenshot`、自動再生は `--autoplay-policy=no-user-gesture-required`）＋ 同一オリジンの iframe テストページで行い、テストページはコミット前に削除する。
>    - お手本（ガイド音程）機能は既定で非表示（`?guide=1` で有効）。非表示時は UI に「お手本」の文言を出さない。

---

## 0. 実装済み機能（2026-12-18 時点）

| 区分 | 内容 |
|---|---|
| 再生 | YouTube IFrame（URL/ID 直接・Data API 検索）、ローカル音源/動画（IndexedDB 保存）、ボーカルカット/強調（Mid/Side）、キー変更（テンポ維持） |
| 歌唱 | マイク（低遅延モード・モニター・ノイズゲート）、エコー/リバーブ/ボイスチェンジ/EQ、録音、自分の声の音程バー（半音の音符表示 / なめらか表示） |
| 歌詞 | LRCLIB 検索、時間同期・自動スクロール・行タップでシーク、動画への字幕重ね（カラオケ風 2 段塗り替え / シンプル）、ずれ調整（±1/±0.1・直接入力・±10 秒スライダー・「長さの差を適用」・「0に戻す」）、曲ごとに端末へ保存（`gitkaraoke_lyrics_v1`、最大 60 曲） |
| ライブラリ | お気に入り・履歴（端末＋GAS、YouTube 再生は自動で端末履歴へ・重複なし最大 50 件）、ローカル音源、Googleドライブ＋スプレッドシートのクラウドライブラリ |
| 認証 | Google OAuth クライアントID に統一（YouTube 検索 `youtube.readonly` ＋ Drive `drive.file`、シークレット不要）。APIキーは任意の旧方式 |
| UI | ステージ（動画・操作・音程バー）常時表示＋パネル（曲を探す / 歌詞 / ミキサー）、PC は右カラム・スマホ縦はボトムシート・横は右レール、アコーディオン、「戻る」でシート/設定を閉じる（`backGuard`）、バウンス抑止、PWA（ホーム画面追加）、設定共有URLの貼り付け取込 |
| PC ツール | `tools/prepare_track.py`（demucs 分離・pyin・採譜）※お手本機能用 |

旧 Phase 1〜7 の詳細は git 履歴（`git log -- PLAN.md`）を参照。

---

## Phase 8：歌詞の選択・ずれを曲（履歴・マイリスト）と一体で保存し、次回自動適用

### 現状と課題
* 歌詞は `gitkaraoke_lyrics_v1`（キー: `yt:<videoId>` / `local:<trackId>`、本文 LRC を丸ごと保存、最大 60 件で古い順に削除）に保存され、`loadSong` / `loadLocalTrack` → `restoreLyricsForCurrentSong()` で**同じ端末なら既に自動適用**されている。
* 課題: ① 履歴の一覧に歌詞が紐付いていることが見えない ② 60 曲を超えると、履歴に残っている曲でも歌詞設定が消える ③ 別端末・ホーム画面アプリ（iOS は Safari と保存領域が別）に引き継がれない。

### 進捗チェックリスト
- [x] 8-1. 歌詞の参照（LRCLIB id・ずれ）を曲キーごとに保存し、履歴・お気に入り・検索結果・ローカル音源（・マイリスト）の一覧にバッジ表示
- [x] 8-2. 歌詞ストアの容量見直しと、本文が無い場合の LRCLIB ID による再取得
- [x] 8-3. （任意・GAS 再デプロイが必要）スプレッドシートに `LyricsPrefs` シートを追加し端末間で同期

### 実装メモ（8-1/8-2 完了時）
* 各一覧の項目に参照を書き込む代わりに、**曲キー（`yt:<videoId>` / `local:<trackId>`）ごとの歌詞設定表** `gitkaraoke_lyrics_prefs_v1`（`{ id, offset, synced, trackName, artistName, updatedAt }`、最大 2000 曲）を新設。履歴・お気に入り・マイリストは曲キーで参照するだけなので、重複も同期漏れも無い（`setLyricsPref` / `getLyricsPref` / `createLyricsBadge`）。
* 本文キャッシュ `gitkaraoke_lyrics_v1` は最大 200 曲。消えても設定表の id から `GET /api/get/{id}` で取り直す（`fetchLyricsById`、取得中に曲が変わったら破棄）。
* 初回起動時に旧キャッシュから設定表を作成（`migrateLyricsPrefs`）。ずれの変更で一覧のバッジは 400ms デバウンスで再描画。

### 実装仕様（当初案）
1. **参照データ**: `{ id: <LRCLIB id>, offset: <秒, 0.1 刻み>, synced: <bool>, trackName, artistName }`。
   * `selectLyrics()` / `setLyricsOffset()` / 「解除」時に `syncLyricsRefToEntries(songKey)` を呼び、同じ曲（`videoId` または `trackId`）の端末履歴・お気に入り・マイリスト項目の `lyrics` を更新（解除時は削除）して保存。
   * 履歴の自動記録（`recordLocalHistory`）時は、ストアに保存済みの参照があれば引き継ぐ。
2. **歌詞ストア**: 上限を 200 件に拡張。上限超過時の削除対象から「履歴・お気に入り・マイリストで参照されている曲」を除外（参照の無いものを `savedAt` の古い順に削除）。
3. **復元順序**（`restoreLyricsForCurrentSong`）: ストアに本文あり → そのまま適用。ストアに無く参照（`lyrics.id`）がある → `GET https://lrclib.net/api/get/{id}` で本文を取得し、参照の `offset` で適用してストアへ保存。どちらも無ければ従来どおり未選択。
   * 適用時トースト: 「保存済みの歌詞を適用しました（ずれ +2.0秒）」。
4. **一覧表示**: 履歴・お気に入り・マイリストの各行の補足に `📝 歌詞 +2.0秒`（ずれ 0 は `📝 歌詞`）。
5. **（8-3）GAS 同期**:
   * `gas/Code.gs` に `LyricsPrefs` シート（`songKey, lyricsId, offset, trackName, artistName, updatedAt`）、`POST setLyricsPref`（songKey で upsert）を追加し、既存の一括取得レスポンスに `lyricsPrefs` を追加。新シートなので既存シートの列追加・移行は不要（`ensureSheet` で作成される）。
   * フロント: 歌詞の選択/ずれ確定（スライダーは `change`、ボタン/入力は 1.5 秒デバウンス）時に `setLyricsPref` を送信。`syncFromGas` で受け取った `lyricsPrefs` は `updatedAt` を比較し、端末側の方が新しい設定は上書きしない。
   * `clasp push` と新バージョンでの再デプロイが必要（ユーザー承認後）。

### 実装メモ（8-3 完了時）
* GAS: `LyricsPrefs` シート（`songKey, lyricsId, offset, trackName, artistName, updatedAt, deleted`）、`POST setLyricsPrefs`（配列で一括 upsert、最大 200 件/回、`updatedAt` が古い更新は無視、削除は `deleted=1` の墓標行）、`GET list` に `lyricsPrefs` を追加、`diagnose.features` に `lyricsPrefs`。日付の自動変換に備え `updatedAt` は ISO 文字列へ正規化して比較。
* フロント: `queueGasLyricsPref`（1.5 秒デバウンスでまとめて送信、失敗時は 30 秒後に再送）、`mergeGasLyricsPrefs`（`updatedAt` が新しい方を採用、端末にだけある/端末の方が新しい設定は送信、再生中の曲に歌詞が無ければその場で適用）。GAS が未更新（未対応のアクション）の場合は以後送信しない。

### 完了条件
* 歌詞とずれを設定した曲を履歴から再生すると、同じ歌詞・同じずれで表示される（ページ再読込後も）。
* 歌詞ストアから本文を消しても、履歴の参照から LRCLIB を再取得して同じずれで表示される。
* 61 曲以上再生しても、履歴に残っている曲の歌詞設定は消えない。
* （8-3）別端末で GAS 同期後、同じ曲を再生すると同じ歌詞・ずれが適用される。

---

## Phase 9：全画面表示でも歌詞を重ねる

### 前提（調査結果）
* 現在は YouTube プレイヤー内の全画面ボタン（iframe 自身の全画面）を使っており、iframe の外にある字幕要素は全画面上に表示できない。
* `.video-wrapper`（iframe ＋ ローカル動画 ＋ 字幕 `#lyricsOverlay` を内包）を Fullscreen API で全画面にすれば、字幕も一緒に表示できる。
* **iPhone の Safari は要素の全画面（Fullscreen API）に未対応**（`<video>` のネイティブ全画面のみで、字幕は重ねられない）。iPad / Android / PC は対応。

### 進捗チェックリスト
- [x] 9-1. 独自の「⛶ 全画面」ボタン（`.video-wrapper` を全画面化。YouTube 側の全画面ボタンは `playerVars.fs = 0` で非表示）
- [x] 9-2. 全画面中の簡易操作バー（再生/一時停止・頭出し・歌詞ずれ ±0.5・マイク・全画面解除、3 秒で自動非表示）と字幕の拡大
- [x] 9-3. Fullscreen API 非対応環境（iPhone）では「疑似全画面」（画面いっぱいに固定表示）で代替

### 実装メモ（完了時）
* `enterStageFullscreen` / `exitStageFullscreen` / `isStageFullscreen`。Fullscreen API が使えない・失敗した場合は自動で疑似全画面（`.pseudo-fullscreen`）にフォールバック。
* 操作バー（`#fsControls`）は上部に配置（字幕は下部）。上端 44px の透明帯（`#fsHotzone`）・ローカル動画部分のタップ・バー操作で再表示し、3 秒で自動的に隠れる。
* 全画面切替時に `resize` を発火して字幕の文字サイズ合わせと音程バーを再計算。
* （追加調整）字幕とジャケット表示は「実際に映る 16:9 の動画の範囲」（`width: min(100cqw, 177.78cqh)` の中央の箱）に配置し、文字サイズは動画幅基準の単位 `--vu = min(1cqw, 1.7778cqh)` で指定（カラオケ 4.4vu・シンプル 3.6/2.5vu、フチ取りは em）。通常表示・全画面・疑似全画面で動画に対する字幕の大きさ・位置が同じになる（全画面専用の文字サイズ指定は廃止）。ヘッドレス検証では疑似全画面で画面全体を覆い、字幕表示・ずれ調整・「戻る」/✕ での解除を確認。

### 実装仕様
1. **全画面の開始/終了**: `wrapper.requestFullscreen()` → 無ければ `webkitRequestFullscreen()`。終了は `document.exitFullscreen()` / `webkitExitFullscreen()`。`fullscreenchange` / `webkitfullscreenchange` でボタン表示と `body.is-fullscreen` を切替。可能なら `screen.orientation.lock('landscape')`（失敗は無視）。
2. **ボタン配置**: 操作行（`.player-controls`）の再生ボタン群の右に `⛶`。スマホ縦でもアイコンのみで表示。
3. **全画面中の表示**:
   * `.video-wrapper:fullscreen`（および疑似全画面クラス）で `aspect-ratio` 解除・黒背景・幅高さ 100%。
   * 字幕: カラオケ風は `font-size: clamp(1.4rem, 4.2vw, 3.4rem)`、シンプルも同等に拡大。下端は safe-area を考慮。
   * 操作バーは wrapper 内の下部（字幕の下）に配置。iframe 上のタップは iframe に吸われるため、バーは「マウス移動」または「画面の上下端の細い透明エリアのタップ」で再表示する（iframe 全体に透明レイヤーは敷かない＝YouTube 側の操作を妨げない）。
4. **疑似全画面（iPhone 等）**: `document.fullscreenEnabled || document.webkitFullscreenEnabled` が false の場合、wrapper に `.pseudo-fullscreen`（`position: fixed; inset: 0; z-index: 70`、safe-area 対応）を付与し、`backGuard` で history に 1 段積んで「戻る」で解除。横向きでの利用とホーム画面アプリ（アドレスバー非表示）を案内するトーストを初回のみ表示。
5. ローカル音源（音声のみ）の場合もジャケット表示＋字幕で全画面化できる。

### 完了条件
* PC / Android / iPad で「⛶」から全画面にすると、カラオケ風・シンプルどちらの字幕も全画面上に表示され、塗り替えが継続する。
* iPhone では疑似全画面になり、字幕が画面いっぱいの動画上に表示され、「戻る」/ 解除ボタンで元に戻る。
* 全画面の切替後も音程バー Canvas・レイアウトが崩れない（解除後に再描画）。

---

## Phase 10：マイリスト（端末保存）

### 進捗チェックリスト
- [x] 10-1. データ構造と保存（`gitkaraoke_mylists_v1`）、「📃 マイリスト」タブ（一覧・作成・名前変更・削除）
- [x] 10-2. 検索結果・お気に入り・履歴・ローカル音源・再生中の曲から「＋ リストに追加」（追加先を選ぶシート、その場で新規作成も可）
- [x] 10-3. リスト内の並べ替え（▲▼）・削除、リストの連続再生（キュー）と「前へ / 次へ」
- [x] 10-4. リストの書き出し/取り込み（JSON テキストのコピー/貼り付け。端末間・Safari⇔ホーム画面アプリの移行用）

### 実装メモ（完了時）
* 項目には歌詞を書き込まず、Phase 8 の歌詞設定表を曲キーで参照（書き出し時だけ `lyrics` を同梱し、取り込み時に未設定の曲へ反映）。
* 追加先選択は `#mylistPicker`（同じ曲が入っているリストは ✓、もう一度押すと外す）。「戻る」で閉じる。
* キュー: `startQueue(listId, shuffle, startKey)` / `playQueuePos` / `peekQueueNext` / `clearQueue`。キュー以外からの `loadSong` / `loadLocalTrack` でキューは解除（`queueLoading` フラグで区別）。端末に音源の無いローカル項目は飛ばす。
* 削除は 2 回押し（4 秒で解除）。書き出しはクリップボード、失敗時は取り込み欄に表示して手動コピー。

### 実装仕様
1. **データ**（localStorage `gitkaraoke_mylists_v1`）:
   ```json
   [{ "id": "l_xxx", "name": "十八番", "createdAt": "...", "updatedAt": "...",
      "items": [{ "key": "yt:VIDEOID", "type": "yt", "videoId": "...", "title": "...", "channelTitle": "...",
                  "thumbnail": "...", "addedAt": "...", "lyrics": { "id": 123, "offset": 2.0 } },
                { "key": "local:TRACKID", "type": "local", "trackId": "...", "title": "...", "addedAt": "..." }] }]
   ```
   * 上限: 50 リスト × 各 300 曲。同じリスト内の同一 `key` は重複追加しない（トーストで通知）。
2. **UI**:
   * 「曲を探す」パネルのサブタブに「📃 マイリスト（件数）」を追加。リスト一覧 → タップでリスト詳細（「← 一覧へ」付き）。
   * リスト詳細: 「▶ 最初から」「🔀 シャッフル」、各曲の ▶ / ▲ / ▼ / 🗑、リスト名の変更・リスト削除（削除の確認は `confirm()` ではなく画面内の確認ボタンで行う）。
   * 各一覧の行と、再生中の曲の操作行に「＋」ボタン → 追加先選択シート（既存リストにチェック、「新しいリスト」の名前入力）。
   * ローカル音源の項目は、端末に音源が無い場合「端末に音源がありません」と表示し、クラウドライブラリにあれば DL へ誘導。
3. **キュー再生**: `state.queue = { listId, order: [index...], pos, shuffle }`。リストから再生すると設定し、通常の検索・履歴からの再生でクリア。再生中は曲名の横に「📃 リスト名 3/12」と「⏮ ⏭」を表示。
4. **書き出し/取り込み**: リスト詳細の「書き出し」で JSON をクリップボードへ、マイリストタブの「取り込み」で貼り付け → 同名リストは「(2)」を付けて追加。

### 完了条件
* 履歴・検索・お気に入り・ローカル音源・再生中の曲から任意のリストに追加でき、再読込後も残る。
* リストを ▶ で再生すると順に（シャッフル時はランダム順に）再生でき、「⏭」で次へ進む。
* 書き出した JSON を別のブラウザで取り込むと同じリストが再現される。

---

## Phase 11：再生終了後の「次の曲」提案

### 進捗チェックリスト
- [x] 11-1. 再生終了の検知（YouTube `onStateChange` の `ENDED`、ローカルの `ended`）と終了画面の表示
- [x] 11-2. 候補 2 件の選定（マイリスト再生中は「リストの次の曲」を優先）とサムネイルカード
- [x] 11-3. マイリスト再生時の「自動で次へ」（10 秒カウントダウン、キャンセル可、ON/OFF 切替）

### 実装メモ（完了時）
* `showEndScreen` / `hideEndScreen` / `buildEndCandidates` / `playEndCandidate`。YouTube は `ENDED`、ローカルは `ended` で表示し、再生開始・曲の読込で閉じる。
* 候補: キューの次（「次: リスト名」）→ 端末履歴 → お気に入りの順（今回のセッションで再生済みの曲は後回し、今の曲は除外）。
* 終了画面は `.video-wrapper` 内（全画面中も表示）。大きさは動画枠の高さ基準（`container-type: size` と `cqh` 単位）。
* 自動で次へは 10 秒カウントダウン（`isQueueAutoNext()`、マイリスト詳細のトグル、録音中は無効）。
* 検証はローカル音源で実施（ヘッドレスでは音声の時刻が仮想時間で進まないため `ended` を発火して確認）。YouTube の `ENDED` 経路は実機で要確認。

### 実装仕様
1. **終了画面**: `.video-wrapper` 内のオーバーレイ（全画面中・疑似全画面中も表示される）。内容は「🔁 もう一度歌う」＋ 候補カード 2 枚（サムネイル・曲名・チャンネル/種類）＋「✕ 閉じる」。YouTube の関連動画エンドスクリーンの上に重ねて隠す。
2. **候補の選び方**:
   * マイリスト再生中: 1 枚目 = キューの次の曲（「次: リスト名」ラベル）、2 枚目 = 履歴から。
   * それ以外: 端末履歴の新しい順に、今の曲と同じ `videoId` を除いた先頭 2 件。今回のセッションで再生済みの曲は後ろに回す。履歴が足りなければお気に入りから補う。
   * サムネイルは YouTube は `getThumbnailUrl(videoId)`、ローカルは 🎵 のプレースホルダー。
3. **操作**: カードのタップで `loadSong` / `loadLocalTrack`（Phase 8 により歌詞・ずれも自動適用）。キュー再生中に 1 枚目を選んだらキューを進め、2 枚目ならキューを終了。
4. **自動で次へ**: マイリスト再生中かつ ON（マイリスト詳細のトグル、既定 ON）なら 1 枚目のカードに 10 秒のカウントダウンを表示し、0 で再生。カード・ボタン操作・✕ で中止。
5. 録音中は終了画面の表示のみ（自動では次へ進まない）。

### 完了条件
* YouTube・ローカルのどちらでも、曲の最後まで再生すると終了画面に「もう一度」と候補 2 件が表示され、タップで次の曲が始まる。
* マイリスト再生中は 1 枚目が次の曲になり、10 秒後に自動で次へ進む（キャンセル可能）。
* 全画面中に終了しても終了画面が表示され、全画面のまま次の曲へ進める（YouTube は同じ iframe で `loadVideoById` するため全画面が維持される）。

---

## 実装順

| 順 | Phase | 主な変更 | GAS 変更 |
|---|---|---|---|
| 1 | 8-1, 8-2 | `app.js`（歌詞参照の保存・復元、一覧バッジ） | なし |
| 2 | 9 | `index.html` / `styles.css` / `app.js`（全画面・疑似全画面・操作バー） | なし |
| 3 | 10 | `index.html` / `styles.css` / `app.js`（マイリスト UI・キュー） | なし |
| 4 | 11 | `app.js` / `styles.css`（終了画面・候補・自動で次へ） | なし |
| 5 | 8-3 | `gas/Code.gs` ＋ `app.js`（歌詞設定の端末間同期） | **あり（再デプロイは要承認）** |

* Phase 10 → 11 の順にするのは、終了画面の「次の曲」がマイリストのキューを使うため。
* 8-3 は GAS の再デプロイが必要なため最後に回し、ユーザーの承認を得てから行う。

---

## 追加改善（Phase 11 以降）
- [x] 字幕とジャケット表示を動画（16:9）の範囲基準で配置・拡縮（全画面と通常表示で同じ見え方）
- [x] BGM EQ（ローカル音源のみ）: `ensureBgmAudioGraph` のマスター音量の後に 5 バンド（60Hz lowshelf / 250Hz・1kHz・3.5kHz peaking Q1 / 10kHz highshelf、±12dB）を直列接続。プリセット 6 種（フラット・低音強調・歌声の残り低減・こもり解消・小音量向け・高音を抑える）、手動調整でプリセットが一致しなければ「カスタム」。`gitkaraoke_bgm_eq` に保存し、グラフ生成時にも適用。変更は `setTargetAtTime`（時定数 30ms）でなめらかに。YouTube 再生中は「EQ はかけられない」旨を表示
- [x] 履歴の一覧は同じ動画（videoId）を 1 行にまとめる（端末＋GAS の記録を統合、代表は最新の記録・仮タイトルなら既知の曲名を採用、複数回は「🔁 n回」、件数バッジは曲数）。GAS 側の記録自体は従来どおり保持
