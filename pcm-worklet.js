/**
 * AudioWorkletProcessor: マイク入力（Float32, 端末ネイティブのサンプルレート）を
 * 一定フレームごとにメインスレッドへ渡す軽量プロセッサ。
 * 16kHz へのリサンプリングと Int16 PCM 変換はメインスレッド（audio.js）で行う。
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(2048);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) {
      return true;
    }

    const channel = input[0];
    let readIndex = 0;

    while (readIndex < channel.length) {
      const remaining = this._buffer.length - this._offset;
      const toCopy = Math.min(remaining, channel.length - readIndex);
      this._buffer.set(channel.subarray(readIndex, readIndex + toCopy), this._offset);
      this._offset += toCopy;
      readIndex += toCopy;

      if (this._offset >= this._buffer.length) {
        const chunk = this._buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this._buffer = new Float32Array(2048);
        this._offset = 0;
      }
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
