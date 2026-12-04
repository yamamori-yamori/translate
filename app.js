/**
 * Live Translator メインアプリケーション
 * - 横画面・左右2分割（左＝相手側・デフォルトベトナム語 / 右＝自分側・デフォルト日本語）
 * - 大きな Push-to-Talk ボタン（押している間だけ録音、最優先で方向確定）
 * - 自動話者判定モード ON/OFF（クライアント側簡易VADで無音送信を抑制）
 * - 再生中のマイク自動ミュート（エコー・無限ループ防止）
 * - 会話履歴（二カ国語表示：訳文を大きく・原文を小さく、音声再再生、全消去）
 * - APIキーは localStorage にのみ保存、XSS対策のため innerHTML 不使用
 */

import { AudioEngine, concatUint8Arrays } from './audio.js?v=20261204q';
import {
  ALL_LANGUAGES,
  PINNED_LANGUAGES,
  findLanguage,
  getPttLabel,
  guessLanguageSide,
} from './languages.js?v=20261204q';
import { GeminiLiveClient } from './live-client.js?v=20261204q';

// ストレージキー
const STORAGE_KEYS = {
  apiKey: 'live_translator_gemini_api_key',
  privacyAck: 'live_translator_privacy_ack',
  leftLang: 'live_translator_lang_left',
  rightLang: 'live_translator_lang_right',
  rotateLeft: 'live_translator_rotate_left',
  autoplay: 'live_translator_autoplay',
  history: 'live_translator_history_v1',
};

// 節約・安定性パラメータ
const IDLE_TIMEOUT_MS = 60_000; // 60秒無操作・無音で自動休止（無料枠・バッテリー節約）
const MAX_AUDIO_HISTORY = 25;   // 再再生用PCMを保持する最大ターン数
const MAX_TEXT_HISTORY = 80;    // 画面保持する最大テキスト履歴数
const MAX_RECONNECT_ATTEMPTS = 3;

// 自動モード用クライアント側VADしきい値
const VAD_RMS_THRESHOLD = 0.018;
const VAD_SILENCE_END_MS = 1000;
const VAD_PREROLL_CHUNKS = 3; // 話し始めの頭切れ防止（約250-350ms）

const STATUS_LABELS = {
  idle: '待機',
  connecting: 'マイク起動中',
  ready: '待機中',
  recording: '録音中',
  listening: '聞取中',
  translating: '翻訳中',
  playing: '再生中',
  reconnecting: '再接続',
  offline: '圏外',
  quota: '上限',
  error: 'エラー',
};

// DOM参照
const el = {
  portraitBanner: document.getElementById('portrait-banner'),
  alertBanner: document.getElementById('alert-banner'),
  alertText: document.getElementById('alert-text'),
  alertCloseBtn: document.getElementById('alert-close-btn'),

  langLeft: document.getElementById('lang-left'),
  langRight: document.getElementById('lang-right'),
  badgeLeft: document.getElementById('badge-left'),
  historyChat: document.getElementById('history-chat'),
  emptyChat: document.getElementById('empty-chat'),
  emptyLeftMain: document.getElementById('empty-left-main'),

  pttLeft: document.getElementById('ptt-left'),
  pttLeftLabel: document.getElementById('ptt-left-label'),
  pttRight: document.getElementById('ptt-right'),
  pttRightLabel: document.getElementById('ptt-right-label'),

  statusDot: document.getElementById('status-dot'),
  statusLabel: document.getElementById('status-label'),
  autoModeBtn: document.getElementById('auto-mode-btn'),
  autoModeState: document.getElementById('auto-mode-state'),
  micMeterFill: document.getElementById('mic-meter-fill'),

  debugBtn: document.getElementById('debug-btn'),
  debugLog: document.getElementById('debug-log'),
  debugRev: document.getElementById('debug-rev'),
  waitToast: document.getElementById('wait-toast'),
  clearHistoryBtn: document.getElementById('clear-history-btn'),
  settingsBtn: document.getElementById('settings-btn'),
  settingsModal: document.getElementById('settings-modal'),
  settingsCloseBtn: document.getElementById('settings-close-btn'),
  apiKeyInput: document.getElementById('api-key-input'),
  toggleKeyVisBtn: document.getElementById('toggle-key-vis-btn'),
  privacyAckCheckbox: document.getElementById('privacy-ack-checkbox'),
  saveKeyBtn: document.getElementById('save-key-btn'),
  testKeyBtn: document.getElementById('test-key-btn'),
  deleteKeyBtn: document.getElementById('delete-key-btn'),
  keyTestStatus: document.getElementById('key-test-status'),
  autoplayCheckbox: document.getElementById('autoplay-checkbox'),
  rotateLeftCheckbox: document.getElementById('rotate-left-checkbox'),
};

// アプリ状態
const state = {
  apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || '',
  privacyAck: localStorage.getItem(STORAGE_KEYS.privacyAck) === '1',
  leftLang: localStorage.getItem(STORAGE_KEYS.leftLang) || 'vi',
  rightLang: localStorage.getItem(STORAGE_KEYS.rightLang) || 'ja',
  rotateLeft: localStorage.getItem(STORAGE_KEYS.rotateLeft) === '1',
  autoplay: localStorage.getItem(STORAGE_KEYS.autoplay) !== '0',

  autoMode: false,
  pttSide: null, // 'left' | 'right' | null
  lastSpeakerSide: null,
  status: 'idle',

  // Live Translate は turnComplete を送らない（2026-12-04 実測）ため、
  // サーバー応答の静穏でターンを確定する。その最終応答時刻と監視タイマ。
  lastServerActivityAt: 0,
  responseWaitSince: 0,
  quietFinalizeTimer: null,

  // 進行中のターン（ストリーミング表示用）
  currentTurn: null,
  // 確定済み会話履歴
  history: [],
  // メモリ上の再再生PCMバッファ（id -> Uint8Array）
  audioBuffers: new Map(),

  // 自動モードVAD状態
  vadSpeaking: false,
  vadLastVoiceAt: 0,
  vadPreRoll: [],

  // タイマー・再接続・WakeLock
  idleTimerId: null,
  reconnectTimerId: null,
  reconnectAttempts: 0,
  wakeLock: null,
  needsReconnectOnTurnEnd: false,
};

// 動作ログ（🐛ボタンで表示。不調時の切り分け用）
const debugLines = [];
function logDebug(msg) {
  const time = new Date().toLocaleTimeString('ja-JP', { hour12: false });
  debugLines.push(`${time} ${msg}`);
  if (debugLines.length > 14) {
    debugLines.shift();
  }
  if (el.debugLog) {
    el.debugLog.textContent = debugLines.join('\n');
  }
  console.log('[debug]', msg);
}

function showWaitToast() {
  if (el.waitToast) {
    el.waitToast.hidden = false;
  }
}

function hideWaitToast() {
  if (el.waitToast) {
    el.waitToast.hidden = true;
  }
}

// オーディオ & Live API クライアント初期化
const audio = new AudioEngine({
  onPcmChunk: handleMicPcmChunk,
  onPlaybackStateChange: handlePlaybackStateChange,
  onDebug: logDebug,
});

const liveClient = new GeminiLiveClient({
  onStateChange: handleLiveStateChange,
  onInputTranscript: handleInputTranscript,
  onOutputTranscript: handleOutputTranscript,
  onAudioChunk: handleOutputAudioChunk,
  onTurnComplete: handleTurnComplete,
  onGoAway: () => {
    state.needsReconnectOnTurnEnd = true;
  },
  onError: (err) => {
    setStatus('error');
    showAlert(err.message);
  },
  onClose: handleLiveClose,
});

