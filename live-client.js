/**
 * Gemini Live API (gemini-4-live-translate) ブラウザ直接 WebSocket クライアント
 *
 * 【未検証・API仕様依存のポイント】
 * 1. エンドポイント・認証:
 *    v1beta の BidiGenerateContent エンドポイントにクエリパラメータ `?key=...` で
 *    ブラウザから直接接続する前提としている。
 *    もし本番仕様で Ephemeral Token（短命トークン）が必須となった場合は、
 *    別途トークン発行サーバー経由へ切り替える必要がある。
 * 2. モデル名・translationConfig:
 *    モデル名は `models/gemini-4-live-translate` を指定している。
 *    手動Push-to-Talk時は `translationConfig: { targetLanguageCode, echoTargetLanguage: false }`
 *    を setup に含める（一般的な Live Translate の作法）。
 * 3. 自動話者判定（双方向単一セッション）:
 *    `gemini-4-live-translate` が 1セッション内で2言語間の自動双方向切替に
 *    対応しているか未検証のため、自動モード時は `translationConfig` を固定せず
 *    `systemInstruction` で2言語間の相互通訳を指示する構成としている。
 *    API側が `translationConfig.targetLanguageCode` 必須で接続を拒否した場合は、
 *    クローズ理由をUIに表示し、手動Push-to-Talkの利用を案内する。
 * 4. トランスクリプト・音声フォーマット:
 *    入力は 16kHz / 16-bit LE PCM (`realtimeInput.audio`)、
 *    出力は 24kHz / 16-bit LE PCM (`serverContent.modelTurn.parts[].inlineData`)、
 *    テキストは `inputTranscription` / `outputTranscription`（および `part.text` フォールバック）を想定。
 */

import { base64ToUint8, uint8ToBase64 } from './audio.js';

export const LIVE_MODEL = 'models/gemini-4-live-translate';
export const LIVE_WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/**
 * サーバークローズ理由やエラー文字列からクォータ・レート制限系かどうかを推定する
 */
export function classifyCloseError(code, reason = '') {
  const lower = String(reason || '').toLowerCase();

  if (
    lower.includes('quota') ||
    lower.includes('resource_exhausted') ||
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('limit exceeded')
  ) {
    return {
      kind: 'quota',
      message:
        'Gemini API の無料枠上限またはレート制限に達しました。自動再接続を停止しました。しばらく待つか、別の翻訳手段をご利用ください。',
      partnerMessage: 'API limit reached / Đã đạt giới hạn API',
    };
  }

  if (
    lower.includes('api key') ||
    lower.includes('invalid_argument') ||
    lower.includes('unauthenticated') ||
    lower.includes('permission_denied') ||
    code === 1008
  ) {
    // 1008 はポリシー違反・不正キー・不正setup等で使われることが多い
    if (lower.includes('translation') || lower.includes('target_language') || lower.includes('setup')) {
      return {
        kind: 'setup_rejected',
        message: `セッション設定がAPIに拒否されました（${reason || 'code ' + code}）。自動モード非対応の場合は、左右の「長押しして話す」ボタンをご利用ください。`,
      };
    }
    return {
      kind: 'auth',
      message: `認証または設定エラーが発生しました（${reason || 'code ' + code}）。APIキーやモデル利用可否を確認してください。`,
    };
  }

  return {
    kind: 'network',
    message: `接続が切断されました（code: ${code}${reason ? `, ${reason}` : ''}）。`,
  };
}

function parseSampleRateFromMime(mimeType) {
  if (!mimeType) return 24000;
  const match = String(mimeType).match(/rate=(\d+)/i);
  return match ? Number(match[1]) || 24000 : 24000;
}

export class GeminiLiveClient {
  constructor(callbacks = {}) {
    this.callbacks = {
      onStateChange: callbacks.onStateChange || (() => {}),
      onInputTranscript: callbacks.onInputTranscript || (() => {}),
      onOutputTranscript: callbacks.onOutputTranscript || (() => {}),
      onAudioChunk: callbacks.onAudioChunk || (() => {}),
      onTurnComplete: callbacks.onTurnComplete || (() => {}),
      onGoAway: callbacks.onGoAway || (() => {}),
      onError: callbacks.onError || (() => {}),
      onClose: callbacks.onClose || (() => {}),
    };

    this.ws = null;
    this.isReady = false;
    this.sessionKey = null;
    this.sessionMode = null; // 'single' | 'auto'
    this.pendingAudioBase64 = [];
    this.pendingEndSignal = false;
    this.setupTimeoutId = null;
    this.manualClose = false;
  }

