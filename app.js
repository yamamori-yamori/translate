/**
 * Live Translator メインアプリケーション（テキスト専用・疑似ストリーミング版）
 * - 1つの会話タイムライン（LINE風）＋下部に左右の Push-to-Talk ボタン
 * - 押している間はローカル録音し、無音の区切りごとに文節を Gemini に送って
 *   確定させ、吹き出しの中で文字が継ぎ足されていく（疑似ストリーミング）。
 *   長い区間の途中経過も末尾暫定として先行表示する
 * - ボタンを離したら全文音声で確定版を取り直す
 * - 音声の読み上げは行わない（2026-12-04 本人指定でテキストのみに確定）
 * - APIキーは localStorage にのみ保存、XSS対策のため innerHTML 不使用
 */

import { AudioEngine, concatUint8Arrays } from './audio.js?v=20261204x';
import {
  ALL_LANGUAGES,
  PINNED_LANGUAGES,
  findLanguage,
  getPttLabel,
} from './languages.js?v=20261204x';

// ストレージキー
const STORAGE_KEYS = {
  apiKey: 'live_translator_api' + '_key',
  privacyAck: 'live_translator_privacy_ack',
  leftLang: 'live_translator_lang_left',
  rightLang: 'live_translator_lang_right',
  history: 'live_translator_history_v1',
};

const MAX_TEXT_HISTORY = 80; // 画面保持する最大テキスト履歴数

// 疑似ストリーミング（区切り方式）のパラメータ。
// 録音を文節ごとに区切って順に確定させ、文字が継ぎ足されて生えていくようにする。
const SEGMENT_SILENCE_MS = 700; // この長さの無音で文節を区切る
const SEGMENT_MIN_MS = 1200; // 区切るための最小の区間長
const SEGMENT_MAX_MS = 12000; // 無音がなくてもこの長さで強制的に区切る
const SEGMENT_RMS_THRESHOLD = 0.018; // 発話とみなす音量の下限
const TAIL_INTERIM_MS = 2000; // 末尾（現在の区間）の暫定表示を更新する間隔
const BYTES_PER_MS = 32; // 16kHz/16bit = 32 bytes/ms

const STATUS_LABELS = {
  idle: '待機',
  connecting: 'マイク起動中',
  ready: '待機中',
  recording: '録音中',
  translating: '翻訳中',
  offline: '圏外',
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
};

// アプリ状態
const state = {
  apiKey: '',
  privacyAck: localStorage.getItem(STORAGE_KEYS.privacyAck) === '1',
  leftLang: localStorage.getItem(STORAGE_KEYS.leftLang) || 'vi',
  rightLang: localStorage.getItem(STORAGE_KEYS.rightLang) || 'ja',

  pttSide: null, // 'left' | 'right' | null
  status: 'idle',

  // 進行中のターン（録音中＋暫定表示用）
  currentTurn: null,
  // 確定済み会話履歴
  history: [],

  captureReady: false,
  startCapturePromise: null,

  // 疑似ストリーミング制御（末尾暫定の表示用）
  tailTimerId: null,
  tailSeq: 0,
  tailInFlight: false,

  wakeLock: null,
};
state.apiKey = localStorage.getItem(STORAGE_KEYS.apiKey) || '';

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

// オーディオ初期化（録音専用。再生は使わない）
const audio = new AudioEngine({
  onPcmChunk: handleMicPcmChunk,
  onDebug: logDebug,
});