// ============================================================================
// 初期化
// ============================================================================
function init() {
  populateLanguageSelect(el.langLeft, state.leftLang);
  populateLanguageSelect(el.langRight, state.rightLang);
  updateLanguageLabels();
  applyRotationSetting();
  loadSavedHistory();
  renderHistory();
  syncSettingsForm();
  bindEvents();
  checkOrientationBanner();
  if (el.debugRev) {
    el.debugRev.textContent = 'rev 20261204q';
  }
  logDebug('アプリ起動 v20261204q');
  refreshDeviceVoices();
  try {
    if (window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = refreshDeviceVoices;
    }
  } catch (_e) {
    // ignore
  }

  // マイク許可が既に下りている端末では、開いた時点で初期化を済ませておく
  // （初回の録音が初期化待ちで消えるのを防ぐ）
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions
      .query({ name: 'microphone' })
      .then((perm) => {
        if (perm.state === 'granted') {
          logDebug('マイク許可済みのため自動で初期化');
          audio
            .startCapture()
            .then(() => {
              state.captureReady = true;
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }

  // 初回起動時（APIキー未保存）は設定モーダルを表示
  if (!state.apiKey) {
    openSettingsModal();
  }
}

function populateLanguageSelect(selectEl, selectedCode) {
  selectEl.textContent = '';

  const pinnedGroup = document.createElement('optgroup');
  pinnedGroup.label = 'よく使う言語';
  for (const lang of PINNED_LANGUAGES) {
    pinnedGroup.appendChild(createLangOption(lang));
  }
  selectEl.appendChild(pinnedGroup);

  const pinnedCodes = new Set(PINNED_LANGUAGES.map((l) => l.code));
  const otherGroup = document.createElement('optgroup');
  otherGroup.label = 'その他の言語';
  for (const lang of ALL_LANGUAGES) {
    if (!pinnedCodes.has(lang.code)) {
      otherGroup.appendChild(createLangOption(lang));
    }
  }
  selectEl.appendChild(otherGroup);

  selectEl.value = selectedCode;
}

function createLangOption(lang) {
  const opt = document.createElement('option');
  opt.value = lang.code;
  opt.textContent =
    lang.nativeName === lang.jaName
      ? lang.nativeName
      : `${lang.nativeName} (${lang.jaName})`;
  return opt;
}

function updateLanguageLabels() {
  const leftLabel = getPttLabel(state.leftLang);
  const rightLabel = getPttLabel(state.rightLang);
  el.pttLeftLabel.textContent = leftLabel;
  el.pttRightLabel.textContent = rightLabel;
  el.emptyLeftMain.textContent = leftLabel;
}

function applyRotationSetting() {
  // 1カラムのチャット表示では回転表示は行わない（設定値の互換のため関数は残す）
}

function syncSettingsForm() {
  el.apiKeyInput.value = state.apiKey;
  el.privacyAckCheckbox.checked = state.privacyAck;
  el.autoplayCheckbox.checked = state.autoplay;
  if (el.rotateLeftCheckbox) {
    el.rotateLeftCheckbox.checked = state.rotateLeft;
  }
}

// ============================================================================
// イベント登録
// ============================================================================
// ページへの最初のタップでマイクと AudioContext を先に起動しておく。
// 長押し（PTT）の初回は、マイク許可ダイアログや音声初期化に押下が消費されて
// 発話が入らないことがある（自動ボタンはタップ式なので先に押すと初期化が済む、
// という実機での回避策があった）。どのボタンでも、最初のタップで初期化を済ませる。
function primeAudioOnce() {
  // 最初のタップでマイク初期化と再生許可取りを済ませ、
  // 最初のボタン押下が初期化で消費されないようにする
  primeSpeechPlayer();
  // 端末TTSもジェスチャ内で一度温めておく（無音の発話）
  try {
    const warm = new SpeechSynthesisUtterance(' ');
    warm.volume = 0;
    window.speechSynthesis?.speak(warm);
    logDebug('端末TTS プライム実行');
  } catch (_e) {
    // ignore
  }
  audio.startCapture().catch(() => {
    // 許可が得られない場合は何もしない（実際に使う時に改めてエラー表示される）
  });
}

function bindEvents() {
  document.addEventListener('pointerdown', primeAudioOnce, { once: true });
  // 言語選択
  el.langLeft.addEventListener('change', () => {
    state.leftLang = el.langLeft.value;
    localStorage.setItem(STORAGE_KEYS.leftLang, state.leftLang);
    updateLanguageLabels();
    onLanguageChanged();
  });

  el.langRight.addEventListener('change', () => {
    state.rightLang = el.langRight.value;
    localStorage.setItem(STORAGE_KEYS.rightLang, state.rightLang);
    updateLanguageLabels();
    onLanguageChanged();
  });

  // Push-to-Talk（左＝相手側、右＝自分側）
  bindPttButton(el.pttLeft, 'left');
  bindPttButton(el.pttRight, 'right');

  // 自動話者判定モード ON/OFF
  // 自動ボタンは廃止（端末STT方式では自動モードなし）。要素が無い前提でガード
  if (el.autoModeBtn) {
    el.autoModeBtn.addEventListener('click', toggleAutoMode);
  }

  // 履歴消去・設定モーダル（自分側のみ）
  el.debugBtn.addEventListener('click', () => {
    el.debugLog.hidden = !el.debugLog.hidden;
    if (el.debugRev) {
      el.debugRev.hidden = el.debugLog.hidden;
    }
  });

  el.clearHistoryBtn.addEventListener('click', () => {
    if (state.history.length === 0 && !state.currentTurn) return;
    if (window.confirm('会話履歴をすべて消去しますか？')) {
      clearHistory();
    }
  });

  el.settingsBtn.addEventListener('click', openSettingsModal);
  el.settingsCloseBtn.addEventListener('click', closeSettingsModal);
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });

  // APIキー表示切替・保存・接続テスト・削除
  el.toggleKeyVisBtn.addEventListener('click', () => {
    const isHidden = el.apiKeyInput.type === 'password';
    el.apiKeyInput.type = isHidden ? 'text' : 'password';
    el.toggleKeyVisBtn.textContent = isHidden ? '隠す' : '表示';
  });

  el.saveKeyBtn.addEventListener('click', saveApiKeyFromModal);
  el.testKeyBtn.addEventListener('click', testApiKeyFromModal);
  el.deleteKeyBtn.addEventListener('click', deleteApiKeyFromModal);

  el.autoplayCheckbox.addEventListener('change', () => {
    state.autoplay = el.autoplayCheckbox.checked;
    localStorage.setItem(STORAGE_KEYS.autoplay, state.autoplay ? '1' : '0');
  });

  if (el.rotateLeftCheckbox) {
    el.rotateLeftCheckbox.addEventListener('change', () => {
      state.rotateLeft = el.rotateLeftCheckbox.checked;
      localStorage.setItem(STORAGE_KEYS.rotateLeft, state.rotateLeft ? '1' : '0');
      applyRotationSetting();
    });
  }

  el.alertCloseBtn.addEventListener('click', hideAlert);

  // 画面向き・ネットワーク復帰・バックグラウンド復帰
  window.addEventListener('resize', checkOrientationBanner);
  window.addEventListener('orientationchange', checkOrientationBanner);

  window.addEventListener('offline', () => {
    setStatus('offline');
    showAlert('オフラインになりました。電波が回復すると自動復帰します。');
  });

  window.addEventListener('online', () => {
    hideAlert();
    if (state.autoMode) {
      startAutoSession().catch((err) => showAlert(err.message));
    } else {
      setStatus('idle');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (state.autoMode && !liveClient.connected && navigator.onLine) {
        startAutoSession().catch((err) => showAlert(err.message));
      }
      if (state.autoMode) {
        requestWakeLock();
      }
    }
  });
}

function bindPttButton(buttonEl, side) {
  // iOS Safari 等で長押しコンテキストメニューが出ないように抑制
  buttonEl.addEventListener('contextmenu', (e) => e.preventDefault());

  buttonEl.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.button !== undefined && e.button !== 0) return;
    if (state.pttSide && state.pttSide !== side) return;
    try {
      buttonEl.setPointerCapture(e.pointerId);
    } catch (_err) {
      // ignore
    }
    startPushToTalk(side);
  });

  const endHandler = (e) => {
    if (state.pttSide !== side) return;
    e.preventDefault();
    stopPushToTalk(side);
  };

  buttonEl.addEventListener('pointerup', endHandler);
  buttonEl.addEventListener('pointercancel', endHandler);
  buttonEl.addEventListener('lostpointercapture', endHandler);
}

// ============================================================================
// Push-to-Talk（手動：最優先で方向確定）
// ============================================================================
async function startPushToTalk(side) {
  logDebug(`▼ ${side} 押下`);
  if (!ensureApiKeyReady()) return;

  hideAlert();
  clearIdleTimer();

  // 再生中なら即座に停止して話し始められるようにする
  audio.stopPlayback();
  stopSpeech();

  state.pttSide = side;
  state.recStartRetried = false;
  state.vadSpeaking = false;
  state.vadPreRoll = [];

  const targetLang = side === 'left' ? state.rightLang : state.leftLang;
  const sourceLang = side === 'left' ? state.leftLang : state.rightLang;

  updatePttUi(side, true);
  // マイク初期化が終わるまでは「接続中」表示にする。押した瞬間はまだ
  // マイクが生きておらず、その間の発話は入らないため、話し始めの合図を明確にする
  setStatus('connecting');

  // 新規ターンを作成
  state.currentTurn = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    speaker: side,
    sourceLang,
    targetLang,
    sourceText: '',
    targetText: '',
    audioChunks: [],
    micChunks: [],
    micBytes: 0,
    hasOutputTranscript: false,
    timestamp: Date.now(),
  };
  renderHistory();

  if (!state.captureReady) {
    showWaitToast();
  }

  try {
    // マイク録音を開始（初期化済みなら即座に返る）。
    // 録音した音声はボタンを離した時点で Gemini に送って文字起こしする。
    // 開始が固まったまま「接続中」で止まらないよう、5秒で見切って知らせる。
    state.startCapturePromise = Promise.race([
      audio.startCapture(),
      new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                'マイクの開始がタイムアウトしました。ページを再読み込みしてから試してください。'
              )
            ),
          5000
        )
      ),
    ]);
    await state.startCapturePromise;
    state.captureReady = true;
    hideWaitToast();
    logDebug('録音開始 OK');
    setStatus('recording');
    requestWakeLock().catch(() => {});
  } catch (err) {
    hideWaitToast();
    logDebug(`録音開始 エラー: ${err.message || err}`);
    stopPushToTalk(side, { abort: true });
    setStatus('error');
    showAlert(err.message || 'マイクの起動に失敗しました。');
  }
}