  get connected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.isReady);
  }

  get connecting() {
    return Boolean(this.ws && (this.ws.readyState === WebSocket.CONNECTING || !this.isReady));
  }

  /**
   * セッションを張る（同一設定で接続済みならそのまま再利用）
   * @param {Object} opts
   * @param {string} opts.apiKey
   * @param {'single'|'auto'} opts.mode
   * @param {string} [opts.targetLanguageCode] - mode==='single' のときの翻訳先言語コード
   * @param {string} [opts.leftLangName] - mode==='auto' のときの左側言語名
   * @param {string} [opts.rightLangName] - mode==='auto' のときの右側言語名
   * @param {string} [opts.leftLangCode]
   * @param {string} [opts.rightLangCode]
   */
  connect(opts) {
    const {
      apiKey,
      mode = 'single',
      targetLanguageCode,
      sourceLanguageName,
      targetLanguageName,
      contextText,
      leftLangName,
      rightLangName,
      leftLangCode,
      rightLangCode,
    } = opts;

    if (!apiKey) {
      return Promise.reject(new Error('APIキーが設定されていません。'));
    }

    const nextKey =
      mode === 'single'
        ? `single:${targetLanguageCode}`
        : `auto:${leftLangCode}:${rightLangCode}`;

    // forceNew: Push-to-Talk では毎回セッションを張り替える。
    // Live Translate は連続ストリーミング型で、前ターンの翻訳（文字・音声）が
    // 次ターンの開始後に遅れて流れ続ける（2026-12-04 プローブで実測）。
    // 同じセッションを使い回すと、その残りが次ターンのマイク送信を
    // 再生ガードで止めたり、テキストを汚染したりするため、張り替えて遮断する。
    if (!opts.forceNew && this.ws && this.sessionKey === nextKey) {
      if (this.ws.readyState === WebSocket.OPEN && this.isReady) {
        return Promise.resolve();
      }
      if (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN) {
        return this._connectPromise || Promise.resolve();
      }
    }

    // 既存セッションを閉じて新規接続
    this.disconnect({ silent: true });

    this.sessionKey = nextKey;
    this.sessionMode = mode;
    this.manualClose = false;
    this.isReady = false;
    this.pendingAudioBase64 = [];
    this.pendingEndSignal = false;

    const url = `${LIVE_WS_ENDPOINT}?key=${encodeURIComponent(apiKey)}`;

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const finishReject = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      this.callbacks.onStateChange('connecting');

      let ws;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        this.callbacks.onStateChange('error');
        finishReject(err);
        return;
      }

      this.ws = ws;

      this.setupTimeoutId = setTimeout(() => {
        if (!this.isReady && this.ws === ws) {
          this.disconnect({ silent: true });
          const err = new Error('API接続がタイムアウトしました。通信環境とAPIキーを確認してください。');
          this.callbacks.onError({ kind: 'timeout', message: err.message });
          finishReject(err);
        }
      }, 10000);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        const setupPayload = this._buildSetupPayload({
          mode,
          targetLanguageCode,
          sourceLanguageName,
          targetLanguageName,
          contextText,
          leftLangName,
          rightLangName,
          leftLangCode,
          rightLangCode,
        });
        ws.send(JSON.stringify(setupPayload));
      };

      ws.onmessage = async (event) => {
        if (this.ws !== ws) return;
        try {
          const text = await this._decodeWsMessage(event.data);
          const msg = JSON.parse(text);
          this._handleServerMessage(msg, finishResolve);
        } catch (err) {
          console.error('[GeminiLiveClient] メッセージ解析失敗:', err);
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        // ブラウザの WebSocket error イベントは詳細を持たないため、直後の onclose で分類する
      };

      ws.onclose = (event) => {
        if (this.ws !== ws) return;
        this._clearTimers();
        this.ws = null;
        this.isReady = false;

        if (this.manualClose) {
          this.callbacks.onStateChange('idle');
          finishResolve();
          return;
        }

        const classified = classifyCloseError(event.code, event.reason);
        this.callbacks.onClose({
          code: event.code,
          reason: event.reason,
          ...classified,
        });

        if (!settled) {
          finishReject(new Error(classified.message));
        }
      };
    });

    return this._connectPromise;
  }

  /**
   * 初期 setup フレームの組み立て
   * ※ 仕様未検証箇所についてはファイル先頭コメント参照
   */
  _buildSetupPayload({
    mode,
    targetLanguageCode,
    sourceLanguageName,
    targetLanguageName,
    contextText,
    leftLangName,
    rightLangName,
    leftLangCode,
    rightLangCode,
  }) {
    const setup = {
      model: LIVE_MODEL,
      generationConfig: {
        responseModalities: ['AUDIO'],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };

    if (mode === 'single') {
      // 検証済み（2026-12-04 実機エラーで判明）: translationConfig は setup 直下ではなく
      // generationConfig の中に入れるのが正しいワイヤ形式。
      // setup 直下に置くと "Unknown name \"translationConfig\" at 'setup'" (code 1007) で切断される。
      setup.generationConfig.translationConfig = {
        targetLanguageCode,
        echoTargetLanguage: false,
      };
      // ボタンで選んだ側の言語を話すことをモデルへ明示し、自動判定を寄せる。
      // ネイティブ発音では差が出ないが、訛りのある発話での誤判定を減らす狙い
      // （2026-12-04 プローブ: 言語コード付きで判定結果が返ることも確認）。
      // あわせて直前の会話履歴を渡し、代名詞・話題・口調の文脈を引き継がせる。
      const instructionParts = [];
      if (sourceLanguageName && targetLanguageName) {
        instructionParts.push(
          `The speaker is speaking ${sourceLanguageName}. ` +
            `Translate everything they say into ${targetLanguageName}.`
        );
      }
      if (contextText) {
        instructionParts.push(contextText);
      }
      if (instructionParts.length > 0) {
        setup.systemInstruction = {
          parts: [{ text: instructionParts.join('\n\n') }],
        };
      }
    } else {
      // 未検証: gemini-4-live-translate が 1セッション双方向自動判定を
      // systemInstruction 経由で許容するかは実API検証が必要。
      // 非許容（targetLanguageCode必須）の場合はエラーハンドリングで手動Push-to-Talkへ誘導する。
      setup.systemInstruction = {
        parts: [
          {
            text:
              `You are a simultaneous two-way voice interpreter between ${leftLangName} (${leftLangCode}) ` +
              `and ${rightLangName} (${rightLangCode}). ` +
              `Detect which of the two languages is being spoken and translate naturally into the other language. ` +
              `Speak only the translation without explanations or extra commentary.` +
              (contextText ? `\n\n${contextText}` : ''),
          },
        ],
      };
    }

    return { setup };
  }

  async _decodeWsMessage(data) {
    if (typeof data === 'string') return data;
    if (data instanceof Blob) return await data.text();
    if (data instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(data);
    return String(data);
  }

  _handleServerMessage(msg, onSetupResolve) {
    if (msg.setupComplete || msg.setup_complete) {
      this._clearTimers();
      this.isReady = true;
      this.callbacks.onStateChange('ready');
      this._flushPendingAudio();
      onSetupResolve();
      return;
    }

    if (msg.goAway || msg.go_away) {
      this.callbacks.onGoAway(msg.goAway || msg.go_away);
    }

    const sc = msg.serverContent || msg.server_content;
    if (!sc) return;

    // 入力音声の文字起こし（原文）
    const inputTr = sc.inputTranscription || sc.input_transcription;
    if (inputTr && typeof inputTr.text === 'string' && inputTr.text.length > 0) {
      // languageCode はサーバー側の言語判定結果（例: "vi"）。話者判定に使える
      this.callbacks.onInputTranscript(inputTr.text, {
        languageCode: inputTr.languageCode || inputTr.language_code || null,
      });
    }

    // 出力音声の文字起こし（訳文）
    const outputTr = sc.outputTranscription || sc.output_transcription;
    if (outputTr && typeof outputTr.text === 'string' && outputTr.text.length > 0) {
      this.callbacks.onOutputTranscript(outputTr.text, {
        languageCode: outputTr.languageCode || outputTr.language_code || null,
      });
    }

    // モデル出力（翻訳音声PCMチャンク・およびテキストフォールバック）
    const modelTurn = sc.modelTurn || sc.model_turn;
    if (modelTurn && Array.isArray(modelTurn.parts)) {
      for (const part of modelTurn.parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          this.callbacks.onOutputTranscript(part.text, { isPartText: true });
        }
        const inlineData = part.inlineData || part.inline_data;
        if (inlineData && inlineData.data) {
          const mimeType = inlineData.mimeType || inlineData.mime_type || 'audio/pcm;rate=24000';
          if (mimeType.startsWith('audio/')) {
            const sampleRate = parseSampleRateFromMime(mimeType);
            const pcmBytes = base64ToUint8(inlineData.data);
            this.callbacks.onAudioChunk({ pcmBytes, sampleRate, mimeType });
          }
        }
      }
    }

    if (sc.turnComplete || sc.turn_complete || sc.generationComplete || sc.generation_complete) {
      this.callbacks.onTurnComplete();
    }
  }

  /**
   * 16kHz PCM バイト列を送信（ハンドシェイク中なら一時キューに積んで setupComplete 後に即座にフラッシュ）
   */
  sendAudioPcm16(pcmBytes) {
    const base64 = uint8ToBase64(pcmBytes);
    if (this.connected) {
      this._sendAudioBase64(base64);
    } else if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      // 接続確立までの冒頭発話が欠けないよう最大約3秒分までバッファ
      if (this.pendingAudioBase64.length < 40) {
        this.pendingAudioBase64.push(base64);
      }
    }
  }

  _sendAudioBase64(base64) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // Live API v1beta の推奨形式 `realtimeInput.audio` を使用
    // ※ 未検証: もし古いエンドポイントで拒否される場合は mediaChunks 配列形式への差し替えが必要
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: 'audio/pcm;rate=16000',
            data: base64,
          },
        },
      })
    );
  }

  /**
   * 発話終了シグナルを送信し、サーバー側のバッファをフラッシュして翻訳確定を促す
   */
  sendAudioStreamEnd() {
    if (this.connected) {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audioStreamEnd: true,
          },
        })
      );
    } else if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      this.pendingEndSignal = true;
    }
  }

  _flushPendingAudio() {
    if (!this.connected) return;
    while (this.pendingAudioBase64.length > 0) {
      const b64 = this.pendingAudioBase64.shift();
      this._sendAudioBase64(b64);
    }
    if (this.pendingEndSignal) {
      this.pendingEndSignal = false;
      this.sendAudioStreamEnd();
    }
  }

  disconnect({ silent = false } = {}) {
    this._clearTimers();
    this.pendingAudioBase64 = [];
    this.pendingEndSignal = false;
    this.isReady = false;
    this.sessionKey = null;

    if (this.ws) {
      this.manualClose = true;
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000, 'client disconnect');
      } catch (_e) {
        // ignore
      }
    }
    if (!silent) {
      this.callbacks.onStateChange('idle');
    }
  }

  _clearTimers() {
    if (this.setupTimeoutId) {
      clearTimeout(this.setupTimeoutId);
      this.setupTimeoutId = null;
    }
  }

  /**
   * 設定モーダル用：APIキーと setupComplete の疎通をテストして即座に閉じる
   */
  static async testConnection(apiKey, targetLanguageCode = 'vi') {
    const tester = new GeminiLiveClient();
    try {
      await tester.connect({
        apiKey,
        mode: 'single',
        targetLanguageCode,
      });
      return { ok: true, message: '接続テスト成功（Live API の setupComplete を確認しました）' };
    } catch (err) {
      return { ok: false, message: err.message || '接続テストに失敗しました。' };
    } finally {
      tester.disconnect({ silent: true });
    }
  }
}
