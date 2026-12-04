# Live Translator — スマホ用・2人対面会話翻訳Webアプリ（プロトタイプ）

1台のスマートフォンを横画面にして2人で使う、対面会話向けの音声翻訳Webアプリ（ビルド不要・静的ファイル構成）です。  
Google Gemini Live API の Live Translate モデル（`gemini-4-live-translate`）へブラウザから WebSocket で直接接続し、マイク音声（PCM 16kHz）をストリーミング送信して、原文文字起こし・翻訳テキスト・翻訳音声（PCM 24kHz）を表示・再生します。

---

## ファイル構成

- `index.html` — 横画面・左右2分割レイアウトおよび設定モーダル
- `styles.css` — 高視認性ダークUI・横画面最適化・任意180度回転スタイル
- `app.js` — 画面制御、Push-to-Talk、自動話者判定モード（簡易VAD）、エコー抑止連携、履歴管理
- `live-client.js` — Gemini Live API (`gemini-4-live-translate`) WebSocket クライアント
- `audio.js` — Web Audio API による 16kHz PCM 録音・24kHz PCM 逐次再生・残響ガード
- `pcm-worklet.js` — マイク音声キャプチャ用 `AudioWorkletProcessor`
- `languages.js` — 70言語以上の言語定義・簡易文字種判定

---

## ローカルでの開き方

ES Modules (`<script type="module">`)、AudioWorklet、およびマイク入力 (`getUserMedia`) を利用するため、`file://` で直接開かず **ローカルHTTPサーバー経由（`http://localhost`）** で開いてください（`localhost` はHTTPSなしでもブラウザのマイク権限が許可されます）。

### Python を使う場合（推奨・追加インストール不要）

```bash
cd /home/hatch/workspace/translator-app
python3 -m http.server 8080
```

ブラウザで `http://localhost:8080` を開きます。

### Node.js (`npx`) を使う場合

```bash
cd /home/hatch/workspace/translator-app
npx serve -l 8080 .
```

ブラウザで `http://localhost:8080` を開きます。

---

## HTTPS配信の方法（スマホ実機で使う場合）

iPhone Safari や Android Chrome などのスマートフォン実機からマイクを利用するには **HTTPS配信が必須** です。ビルド不要の静的ファイルのため、以下の無料枠サービスにそのまま配置できます（APIキーはファイルに含めない設計なので安全です）。

### 1. Cloudflare Pages（最有力候補・無料枠あり）

1. 本フォルダの静的ファイル一式（`index.html`, `styles.css`, `*.js`）を Git リポジトリ（Private 可）に配置するか、Direct Upload を選択する。
2. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** でデプロイ（ビルドコマンドなし、出力ディレクトリはルート `/`）。
3. 発行された `https://<project>.pages.dev` をスマホブラウザで開く。

### 2. GitHub Pages（完全無料・Public リポジトリ）

1. 静的ファイルを GitHub リポジトリへ push する（APIキーをコミットしないこと）。
2. リポジトリの **Settings** → **Pages** → Source にブランチとルート `/` を設定して保存。
3. 発行された `https://<username>.github.io/<repo>/` をスマホブラウザで開く。

### 3. 開発中の一時HTTPSテスト（Cloudflare Tunnel）

デプロイ前にローカルPCから手元のスマホで即座にテストしたい場合は、ローカルサーバー（例: `localhost:8080`）を起動した状態で一時トンネルを張れます。

```bash
cloudflared tunnel --url http://localhost:8080
```

表示された `https://*.trycloudflare.com` の URL をスマホで開きます（テスト終了後は `Ctrl+C` で停止してください）。

---

## APIキーの取得と入力手順

### 1. APIキーの取得（Google AI Studio）