async function stopPushToTalk(side, { abort = false } = {}) {
  if (state.pttSide !== side) return;
  state.pttSide = null;
  updatePttUi(side, false);
  updateMicMeter(0);

  const turn = state.currentTurn;

  if (abort) {
    hideWaitToast();
    if (turn && state.currentTurn === turn) {
      state.currentTurn = null;
    }
    renderHistory();
    return;
  }

  // 初回などマイク初期化が終わる前に離した場合、初期化の完了を待ってから
  // 録音データを見る（待たないと「最初の録音」が無言で捨てられてしまう）
  if (state.startCapturePromise) {
    try {
      await state.startCapturePromise;
    } catch (_err) {
      // 開始エラー時は下の「データなし」判定に落ちる
    }
    state.startCapturePromise = null;
  }
  hideWaitToast();

  if (!turn) {
    setStatus('ready');
    resetIdleTimer();
    return;
  }

  logDebug(`離した: 録音データ ${turn.micBytes || 0} bytes`);

  // 録音が短すぎる（≒無音の）ターンは破棄する
  if (!turn.micChunks || turn.micBytes < 32000 * 0.4) {
    if (state.currentTurn === turn) {
      state.currentTurn = null;
    }
    setStatus('ready');
    renderHistory();
    resetIdleTimer();
    return;
  }

  // キャプチャ自体は止めない（止めると iOS のオーディオセッションが切り替わり
  // 再生や次の録音開始が不安定になるため、チャンクを捨てる方式で「止めた」扱いにする）
  setStatus('translating');
  void processRecordedTurn(turn);
  resetIdleTimer();
}

// 録音済みターンの文字起こし→翻訳→読み上げ
async function processRecordedTurn(turn) {
  let transcript = '';
  let pcm = null;
  try {
    pcm = concatUint8Arrays(turn.micChunks);
    turn.micChunks = [];
    turn.micBytes = 0;
    // まず文字起こし+翻訳の一括処理を試す（往復1回分速い）
    logDebug(`音声 送信 (${pcm.length} bytes)`);
    const startedAt = Date.now();
    const combined = await transcribeAndTranslateWithGemini(
      pcm,
      turn.sourceLang,
      turn.targetLang
    ).catch(() => null);
    if (combined && combined.source) {
      logDebug(
        `文字起こし+翻訳 OK (${Date.now() - startedAt}ms): ` +
          `「${combined.source.slice(0, 30)}」→「${combined.translation.slice(0, 30)}」`
      );
      turn.sourceText = combined.source;
      turn.targetText = combined.translation;
      renderHistory();
      await speakTurn(turn);
      return;
    }
    if (combined) {
      // 音声は届いたが発話なし
      transcript = '';
    } else {
      // 一括処理が使えない場合は従来の2段処理へ
      transcript = await transcribeAudioWithGemini(pcm, turn.sourceLang);
      logDebug(`文字起こし OK: 「${transcript.slice(0, 30)}」`);
    }
  } catch (err) {
    logDebug(`文字起こし エラー: ${err.message || err}`);
    showAlert(err.message || '文字起こしに失敗しました。');
    setStatus('error');
    completeTurn(turn);
    if (!state.pttSide) {
      setStatus('ready');
    }
    return;
  }

  if (!transcript) {
    // 聞き取れなかったターンは破棄
    if (state.currentTurn === turn) {
      state.currentTurn = null;
    }
    setStatus('ready');
    renderHistory();
    return;
  }

  turn.sourceText = transcript;
  renderHistory();
  await processTurn(turn);
}

// 録音音声（16kHz PCM）を Gemini で文字起こしする
async function transcribeAudioWithGemini(pcmBytes, sourceLang) {
  const srcName = findLanguage(sourceLang).nativeName;
  const wavBytes = pcmToWavBytes(pcmBytes, 16000);
  const data = await geminiGenerate('gemini-3.5-flash', {
    contents: [
      {
        parts: [
          {
            text:
              `Transcribe the spoken ${srcName} in this audio exactly as it was said. ` +
              'Output only the transcription text. If there is no speech, output nothing.',
          },
          {
            inlineData: {
              mimeType: 'audio/wav',
              data: bytesToBase64(wavBytes),
            },
          },
        ],
      },
    ],
    generationConfig: { temperature: 0 },
  });
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('').trim();
}

// 文字起こしと翻訳を1回の呼び出しでまとめて行う（往復を1回減らして高速化）。
// 実測では文字起こし単体とほぼ同時間で両方返ってくる（2026-12-04 計測）。
// JSONとして読めなかった場合は null を返し、呼び出し側が従来の2段処理に戻す。
async function transcribeAndTranslateWithGemini(pcmBytes, sourceLang, targetLang) {
  const srcName = findLanguage(sourceLang).nativeName;
  const tgtName = findLanguage(targetLang).nativeName;
  const context = buildContextText();
  const wavBytes = pcmToWavBytes(pcmBytes, 16000);
  const data = await geminiGenerate('gemini-3.5-flash', {
    contents: [
      {
        parts: [
          {
            text:
              `This audio is a person speaking ${srcName} in a face-to-face travel ` +
              `conversation in Vietnam (hotels, taxis, restaurants, shopping). ` +
              `Transcribe it exactly as said, then translate it into natural spoken ${tgtName}. ` +
              `Respond with JSON only: {"source": "<transcription>", "translation": "<translation>"}. ` +
              `No explanations, no romaji/pinyin annotations. ` +
              `If there is no speech, set "source" to "".` +
              (context ? `\n\n${context}` : ''),
          },
          {
            inlineData: {
              mimeType: 'audio/wav',
              data: bytesToBase64(wavBytes),
            },
          },
        ],
      },
    ],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
  });
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const raw = parts.map((p) => p.text || '').join('').trim();
  try {
    const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    if (typeof parsed.source === 'string' && typeof parsed.translation === 'string') {
      const source = parsed.source.trim();
      const translation = parsed.translation.trim();
      if (!source || translation) {
        return { source, translation };
      }
    }
  } catch (_e) {
    // JSONとして読めない場合は null（従来処理へフォールバック）
  }
  return null;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// ============================================================================
// 端末STT → テキスト翻訳 → TTS のパイプライン
// （Live Translate の聞き取りが弱い言語でも、端末の専用音声認識で原文を正確にする）
// ============================================================================
const SPEECH_LANG_MAP = {
  ja: 'ja-JP',
  vi: 'vi-VN',
  en: 'en-US',
  ko: 'ko-KR',
  th: 'th-TH',
  fr: 'fr-FR',
  de: 'de-DE',
  es: 'es-ES',
  it: 'it-IT',
  pt: 'pt-BR',
  ru: 'ru-RU',
  id: 'id-ID',
  ms: 'ms-MY',
  fil: 'fil-PH',
};

function speechLangCode(code) {
  return SPEECH_LANG_MAP[code] || code;
}

function startRecognition(sourceLang) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    showAlert('このブラウザは音声認識に対応していません。Safariで開いてください。');
    return;
  }

  const rec = new SR();
  rec.lang = speechLangCode(sourceLang);
  rec.interimResults = true;
  rec.continuous = true;
  rec.maxAlternatives = 1;

  state.recognition = rec;
  state.recFinalText = '';
  state.recRestarts = 0;
  state.recStarted = false;

  rec.onstart = () => {
    state.recStarted = true;
    if (state.recStartTimer) {
      clearTimeout(state.recStartTimer);
      state.recStartTimer = null;
    }
    if (state.pttSide) {
      setStatus('recording');
    }
  };

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (result.isFinal) {
        state.recFinalText += result[0].transcript;
      } else {
        interim += result[0].transcript;
      }
    }
    if (state.currentTurn) {
      state.currentTurn.sourceText = (state.recFinalText + interim).trim();
      renderHistory();
    }
  };

  rec.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      showAlert(
        '音声認識が許可されていません。iPhoneの設定で「音声入力」と音声認識を許可してください' +
          '（設定 → 一般 → キーボード → 音声入力を有効化、もこのサイトのマイク許可を確認）。'
      );
      return;
    }
    if (event.error === 'aborted' || event.error === 'no-speech') {
      return;
    }
    // 原因切り分けのため、それ以外のエラーは名前を出して知らせる
    showAlert(`音声認識が止まりました（${event.error}）。もう一度試してください。`);
  };

  rec.onend = () => {
    // 押下中なのに認識が勝手に終わったら再開する（iOSは無音で勝手に止まることがある）
    if (state.pttSide && state.recognition === rec && state.recRestarts < 30) {
      state.recRestarts += 1;
      try {
        rec.start();
      } catch (_err) {
        // ignore
      }
      return;
    }
    // 停止待ち（stopRecognition）があれば解く
    if (state._recEndResolve) {
      state._recEndResolve();
    }
  };

  try {
    rec.start();
  } catch (_err) {
    // ignore（多重startなど）
  }

  // 起動ウォッチドッグ: onstart が来ないままなら1回だけ認識を張り直す
  if (state.recStartTimer) {
    clearTimeout(state.recStartTimer);
  }
  state.recStartTimer = setTimeout(() => {
    state.recStartTimer = null;
    if (
      state.pttSide &&
      state.recognition === rec &&
      !state.recStarted &&
      !state.recStartRetried
    ) {
      state.recStartRetried = true;
      state.recognition = null;
      try {
        rec.stop();
      } catch (_err) {
        // ignore
      }
      startRecognition(sourceLang);
    }
  }, 1600);
}

