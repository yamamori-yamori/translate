/**
 * Web Audio API による音声入出力モジュール
 * - 入力: マイク音声（任意レート）を 16kHz / 16-bit signed little-endian PCM にダウンサンプリング
 * - 出力: Gemini Live API から返る 24kHz / 16-bit signed little-endian PCM を途切れなく再生
 * - エコー防止: 再生中＋残響マージン（350ms）の間は再生中フラグを立ててマイク送信を停止させる
 */

const TARGET_INPUT_RATE = 16000;
const OUTPUT_PCM_RATE = 24000;
const ECHO_GUARD_MS = 350;

/**
 * Uint8Array -> Base64（大きい配列でもスタックオーバーフローしないチャンク処理）
 */
export function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

/**
 * Base64 -> Uint8Array
 */
export function base64ToUint8(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Float32Array (inputRate) -> Int16Array (16kHz) 線形補間ダウンサンプリング
 */
export function downsampleToInt16(float32Data, inputRate, targetRate = TARGET_INPUT_RATE) {
  if (inputRate === targetRate) {
    const out = new Int16Array(float32Data.length);
    for (let i = 0; i < float32Data.length; i += 1) {
      const s = Math.max(-1, Math.min(1, float32Data[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = inputRate / targetRate;
  const outputLength = Math.max(1, Math.floor(float32Data.length / ratio));
  const out = new Int16Array(outputLength);

  // 単純な間引き・線形補間はエイリアシング（折り返しノイズ）を生んで
  // 音声認識の精度を落とすため、区間平均（ボックスフィルタ）で落とす。
  for (let i = 0; i < outputLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32Data.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let n = 0;
    for (let j = start; j < end; j += 1) {
      sum += float32Data[j];
      n += 1;
    }
    const averaged = n > 0 ? sum / n : float32Data[start] ?? 0;
    const clamped = Math.max(-1, Math.min(1, averaged));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }

  return out;
}

/**
 * Int16Array の RMS（0.0〜1.0）を計算
 */
export function computeRms(int16Data) {
  if (!int16Data || int16Data.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < int16Data.length; i += 1) {
    const norm = int16Data[i] / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / int16Data.length);
}

/**
 * 複数の Uint8Array（PCMチャンク）を1つに連結する
 */
export function concatUint8Arrays(chunks) {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export class AudioEngine {
  constructor({ onPcmChunk, onPlaybackStateChange, onDebug } = {}) {
    this.onPcmChunk = onPcmChunk || (() => {});
    this.onPlaybackStateChange = onPlaybackStateChange || (() => {});
    this.onDebug = onDebug || (() => {});

    this.ctx = null;
    this.workletLoaded = false;

    // マイク入力関連
    this.mediaStream = null;
    this.sourceNode = null;
    this.processorNode = null;
    this.zeroGainNode = null;
    this.isCapturing = false;

    // 再生関連
    this.nextPlayTime = 0;
    this.activeSources = new Set();
    this.isPlaying = false;
    this.isEchoGuarded = false;
    this.echoGuardTimer = null;
  }

  /**
   * ユーザー操作（タップ・長押し等）の中で呼び出し、iOS Safari の AudioContext をアンロックする
   */
  async unlock() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('このブラウザは Web Audio API に対応していません。');
      }
      this.ctx = new AudioCtx();
    }
    // iOS Safari ではマイク停止時などに 'interrupted' 状態にもなるため両方を対象にする。
    // ただし resume() は他のオーディオセッションと競合すると永遠に解決しないことが
    // あるため、1秒で見切って先へ進む（止まったまま「接続中」になるのを防ぐ）。
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      await Promise.race([
        this.ctx.resume(),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }
    return this.ctx;
  }

  /**
   * マイク取得と PCM キャプチャパイプラインの初期化
   * 同時呼び出し（PTT開始と事前初期化の競合など）で二重に走ると、
   * マイクもパイプラインも二重化して音声が二重送信になるため一本化する。
   */
  async ensureMicrophone() {
    if (this._micInitPromise) {
      return this._micInitPromise;
    }
    this._micInitPromise = this._initMicrophone();
    try {
      await this._micInitPromise;
    } finally {
      this._micInitPromise = null;
    }
  }

  async _initMicrophone() {
    if (this.mediaStream) {
      const activeTrack = this.mediaStream.getAudioTracks().find((t) => t.readyState === 'live');
      if (activeTrack) {
        return;
      }
      this.releaseMicrophone();
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'マイクAPIを利用できません。HTTPS（または localhost）で開いているか確認してください。'
      );
    }

    this.onDebug('マイク取得 開始');
    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          // エコー除去だけ残し、ノイズ抑制と自動ゲインは切る。
          // 強い音声加工は音声認識の精度を落とすことがあるため
          // （端末側で一括加工される場合はヒントとして働く）。
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
        throw new Error(
          'マイクが許可されていません。Safariで開いているか確認し、アドレスバー左端のアイコン→' +
            '「Webサイト設定」→マイクを「許可」にしてください（iPhone/iPadのChromeではマイクが使えません）。'
        );
      }
      if (err && err.name === 'NotFoundError') {
        throw new Error('マイクが見つかりませんでした。');
      }
      throw err;
    }

    const liveTrack = this.mediaStream.getAudioTracks()[0];
    this.onDebug(`マイク取得 OK (track=${liveTrack ? liveTrack.readyState : 'なし'})`);

    // AudioContext の用意はマイク取得の後に回す。
    // resume() が競合で固まってもマイク取得自体は先に終わらせるため。
    await this.unlock();
    this.onDebug(`AudioContext state=${this.ctx.state} rate=${this.ctx.sampleRate}`);

    this.sourceNode = this.ctx.createMediaStreamSource(this.mediaStream);
    this.zeroGainNode = this.ctx.createGain();
    this.zeroGainNode.gain.value = 0;

    const handleFloatChunk = (float32Data) => {
      if (!this.isCapturing) return;
      if (!this._chunkLogged) {
        this._chunkLogged = true;
        this.onDebug('PCM受信 開始');
      }
      const pcm16 = downsampleToInt16(float32Data, this.ctx.sampleRate, TARGET_INPUT_RATE);
      const rms = computeRms(pcm16);
      const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
      this.onPcmChunk({ pcm16, bytes, rms, sampleRate: TARGET_INPUT_RATE });
    };

    // AudioWorklet を優先利用し、非対応・読み込み失敗時は ScriptProcessorNode にフォールバック
    if (this.ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        if (!this.workletLoaded) {
          await this.ctx.audioWorklet.addModule('./pcm-worklet.js?v=20261204w');
          this.workletLoaded = true;
        }
        this.onDebug('worklet 読込 OK');
        const workletNode = new AudioWorkletNode(this.ctx, 'pcm-capture-processor');
        workletNode.port.onmessage = (event) => {
          if (event.data instanceof Float32Array) {
            handleFloatChunk(event.data);
          }
        };
        this.processorNode = workletNode;
      } catch (_err) {
        this._setupScriptProcessor(handleFloatChunk);
      }
    } else {
      this._setupScriptProcessor(handleFloatChunk);
    }

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.zeroGainNode);
    this.zeroGainNode.connect(this.ctx.destination);
  }

  _setupScriptProcessor(handleFloatChunk) {
    this.onDebug('ScriptProcessor にフォールバック');
    const bufferSize = 2048;
    const node = this.ctx.createScriptProcessor(bufferSize, 1, 1);
    node.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      // バッファ再利用に備えてコピー
      handleFloatChunk(new Float32Array(input));
    };
    this.processorNode = node;
  }

  async startCapture() {
    // チャンク受付は初期化の完了を待たずに有効化する。
    // 初期化中に話し始めても、ノード接続直後から録音に乗るようにするため。
    this.isCapturing = true;
    try {
      await this.ensureMicrophone();
    } catch (err) {
      this.isCapturing = false;
      throw err;
    }
  }

  stopCapture() {
    // トラック自体を止めてマイクを解放する。
    // 録音セッションが生きていると iOS は再生をイヤホン側（受話口）に
    // 回してしまい、スピーカーから声が聞こえなくなるため。
    this.releaseMicrophone();
  }

  // 再生専用に切り替える: マイク解放に加えて AudioContext も止める。
  // Web Audio のセッションが生きているだけでも iOS が録音系セッションを
  // 維持し、メディア再生がスピーカーへ出ないことがあるため。
  async suspendForPlayback() {
    this.releaseMicrophone();
    if (this.ctx && this.ctx.state === 'running') {
      try {
        await Promise.race([
          this.ctx.suspend(),
          new Promise((resolve) => setTimeout(resolve, 1000)),
        ]);
        this.onDebug(`AudioContext suspended (state=${this.ctx.state})`);
      } catch (_e) {
        // ignore
      }
    }
  }

  /**
   * マイクのハードウェアリソースを完全解放（アイドル自動休止時など）
   */
  releaseMicrophone() {
    this.isCapturing = false;
    if (this.processorNode) {
      try {
        this.processorNode.disconnect();
      } catch (_e) {
        // ignore
      }
      this.processorNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch (_e) {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.zeroGainNode) {
      try {
        this.zeroGainNode.disconnect();
      } catch (_e) {
        // ignore
      }
      this.zeroGainNode = null;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }
  }

  /**
   * 24kHz Int16 LE PCM（Uint8Array）を再生キューへ追加し、途切れなく再生する
   */
  async enqueuePcm24k(pcmBytes, sampleRate = OUTPUT_PCM_RATE) {
    if (!pcmBytes || pcmBytes.byteLength < 2) return;
    await this.unlock();

    // 2バイト境界に揃えて Int16 Little-Endian として Float32 に変換
    const sampleCount = Math.floor(pcmBytes.byteLength / 2);
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
    const float32 = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      float32[i] = view.getInt16(i * 2, true) / 32768;
    }

    const audioBuffer = this.ctx.createBuffer(1, sampleCount, sampleRate);
    audioBuffer.copyToChannel(float32, 0);

    const source = this.ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.ctx.destination);

    const now = this.ctx.currentTime;
    // 翻訳音声はモデルから小分けに、再生速度より遅れて届くことがある（実測: 0.25秒の
    // 音声が約0.45秒間隔）。即時再生すると継ぎ目でブツ切れに聞こえるため、
    // 再生が途切れた状態からの開始時は 0.35 秒だけ溜めてから流し、後続を継ぎ目なく繋ぐ。
    const startAt =
      this.nextPlayTime > now ? this.nextPlayTime : now + 0.35;
    this.nextPlayTime = startAt + audioBuffer.duration;

    if (this.echoGuardTimer) {
      clearTimeout(this.echoGuardTimer);
      this.echoGuardTimer = null;
    }

    this.activeSources.add(source);
    this._updatePlaybackFlags(true, true);

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.nextPlayTime = 0;
        // 再生終了直後の残響をマイクが拾わないよう短時間ミュートを維持する
        this._updatePlaybackFlags(false, true);
        this.echoGuardTimer = setTimeout(() => {
          this.echoGuardTimer = null;
          if (this.activeSources.size === 0) {
            this._updatePlaybackFlags(false, false);
          }
        }, ECHO_GUARD_MS);
      }
    };

    source.start(startAt);
  }

  /**
   * 保存済み PCM バッファ（会話履歴の「もう一度再生」用）を再生する
   */
  async replayPcm24k(pcmBytes) {
    this.stopPlayback();
    await this.enqueuePcm24k(pcmBytes, OUTPUT_PCM_RATE);
  }

  /**
   * 再生中の音声を即座に停止（ユーザーが手動ボタンを押した際の割り込みなど）
   */
  stopPlayback() {
    if (this.echoGuardTimer) {
      clearTimeout(this.echoGuardTimer);
      this.echoGuardTimer = null;
    }
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
      } catch (_e) {
        // ignore
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
    this._updatePlaybackFlags(false, false);
  }

  _updatePlaybackFlags(isPlaying, isEchoGuarded) {
    const changed = this.isPlaying !== isPlaying || this.isEchoGuarded !== isEchoGuarded;
    this.isPlaying = isPlaying;
    this.isEchoGuarded = isEchoGuarded;
    if (changed) {
      this.onPlaybackStateChange({ isPlaying, isEchoGuarded });
    }
  }
}