1. [Google AI Studio](https://aistudio.google.com/) に Google アカウントでログインします。
2. 左メニューの **Get API key** → **Create API key** から APIキーを発行します。
3. 無料枠で利用する場合は、請求先アカウント（課金）を紐づけない状態で作成してください。

> **プライバシーに関する注意（無料枠）**  
> Gemini API の無料枠を使用する場合、送信された音声・文字起こし・翻訳テキストは Google の製品改善・モデル品質向上に利用されます。クレジットカード番号、パスポート番号、暗証番号、住所などの機微な個人情報は本アプリで発話しないでください。

### 2. アプリへの入力・保存

1. アプリを開くと、初回は自動で設定モーダルが表示されます（以降は画面右上の **⚙** ボタンから開けます）。
2. **Gemini API キー** 欄にキーを貼り付けます。
3. 無料枠のプライバシー注意事項を読み、同意チェックボックスにチェックを入れます。
4. 必要に応じて **接続テスト** ボタンで疎通を確認し、**保存** を押します。
   - キーはブラウザの `localStorage` にのみ保存されます（ソースコードや外部サーバーには保存されません）。
   - 旅行終了後や端末を手放す際は、設定モーダルの **キーを削除** ボタンで消去し、Google AI Studio 側でも不要なキーを無効化してください。

---

## 基本的な使い方

- **画面構成（横画面・左右2分割）**:
  - **左側**: 相手側の言語（デフォルト：ベトナム語 `Tiếng Việt`）
  - **右側**: 自分側の言語（デフォルト：日本語）
  - 両側とも同じ向きで表示されます（対面で相手側だけ180度回転させたい場合は、右上 **⚙** 設定内の「相手側（左）を180度回転して表示する」をONにしてください）。
- **手動翻訳（Push-to-Talk・推奨）**:
  - 話す側の下部にある大きな **🎤 ボタン** を **押している間だけ録音** します。指を離すと翻訳が確定し、訳文（大）・原文（小）の表示と翻訳音声の再生が行われます。
- **自動話者判定モード**:
  - 中央バーの **自動 ON/OFF** で切り替えます。ON時は簡易VADで発話区間のみを送信し、60秒間発話がないと無料枠節約のため自動休止します。自動ON中でも左右のボタンを長押しすれば手動方向が最優先されます。
- **再再生・履歴消去**:
  - 各会話カードの **🔊** ボタンで翻訳音声を再再生できます（メモリ保護のため直近25発話分の音声を保持）。
  - 右上の **🗑** ボタンで会話履歴を全消去できます。

---

## 未検証事項・API仕様依存のポイント

本プロトタイプは実APIキーでの通信テストや実機検証を行っていないため、以下の点が **未検証** です。実キー接続時に動作を確認し、必要に応じて `live-client.js` / `audio.js` を調整してください。

1. **`gemini-4-live-translate` の `setup` 形式と `translationConfig`**
   - 手動 Push-to-Talk 時は `setup.translationConfig = { targetLanguageCode, echoTargetLanguage: false }` として実装しています（`live-client.js` の `_buildSetupPayload`）。実際の WebSocket API (`v1beta`) での正確なフィールド名・ネスト位置・必須項目は実接続での確認が必要です。
2. **自動話者判定モード（1セッション双方向翻訳）の可否**
   - `gemini-4-live-translate` が 1本のセッション内で 2言語間の自動双方向切替に対応しているか未検証です。
   - 本プロトタイプでは自動モード時に `translationConfig` を固定せず `systemInstruction` で双方向通訳を指示する実装にしています。もし API 側が `translationConfig.targetLanguageCode` を必須としてセッションを拒否する場合はエラー通知を表示して自動モードを停止します（その場合は左右の Push-to-Talk ボタンをご利用ください）。
3. **ブラウザからのAPIキー直接 WebSocket 接続可否**
   - `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=...` へのブラウザ直接接続を前提としています。API 仕様上 Ephemeral Token（短命トークン）が必須となっている場合は、Cloudflare Workers 等の軽量トークン発行エンドポイント（`REQUIREMENTS.md` 7.1 案2a）の追加が必要です。
4. **音声送信・受信フォーマットの細部**
   - 入力音声は `v1beta` の推奨形式 `realtimeInput.audio`（`audio/pcm;rate=16000`）および発話終了通知 `realtimeInput.audioStreamEnd: true` を使用しています。もしエンドポイント側で `mediaChunks` 配列形式や `activityStart`/`activityEnd` が要求される場合は `live-client.js` の修正が必要です。
   - 出力音声は `24kHz / 16-bit signed little-endian PCM`、文字起こしは `serverContent.inputTranscription` / `outputTranscription`（および `modelTurn.parts[].text` フォールバック）を想定しています。
5. **無料枠クォータ（日次音声分数・同時接続数・セッション上限時間）**
   - `gemini-4-live-translate` の無料枠提供有無およびレート制限・日次上限（1日30分相当の会話が収まるか）は未実測です。
6. **iOS Safari / Android Chrome 実機でのオーディオ挙動**
   - `AudioWorklet` の動作、マイク取得時のスピーカー音量低下（通話ルート化）、再生中マイクミュート＋350ms残響ガードによるエコー防止効果、および横画面表示でのノッチ/セーフエリア収まり具合は実機での確認が必要です。


## 切り分け用テストページ

- speech-test.html: 端末読み上げ（speechSynthesis）だけを試すページ。マイクもプライムも使わない。