// 認識を止め、終了（onend）まで待つ Promise を返す。
// iOS では確定テキストが stop() の後に非同期で届くため、呼び出し側は
// この Promise を待ってから原文を読む必要がある（即読むと空になる）。
function stopRecognition() {
  if (state.recStartTimer) {
    clearTimeout(state.recStartTimer);
    state.recStartTimer = null;
  }
  const rec = state.recognition;
  state.recognition = null;
  if (!rec) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (state._recEndResolve === finish) {
        state._recEndResolve = null;
      }
      resolve();
    };
    state._recEndResolve = finish;
    setTimeout(finish, 1500);
    try {
      rec.stop();
    } catch (_err) {
      finish();
    }
  });
}

// ============================================================================
// 読み上げ再生（WAV + <audio> 要素）
// Web Audio 経由だと、音声認識で使った iOS のオーディオセッションの影響で
// 「訳文は出たのに声が出ない」ことがあるため、メディア再生の経路で鳴らす。
// ============================================================================
const speechPlayer = new Audio();
let speechObjectUrl = null;

function pcmToWavBytes(pcmBytes, sampleRate) {
  const dataLength = pcmBytes.length - (pcmBytes.length % 2);
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);
  new Uint8Array(buffer, 44).set(pcmBytes.subarray(0, dataLength));
  return new Uint8Array(buffer);
}

function pcmToWavBlob(pcmBytes, sampleRate) {
  return new Blob([pcmToWavBytes(pcmBytes, sampleRate)], { type: 'audio/wav' });
}

speechPlayer.addEventListener('playing', () => {
  logDebug('再生 開始');
  setTimeout(() => {
    logDebug(
      `再生確認 t=${speechPlayer.currentTime.toFixed(2)} paused=${speechPlayer.paused} ` +
        `vol=${speechPlayer.volume} muted=${speechPlayer.muted}`
    );
  }, 600);
});
speechPlayer.addEventListener('error', () =>
  logDebug(`再生 エラー: ${speechPlayer.error ? speechPlayer.error.message : '不明'}`)
);

function playSpeechPcm(pcmBytes, sampleRate = 24000) {
  const blob = pcmToWavBlob(pcmBytes, sampleRate);
  if (speechObjectUrl) {
    URL.revokeObjectURL(speechObjectUrl);
  }
  speechObjectUrl = URL.createObjectURL(blob);
  speechPlayer.src = speechObjectUrl;
  const playPromise = speechPlayer.play();
  if (playPromise && typeof playPromise.then === 'function') {
    playPromise
      .then(() => logDebug('再生 play() 成功'))
      .catch((err) => logDebug(`再生 play() 拒否: ${err.name || err}`));
  }
  return playPromise;
}

function stopSpeech() {
  try {
    speechPlayer.pause();
  } catch (_err) {
    // ignore
  }
  try {
    window.speechSynthesis?.cancel();
  } catch (_err) {
    // ignore
  }
}

// 押下ジェスチャ内で一度だけ無音を再生し、再生用要素を iOS に許可させる
// （ジェスチャ外の play() は無音で弾かれることがあるための保険）
function primeSpeechPlayer() {
  try {
    if (speechPlayer.dataset.primed === '1') return;
    speechPlayer.dataset.primed = '1';
    const silentBlob = pcmToWavBlob(new Uint8Array(4800), 24000);
    if (speechObjectUrl) {
      URL.revokeObjectURL(speechObjectUrl);
    }
    speechObjectUrl = URL.createObjectURL(silentBlob);
    speechPlayer.src = speechObjectUrl;
    logDebug('再生要素 プライム実行');
    speechPlayer.play().catch(() => {});
  } catch (_err) {
    // ignore
  }
}

function base64ToBytesLocal(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function geminiGenerate(model, body) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(state.apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) {
    const err = new Error(`Gemini APIエラー (${res.status})`);
    err.status = res.status;
    // 429 の場合は本文に再試行までの目安（retryDelay）が入っていることがある
    try {
      const bodyText = await res.text();
      const match = bodyText.match(/"retryDelay"\s*:\s*"([\d.]+)s"/);
      if (match) {
        err.retryAfterMs = Math.ceil(parseFloat(match[1]) * 1000);
      }
    } catch (_e) {
      // ignore
    }
    throw err;
  }
  return res.json();
}

async function translateTextWithGemini(text, sourceLang, targetLang) {
  const srcName = findLanguage(sourceLang).nativeName;
  const tgtName = findLanguage(targetLang).nativeName;
  const context = buildContextText();
  const prompt =
    `You are a translator for a face-to-face travel conversation in Vietnam ` +
    `(hotels, taxis, restaurants, shopping). Translate the following ${srcName} text ` +
    `into natural spoken ${tgtName}. Output only the translation, with no explanations, ` +
    `no quotes, and no romaji/pinyin annotations.` +
    (context ? `\n\n${context}` : '') +
    `\n\nText to translate:\n${text}`;
  // gemini-2.5-flash は新規ユーザー向け提供終了で 404 になる（2026-12-04 実測）。
  // 後継の gemini-3.5-flash を使用（同じ呼び出しで動作確認済み）。
  const data = await geminiGenerate('gemini-3.5-flash', {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.3 },
  });
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const translated = parts.map((p) => p.text || '').join('').trim();
  if (!translated) {
    throw new Error('翻訳結果が空でした。');
  }
  return translated;
}

async function synthesizeOnce(model, text) {
  const data = await geminiGenerate(model, {
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
      },
    },
  });
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  for (const part of parts) {
    const inline = part.inlineData || part.inline_data;
    if (inline && inline.data) {
      return base64ToBytesLocal(inline.data);
    }
  }
  throw new Error(
    `音声なし (finishReason=${candidate?.finishReason || '不明'})`
  );
}

async function synthesizeSpeechWithGemini(text, { failFastOn429 = false } = {}) {
  // 短いベトナム語フレーズ（「Cảm ơn bạn」等）は flash-preview-tts が
  // 「テキストを生成しようとした」という 400 で落ちる（2026-12-04 実測）。
  // pro-preview-tts は同じ文でも成功するため、pro を主、flash を予備にする。
  // また pro でも初回が「音声なし（finishReason=OTHER）」で返ることがあり、
  // リトライで成功する（実測）。そのため各モデル2回まで試す。
  // 429（毎分の枠切れ）の時は API が15秒待ちを指定してきて、表で待つと
  // 会話が止まる。failFastOn429 の場合は即座に投げ、呼び出し側が
  // 端末TTSで即読み上げ＋裏で取り直す形に切り替える。
  const models = ['gemini-2.5-pro-preview-tts', 'gemini-2.5-flash-preview-tts'];
  let lastError = null;
  let totalAttempts = 0;
  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (totalAttempts > 0 && lastError) {
        if (lastError.status === 429) {
          if (failFastOn429) {
            throw lastError;
          }
          const waitMs = lastError.retryAfterMs
            ? Math.min(lastError.retryAfterMs, 15000)
            : Math.min(3000 * totalAttempts, 10000);
          logDebug(`TTS 待機 (${waitMs}ms, 429のため)`);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        } else {
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
      }
      totalAttempts += 1;
      try {
        const bytes = await synthesizeOnce(model, text);
        logDebug(`TTS OK (${model} ${attempt}回目, ${bytes.length} bytes)`);
        return bytes;
      } catch (err) {
        lastError = err;
        logDebug(`TTS 失敗 (${model} ${attempt}回目): ${err.message || err}`);
        if (err.status === 429 && failFastOn429) {
          throw err;
        }
      }
    }
  }
  throw lastError || new Error('読み上げ音声を取得できませんでした。');
}

// 端末の声で読み上げた後、Gemini の自然な音声を裏で取得し、
// 取れたら吹き出しの 🔊 を Gemini の声で再生できるように差し替える。
// 裏なので 429 の待ち時間はそのまま待ってよい。
async function fetchGeminiVoiceInBackground(turn) {
  try {
    const bytes = await synthesizeSpeechWithGemini(turn.targetText);
    turn.audioChunks.length = 0;
    turn.audioChunks.push(bytes);
    // 履歴の吹き出しは state.audioBuffers 側を見るため、こちらにも入れる
    // （これを忘れると裏で取れた音声が 🔊 ボタンに届かない）
    state.audioBuffers.set(turn.id, bytes);
    pruneAudioBuffers();
    logDebug(`裏取得 TTS 差し替え OK (${bytes.length} bytes)`);
    renderHistory();
  } catch (_err) {
    logDebug('裏取得 TTS 失敗（🔊は端末音声なし）');
  }
}