// ============================================================================
// 初期化
// ============================================================================
function init() {
  populateLanguageSelect(el.langLeft, state.leftLang);
  populateLanguageSelect(el.langRight, state.rightLang);
  updateLanguageLabels();
  loadSavedHistory();
  renderHistory();
  syncSettingsForm();
  bindEvents();
  checkOrientationBanner();
  if (el.debugRev) {
    el.debugRev.textContent = 'rev 20261204x';
  }
  logDebug('アプリ起動 v20261204x（テキスト専用）');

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

function syncSettingsForm() {
  el.apiKeyInput.value = state.apiKey;
  el.privacyAckCheckbox.checked = state.privacyAck;
}

// ============================================================================
// イベント登録
// ============================================================================
// ページへの最初のタップでマイク初期化を済ませておく。
// 長押し（PTT）の初回は、マイク許可ダイアログや音声初期化に押下が消費されて
// 発話が入らないことがあるため、どのボタンでも最初のタップで初期化する。
function primeAudioOnce() {
  audio.startCapture().then(() => {
    state.captureReady = true;
  }).catch(() => {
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
  });

  el.langRight.addEventListener('change', () => {
    state.rightLang = el.langRight.value;
    localStorage.setItem(STORAGE_KEYS.rightLang, state.rightLang);
    updateLanguageLabels();
  });

  // Push-to-Talk（左＝相手側、右＝自分側）
  bindPttButton(el.pttLeft, 'left');
  bindPttButton(el.pttRight, 'right');

  // 履歴消去・設定モーダル・デバッグログ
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

  el.alertCloseBtn.addEventListener('click', hideAlert);

  // 画面向き・ネットワーク状態
  window.addEventListener('resize', checkOrientationBanner);
  window.addEventListener('orientationchange', checkOrientationBanner);

  window.addEventListener('offline', () => {
    setStatus('offline');
    showAlert('オフラインになりました。電波が回復すると自動復帰します。');
  });

  window.addEventListener('online', () => {
    hideAlert();
    setStatus('idle');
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

  state.pttSide = side;

  const targetLang = side === 'left' ? state.rightLang : state.leftLang;
  const sourceLang = side === 'left' ? state.leftLang : state.rightLang;

  updatePttUi(side, true);
  // マイク初期化が終わるまでは「マイク起動中」表示にする。押した瞬間はまだ
  // マイクが生きておらず、その間の発話は入らないため、話し始めの合図を明確にする
  setStatus('connecting');

  // 新規ターンを作成（暫定表示用の吹き出しもこの時点で出す）
  state.currentTurn = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    speaker: side,
    sourceLang,
    targetLang,
    sourceText: '',
    targetText: '',
    micChunks: [],
    micBytes: 0,
    // 区切り方式ストリーミングの状態
    segments: [], // 確定した区間 [{source, translation}]
    segChunks: [], // 現在の区間の録音チャンク
    segBytes: 0,
    segSilenceMs: 0,
    segHasSpeech: false,
    openSeq: 0, // 現在の区間の番号（末尾暫定の対応付け用）
    tailSource: '',
    tailTranslation: '',
    segmentChain: Promise.resolve(),
    carryChunks: [], // 処理に失敗した区間を次の区間へ持ち越す
    carryBytes: 0,
    timestamp: Date.now(),
  };
  renderHistory();

  if (!state.captureReady) {
    showWaitToast();
  }

  try {
    // マイク録音を開始（初期化済みなら即座に返る）。
    // 開始が固まったまま「マイク起動中」で止まらないよう、5秒で見切って知らせる。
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
    startTailLoop();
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
  stopTailLoop();
  // 進行中の末尾暫定リクエストの結果は破棄する（確定処理に任せるため）
  state.tailSeq += 1;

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
    return;
  }

  // キャプチャ自体は止めない（止めると iOS のオーディオセッションが切り替わり
  // 次の録音開始が不安定になるため、チャンクを捨てる方式で「止めた」扱いにする）
  setStatus('translating');
  void finalizeRecordedTurn(turn);
}

// 離した後の確定処理：残りの区間を閉じ、全区間の完了を待ってターンにする。
// 区間が1つも作れなかった短い発話は、従来どおり全文音声で処理する。
async function finalizeRecordedTurn(turn) {
  closeSegment(turn);
  await turn.segmentChain;
  // 失敗して持ち越された音声が残っていたら、最後にもう一度だけ試す
  if (turn.carryBytes >= 32000 * 0.4) {
    const pcm = concatUint8Arrays(turn.carryChunks);
    turn.carryChunks = [];
    turn.carryBytes = 0;
    await processSegment(turn, pcm);
  }
  if (turn.segments.length > 0) {
    // 全文校正：全文音声で1回取り直し、成功したら確定文を置き換える
    // （区切りの継ぎ目で意味がずれるのを、最後に文全体で整えるため）。
    // 失敗したら区間の連結をそのまま採用してターンを失わない。
    const pcm = concatUint8Arrays(turn.micChunks);
    const combined = await transcribeAndTranslateWithGemini(
      pcm,
      turn.sourceLang,
      turn.targetLang
    ).catch(() => null);
    if (combined && combined.source) {
      logDebug(
        `全文校正 OK: 「${combined.source.slice(0, 30)}」→「${combined.translation.slice(0, 30)}」`
      );
      turn.sourceText = combined.source;
      turn.targetText = combined.translation;
    } else {
      turn.tailSource = '';
      turn.tailTranslation = '';
      refreshTurnDisplayText(turn);
      logDebug('全文校正 失敗（区間の連結を採用）');
    }
    completeTurn(turn);
    if (!state.pttSide) {
      setStatus('ready');
    }
    return;
  }
  await processRecordedTurn(turn);
}

// ============================================================================
// 疑似ストリーミング（区切り方式：文節ごとに確定させて文字を継ぎ足す）
// ============================================================================
// 現在の区間を閉じて、処理キュー（segmentChain）に積む。
// 発話を含まない区間（無音だけ）は送らずに捨てる。
function closeSegment(turn) {
  const hasSpeech = turn.segHasSpeech;
  const chunks = turn.carryChunks.concat(turn.segChunks);
  const bytes = turn.carryBytes + turn.segBytes;
  turn.carryChunks = [];
  turn.carryBytes = 0;
  turn.segChunks = [];
  turn.segBytes = 0;
  turn.segSilenceMs = 0;
  turn.segHasSpeech = false;
  turn.openSeq += 1;
  turn.tailSource = '';
  turn.tailTranslation = '';
  refreshTurnDisplayText(turn);
  if (!hasSpeech || bytes < 32000 * 0.4) {
    return;
  }
  const pcm = concatUint8Arrays(chunks);
  turn.segmentChain = turn.segmentChain.then(() => processSegment(turn, pcm));
}

// 1区間の音声を文字起こし＋翻訳して、ターンの確定区間に追加する。
// 失敗した区間は次の区間の先頭に持ち越して、音声が消えないようにする。
async function processSegment(turn, pcm) {
  const context = buildSegmentContext(turn);
  let result = await transcribeAndTranslateWithGemini(
    pcm,
    turn.sourceLang,
    turn.targetLang,
    context
  ).catch(() => null);
  if (!result) {
    try {
      const transcript = await transcribeAudioWithGemini(pcm, turn.sourceLang);
      if (transcript) {
        const translation = await translateTextWithGemini(
          transcript,
          turn.sourceLang,
          turn.targetLang,
          context
        );
        result = { source: transcript, translation };
      }
    } catch (_e) {
      // フォールバックも失敗したら下の持ち越しへ
    }
  }
  if (result && result.source) {
    turn.segments.push({ source: result.source, translation: result.translation });
    refreshTurnDisplayText(turn);
    renderHistory();
    logDebug(
      `区間確定 ${turn.segments.length}: 「${result.source.slice(0, 20)}」→「${result.translation.slice(0, 20)}」`
    );
  } else if (!result) {
    turn.carryChunks = [pcm];
    turn.carryBytes = pcm.length;
    logDebug('区間処理 失敗（次の区間へ持ち越し）');
  }
  // result があって source が空 = 無音区間なのでそのまま捨てる
}

// 表示用テキスト = 確定区間の連結 ＋ 末尾暫定
function refreshTurnDisplayText(turn) {
  const src = turn.segments.map((s) => s.source).filter(Boolean);
  const tgt = turn.segments.map((s) => s.translation).filter(Boolean);
  if (turn.tailSource) src.push(turn.tailSource);
  if (turn.tailTranslation) tgt.push(turn.tailTranslation);
  turn.sourceText = joinParts(src, turn.sourceLang);
  turn.targetText = joinParts(tgt, turn.targetLang);
}

// 日本語・中国語・韓国語は区切りを詰め、それ以外はスペースでつなぐ
function joinParts(parts, langCode) {
  const sep = ['ja', 'zh', 'ko'].includes(langCode) ? '' : ' ';
  return parts.join(sep);
}

// 区間翻訳用の文脈 = 会話履歴 ＋ このターンで確定済みの前半
function buildSegmentContext(turn) {
  const base = buildContextText();
  if (!turn.segments.length) {
    return base;
  }
  const earlier = turn.segments
    .map((s) => `[${turn.sourceLang}] ${s.source} → [${turn.targetLang}] ${s.translation}`)
    .join('\n');
  const extra =
    'Earlier parts of the current utterance (already shown to the user; ' +
    'translate the new audio continuing from them):\n' +
    earlier;
  return base ? `${base}\n\n${extra}` : extra;
}

// ============================================================================
// 末尾暫定（現在の区間が長い時に、途中までの訳を先行表示する）
// ============================================================================
function startTailLoop() {
  stopTailLoop();
  state.tailTimerId = setInterval(() => {
    void runTailPass();
  }, TAIL_INTERIM_MS);
}

function stopTailLoop() {
  if (state.tailTimerId) {
    clearInterval(state.tailTimerId);
    state.tailTimerId = null;
  }
}

async function runTailPass() {
  const turn = state.currentTurn;
  if (!turn || state.pttSide !== turn.speaker) return;
  if (state.tailInFlight) return;
  // 区間が約2.5秒を超えたら末尾暫定を出す（短い区間は確定を待つ）
  if (turn.carryBytes + turn.segBytes < 32000 * 2.5) return;

  const seq = ++state.tailSeq;
  const openSeq = turn.openSeq;
  const pcm = concatUint8Arrays(turn.carryChunks.concat(turn.segChunks));
  state.tailInFlight = true;
  try {
    const combined = await transcribeAndTranslateWithGemini(
      pcm,
      turn.sourceLang,
      turn.targetLang,
      buildSegmentContext(turn)
    ).catch(() => null);
    if (
      state.currentTurn === turn &&
      turn.openSeq === openSeq &&
      seq === state.tailSeq &&
      combined &&
      combined.source
    ) {
      turn.tailSource = combined.source;
      turn.tailTranslation = combined.translation;
      refreshTurnDisplayText(turn);
      renderHistory();
    }
  } finally {
    state.tailInFlight = false;
  }
}

// 録音済みターンの確定処理（全文音声で文字起こし＋翻訳を取り直す）
async function processRecordedTurn(turn) {
  try {
    const pcm = concatUint8Arrays(turn.micChunks);
    turn.micChunks = [];
    turn.micBytes = 0;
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
      completeTurn(turn);
      if (!state.pttSide) {
        setStatus('ready');
      }
      return;
    }
    if (combined) {
      // 音声は届いたが発話なし → ターン破棄
      if (state.currentTurn === turn) {
        state.currentTurn = null;
      }
      setStatus('ready');
      renderHistory();
      return;
    }
    // 一括処理が使えない場合は従来の2段処理へ
    const transcript = await transcribeAudioWithGemini(pcm, turn.sourceLang);
    logDebug(`文字起こし OK: 「${transcript.slice(0, 30)}」`);
    if (!transcript) {
      if (state.currentTurn === turn) {
        state.currentTurn = null;
      }
      setStatus('ready');
      renderHistory();
      return;
    }
    turn.sourceText = transcript;
    turn.targetText = await translateTextWithGemini(
      transcript,
      turn.sourceLang,
      turn.targetLang
    );
    completeTurn(turn);
    if (!state.pttSide) {
      setStatus('ready');
    }
  } catch (err) {
    logDebug(`処理 エラー: ${err.message || err}`);
    showAlert(err.message || '翻訳に失敗しました。');
    setStatus('error');
    if (state.currentTurn === turn) {
      state.currentTurn = null;
    }
    renderHistory();
  }
}

// ============================================================================
// Gemini REST 呼び出し
// ============================================================================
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
async function transcribeAndTranslateWithGemini(
  pcmBytes,
  sourceLang,
  targetLang,
  contextText
) {
  const srcName = findLanguage(sourceLang).nativeName;
  const tgtName = findLanguage(targetLang).nativeName;
  const context = contextText !== undefined ? contextText : buildContextText();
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

async function translateTextWithGemini(text, sourceLang, targetLang, contextText) {
  const srcName = findLanguage(sourceLang).nativeName;
  const tgtName = findLanguage(targetLang).nativeName;
  const context = contextText !== undefined ? contextText : buildContextText();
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

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function pcmToWavBytes(pcmBytes, sampleRate) {
  const dataLength = pcmBytes.length;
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
  new Uint8Array(buffer).set(pcmBytes, 44);
  return new Uint8Array(buffer);
}

// ============================================================================
// マイクPCM入力処理（Push-to-Talk の録音チャンクをターンに溜める）
// ============================================================================
function handleMicPcmChunk({ bytes, rms }) {
  if (!state.pttSide) {
    // 押していない間のチャンクは捨てる（キャプチャ自体は生かし続ける）
    return;
  }
  const turn = state.currentTurn;
  if (!turn) return;
  turn.micChunks.push(bytes);
  turn.micBytes += bytes.length;
  // 録音上限は約60秒（16kHz/16bit = 32KB/秒）。超えたら古い方から捨てる
  while (turn.micBytes > 32000 * 60 && turn.micChunks.length > 1) {
    turn.micBytes -= turn.micChunks[0].length;
    turn.micChunks.shift();
  }

  // 区切り判定：現在の区間にも積み、無音の長さで文節を区切る
  turn.segChunks.push(bytes);
  turn.segBytes += bytes.length;
  const chunkMs = bytes.length / BYTES_PER_MS;
  if (typeof rms === 'number' && rms >= SEGMENT_RMS_THRESHOLD) {
    turn.segSilenceMs = 0;
    turn.segHasSpeech = true;
  } else {
    turn.segSilenceMs += chunkMs;
  }
  const segMs = turn.segBytes / BYTES_PER_MS;
  if (
    (turn.segHasSpeech &&
      turn.segSilenceMs >= SEGMENT_SILENCE_MS &&
      segMs >= SEGMENT_MIN_MS) ||
    segMs >= SEGMENT_MAX_MS
  ) {
    closeSegment(turn);
  }
}

// ============================================================================
// ターン確定・画面描画
// ============================================================================
function completeTurn(turn) {
  const sourceText = (turn.sourceText || '').trim();
  const targetText = (turn.targetText || '').trim();

  if (state.currentTurn === turn) {
    state.currentTurn = null;
  }

  if (!sourceText && !targetText) {
    renderHistory();
    return;
  }

  state.history.push({
    id: turn.id,
    speaker: turn.speaker,
    sourceLang: turn.sourceLang,
    targetLang: turn.targetLang,
    sourceText,
    targetText,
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

function renderHistory() {
  const items = [...state.history];
  if (state.currentTurn) {
    items.push({
      ...state.currentTurn,
      isStreaming: true,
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

    // メタ行（話者方向ラベル＋時刻。ストリーミング中は「暫定」も付ける）
    const meta = document.createElement('div');
    meta.className = 'turn-meta';

    const dirSpan = document.createElement('span');
    const srcName = findLanguage(item.sourceLang).nativeName;
    const dstName = findLanguage(item.targetLang).nativeName;
    const timeStr = formatTime(item.timestamp);
    dirSpan.textContent =
      `${srcName} → ${dstName}  ${timeStr}` +
      (item.isStreaming && item.targetText ? ' ・暫定' : '');
    meta.appendChild(dirSpan);
    bubble.appendChild(meta);

    // 訳文（大きく表示）
    const translatedP = document.createElement('p');
    translatedP.className = 'turn-translated';
    translatedP.textContent = item.targetText || (item.isStreaming ? '…' : '');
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

// 起動
init();
