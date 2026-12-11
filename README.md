# GitKaraoke Studio

GitHub Pages（フロントエンド）＋ Google Apps Script（バックエンドAPI）＋ YouTube API の完全無料構成で動作するブラウザカラオケWebアプリです。

## ファイル構成

```text
GitKaraoke/
├── index.html      # アプリ本体 (HTML)
├── styles.css      # ダークモードUIスタイル
├── app.js          # YouTube制御・Web Audioエフェクト・音程バー・GAS連携
├── gas/
│   └── Code.gs     # Google Apps Script バックエンドAPI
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

## 注意事項
- **ハウリング防止**: マイクON時は、必ず **イヤホンまたはヘッドホン** を装着してください。スピーカーから音が出ている状態でマイクをONにすると音声がループしてハウリングが発生します。
- **埋め込み再生制限**: YouTube動画によっては、投稿者の設定により外部サイトでの埋め込み再生が禁止されている場合があります。エラーが表示された場合は別のカラオケ動画をお試しください。