// 端末内蔵TTSへのフォールバック（Gemini TTS が全滅した時でも声だけは出す）
function speakWithDeviceTts(text, langCode) {
  return new Promise((resolve) => {
    try {
      const synth = window.speechSynthesis;
      if (!synth) {
        resolve(false);
        return;
      }
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = speechLangCode(langCode);
      const voice = findDeviceVoice(langCode);
      if (voice) {
        utter.voice = voice;
        logDebug(`端末音声: ${voice.name} (${voice.lang})`);
      } else {
        logDebug(`端末音声: lang指定のみ (${utter.lang})`);
      }
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      utter.onstart = () => logDebug('端末音声 開始');
      utter.onend = () => finish(true);
      utter.onerror = (event) => {
        logDebug(`端末音声 エラー: ${event.error || '不明'}`);
        finish(false);
      };
      const doSpeak = () => {
        // paused 状態で止まっていることがあるため resume してから話す
        try {
          synth.resume();
        } catch (_e) {
          // ignore
        }
        synth.speak(utter);
        // iOS Safari では speak() が無言で落ちて onstart も onend も
        // 来ないことがある。開始を確認できなければ失敗として返す
        // （呼び出し側が Gemini の声に切り替える）。
        setTimeout(() => {
          if (!settled && !synth.speaking) {
            logDebug('端末音声 開始せず');
            finish(false);
          }
        }, 1800);
        // speaking が続いているのに onend が来ない環境向けの保険
        setTimeout(
          () => finish(true),
          Math.min(20000, 3000 + text.length * 400)
        );
      };
      // iOS では cancel() の直後の speak() が落ちることがあるため、
      // cancel が必要な時だけ少し間を空ける
      if (synth.speaking || synth.pending) {
        synth.cancel();
        setTimeout(doSpeak, 120);
      } else {
        doSpeak();
      }
    } catch (_err) {
      resolve(false);
    }
  });
}

// 認識済みターンの翻訳→読み上げ→履歴確定
async function processTurn(turn) {
  try {
    const translated = await translateTextWithGemini(
      turn.sourceText,
      turn.sourceLang,
      turn.targetLang
    );
    turn.targetText = translated;
    renderHistory();
  } catch (err) {
    showAlert(err.message || '翻訳に失敗しました。');
    setStatus('error');
    completeTurn(turn);
    if (!state.pttSide) {
      setStatus('ready');
    }
    resetIdleTimer();
    return;
  }
  await speakTurn(turn);
}

// 端末内蔵の声リストは iOS では getVoices() が空で返ることがあるため、
// 取れた時にキャッシュし、voiceschanged でも更新する。
let cachedDeviceVoices = [];
function refreshDeviceVoices() {
  try {
    const voices = window.speechSynthesis?.getVoices();
    if (voices && voices.length) {
      cachedDeviceVoices = voices;
    }
  } catch (_e) {
    // ignore
  }
  return cachedDeviceVoices;
}

// 端末内蔵の声から、対象言語のものを探す
function findDeviceVoice(langCode) {
  try {
    if (!window.speechSynthesis) {
      return null;
    }
    const want = speechLangCode(langCode).toLowerCase();
    const prefix = want.split('-')[0];
    const voices = refreshDeviceVoices();
    return (
      voices.find((v) => v.lang && v.lang.toLowerCase() === want) ||
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) ||
      null
    );
  } catch (_e) {
    return null;
  }
}

// 訳文が決まったターンに音声を付けて再生する（翻訳済みなら即ここから入れる）。
// 本線は端末内蔵の声（生成待ちも429も無く即鳴る）。Gemini の自然な声は
// 裏で取って吹き出しの 🔊 に差し替える。端末にその言語の声が無い場合だけ
// Gemini の声を表で待つ（違う言語の発音で読まれるのを避けるため）。
async function speakTurn(turn) {
  const translated = turn.targetText;
  try {
    if (state.autoplay) {
      setStatus('playing');
      // 再生前にマイクと AudioContext を止め、iOS のオーディオセッションを
      // 録音モードからスピーカー再生モードへ戻す（声が受話口に回るのを防ぐ）
      await audio.suspendForPlayback();
      state.captureReady = false;
      logDebug('マイク解放（再生のため）');

      const voicesLoaded = refreshDeviceVoices().length > 0;
      const deviceVoice = findDeviceVoice(turn.targetLang);
      let spoken = false;
      if (deviceVoice || !voicesLoaded) {
        spoken = await speakWithDeviceTts(translated, turn.targetLang);
      } else {
        logDebug(`端末音声なし (${turn.targetLang}) → Gemini音声で読み上げ`);
      }
      if (spoken) {
        fetchGeminiVoiceInBackground(turn);
      } else {
        // 端末の声で読めなかった場合は Gemini の声を表で取得して鳴らす。
        // 429 の時は表で長く待たず、裏の取得に回して今回は文字のみで終える。
        try {
          const pcm = await synthesizeSpeechWithGemini(translated, {
            failFastOn429: true,
          });
          turn.audioChunks.push(pcm);
          await playSpeechPcm(pcm).catch(async () => {
            await new Promise((resolve) => setTimeout(resolve, 350));
            await playSpeechPcm(pcm).catch(() => {});
          });
        } catch (_geminiErr) {
          logDebug('今回は文字のみ（Gemini音声は裏で取得して🔊に入れる）');
          fetchGeminiVoiceInBackground(turn);
        }
      }
    } else {
      fetchGeminiVoiceInBackground(turn);
    }
  } catch (err) {
    logDebug(`読み上げ 失敗: ${err.message || err}`);
  } finally {
    completeTurn(turn);
    if (!state.pttSide) {
      setStatus('ready');
    }
    resetIdleTimer();
  }
}

// ターンを履歴へ確定する（finalizeCurrentTurnIfNeeded と同じ形で保存）
function completeTurn(turn) {
  const sourceText = (turn.sourceText || '').trim();
  const targetText = (turn.targetText || '').trim();
  const hasAudio = turn.audioChunks.length > 0;

  if (state.currentTurn === turn) {
    state.currentTurn = null;
  }

  if (!sourceText && !targetText && !hasAudio) {
    renderHistory();
    return;
  }

  if (hasAudio) {
    const mergedPcm = concatUint8Arrays(turn.audioChunks);
    state.audioBuffers.set(turn.id, mergedPcm);
    pruneAudioBuffers();
  }

  state.lastSpeakerSide = turn.speaker;
  state.history.push({
    id: turn.id,
    speaker: turn.speaker,
    sourceLang: turn.sourceLang,
    targetLang: turn.targetLang,
    sourceText,
    targetText,
    hasAudio,
    timestamp: turn.timestamp,
  });

  if (state.history.length > MAX_TEXT_HISTORY) {
    state.history = state.history.slice(-MAX_TEXT_HISTORY);
  }

  saveHistoryToSession();
  renderHistory();
}

function updatePttUi(side, recording) {
  const btn = side === 'left' ? el.pttLeft : el.pttRight;
  btn.classList.toggle('is-recording', recording);
}

// ============================================================================
// 自動話者判定モード ON/OFF
// ============================================================================
async function toggleAutoMode() {
  // 端末STT方式では自動モード（話者自動判定）は使えない
  if (!state.autoMode) {
    showAlert('精度優先の方式では自動モードは使えません。左右のボタンを長押しして話してください。');
    return;
  }

  if (state.autoMode) {
    disableAutoMode({ disconnect: true });
    return;
  }

  if (!ensureApiKeyReady()) return;

  hideAlert();
  state.autoMode = true;
  state.reconnectAttempts = 0;
  updateAutoModeUi();

  try {
    await audio.startCapture();
    await requestWakeLock();
    await startAutoSession();
    resetIdleTimer();
  } catch (err) {
    disableAutoMode({ disconnect: true });
    setStatus('error');
    showAlert(err.message || '自動モードの開始に失敗しました。');
  }
}

async function startAutoSession() {
  if (!state.autoMode) return;
  const leftLangInfo = findLanguage(state.leftLang);
  const rightLangInfo = findLanguage(state.rightLang);

  state.vadSpeaking = false;
  state.vadPreRoll = [];

  await liveClient.connect({
    apiKey: state.apiKey,
    mode: 'auto',
    leftLangCode: state.leftLang,
    rightLangCode: state.rightLang,
    leftLangName: leftLangInfo.nativeName,
    rightLangName: rightLangInfo.nativeName,
    contextText: buildContextText(),
  });

  if (state.autoMode && !state.pttSide) {
    setStatus('listening');
  }
}

function disableAutoMode({ disconnect = false } = {}) {
  state.autoMode = false;
  state.vadSpeaking = false;
  state.vadPreRoll = [];
  cancelReconnectTimer();
  updateAutoModeUi();
  updateMicMeter(0);

  if (!state.pttSide) {
    audio.stopCapture();
    releaseWakeLock();
  }

  if (disconnect) {
    liveClient.disconnect();
    // マイクは解放しない（許可ダイアログの再表示を避けるため。idle側の注記参照）
  }
}

function updateAutoModeUi() {
  if (!el.autoModeBtn || !el.autoModeState) return;
  el.autoModeBtn.setAttribute('aria-pressed', state.autoMode ? 'true' : 'false');
  el.autoModeState.textContent = state.autoMode ? 'ON' : 'OFF';
}

function onLanguageChanged() {
  // 言語が変わったら既存セッションを切って次回発話または自動モードで新しい設定を使う
  liveClient.disconnect();
  if (state.autoMode) {
    startAutoSession().catch((err) => {
      disableAutoMode({ disconnect: true });
      showAlert(err.message);
    });
  }
}

// ============================================================================
// マイクPCM入力処理（Push-to-Talk & 自動VAD & エコーミュート）
// ============================================================================
function handleMicPcmChunk({ bytes, rms }) {
  // 音量メータ更新（視覚フィードバック）。待機中はキャプチャを生かしているため、
  // メータは「実際に送っている時」だけ動かす（待機中に動くと録音中と誤解される）
  if (state.pttSide || state.autoMode) {
    const level = Math.min(100, Math.round(rms * 550));
    updateMicMeter(level);
  }

  // 1) Push-to-Talk 押下中：無条件でそのままストリーミング送信
  // ※ 再生/残響ガードより先に判定すること。前ターンの翻訳音声は遅れて
  //   ストリーミングされてくるため、ガードを先に見ると押下中の音声が
  //   丸ごと捨てられ「2回目以降が無反応」になる（2026-12-04 実機デバッグ）。
  //   押下開始時に stopPlayback() 済み＋セッション張り替え済みなので、
  //   ここで送ってもエコーループにはならない。
  if (state.pttSide) {
    // 押下中は録音チャンクをターンに溜める（離した時にまとめて文字起こしへ送る）
    const turn = state.currentTurn;
    if (turn) {
      turn.micChunks.push(bytes);
      turn.micBytes += bytes.length;
      // 録音上限は約60秒（16kHz/16bit = 32KB/秒）。超えたら古い方から捨てる
      while (turn.micBytes > 32000 * 60 && turn.micChunks.length > 1) {
        turn.micBytes -= turn.micChunks[0].length;
        turn.micChunks.shift();
      }
    }
    return;
  }

  // 翻訳音声の再生中＋残響ガード中はマイク送信を完全停止（エコー・無限ループ防止）
  if (audio.isPlaying || audio.isEchoGuarded) {
    updateMicMeter(0);
    return;
  }

  // 2) 自動話者判定モード ON：クライアント側VADで発話区間のみ送信（無料枠節約）
  if (state.autoMode && liveClient.connected) {
    const now = Date.now();
    if (rms >= VAD_RMS_THRESHOLD) {
      if (!state.vadSpeaking) {
        state.vadSpeaking = true;
        setStatus('recording');
        resetIdleTimer();
        // 先行プリロールを送って語頭の欠けを防止
        for (const preChunk of state.vadPreRoll) {
          liveClient.sendAudioPcm16(preChunk);
        }
        state.vadPreRoll = [];
      }
      state.vadLastVoiceAt = now;
      liveClient.sendAudioPcm16(bytes);
    } else if (state.vadSpeaking) {
      // 無音確定までは継続送信
      liveClient.sendAudioPcm16(bytes);
      if (now - state.vadLastVoiceAt >= VAD_SILENCE_END_MS) {
        state.vadSpeaking = false;
        startSilenceTail();
        setStatus('translating');
        beginResponseWait();
        resetIdleTimer();
      }
    } else {
      // 待機中はリングバッファに最新数チャンクのみ保持（サーバーへ送らない）
      state.vadPreRoll.push(bytes);
      if (state.vadPreRoll.length > VAD_PREROLL_CHUNKS) {
        state.vadPreRoll.shift();
      }
    }
  }
}

function handlePlaybackStateChange({ isPlaying, isEchoGuarded }) {
  if (isPlaying) {
    setStatus('playing');
  } else if (!isEchoGuarded) {
    // 再生と残響ガードが終了
    if (state.pttSide) {
      setStatus('recording');
    } else if (state.autoMode) {
      // 手動PTTで単方向セッションに切り替わっていた場合、自動モード用セッションへ戻す
      if (liveClient.sessionMode !== 'auto') {
        startAutoSession().catch((err) => showAlert(err.message));
      } else {
        setStatus('listening');
      }
    } else if (liveClient.connected) {
      setStatus('ready');
    } else {
      setStatus('idle');
    }
  }
}

// ============================================================================
// Live API レスポンス処理
// ============================================================================
function ensureActiveTurnForAuto() {
  if (!state.currentTurn) {
    // 自動モードで話者が未確定のターンを作成（文字起こし受信時に言語判定で確定する）
    const fallbackSpeaker = state.lastSpeakerSide === 'right' ? 'left' : 'right';
    state.currentTurn = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      speaker: fallbackSpeaker,
      speakerGuessed: true,
      sourceLang: fallbackSpeaker === 'left' ? state.leftLang : state.rightLang,
      targetLang: fallbackSpeaker === 'left' ? state.rightLang : state.leftLang,
      sourceText: '',
      targetText: '',
      audioChunks: [],
      hasOutputTranscript: false,
      timestamp: Date.now(),
    };
  }
}

function handleInputTranscript(textChunk, { languageCode = null } = {}) {
  noteServerActivity();
  ensureActiveTurnForAuto();
  const turn = state.currentTurn;

  // サーバーが言語判定（languageCode）を返してきたら最優先で使う
  if (languageCode && !turn.detectedLang) {
    const detected = String(languageCode).split('-')[0];
    turn.detectedLang = detected;
    if (turn.speakerGuessed) {
      // 自動モード: 判定された言語の側を話者として確定する（文字種推測より確実）
      const leftPrimary = String(state.leftLang).split('-')[0];
      const rightPrimary = String(state.rightLang).split('-')[0];
      if (detected === leftPrimary || detected === rightPrimary) {
        const side = detected === leftPrimary ? 'left' : 'right';
        turn.speaker = side;
        turn.sourceLang = side === 'left' ? state.leftLang : state.rightLang;
        turn.targetLang = side === 'left' ? state.rightLang : state.leftLang;
        turn.speakerGuessed = false;
      }
    } else if (detected !== String(turn.sourceLang).split('-')[0]) {
      // 手動ボタン: 押した側は変えず、判定が食い違ったことだけ記録（確定時に知らせる）
      turn.detectedMismatch = detected;
    }
  }

  state.currentTurn.sourceText += textChunk;

  // 自動モード時は原文の文字種から話者側を判定して反映
  if (state.currentTurn.speakerGuessed) {
    const guessed = guessLanguageSide(
      state.currentTurn.sourceText,
      state.leftLang,
      state.rightLang
    );
    if (guessed) {
      state.currentTurn.speaker = guessed;
      state.currentTurn.sourceLang = guessed === 'left' ? state.leftLang : state.rightLang;
      state.currentTurn.targetLang = guessed === 'left' ? state.rightLang : state.leftLang;
    }
  }

  resetIdleTimer();
  renderHistory();
}

function handleOutputTranscript(textChunk, { isPartText = false } = {}) {
  noteServerActivity();
  ensureActiveTurnForAuto();

  // outputTranscription と modelTurn.parts[].text の両方を受信するケースでの重複追記を防ぐ
  if (isPartText && state.currentTurn.hasOutputTranscript) {
    return;
  }
  if (!isPartText) {
    state.currentTurn.hasOutputTranscript = true;
  }

  state.currentTurn.targetText += textChunk;

  // 原文が未到着または判定不能な場合、訳文側から逆算して話者を推定
  if (state.currentTurn.speakerGuessed) {
    const targetSide = guessLanguageSide(
      state.currentTurn.targetText,
      state.leftLang,
      state.rightLang
    );
    if (targetSide) {
      const speaker = targetSide === 'left' ? 'right' : 'left';
      state.currentTurn.speaker = speaker;
      state.currentTurn.sourceLang = speaker === 'left' ? state.leftLang : state.rightLang;
      state.currentTurn.targetLang = speaker === 'left' ? state.rightLang : state.leftLang;
    }
  }

  resetIdleTimer();
  renderHistory();
}

// PCM16 チャンクの RMS（間引き計算で十分）
function pcm16Rms(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.floor(bytes.byteLength / 2);
  if (count === 0) return 0;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < count; i += 8) {
    const s = view.getInt16(i * 2, true);
    sum += s * s;
    n += 1;
  }
  return Math.sqrt(sum / Math.max(1, n));
}

// サーバーは発話の前後に無音パディングを長く流し続ける（実測: 0.25秒ごとに
// 無音チャンクが連続）。これを再生キューに入れると「再生中」状態が張り付き、
// エコーガードがマイク入力を捨て続けて「自動ONでも入力されない」状態になる。
// 無音チャンクは履歴保存だけして、再生には回さない。
const OUTPUT_SILENCE_RMS = 50;

function handleOutputAudioChunk({ pcmBytes, sampleRate }) {
  noteServerActivity();
  ensureActiveTurnForAuto();
  state.currentTurn.audioChunks.push(pcmBytes);

  // PTT押下中に届く音声は前ターンの残り。再生するとマイクが拾って
  // エコーになるため、押下中は再生キューに入れない（履歴再生用に保持はする）。
  if (state.autoplay && !state.pttSide && pcm16Rms(pcmBytes) >= OUTPUT_SILENCE_RMS) {
    audio.enqueuePcm24k(pcmBytes, sampleRate).catch((err) => {
      console.warn('[Audio] 再生エラー:', err);
    });
  }
}

function handleTurnComplete() {
  finalizeCurrentTurnIfNeeded();

  // サーバーから goAway（セッション時間上限間近）を受けていたらターン区切りで張り替え
  if (state.needsReconnectOnTurnEnd) {
    state.needsReconnectOnTurnEnd = false;
    liveClient.disconnect({ silent: true });
    if (state.autoMode) {
      startAutoSession().catch((err) => showAlert(err.message));
    }
  } else if (state.autoMode && !audio.isPlaying && !audio.isEchoGuarded && !state.pttSide) {
    if (liveClient.sessionMode !== 'auto') {
      startAutoSession().catch((err) => showAlert(err.message));
    } else {
      setStatus('listening');
    }
  } else if (!audio.isPlaying && !state.pttSide) {
    setStatus('ready');
  }

  resetIdleTimer();
}

// 直近の会話履歴を、再接続時にモデルへ渡す文脈テキストにする。
// セッションが張り替わっても代名詞・固有名詞・口調が引き継がれるように。
function buildContextText() {
  const lines = state.history
    .slice(-6)
    .map((h) => {
      const src = (h.sourceText || '').trim();
      const tgt = (h.targetText || '').trim();
      if (!src) return null;
      return tgt ? `[${h.sourceLang}] ${src} → [${h.targetLang}] ${tgt}` : `[${h.sourceLang}] ${src}`;
    })
    .filter(Boolean);
  if (lines.length === 0) return '';
  return (
    'Conversation so far, for context. Translate the new utterance consistently with it ' +
    '(pronouns, names, places, and tone of voice):\n' +
    lines.join('\n')
  );
}

// ============================================================================
// 静穏ベースのターン確定（turnComplete が来ない Live Translate 用）
// ============================================================================
function noteServerActivity() {
  state.lastServerActivityAt = Date.now();
}

// 発話終了後、ターンが確定するまで 100ms ごとに無音フレームを送り続ける。
// モデル側の VAD が「発話が終わった」と判断するために必要（audioStreamEnd は使わない）。
const SILENCE_FRAME_BYTES = new Uint8Array(3200); // 100ms @16kHz PCM16
let silenceTailTimer = null;
let silenceTailStartedAt = 0;

function startSilenceTail() {
  stopSilenceTail();
  silenceTailStartedAt = Date.now();
  silenceTailTimer = setInterval(() => {
    if (!state.currentTurn || state.pttSide || Date.now() - silenceTailStartedAt > 20000) {
      stopSilenceTail();
      return;
    }
    if (liveClient.connected) {
      liveClient.sendAudioPcm16(SILENCE_FRAME_BYTES);
    }
  }, 100);
}

function stopSilenceTail() {
  if (silenceTailTimer) {
    clearInterval(silenceTailTimer);
    silenceTailTimer = null;
  }
}

// 発話終了（ボタン離し / VAD無音確定）から応答待ちに入り、監視を開始する
function beginResponseWait() {
  state.responseWaitSince = Date.now();
  if (state.quietFinalizeTimer) return;
  state.quietFinalizeTimer = setInterval(() => {
    const turn = state.currentTurn;
    if (!turn || state.pttSide) {
      clearInterval(state.quietFinalizeTimer);
      state.quietFinalizeTimer = null;
      return;
    }
    // 再生が終わるまでは確定しない（音声チャンクがまだキューに残っている）
    if (audio.isPlaying || audio.isEchoGuarded) return;

    const now = Date.now();
    const gotResponse = state.lastServerActivityAt >= (state.responseWaitSince || 0);
    const quietLongEnough = gotResponse && now - state.lastServerActivityAt >= 3000;
    const gaveUpWaiting = !gotResponse && now - (state.responseWaitSince || now) >= 10000;
    if (!quietLongEnough && !gaveUpWaiting) return;

    clearInterval(state.quietFinalizeTimer);
    state.quietFinalizeTimer = null;
    finalizeCurrentTurnIfNeeded();
    if (state.autoMode) {
      setStatus('listening');
    } else if (liveClient.connected) {
      setStatus('ready');
    } else {
      setStatus('idle');
    }
  }, 500);
}

function finalizeCurrentTurnIfNeeded() {
  stopSilenceTail();
  const turn = state.currentTurn;
  if (!turn) return;

  const sourceText = turn.sourceText.trim();
  const targetText = turn.targetText.trim();
  const hasAudio = turn.audioChunks.length > 0;

  state.currentTurn = null;

  // 空・ノイズのみのターンは無視
  if (!sourceText && !targetText && !hasAudio) {
    renderHistory();
    return;
  }

  if (hasAudio) {
    const mergedPcm = concatUint8Arrays(turn.audioChunks);
    state.audioBuffers.set(turn.id, mergedPcm);
    pruneAudioBuffers();
  }

  state.lastSpeakerSide = turn.speaker;
  state.history.push({
    id: turn.id,
    speaker: turn.speaker,
    sourceLang: turn.sourceLang,
    targetLang: turn.targetLang,
    sourceText,
    targetText,
    hasAudio,
    timestamp: turn.timestamp,
  });

  if (turn.detectedMismatch) {
    const expectedName = findLanguage(turn.sourceLang).jaName;
    const detectedName = findLanguage(turn.detectedMismatch).jaName;
    showAlert(
      `${expectedName}のボタンで話しましたが、${detectedName}として認識されました。` +
        '発音によっては自動判定が外れることがあります。'
    );
  }

  if (state.history.length > MAX_TEXT_HISTORY) {
    state.history = state.history.slice(-MAX_TEXT_HISTORY);
  }

  saveHistoryToSession();
  renderHistory();
}

function pruneAudioBuffers() {
  while (state.audioBuffers.size > MAX_AUDIO_HISTORY) {
    const oldestKey = state.audioBuffers.keys().next().value;
    state.audioBuffers.delete(oldestKey);
  }
}

function handleLiveStateChange(nextState) {
  if (nextState === 'connecting') {
    setStatus('connecting');
  } else if (nextState === 'ready') {
    state.reconnectAttempts = 0;
    if (state.pttSide) {
      setStatus('recording');
    } else if (state.autoMode) {
      setStatus('listening');
    } else {
      setStatus('ready');
    }
  } else if (nextState === 'idle') {
    if (!state.pttSide && !state.autoMode && !audio.isPlaying) {
      setStatus('idle');
    }
  } else if (nextState === 'error') {
    setStatus('error');
  }
}

function handleLiveClose(info) {
  // クォータ上限到達時は自動リトライを即時停止（F-11）
  if (info.kind === 'quota') {
    disableAutoMode({ disconnect: false });
    setStatus('quota');
    el.badgeLeft.textContent = info.partnerMessage || 'API limit reached';
    showAlert(info.message);
    return;
  }

  // 認証エラーや双方向setup拒否時は自動リトライしない
  if (info.kind === 'auth' || info.kind === 'setup_rejected') {
    disableAutoMode({ disconnect: false });
    setStatus('error');
    showAlert(info.message);
    return;
  }

  // ネットワーク断など予期せぬ切断：自動モードONなら指数バックオフで再接続
  if (state.autoMode && navigator.onLine) {
    if (state.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      const delayMs = 1000 * Math.pow(2, state.reconnectAttempts);
      state.reconnectAttempts += 1;
      setStatus('reconnecting');
      state.reconnectTimerId = setTimeout(() => {
        state.reconnectTimerId = null;
        if (state.autoMode && navigator.onLine) {
          startAutoSession().catch((err) => showAlert(err.message));
        }
      }, delayMs);
      return;
    }

    disableAutoMode({ disconnect: false });
    setStatus('error');
    showAlert('通信が不安定なため再接続に失敗しました。もう一度お試しください。');
    return;
  }

  setStatus(navigator.onLine ? 'idle' : 'offline');
}

// ============================================================================
// アイドル自動休止（無料枠・バッテリー節約：60秒無操作で切断）
// ============================================================================
function resetIdleTimer() {
  clearIdleTimer();
  state.idleTimerId = setTimeout(() => {
    state.idleTimerId = null;
    if (state.pttSide || audio.isPlaying) {
      resetIdleTimer();
      return;
    }
    if (state.autoMode) {
      disableAutoMode({ disconnect: true });
      showAlert('60秒間発話がなかったため、無料枠節約のため自動待機を休止しました。');
    } else if (liveClient.connected) {
      liveClient.disconnect();
      // マイクは解放しない。トラックを止めると次回に許可ダイアログが再表示される
      // （2026-12-04 実機で確認）。休止で止めるのは API セッションだけにする。
    }
  }, IDLE_TIMEOUT_MS);
}

function clearIdleTimer() {
  if (state.idleTimerId) {
    clearTimeout(state.idleTimerId);
    state.idleTimerId = null;
  }
}

function cancelReconnectTimer() {
  if (state.reconnectTimerId) {
    clearTimeout(state.reconnectTimerId);
    state.reconnectTimerId = null;
  }
}

// ============================================================================
// 画面描画（XSS対策のため textContent のみ使用、innerHTML 不使用）
// ============================================================================
function renderHistory() {
  const items = [...state.history];
  if (state.currentTurn) {
    items.push({
      ...state.currentTurn,
      isStreaming: true,
      hasAudio: state.currentTurn.audioChunks.length > 0,
    });
  }

  renderChatHistory(items);
}

// 1つのタイムラインに吹き出しで描く（左の話者は左寄せ、右の話者は右寄せ）
function renderChatHistory(items) {
  const containerEl = el.historyChat;
  containerEl.textContent = '';

  if (items.length === 0) {
    containerEl.appendChild(el.emptyChat);
    return;
  }

  const lastIndex = items.length - 1;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const isLatest = i === lastIndex;

    const row = document.createElement('div');
    row.className = `msg-row msg-${item.speaker}`;

    const bubble = document.createElement('article');
    bubble.className = 'msg-bubble';
    if (isLatest) bubble.classList.add('is-latest');
    if (item.isStreaming) bubble.classList.add('is-streaming');

    // メタ行（話者方向ラベル＋時刻＋再再生ボタン）
    const meta = document.createElement('div');
    meta.className = 'turn-meta';

    const dirSpan = document.createElement('span');
    const srcName = findLanguage(item.sourceLang).nativeName;
    const dstName = findLanguage(item.targetLang).nativeName;
    const timeStr = formatTime(item.timestamp);
    dirSpan.textContent = `${srcName} → ${dstName}  ${timeStr}`;
    meta.appendChild(dirSpan);

    const replayBtn = document.createElement('button');
    replayBtn.type = 'button';
    replayBtn.className = 'replay-btn';
    replayBtn.textContent = '🔊';
    replayBtn.title = '翻訳音声をもう一度再生';
    replayBtn.setAttribute('aria-label', '翻訳音声をもう一度再生');

    const pcm = state.audioBuffers.get(item.id);
    if (!pcm) {
      replayBtn.disabled = true;
    } else {
      replayBtn.addEventListener('click', async () => {
        // 再生前にマイクと AudioContext を止めてスピーカー再生に切り替える
        await audio.suspendForPlayback();
        state.captureReady = false;
        playSpeechPcm(pcm).catch(() => {
          showAlert('音声を再生できませんでした。');
        });
      });
    }
    meta.appendChild(replayBtn);
    bubble.appendChild(meta);

    // 訳文（大きく表示）
    const translatedP = document.createElement('p');
    translatedP.className = 'turn-translated';
    translatedP.textContent = item.targetText || (item.isStreaming ? '…' : '（音声のみ）');
    bubble.appendChild(translatedP);

    // 原文（小さく表示）
    if (item.sourceText) {
      const originalP = document.createElement('p');
      originalP.className = 'turn-original';
      originalP.textContent = item.sourceText;
      bubble.appendChild(originalP);
    }

    row.appendChild(bubble);
    containerEl.appendChild(row);
  }

  // 最新発話へ自動スクロール
  containerEl.scrollTop = containerEl.scrollHeight;
}


function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function setStatus(next) {
  state.status = next;
  el.statusDot.dataset.state = next;
  el.statusLabel.textContent = STATUS_LABELS[next] || next;
  if (next !== 'quota') {
    el.badgeLeft.textContent = '';
  }
}

function updateMicMeter(percent) {
  if (!el.micMeterFill) return;
  const isPortraitCompact = window.matchMedia('(orientation: portrait) and (max-width: 600px)').matches;
  if (isPortraitCompact) {
    el.micMeterFill.style.width = `${percent}%`;
    el.micMeterFill.style.height = '100%';
  } else {
    el.micMeterFill.style.height = `${percent}%`;
    el.micMeterFill.style.width = '100%';
  }
}

function showAlert(message) {
  el.alertText.textContent = message;
  el.alertBanner.hidden = false;
}

function hideAlert() {
  el.alertBanner.hidden = true;
  el.alertText.textContent = '';
}

function checkOrientationBanner() {
  const isPortrait = window.innerHeight > window.innerWidth && window.innerWidth <= 600;
  el.portraitBanner.hidden = !isPortrait;
}

// ============================================================================
// 履歴のセッション保存・消去
// ============================================================================
function saveHistoryToSession() {
  try {
    const serializable = state.history.map((h) => ({
      id: h.id,
      speaker: h.speaker,
      sourceLang: h.sourceLang,
      targetLang: h.targetLang,
      sourceText: h.sourceText,
      targetText: h.targetText,
      timestamp: h.timestamp,
    }));
    sessionStorage.setItem(STORAGE_KEYS.history, JSON.stringify(serializable));
  } catch (_err) {
    // ストレージ容量超過時は無視
  }
}

function loadSavedHistory() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.history);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      state.history = parsed.slice(-MAX_TEXT_HISTORY);
    }
  } catch (_err) {
    state.history = [];
  }
}

function clearHistory() {
  state.history = [];
  state.currentTurn = null;
  state.audioBuffers.clear();
  sessionStorage.removeItem(STORAGE_KEYS.history);
  renderHistory();
}

// ============================================================================
// 設定・APIキーモーダル（localStorage にのみ保存）
// ============================================================================
function openSettingsModal() {
  syncSettingsForm();
  el.keyTestStatus.textContent = '';
  el.keyTestStatus.className = 'test-status';
  el.settingsModal.hidden = false;
}

function closeSettingsModal() {
  el.settingsModal.hidden = true;
  el.apiKeyInput.type = 'password';
  el.toggleKeyVisBtn.textContent = '表示';
}

function ensureApiKeyReady() {
  if (!state.apiKey) {
    openSettingsModal();
    setKeyStatus('先に Gemini API キーを入力して保存してください。', 'err');
    return false;
  }
  return true;
}

function saveApiKeyFromModal() {
  const key = el.apiKeyInput.value.trim();
  if (!key) {
    setKeyStatus('APIキーを入力してください。', 'err');
    return;
  }
  if (!el.privacyAckCheckbox.checked) {
    setKeyStatus('無料枠のプライバシー注意事項にチェックを入れてください。', 'err');
    return;
  }

  state.apiKey = key;
  state.privacyAck = true;
  localStorage.setItem(STORAGE_KEYS.apiKey, key);
  localStorage.setItem(STORAGE_KEYS.privacyAck, '1');
  setKeyStatus('APIキーをこの端末（localStorage）に保存しました。', 'ok');
  hideAlert();

  setTimeout(() => {
    closeSettingsModal();
  }, 500);
}

async function testApiKeyFromModal() {
  const key = el.apiKeyInput.value.trim();
  if (!key) {
    setKeyStatus('テストするAPIキーを入力してください。', 'err');
    return;
  }
  el.testKeyBtn.disabled = true;
  setKeyStatus('接続テスト中…', '');

  let result;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`
    );
    result = res.ok
      ? { ok: true, message: 'APIキーは有効です（接続OK）。' }
      : { ok: false, message: `接続に失敗しました (${res.status})。キーを確認してください。` };
  } catch (_err) {
    result = { ok: false, message: 'ネットワークエラーで接続できませんでした。' };
  }
  el.testKeyBtn.disabled = false;
  setKeyStatus(result.message, result.ok ? 'ok' : 'err');
}

function deleteApiKeyFromModal() {
  state.apiKey = '';
  state.privacyAck = false;
  localStorage.removeItem(STORAGE_KEYS.apiKey);
  localStorage.removeItem(STORAGE_KEYS.privacyAck);
  el.apiKeyInput.value = '';
  el.privacyAckCheckbox.checked = false;
  disableAutoMode({ disconnect: true });
  setKeyStatus('APIキーをこの端末から削除しました。', 'ok');
}

function setKeyStatus(text, kind) {
  el.keyTestStatus.textContent = text;
  el.keyTestStatus.className = `test-status${kind ? ` ${kind}` : ''}`;
}

// ============================================================================
// Screen Wake Lock（会話中の画面自動消灯を防止・非対応ブラウザは透過無視）
// ============================================================================
async function requestWakeLock() {
  if (!('wakeLock' in navigator) || state.wakeLock) return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => {
      state.wakeLock = null;
    });
  } catch (_err) {
    // 省電力モード等で拒否された場合は無視
  }
}

async function releaseWakeLock() {
  if (!state.wakeLock) return;
  try {
    await state.wakeLock.release();
  } catch (_err) {
    // ignore
  }
  state.wakeLock = null;
}

// 起動
init();
