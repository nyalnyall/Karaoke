(() => {
  'use strict';

  /* =========================================================================
   * Constants & Storage Keys
   * ========================================================================= */
  const STORAGE_KEYS = {
    YT_API_KEY: 'gitkaraoke_yt_api_key',
    GAS_URL: 'gitkaraoke_gas_url',
    FAVORITES: 'gitkaraoke_favorites_cache',
    HISTORY: 'gitkaraoke_history_cache', // GAS(スプレッドシート)履歴のキャッシュ
    LOCAL_HISTORY: 'gitkaraoke_history_local', // この端末の歌唱履歴
    QUOTA: 'gitkaraoke_yt_quota',
    MIXER: 'gitkaraoke_mixer_prefs',
    GUIDE_OFFSET: 'gitkaraoke_guide_offset_ms',
    GUIDE_AUTOFOLLOW: 'gitkaraoke_guide_autofollow',
    LYRICS: 'gitkaraoke_lyrics_v1', // 歌詞本文のキャッシュ（最大200曲）
    LYRICS_PREFS: 'gitkaraoke_lyrics_prefs_v1', // 曲ごとの歌詞の選択（LRCLIB id）とずれ
    MYLISTS: 'gitkaraoke_mylists_v1',
    BGM_EQ: 'gitkaraoke_bgm_eq',
    QUEUE_AUTONEXT: 'gitkaraoke_queue_autonext',
    LYRICS_OVERLAY: 'gitkaraoke_lyrics_overlay',
    LYRICS_STYLE: 'gitkaraoke_lyrics_style',
    VOICE_STYLE: 'gitkaraoke_voice_style',
    FEATURE_GUIDE: 'gitkaraoke_feature_guide',
    GOOGLE_CLIENT_ID: 'gitkaraoke_google_client_id',
    LIBRARY: 'gitkaraoke_library_cache',
    DRIVE_FOLDER_ID: 'gitkaraoke_drive_folder_id',
  };

  // お手本(音程ガイド)機能のマスク。?guide=1 で有効化、?guide=0 で無効化（localStorage に記憶）
  const FEATURE_GUIDE = (() => {
    try {
      const q = new URLSearchParams(window.location.search).get('guide');
      if (q === '1' || q === '0') localStorage.setItem(STORAGE_KEYS.FEATURE_GUIDE, q);
      return localStorage.getItem(STORAGE_KEYS.FEATURE_GUIDE) === '1';
    } catch {
      return false;
    }
  })();

  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const MIN_MIDI = 48; // C3 (~130.81 Hz)
  const MAX_MIDI = 84; // C6 (~1046.50 Hz)
  const PITCH_HISTORY_LEN = 220;

  const MEDIA_DB_NAME = 'gitkaraoke_media_db';
  const MEDIA_DB_VERSION = 2;
  const MEDIA_STORE_NAME = 'tracks';
  const MEDIA_AUDIO_STORE_NAME = 'audio';
  // Phase 4: Guide pitch (お手本音程バー)
  const GUIDE_DT = 0.04; // 25fps
  const GUIDE_FUTURE_SEC = 2.5; // 先読み表示秒数
  const GUIDE_PLAYHEAD_RATIO = 0.55; // プレイヘッドの横位置(プロット幅比)
  const GUIDE_HIT_TOLERANCE = 1.5; // 判定ヒット許容(半音)
  const GUIDE_LEGACY_T0 = 0.032; // t0 未記録の旧解析データ（16kHz・窓1024の中心）
  const GUIDE_ANALYSIS_RATES = [16000, 22050]; // 解析用ダウンサンプリング候補
  // Phase 5: Google Drive + Spreadsheet Library
  const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
  // 1回のGoogleログインで「YouTube検索」と「ドライブ（このアプリのファイルのみ）」の両方を許可してもらう
  const GOOGLE_SCOPES = { drive: DRIVE_SCOPE, youtube: YOUTUBE_SCOPE };
  const DRIVE_API = 'https://www.googleapis.com/drive/v3';
  const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
  const DRIVE_FOLDER_NAME = 'GitKaraoke';
  const VOCAL_MODE_LABELS = {
    original: '原曲',
    offVocal: 'ボーカルカット',
    vocalFocus: 'ボーカル強調',
  };

  const EQ_PRESETS = {
    flat:    { label: 'フラット',  low:  0, mid:  0, high:  0 },
    vocal:   { label: 'ボーカル',  low: -2, mid:  4, high:  3 },
    warm:    { label: 'ウォーム',  low:  5, mid: -1, high: -3 },
    bright:  { label: 'ブライト',  low: -3, mid:  2, high:  6 },
    karaoke: { label: 'カラオケ',  low:  2, mid:  5, high:  4 },
    bass:    { label: 'バス強調',  low:  8, mid: -2, high: -2 },
  };

  /* =========================================================================
   * Application State
   * ========================================================================= */
  const state = {
    ytApiKey: localStorage.getItem(STORAGE_KEYS.YT_API_KEY) || '',
    gasUrl: localStorage.getItem(STORAGE_KEYS.GAS_URL) || '',
    googleClientId: localStorage.getItem(STORAGE_KEYS.GOOGLE_CLIENT_ID) || '',
    favorites: loadJson(STORAGE_KEYS.FAVORITES, []),
    localHistory: loadLocalHistoryWithMigration(), // 先に実行（旧 HISTORY の移行を反映させるため）
    history: loadJson(STORAGE_KEYS.HISTORY, []), // GAS 履歴キャッシュ
    historyFilter: 'all', // 'all' | 'local' | 'gas'
    searchResults: [],
    currentSong: null,

    // Mixer preferences
    bgmVolume: 80,
    micVolume: 100,
    echoLevel: 35,
    echoDelay: 240,
    echoFeedback: 35,
    voicePreset: 'normal',
    lowLatencyMode: false,
    monitorMode: 'full', // 'full' | 'wetOnly' | 'off'
    isMobile: /iPhone|iPad|iPod|Android/i.test(navigator.userAgent),
    // iPadOS は Mac と同じ UA を返すためタッチ点数でも判定
    isIOS:
      /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),

    // YouTube IFrame API
    ytApiReady: false,
    ytPlayer: null,
    pendingVideoId: null,

    // Local Media & BGM Web Audio (persistent across mic toggles)
    playerMode: 'youtube', // 'youtube' | 'local'
    localTracks: [],
    currentLocalTrack: null,
    currentObjectUrl: null,
    vocalMode: 'original', // 'original' | 'offVocal' | 'vocalFocus'
    isSeekingLocal: false,
    bgmAudioCtx: null,
    bgmMediaSource: null,
    bgmOrigGain: null,
    bgmCutGain: null,
    bgmFocusGain: null,
    bgmMasterGain: null,

    // Web Audio API
    micActive: false,
    mediaStream: null,
    audioCtx: null,
    micSource: null,
    dryAnalyser: null,
    voiceInputGain: null,
    voiceOutGain: null,
    echoDryGain: null,
    echoWetGain: null,
    delayNode: null,
    echoFilter: null,
    echoFeedbackGain: null,
    monitorDryGain: null,
    monitorWetGain: null,
    micMasterGain: null,
    recMasterGain: null,
    safetyLimiter: null,
    recSafetyLimiter: null,
    activeVoiceNodes: [],
    activeOscillators: [],

    // Recording
    recorder: null,
    recorderChunks: [],
    recorderDest: null,

    // Reverb
    reverbNode: null,
    reverbWetGain: null,
    reverbLevel: 0,
    reverbDecay: 2.0,

    // Noise Gate
    noiseGateEnabled: false,
    noiseGateThreshold: -45,
    noiseGateGain: null,
    noiseGateOpen: false,

    // EQ
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    eqLowNode: null,
    eqMidNode: null,
    eqHighNode: null,

    // Pitch Detection & Canvas
    pitchRafId: null,
    pitchBuffer: null,
    corrBuffer: null,
    pitchHistory: new Array(PITCH_HISTORY_LEN).fill(null),
    smoothedMidi: null,
    voiceStyle: localStorage.getItem('gitkaraoke_voice_style') === 'smooth' ? 'smooth' : 'notes', // 'notes' | 'smooth'

    // Guide Pitch (お手本音程バー)
    guideTrack: null, // { dt, frames }
    guideSegments: [], // [{ start, end, midi }]
    guideRange: { min: MIN_MIDI, max: MAX_MIDI },
    userTimeline: [], // [{ t, midi, hit }]
    guideLiveMidi: null,
    guideCurrentHit: false,
    guideScore: { hits: 0, total: 0 },
    guideOffsetMs: Number(localStorage.getItem(STORAGE_KEYS.GUIDE_OFFSET)) || 0, // 手動/自動補正（+で お手本を遅らせる）
    calibSamples: [], // 自動補正用 { t, midi }（お手本時間軸上の自分の声）
    guideAutoFollow: localStorage.getItem(STORAGE_KEYS.GUIDE_AUTOFOLLOW) !== '0',
    lastAutoFollowAt: 0, // performance.now()
    guideScoreText: '',
    guideRafId: null,
    guideFromNotes: false, // お手本が採譜済みの音符(notes)由来か
    guideGrid: null, // 拍を4分割した16分音符の格子（秒）
    guideGeo: null, // 直近描画時の座標変換情報（編集のヒットテスト用）
    noteEdit: null, // { backup, selected, undo: [], dirty, drag }
    keyShift: 0, // キー変更（半音）
    keyRatio: 1, // 2^(keyShift/12)。再生用音源の時間 × keyRatio = 原曲の時間
    keyCache: new Map(), // keyShift -> objectURL（変換済み音源）
    keyRendering: false,

    // Lyrics
    lyrics: null, // { id, trackName, artistName, duration, synced:[{t,text}]|null, plain, raw }
    lyricsResults: [],
    lyricsOffset: 0, // 秒（+で歌詞を遅らせる）
    lyricsIndex: -2,
    lyricsUserScrollAt: 0,
    autoHistoryId: '',
    lyricsOverlayEnabled: localStorage.getItem('gitkaraoke_lyrics_overlay') !== '0',
    lyricsStyle: localStorage.getItem('gitkaraoke_lyrics_style') === 'simple' ? 'simple' : 'karaoke',
    analyzingTrackId: null,
    analyzeProgress: 0,

    // Cloud Library (Google Drive + Spreadsheet)
    libraryTracks: loadJson(STORAGE_KEYS.LIBRARY, []),
    libraryState: 'idle', // 'idle' | 'loading' | 'ok' | 'error'
    libraryError: '',
    cloudBusy: {}, // { [trackId]: '⬆ 45%' }
    driveToken: null, // メモリのみ保持（localStorage には保存しない）
    driveTokenExpiresAt: 0,
    googleGranted: { drive: false, youtube: false }, // 取得済みトークンで許可されたスコープ
    gisLoadPromise: null,
    tokenClient: null,
    tokenClientId: '',
    pendingToken: null, // { resolve, reject }
  };

  /* =========================================================================
   * DOM References
   * ========================================================================= */
  const dom = {
    micStatusBadge: document.getElementById('micStatusBadge'),
    gasStatusBadge: document.getElementById('gasStatusBadge'),
    openSettingsBtn: document.getElementById('openSettingsBtn'),

    // Player
    playerPlaceholder: document.getElementById('playerPlaceholder'),
    localMediaStage: document.getElementById('localMediaStage'),
    localMediaEl: document.getElementById('localMediaEl'),
    localAudioPoster: document.getElementById('localAudioPoster'),
    localPosterTitle: document.getElementById('localPosterTitle'),
    localPosterBadge: document.getElementById('localPosterBadge'),
    localTransportPanel: document.getElementById('localTransportPanel'),
    localSeekSlider: document.getElementById('localSeekSlider'),
    localTimeDisplay: document.getElementById('localTimeDisplay'),
    vocalModeGroup: document.getElementById('vocalModeGroup'),
    nowPlayingMeta: document.getElementById('nowPlayingMeta'),
    playBtn: document.getElementById('playBtn'),
    pauseBtn: document.getElementById('pauseBtn'),
    rewindBtn: document.getElementById('rewindBtn'),
    favoriteCurrentBtn: document.getElementById('favoriteCurrentBtn'),
    saveHistoryBtn: document.getElementById('saveHistoryBtn'),

    // Pitch Monitor
    currentNoteDisplay: document.getElementById('currentNoteDisplay'),
    currentFreqDisplay: document.getElementById('currentFreqDisplay'),
    currentCentsDisplay: document.getElementById('currentCentsDisplay'),
    micLevelFill: document.getElementById('micLevelFill'),
    pitchCanvas: document.getElementById('pitchCanvas'),
    pitchOverlay: document.getElementById('pitchOverlay'),
    guideScoreBadge: document.getElementById('guideScoreBadge'),
    voiceStyleToggle: document.getElementById('voiceStyleToggle'),
    guideSyncRow: document.getElementById('guideSyncRow'),
    guideOffsetSlider: document.getElementById('guideOffsetSlider'),
    guideOffsetValue: document.getElementById('guideOffsetValue'),
    guideAutoSyncBtn: document.getElementById('guideAutoSyncBtn'),
    guideAutoFollowToggle: document.getElementById('guideAutoFollowToggle'),
    guideEditBtn: document.getElementById('guideEditBtn'),
    noteEditBar: document.getElementById('noteEditBar'),
    noteEditInfo: document.getElementById('noteEditInfo'),
    keyDownBtn: document.getElementById('keyDownBtn'),
    keyUpBtn: document.getElementById('keyUpBtn'),
    keyResetBtn: document.getElementById('keyResetBtn'),
    keyValue: document.getElementById('keyValue'),
    keyStatus: document.getElementById('keyStatus'),
    lyricsOverlay: document.getElementById('lyricsOverlay'),
    lyricsOverlayCurrent: document.getElementById('lyricsOverlayCurrent'),
    lyricsOverlayNext: document.getElementById('lyricsOverlayNext'),
    lyricsOverlayToggle: document.getElementById('lyricsOverlayToggle'),
    lyricsStyleGroup: document.getElementById('lyricsStyleGroup'),
    lyricsSearchBtn: document.getElementById('lyricsSearchBtn'),
    lyricsSearchForm: document.getElementById('lyricsSearchForm'),
    lyricsQueryTitle: document.getElementById('lyricsQueryTitle'),
    lyricsQueryArtist: document.getElementById('lyricsQueryArtist'),
    lyricsResults: document.getElementById('lyricsResults'),
    lyricsMeta: document.getElementById('lyricsMeta'),
    lyricsSourceInfo: document.getElementById('lyricsSourceInfo'),
    lyricsSyncControls: document.getElementById('lyricsSyncControls'),
    lyricsOffsetInput: document.getElementById('lyricsOffsetInput'),
    videoWrapper: document.querySelector('.video-wrapper'),
    mylistCountBadge: document.getElementById('mylistCountBadge'),
    endScreen: document.getElementById('endScreen'),
    endCards: document.getElementById('endCards'),
    endReplayBtn: document.getElementById('endReplayBtn'),
    endCloseBtn: document.getElementById('endCloseBtn'),
    mylistIndexView: document.getElementById('mylistIndexView'),
    mylistDetailView: document.getElementById('mylistDetailView'),
    mylistIndexList: document.getElementById('mylistIndexList'),
    mylistNewBtn: document.getElementById('mylistNewBtn'),
    mylistNewForm: document.getElementById('mylistNewForm'),
    mylistNewName: document.getElementById('mylistNewName'),
    mylistImportToggleBtn: document.getElementById('mylistImportToggleBtn'),
    mylistImportBox: document.getElementById('mylistImportBox'),
    mylistImportText: document.getElementById('mylistImportText'),
    mylistImportBtn: document.getElementById('mylistImportBtn'),
    mylistBackBtn: document.getElementById('mylistBackBtn'),
    mylistDetailName: document.getElementById('mylistDetailName'),
    mylistRenameForm: document.getElementById('mylistRenameForm'),
    mylistRenameInput: document.getElementById('mylistRenameInput'),
    mylistRenameBtn: document.getElementById('mylistRenameBtn'),
    mylistPlayBtn: document.getElementById('mylistPlayBtn'),
    mylistShuffleBtn: document.getElementById('mylistShuffleBtn'),
    mylistAutoNextToggle: document.getElementById('mylistAutoNextToggle'),
    mylistExportBtn: document.getElementById('mylistExportBtn'),
    mylistDeleteBtn: document.getElementById('mylistDeleteBtn'),
    mylistItems: document.getElementById('mylistItems'),
    mylistPicker: document.getElementById('mylistPicker'),
    mylistPickerClose: document.getElementById('mylistPickerClose'),
    mylistPickerSong: document.getElementById('mylistPickerSong'),
    mylistPickerLists: document.getElementById('mylistPickerLists'),
    mylistPickerNewForm: document.getElementById('mylistPickerNewForm'),
    mylistPickerNewName: document.getElementById('mylistPickerNewName'),
    addToMylistBtn: document.getElementById('addToMylistBtn'),
    queueBar: document.getElementById('queueBar'),
    queueInfo: document.getElementById('queueInfo'),
    queuePrevBtn: document.getElementById('queuePrevBtn'),
    queueNextBtn: document.getElementById('queueNextBtn'),
    queueStopBtn: document.getElementById('queueStopBtn'),
    fullscreenBtn: document.getElementById('fullscreenBtn'),
    fsControls: document.getElementById('fsControls'),
    fsHotzone: document.getElementById('fsHotzone'),
    fsPlayBtn: document.getElementById('fsPlayBtn'),
    fsRewindBtn: document.getElementById('fsRewindBtn'),
    fsMicBtn: document.getElementById('fsMicBtn'),
    fsExitBtn: document.getElementById('fsExitBtn'),
    fsLyricsOffset: document.getElementById('fsLyricsOffset'),
    lyricsOffsetSlider: document.getElementById('lyricsOffsetSlider'),
    lyricsOffsetRange: document.getElementById('lyricsOffsetRange'),
    lyricsApplyDiffBtn: document.getElementById('lyricsApplyDiffBtn'),
    lyricsResetOffsetBtn: document.getElementById('lyricsResetOffsetBtn'),
    lyricsOtherBtn: document.getElementById('lyricsOtherBtn'),
    lyricsClearBtn: document.getElementById('lyricsClearBtn'),
    lyricsView: document.getElementById('lyricsView'),

    // Mixer
    micToggleBtn: document.getElementById('micToggleBtn'),
    lowLatencyToggle: document.getElementById('lowLatencyToggle'),
    monitorModeGroup: document.getElementById('monitorModeGroup'),
    latencyRecommendNote: document.getElementById('latencyRecommendNote'),
    audioLatencyBadge: document.getElementById('audioLatencyBadge'),
    mixerLevelFill: document.getElementById('mixerLevelFill'),
    bgmVolumeSlider: document.getElementById('bgmVolumeSlider'),
    bgmVolumeValue: document.getElementById('bgmVolumeValue'),
    mobileBgmNotice: document.getElementById('mobileBgmNotice'),
    micVolumeSlider: document.getElementById('micVolumeSlider'),
    micVolumeValue: document.getElementById('micVolumeValue'),
    echoSlider: document.getElementById('echoSlider'),
    echoValue: document.getElementById('echoValue'),
    echoDelaySlider: document.getElementById('echoDelaySlider'),
    echoDelayValue: document.getElementById('echoDelayValue'),
    echoFeedbackSlider: document.getElementById('echoFeedbackSlider'),
    echoFeedbackValue: document.getElementById('echoFeedbackValue'),
    voicePresetGroup: document.getElementById('voicePresetGroup'),

    // Tabs & Lists
    tabBtns: document.querySelectorAll('.tab-btn'),
    tabPanels: document.querySelectorAll('.tab-panel'),
    directUrlForm: document.getElementById('directUrlForm'),
    directUrlInput: document.getElementById('directUrlInput'),
    searchForm: document.getElementById('searchForm'),
    searchInput: document.getElementById('searchInput'),
    searchSubmitBtn: document.getElementById('searchSubmitBtn'),
    quotaHint: document.getElementById('quotaHint'),
    searchResultsList: document.getElementById('searchResultsList'),
    favoritesList: document.getElementById('favoritesList'),
    historyList: document.getElementById('historyList'),
    historyFilterGroup: document.getElementById('historyFilterGroup'),
    favCountBadge: document.getElementById('favCountBadge'),
    historyCountBadge: document.getElementById('historyCountBadge'),
    localCountBadge: document.getElementById('localCountBadge'),
    favSyncNote: document.getElementById('favSyncNote'),
    historySyncNote: document.getElementById('historySyncNote'),
    refreshGasBtn1: document.getElementById('refreshGasBtn1'),
    refreshGasBtn2: document.getElementById('refreshGasBtn2'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    localDropZone: document.getElementById('localDropZone'),
    localFileInput: document.getElementById('localFileInput'),
    selectLocalFilesBtn: document.getElementById('selectLocalFilesBtn'),
    localTracksList: document.getElementById('localTracksList'),
    cloudCountBadge: document.getElementById('cloudCountBadge'),
    cloudStatusNote: document.getElementById('cloudStatusNote'),
    driveLoginBtn: document.getElementById('driveLoginBtn'),
    refreshLibraryBtn: document.getElementById('refreshLibraryBtn'),
    cloudLibraryList: document.getElementById('cloudLibraryList'),

    // Settings Modal
    settingsModal: document.getElementById('settingsModal'),
    settingsForm: document.getElementById('settingsForm'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    cancelSettingsBtn: document.getElementById('cancelSettingsBtn'),
    clearSettingsBtn: document.getElementById('clearSettingsBtn'),
    ytApiKeyInput: document.getElementById('ytApiKeyInput'),
    shareConfigImportInput: document.getElementById('shareConfigImportInput'),
    importShareConfigBtn: document.getElementById('importShareConfigBtn'),
    toggleApiKeyVisBtn: document.getElementById('toggleApiKeyVisBtn'),
    gasUrlInput: document.getElementById('gasUrlInput'),
    gasUrlWarning: document.getElementById('gasUrlWarning'),
    googleClientIdInput: document.getElementById('googleClientIdInput'),
    testGasBtn: document.getElementById('testGasBtn'),
    gasTestResult: document.getElementById('gasTestResult'),
    copyShareConfigBtn: document.getElementById('copyShareConfigBtn'),

    toastContainer: document.getElementById('toastContainer'),

    recToggleBtn: document.getElementById('recToggleBtn'),
    reverbSlider: document.getElementById('reverbSlider'),
    reverbValue: document.getElementById('reverbValue'),
    reverbDecaySlider: document.getElementById('reverbDecaySlider'),
    reverbDecayValue: document.getElementById('reverbDecayValue'),
    noiseGateToggle: document.getElementById('noiseGateToggle'),
    eqLowSlider: document.getElementById('eqLowSlider'),
    eqLowValue: document.getElementById('eqLowValue'),
    eqMidSlider: document.getElementById('eqMidSlider'),
    eqMidValue: document.getElementById('eqMidValue'),
    eqHighSlider: document.getElementById('eqHighSlider'),
    eqHighValue: document.getElementById('eqHighValue'),
  };

  /* =========================================================================
   * Utility Helpers
   * ========================================================================= */
  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      console.warn('localStorage write failed:', err);
    }
  }

  /**
   * 端末履歴の初回移行: 旧版は GAS 未設定時に HISTORY キーへ端末履歴を保存していたため、
   * GAS 未設定ならそれを端末履歴として引き継ぎ、HISTORY は GAS キャッシュ専用にする。
   */
  function loadLocalHistoryWithMigration() {
    const existing = loadJson(STORAGE_KEYS.LOCAL_HISTORY, null);
    if (Array.isArray(existing)) return existing;
    let migrated = [];
    if (!localStorage.getItem(STORAGE_KEYS.GAS_URL)) {
      migrated = loadJson(STORAGE_KEYS.HISTORY, []);
      localStorage.removeItem(STORAGE_KEYS.HISTORY);
    }
    saveJson(STORAGE_KEYS.LOCAL_HISTORY, migrated);
    return migrated;
  }

  function decodeHtmlEntities(str) {
    if (!str) return '';
    const parser = new DOMParser();
    const doc = parser.parseFromString(str, 'text/html');
    return doc.documentElement.textContent || str;
  }

  function showToast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    dom.toastContainer.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  function formatTimestamp(isoString) {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return '';
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${m}/${day} ${hh}:${mm}`;
  }

  function getTodayString() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function getQuotaCount() {
    const today = getTodayString();
    const q = loadJson(STORAGE_KEYS.QUOTA, { date: today, count: 0 });
    if (q.date !== today) {
      return 0;
    }
    return Number(q.count) || 0;
  }

  function incrementQuotaCount() {
    const today = getTodayString();
    const nextCount = getQuotaCount() + 1;
    saveJson(STORAGE_KEYS.QUOTA, { date: today, count: nextCount });
    updateQuotaUI();
  }

  function updateQuotaUI() {
    const count = getQuotaCount();
    dom.quotaHint.textContent = `本日の検索: ${count}回`;
  }

  function getThumbnailUrl(videoId) {
    return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
  }

  /**
   * Extract an 11-character YouTube video ID from a URL or raw ID.
   */
  function extractVideoId(input) {
    const trimmed = (input || '').trim();
    if (!trimmed) return null;

    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
      return trimmed;
    }

    try {
      const url = new URL(trimmed);
      const host = url.hostname.replace(/^www\./, '');

      if (host === 'youtu.be') {
        const seg = url.pathname.split('/').filter(Boolean)[0];
        if (seg && /^[a-zA-Z0-9_-]{11}$/.test(seg)) return seg;
      }

      if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
        const vParam = url.searchParams.get('v');
        if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) return vParam;

        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && ['embed', 'shorts', 'live', 'v'].includes(parts[0])) {
          if (/^[a-zA-Z0-9_-]{11}$/.test(parts[1])) return parts[1];
        }
      }
    } catch {
      // Fallback regex if URL constructor fails on partial URL
      const match = trimmed.match(/(?:v=|\/shorts\/|\/embed\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
      if (match) return match[1];
    }

    return null;
  }

  /* =========================================================================
   * YouTube IFrame Player API
   * ========================================================================= */
  function initYouTubeIframeAPI() {
    window.onYouTubeIframeAPIReady = () => {
      state.ytApiReady = true;
      if (state.pendingVideoId) {
        const vid = state.pendingVideoId;
        state.pendingVideoId = null;
        mountOrLoadPlayer(vid);
      }
    };

    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    const firstScript = document.getElementsByTagName('script')[0];
    firstScript.parentNode.insertBefore(tag, firstScript);
  }

  function mountOrLoadPlayer(videoId) {
    if (!state.ytApiReady || typeof YT === 'undefined' || !YT.Player) {
      state.pendingVideoId = videoId;
      return;
    }

    if (state.ytPlayer && typeof state.ytPlayer.loadVideoById === 'function') {
      state.ytPlayer.loadVideoById(videoId);
      state.ytPlayer.setVolume(state.bgmVolume);
      return;
    }

    const playerVars = {
      playsinline: 1,
      rel: 0,
      fs: 0, // YouTube 側の全画面は字幕を重ねられないため、独自の全画面（.video-wrapper）を使う
      modestbranding: 1,
      enablejsapi: 1,
    };
    if (window.location.protocol.startsWith('http')) {
      playerVars.origin = window.location.origin;
    }

    state.ytPlayer = new YT.Player('ytPlayer', {
      videoId,
      playerVars,
      events: {
        onReady: (event) => {
          event.target.setVolume(state.bgmVolume);
          event.target.playVideo();
        },
        onStateChange: handlePlayerStateChange,
        onError: handlePlayerError,
      },
    });
  }

  function handlePlayerStateChange(event) {
    if (!state.ytPlayer || !state.currentSong) return;
    if (event.data === YT.PlayerState.ENDED && state.playerMode !== 'local') {
      showEndScreen();
    } else if (event.data === YT.PlayerState.PLAYING) {
      hideEndScreen();
    }

    if (event.data === YT.PlayerState.PLAYING || event.data === YT.PlayerState.CUED) {
      if (typeof state.ytPlayer.getVideoData === 'function') {
        const data = state.ytPlayer.getVideoData();
        if (data && data.video_id === state.currentSong.videoId && data.title) {
          const needsTitleUpdate =
            !state.currentSong.title ||
            state.currentSong.title.startsWith('YouTube動画 (');
          if (needsTitleUpdate) {
            state.currentSong.title = data.title;
            state.currentSong.channelTitle = data.author || state.currentSong.channelTitle;
            updateNowPlayingUI();
            // URL直接読込で仮タイトルのまま記録した履歴も本来の曲名に更新
            const rec = state.localHistory.find((e) => e.id === state.autoHistoryId);
            if (rec) {
              rec.title = state.currentSong.title;
              rec.channelTitle = state.currentSong.channelTitle;
              saveJson(STORAGE_KEYS.LOCAL_HISTORY, state.localHistory);
              renderHistory();
            }
          }
        }
      }
    }
  }

  function handlePlayerError(event) {
    const code = event.data;
    let msg = '動画の読み込みに失敗しました。';
    if (code === 101 || code === 150) {
      msg = 'この動画は投稿者の設定により外部サイトでの埋め込み再生が禁止されています。別の動画をお試しください。';
    } else if (code === 100) {
      msg = '動画が見つからないか、非公開に設定されています。';
    } else if (code === 2) {
      msg = '無効な動画IDです。';
    }
    showToast(msg, 'error');
  }

  function loadSong(song) {
    if (!song || !song.videoId) return;
    if (!queueLoading) clearQueue();
    hideEndScreen();
    sessionPlayed.add(`yt:${song.videoId}`);

    state.playerMode = 'youtube';
    state.currentLocalTrack = null;
    if (dom.localMediaEl && !dom.localMediaEl.paused) {
      dom.localMediaEl.pause();
    }
    if (dom.localMediaStage) dom.localMediaStage.hidden = true;
    if (dom.localTransportPanel) dom.localTransportPanel.hidden = true;
    setGuideTrack(null);
    resetKeyShiftState();

    state.currentSong = {
      videoId: song.videoId,
      title: song.title || `YouTube動画 (${song.videoId})`,
      channelTitle: song.channelTitle || 'YouTube',
      thumbnail: song.thumbnail || getThumbnailUrl(song.videoId),
    };

    // YouTube で流した曲は自動でこの端末の履歴に記録（同じ動画は先頭へ移動、最大50件）
    state.autoHistoryId = recordLocalHistory(state.currentSong).id;

    dom.playerPlaceholder.classList.add('hidden');
    dom.playBtn.disabled = false;
    dom.pauseBtn.disabled = false;
    dom.rewindBtn.disabled = false;
    dom.favoriteCurrentBtn.disabled = false;
    dom.saveHistoryBtn.disabled = false;

    updateMobileBgmNotice();
    updateNowPlayingUI();
    restoreLyricsForCurrentSong();
    mountOrLoadPlayer(song.videoId);
    closeDockIfCompact();
  }

  /** アイコン＋ラベルのボタン表示（狭い画面ではラベルを CSS で隠す） */
  function setBtnLabel(btn, icon, label) {
    if (!btn) return;
    btn.textContent = '';
    const i = document.createElement('span');
    i.className = 'bi';
    i.textContent = icon;
    const l = document.createElement('span');
    l.className = 'bl';
    l.textContent = label;
    btn.append(i, l);
    btn.title = label;
  }

  function updateNowPlayingUI() {
    updateBgmEqAvailability();
    if (dom.addToMylistBtn) {
      dom.addToMylistBtn.disabled = !(
        (state.playerMode === 'local' && state.currentLocalTrack) ||
        (state.playerMode !== 'local' && state.currentSong)
      );
    }
    if (state.playerMode === 'local' && state.currentLocalTrack) {
      dom.nowPlayingMeta.textContent = `📁 ${state.currentLocalTrack.title}`;
      dom.favoriteCurrentBtn.classList.remove('favorited');
      setBtnLabel(dom.favoriteCurrentBtn, '☆', 'お気に入り');
      return;
    }

    if (!state.currentSong) {
      dom.nowPlayingMeta.textContent = '曲が選択されていません';
      dom.favoriteCurrentBtn.classList.remove('favorited');
      setBtnLabel(dom.favoriteCurrentBtn, '☆', 'お気に入り');
      return;
    }

    dom.nowPlayingMeta.textContent = `${state.currentSong.title}`;
    const isFav = state.favorites.some((f) => f.videoId === state.currentSong.videoId);
    dom.favoriteCurrentBtn.classList.toggle('favorited', isFav);
    setBtnLabel(dom.favoriteCurrentBtn, isFav ? '★' : '☆', isFav ? 'お気に入り済' : 'お気に入り');
  }

  /* =========================================================================
   * Local Media Player, Vocal Separation (Mid/Side), & IndexedDB Storage
   * ========================================================================= */
  function formatMediaTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const total = Math.floor(sec);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  let mediaDbPromise = null;

  function openMediaDb() {
    if (mediaDbPromise) return mediaDbPromise;
    mediaDbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('このブラウザは IndexedDB に対応していません'));
        return;
      }
      const req = indexedDB.open(MEDIA_DB_NAME, MEDIA_DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(MEDIA_STORE_NAME)) {
          db.createObjectStore(MEDIA_STORE_NAME, { keyPath: 'id' });
        }
        // v2: 音源本体は別ストアに ArrayBuffer で保存（メタ更新時に音源を書き戻さないため）
        if (!db.objectStoreNames.contains(MEDIA_AUDIO_STORE_NAME)) {
          db.createObjectStore(MEDIA_AUDIO_STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onblocked = () => {
        showToast('別のタブでこのアプリが開いているため保存領域を更新できません。他のタブを閉じてください。', 'error');
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          mediaDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        mediaDbPromise = null;
        reject(req.error || new Error('IndexedDB を開けませんでした'));
      };
    });
    return mediaDbPromise;
  }

  function idbRequest(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbTxDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  async function dbGetAllTrackMetas() {
    const db = await openMediaDb();
    const tx = db.transaction(MEDIA_STORE_NAME, 'readonly');
    const rows = (await idbRequest(tx.objectStore(MEDIA_STORE_NAME).getAll())) || [];
    return rows
      .map((r) => ({
        id: r.id,
        title: r.title,
        mimeType: r.mimeType || 'audio/mpeg',
        duration: Number(r.duration) || 0,
        sizeBytes: Number(r.sizeBytes) || (r.blob ? r.blob.size : 0),
        sourceType: r.sourceType || 'local',
        driveFileId: r.driveFileId || '',
        pitchJsonDriveId: r.pitchJsonDriveId || '',
        cloudSyncedAt: r.cloudSyncedAt || '',
        needsPitchSync: Boolean(
          r.pitchTrack && (!r.pitchJsonDriveId || (r.pitchUploadedAt || '') !== (r.pitchAnalyzedAt || ''))
        ),
        hasPitchTrack: Boolean(r.pitchTrack),
        createdAt: r.createdAt || '',
      }))
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  /** メタデータのみ（音源なし）。旧形式レコードの blob は返さない */
  async function dbGetTrackMeta(id) {
    const db = await openMediaDb();
    const tx = db.transaction(MEDIA_STORE_NAME, 'readonly');
    const rec = await idbRequest(tx.objectStore(MEDIA_STORE_NAME).get(id));
    if (!rec) return null;
    const meta = { ...rec };
    delete meta.blob;
    return meta;
  }

  /** メタデータ＋音源（ArrayBuffer から新しく作った Blob。IndexedDB 由来の Blob 参照は返さない） */
  async function dbGetTrackById(id) {
    const db = await openMediaDb();
    const tx = db.transaction([MEDIA_STORE_NAME, MEDIA_AUDIO_STORE_NAME], 'readonly');
    const [rec, audio] = await Promise.all([
      idbRequest(tx.objectStore(MEDIA_STORE_NAME).get(id)),
      idbRequest(tx.objectStore(MEDIA_AUDIO_STORE_NAME).get(id)),
    ]);
    if (!rec) return null;
    const result = { ...rec };
    if (audio && audio.data) {
      result.blob = new Blob([audio.data], { type: audio.mimeType || rec.mimeType || '' });
    } else if (rec.blob) {
      // 旧形式(v1)の IndexedDB 内 Blob → 読めれば新しい Blob に複製し、次回保存時に audio ストアへ移行
      try {
        const buf = await rec.blob.arrayBuffer();
        result.blob = new Blob([buf], { type: rec.blob.type || rec.mimeType || '' });
        result.legacyAudioBuffer = buf;
      } catch (err) {
        console.warn('legacy blob unreadable:', err);
        result.blob = null;
        result.audioBroken = true;
      }
    } else {
      result.blob = null;
    }
    return result;
  }

  /**
   * レコード保存。音源は options.audio（Blob）を渡した時、または未移行の旧形式レコードの時だけ書き込む。
   * メタデータ更新（お手本・クラウド情報など）では音源を一切書き戻さない。
   */
  async function dbPutTrack(record, options = {}) {
    const meta = { ...record };
    const legacyBuf = meta.legacyAudioBuffer || null;
    delete meta.blob;
    delete meta.legacyAudioBuffer;
    delete meta.audioBroken;

    let audioData = null;
    let audioMime = meta.mimeType || '';
    if (options.audio) {
      audioData = await options.audio.arrayBuffer();
      audioMime = options.audio.type || audioMime;
    } else {
      const db0 = await openMediaDb();
      const exists = await idbRequest(
        db0.transaction(MEDIA_AUDIO_STORE_NAME, 'readonly').objectStore(MEDIA_AUDIO_STORE_NAME).count(meta.id)
      );
      if (!exists) {
        if (legacyBuf) {
          audioData = legacyBuf;
        } else if (record.blob) {
          audioData = await record.blob.arrayBuffer();
          audioMime = record.blob.type || audioMime;
        } else {
          // 旧形式レコード: IndexedDB 内 Blob を読み出して audio ストアへ移行
          const legacy = await dbGetLegacyBlobRef(meta.id);
          if (legacy) {
            try {
              audioData = await legacy.arrayBuffer();
              audioMime = legacy.type || audioMime;
            } catch (err) {
              console.warn('legacy blob migration failed (already broken):', err);
            }
          }
        }
      }
    }
    if (audioData) meta.sizeBytes = audioData.byteLength;

    // ArrayBuffer の取得（非同期）を終えてからトランザクションを開始する
    const db = await openMediaDb();
    const tx = db.transaction([MEDIA_STORE_NAME, MEDIA_AUDIO_STORE_NAME], 'readwrite');
    tx.objectStore(MEDIA_STORE_NAME).put(meta);
    if (audioData) {
      tx.objectStore(MEDIA_AUDIO_STORE_NAME).put({ id: meta.id, data: audioData, mimeType: audioMime });
    }
    await idbTxDone(tx);
  }

  async function dbGetLegacyBlobRef(id) {
    const db = await openMediaDb();
    const rec = await idbRequest(db.transaction(MEDIA_STORE_NAME, 'readonly').objectStore(MEDIA_STORE_NAME).get(id));
    return rec && rec.blob ? rec.blob : null;
  }

  async function dbDeleteTrack(id) {
    const db = await openMediaDb();
    const tx = db.transaction([MEDIA_STORE_NAME, MEDIA_AUDIO_STORE_NAME], 'readwrite');
    tx.objectStore(MEDIA_STORE_NAME).delete(id);
    tx.objectStore(MEDIA_AUDIO_STORE_NAME).delete(id);
    await idbTxDone(tx);
  }


  function probeMediaDuration(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const probe = document.createElement('video');
      probe.preload = 'metadata';
      const cleanup = (dur) => {
        URL.revokeObjectURL(url);
        resolve(Number.isFinite(dur) ? dur : 0);
      };
      const timer = setTimeout(() => cleanup(0), 4000);
      probe.onloadedmetadata = () => {
        clearTimeout(timer);
        cleanup(probe.duration);
      };
      probe.onerror = () => {
        clearTimeout(timer);
        cleanup(0);
      };
      probe.src = url;
    });
  }

  function ensureBgmAudioGraph() {
    if (state.bgmAudioCtx) {
      // iOS ではオーディオセッション切替後などに 'interrupted' になることがあるため running 以外は再開
      if (state.bgmAudioCtx.state !== 'running' && state.bgmAudioCtx.state !== 'closed') {
        state.bgmAudioCtx.resume().catch(() => {});
      }
      return state.bgmAudioCtx;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx({ latencyHint: 'playback' });
    const source = ctx.createMediaElementSource(dom.localMediaEl);
    const splitter = ctx.createChannelSplitter(2);

    const origGain = ctx.createGain();
    const cutGain = ctx.createGain();
    const focusGain = ctx.createGain();
    const masterGain = ctx.createGain();

    // Original path
    source.connect(origGain);
    origGain.connect(masterGain);

    // Vocal Cut path: (L - R) above 130Hz + (L + R)*0.5 below 130Hz to retain bass
    source.connect(splitter);
    const invR = ctx.createGain();
    invR.gain.value = -1.0;
    const sideHP = ctx.createBiquadFilter();
    sideHP.type = 'highpass';
    sideHP.frequency.value = 130;

    splitter.connect(sideHP, 0);
    splitter.connect(invR, 1);
    invR.connect(sideHP);
    sideHP.connect(cutGain);

    const bassSum = ctx.createGain();
    bassSum.gain.value = 0.5;
    const bassLP = ctx.createBiquadFilter();
    bassLP.type = 'lowpass';
    bassLP.frequency.value = 130;

    splitter.connect(bassSum, 0);
    splitter.connect(bassSum, 1);
    bassSum.connect(bassLP);
    bassLP.connect(cutGain);
    cutGain.connect(masterGain);

    // Vocal Focus path: (L + R)*0.5 bandpass 180Hz..4500Hz + 2kHz presence boost
    const midSum = ctx.createGain();
    midSum.gain.value = 0.5;
    const focusHP = ctx.createBiquadFilter();
    focusHP.type = 'highpass';
    focusHP.frequency.value = 180;
    const focusLP = ctx.createBiquadFilter();
    focusLP.type = 'lowpass';
    focusLP.frequency.value = 4500;
    const focusPeak = ctx.createBiquadFilter();
    focusPeak.type = 'peaking';
    focusPeak.frequency.value = 2000;
    focusPeak.Q.value = 0.9;
    focusPeak.gain.value = 4;

    splitter.connect(midSum, 0);
    splitter.connect(midSum, 1);
    midSum.connect(focusHP);
    focusHP.connect(focusLP);
    focusLP.connect(focusPeak);
    focusPeak.connect(focusGain);
    focusGain.connect(masterGain);

    // BGM EQ（5 バンド）: master → 60Hz → 250Hz → 1kHz → 3.5kHz → 10kHz → 出力
    state.bgmEqNodes = BGM_EQ_BANDS.map((b, i) => {
      const f = ctx.createBiquadFilter();
      f.type = b.type;
      f.frequency.value = b.freq;
      if (b.q) f.Q.value = b.q;
      f.gain.value = bgmEq.gains[i] || 0;
      return f;
    });
    let eqTail = masterGain;
    state.bgmEqNodes.forEach((f) => {
      eqTail.connect(f);
      eqTail = f;
    });
    eqTail.connect(ctx.destination);

    state.bgmAudioCtx = ctx;
    state.bgmMediaSource = source;
    state.bgmOrigGain = origGain;
    state.bgmCutGain = cutGain;
    state.bgmFocusGain = focusGain;
    state.bgmMasterGain = masterGain;

    applyVocalMode(state.vocalMode);
    applyBgmVolume(state.bgmVolume);
    return ctx;
  }

  function applyVocalMode(mode) {
    const valid = ['original', 'offVocal', 'vocalFocus'].includes(mode) ? mode : 'original';
    state.vocalMode = valid;
    saveMixerPrefs();

    if (dom.vocalModeGroup) {
      dom.vocalModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.vocalMode === valid);
      });
    }
    if (dom.localPosterBadge) {
      dom.localPosterBadge.textContent = VOCAL_MODE_LABELS[valid] || '原曲';
    }

    if (state.bgmAudioCtx && state.bgmOrigGain && state.bgmCutGain && state.bgmFocusGain) {
      const now = state.bgmAudioCtx.currentTime;
      state.bgmOrigGain.gain.setTargetAtTime(valid === 'original' ? 1.0 : 0.0, now, 0.02);
      state.bgmCutGain.gain.setTargetAtTime(valid === 'offVocal' ? 1.0 : 0.0, now, 0.02);
      state.bgmFocusGain.gain.setTargetAtTime(valid === 'vocalFocus' ? 1.0 : 0.0, now, 0.02);
    }
  }

  async function refreshLocalTracksList() {
    try {
      state.localTracks = await dbGetAllTrackMetas();
      renderLocalTracks();
      renderCloudLibrary();
    } catch (err) {
      console.warn('IndexedDB read failed:', err);
    }
  }

  async function importLocalFiles(fileList) {
    const all = Array.from(fileList || []);
    const files = all.filter((f) =>
      !/\.json$/i.test(f.name) &&
      (/^(audio|video)\//.test(f.type) || /\.(mp3|m4a|wav|ogg|aac|flac|mp4|webm|mov)$/i.test(f.name))
    );
    if (files.length === 0) {
      showToast('音声または動画ファイルを選択してください（.pitch.json は音源と一緒に選択）。', 'error');
      return;
    }

    // 同名の .pitch.json（tools/prepare_track.py の出力）をお手本として取り込む
    const pitchByBase = new Map();
    for (const jf of all.filter((f) => /\.json$/i.test(f.name))) {
      try {
        const track = normalizePitchTrack(JSON.parse(await jf.text()));
        if (track) pitchByBase.set(jf.name.replace(/(\.pitch)?\.json$/i, '').toLowerCase(), track);
      } catch (err) {
        console.warn('pitch json parse failed:', jf.name, err);
      }
    }
    const findPitchFor = (fileName) => {
      const base = fileName.replace(/\.[^.]+$/, '').toLowerCase();
      const stripped = base.replace(/[_-](offvocal|off_vocal|instrumental|inst|no_vocals|karaoke)$/i, '');
      return pitchByBase.get(base) || pitchByBase.get(stripped) || null;
    };

    let firstSavedId = null;
    let guideCount = 0;
    for (const file of files) {
      const duration = await probeMediaDuration(file);
      const importedPitch = findPitchFor(file.name);
      if (importedPitch) guideCount += 1;
      const nowIso = new Date().toISOString();
      const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const record = {
        id,
        title: file.name.replace(/\.[^.]+$/, '') || file.name,
        fileName: file.name,
        mimeType: file.type || 'audio/mpeg',
        blob: file,
        duration,
        sourceType: 'local',
        driveFileId: '',
        pitchTrack: importedPitch,
        pitchAnalyzedAt: importedPitch ? nowIso : '',
        createdAt: nowIso,
      };
      await dbPutTrack(record, { audio: file });
      if (!firstSavedId) firstSavedId = id;
    }

    await refreshLocalTracksList();
    const guideNote = FEATURE_GUIDE && guideCount > 0 ? `（お手本JSON ${guideCount}件を取込）` : '';
    showToast(`${files.length}件の音源を端末(IndexedDB)に保存しました！${guideNote}`, 'success');
    if (firstSavedId && files.length === 1) {
      await loadLocalTrack(firstSavedId);
    }
  }

  async function loadLocalTrack(trackId) {
    if (!queueLoading) clearQueue();
    hideEndScreen();
    sessionPlayed.add(`local:${trackId}`);
    try {
      const record = await dbGetTrackById(trackId);
      if (!record || !record.blob || record.blob.size === 0) {
        showToast(
          record && record.driveFileId
            ? '端末の音源データが読み込めません。クラウドタブから再DLするか、ファイルを取り込み直してください。'
            : '端末の音源データが読み込めません（破損の可能性）。この曲を削除してファイルを取り込み直してください。',
          'error'
        );
        return;
      }

      // Pause YouTube if currently active
      if (state.ytPlayer && typeof state.ytPlayer.pauseVideo === 'function') {
        try {
          state.ytPlayer.pauseVideo();
        } catch {
          // Ignore YT pause error before ready
        }
      }

      state.playerMode = 'local';
      state.currentLocalTrack = {
        id: record.id,
        title: record.title,
        mimeType: record.mimeType || 'audio/mpeg',
        duration: record.duration || 0,
      };
      state.currentSong = null;

      if (state.currentObjectUrl) {
        URL.revokeObjectURL(state.currentObjectUrl);
        state.currentObjectUrl = null;
      }
      const objUrl = URL.createObjectURL(record.blob);
      state.currentObjectUrl = objUrl;
      resetKeyShiftState();

      ensureBgmAudioGraph();
      dom.localMediaEl.volume = 1.0;
      dom.localMediaEl.src = objUrl;

      const isVideo = (record.mimeType || '').startsWith('video/');
      dom.playerPlaceholder.classList.add('hidden');
      dom.localMediaStage.hidden = false;
      dom.localTransportPanel.hidden = false;
      dom.localAudioPoster.hidden = isVideo;
      dom.localPosterTitle.textContent = record.title;
      dom.localPosterBadge.textContent = VOCAL_MODE_LABELS[state.vocalMode] || '原曲';

      dom.playBtn.disabled = false;
      dom.pauseBtn.disabled = false;
      dom.rewindBtn.disabled = false;
      dom.favoriteCurrentBtn.disabled = true;
      dom.saveHistoryBtn.disabled = true;

      dom.localSeekSlider.value = '0';
      dom.localTimeDisplay.textContent = `00:00 / ${formatMediaTime(record.duration)}`;

      setGuideTrack(record.pitchTrack || null);
      if (!record.pitchTrack && state.analyzingTrackId !== record.id) {
        setGuideScoreBadge('');
      }

      updateMobileBgmNotice();
      updateNowPlayingUI();
      restoreLyricsForCurrentSong();
      closeDockIfCompact();

      if (state.bgmAudioCtx && state.bgmAudioCtx.state !== 'running' && state.bgmAudioCtx.state !== 'closed') {
        await state.bgmAudioCtx.resume().catch(() => {});
      }
      await dom.localMediaEl.play().catch((playErr) => {
        console.warn('Auto-play prevented:', playErr);
      });
      updateKeyUI();
      if (record.keyShift && !isVideo) {
        applyKeyShift(record.keyShift); // 前回のキーを復元
      }
    } catch (err) {
      console.error('loadLocalTrack error:', err);
      showToast(`ローカル音源の読込に失敗しました: ${err.message}`, 'error');
    }
  }

  async function deleteLocalTrack(trackId) {
    if (!window.confirm('このローカル音源を端末から削除しますか？')) return;
    try {
      await dbDeleteTrack(trackId);
      if (state.currentLocalTrack && state.currentLocalTrack.id === trackId) {
        dom.localMediaEl.pause();
        dom.localMediaEl.removeAttribute('src');
        if (state.currentObjectUrl) {
          URL.revokeObjectURL(state.currentObjectUrl);
          state.currentObjectUrl = null;
        }
        state.currentLocalTrack = null;
        resetKeyShiftState();
        state.playerMode = 'youtube';
        clearLyricsView();
        dom.localMediaStage.hidden = true;
        dom.localTransportPanel.hidden = true;
        dom.playerPlaceholder.classList.remove('hidden');
        setGuideTrack(null);
        updateNowPlayingUI();
        updateMobileBgmNotice();
      }
      await refreshLocalTracksList();
      showToast('ローカル音源を削除しました。', 'info');
    } catch (err) {
      showToast(`削除エラー: ${err.message}`, 'error');
    }
  }

  function renderLocalTracks() {
    if (!dom.localTracksList || !dom.localCountBadge) return;
    if (dom.mylistDetailView && !dom.mylistDetailView.hidden) renderMylists(); // 端末の音源有無の表示を更新
    dom.localCountBadge.textContent = String(state.localTracks.length);
    dom.localTracksList.innerHTML = '';

    if (state.localTracks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent = '保存されたローカル音源はまだありません';
      dom.localTracksList.appendChild(empty);
      return;
    }

    state.localTracks.forEach((track) => {
      const item = document.createElement('div');
      item.className = 'song-item';

      const iconBox = document.createElement('div');
      iconBox.className = 'song-thumb';
      iconBox.style.display = 'grid';
      iconBox.style.placeItems = 'center';
      iconBox.style.fontSize = '1.35rem';
      iconBox.textContent = (track.mimeType || '').startsWith('video/') ? '🎬' : '🎵';

      const info = document.createElement('div');
      info.className = 'song-info';

      const titleEl = document.createElement('div');
      titleEl.className = 'song-title';
      titleEl.textContent = track.title;

      const sizeMb = (track.sizeBytes / (1024 * 1024)).toFixed(1);
      const durText = track.duration > 0 ? formatMediaTime(track.duration) : '--:--';
      const subEl = document.createElement('div');
      subEl.className = 'song-sub';
      subEl.textContent = `${durText} • ${sizeMb} MB`;
      if (FEATURE_GUIDE && track.hasPitchTrack) {
        const guideTag = document.createElement('span');
        guideTag.className = 'guide-ready-tag';
        guideTag.textContent = '🎯 お手本あり';
        subEl.appendChild(guideTag);
      }
      if (track.cloudSyncedAt) {
        const cloudTag = document.createElement('span');
        cloudTag.className = 'cloud-tag';
        cloudTag.textContent = '☁️ クラウド';
        subEl.appendChild(cloudTag);
      }
      const lyricsBadge = createLyricsBadge(`local:${track.id}`);
      if (lyricsBadge) subEl.appendChild(lyricsBadge);

      info.appendChild(titleEl);
      info.appendChild(subEl);

      const actions = document.createElement('div');
      actions.className = 'song-item-actions';

      const playButton = document.createElement('button');
      playButton.type = 'button';
      playButton.className = 'btn btn-xs btn-primary';
      playButton.textContent = '▶ 歌う';
      playButton.addEventListener('click', () => loadLocalTrack(track.id));
      actions.appendChild(playButton);

      const analyzeBtn = document.createElement('button');
      analyzeBtn.hidden = !FEATURE_GUIDE;
      analyzeBtn.type = 'button';
      analyzeBtn.className = 'btn btn-xs btn-secondary';
      analyzeBtn.dataset.analyzeId = track.id;
      if (state.analyzingTrackId === track.id) {
        analyzeBtn.textContent = `解析中 ${state.analyzeProgress}%`;
        analyzeBtn.disabled = true;
      } else {
        analyzeBtn.textContent = track.hasPitchTrack ? '🎯 再解析' : '🎯 お手本解析';
        analyzeBtn.disabled = Boolean(state.analyzingTrackId);
        analyzeBtn.title = 'ボーカル帯域を抽出して音程を事前解析し、お手本音程バーを生成します';
      }
      analyzeBtn.addEventListener('click', () => {
        if (track.hasPitchTrack && !window.confirm('解析済みのお手本データを上書きして再解析しますか？')) return;
        analyzeTrackPitch(track.id);
      });
      actions.appendChild(analyzeBtn);

      if (isCloudConfigured()) {
        const uploadBtn = document.createElement('button');
        uploadBtn.type = 'button';
        uploadBtn.className = 'btn btn-xs btn-secondary';
        const busy = state.cloudBusy[track.id];
        if (busy) {
          uploadBtn.textContent = busy;
          uploadBtn.disabled = true;
        } else if (track.cloudSyncedAt && (!FEATURE_GUIDE || !track.needsPitchSync)) {
          uploadBtn.textContent = '☁️ 保存済';
          uploadBtn.disabled = true;
          uploadBtn.title = 'Googleドライブとスプレッドシート Library に保存済みです';
        } else {
          uploadBtn.textContent = FEATURE_GUIDE && track.cloudSyncedAt ? '☁️ お手本を同期' : '☁️ アップロード';
          uploadBtn.title = FEATURE_GUIDE
            ? '音源とお手本データをGoogleドライブへ保存し、スプレッドシート Library に登録します'
            : '音源をGoogleドライブへ保存し、スプレッドシート Library に登録します';
          uploadBtn.addEventListener('click', () => uploadTrackToCloud(track.id));
        }
        actions.appendChild(uploadBtn);
      }

      const addListBtn = document.createElement('button');
      addListBtn.type = 'button';
      addListBtn.className = 'btn btn-xs btn-outline';
      addListBtn.textContent = '＋';
      addListBtn.title = 'マイリストに追加';
      addListBtn.addEventListener('click', () => openMylistPicker(mylistItemFromLocal(track)));
      actions.appendChild(addListBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-xs btn-danger-outline';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => deleteLocalTrack(track.id));
      actions.appendChild(delBtn);

      item.appendChild(iconBox);
      item.appendChild(info);
      item.appendChild(actions);
      dom.localTracksList.appendChild(item);
    });
  }

  /* =========================================================================
   * Phase 4: Pre-analysis of Guide Pitch (お手本音程) & Guide State
   * ========================================================================= */
  function decodeAudioDataCompat(ctx, arrayBuf) {
    return new Promise((resolve, reject) => {
      // Safari(旧版)はコールバック形式のみ対応のため両対応
      const p = ctx.decodeAudioData(arrayBuf, resolve, reject);
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
  }

  function createOfflineCtx(channels, length, sampleRate) {
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtx) throw new Error('このブラウザは OfflineAudioContext に対応していません');
    return new OfflineCtx(channels, Math.max(1, length), sampleRate);
  }

  function renderOfflineCompat(offline) {
    return new Promise((resolve, reject) => {
      offline.oncomplete = (e) => resolve(e.renderedBuffer);
      const p = offline.startRendering();
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
  }

  /**
   * 音源Blob → デコード → ステレオのまま 16kHz(不可なら22.05kHz) へリサンプル。
   * センター抽出・ボーカル帯域の重み付けは Worker 側（STFT）で行う。
   */
  async function prepareVocalBandSamples(blob) {
    const arrayBuf = await blob.arrayBuffer();
    const decodeCtx = createOfflineCtx(1, 1, 44100);
    let decoded;
    try {
      decoded = await decodeAudioDataCompat(decodeCtx, arrayBuf);
    } catch (err) {
      throw new Error('音声データをデコードできませんでした（未対応の形式の可能性があります）');
    }

    let lastErr = null;
    for (const targetRate of GUIDE_ANALYSIS_RATES) {
      try {
        const length = Math.ceil(decoded.duration * targetRate);
        const offline = createOfflineCtx(2, length, targetRate);
        const src = offline.createBufferSource();
        src.buffer = decoded; // モノラル音源は speakers アップミックスで L=R になる
        src.connect(offline.destination);
        src.start(0);

        const rendered = await renderOfflineCompat(offline);
        const left = new Float32Array(rendered.getChannelData(0));
        const right =
          rendered.numberOfChannels > 1 ? new Float32Array(rendered.getChannelData(1)) : new Float32Array(left);
        return { left, right, sampleRate: targetRate, duration: decoded.duration };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('ダウンサンプリングに失敗しました');
  }

  function runPitchWorker({ left, right }, sampleRate, onProgress) {
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = new Worker('./pitchWorker.js?v=20261219b');
      } catch (err) {
        reject(new Error('解析Workerを起動できません（file:// では動作しません。http(s) で開いてください）'));
        return;
      }
      worker.onmessage = (e) => {
        const msg = e.data || {};
        if (msg.type === 'progress') {
          onProgress(msg.percent);
        } else if (msg.type === 'done') {
          worker.terminate();
          resolve(msg.pitchTrack);
        } else if (msg.type === 'error') {
          worker.terminate();
          reject(new Error(msg.message || '解析Workerエラー'));
        }
      };
      worker.onerror = (err) => {
        worker.terminate();
        reject(new Error(err.message || '解析Workerの読込に失敗しました'));
      };
      worker.postMessage({ left, right, sampleRate, dt: GUIDE_DT }, [left.buffer, right.buffer]);
    });
  }

  function setAnalyzeProgress(trackId, percent) {
    state.analyzeProgress = percent;
    if (!dom.localTracksList) return;
    const btn = dom.localTracksList.querySelector(`[data-analyze-id="${trackId}"]`);
    if (btn) btn.textContent = `解析中 ${percent}%`;
    if (state.currentLocalTrack && state.currentLocalTrack.id === trackId && !state.guideTrack) {
      setGuideScoreBadge(`🎯 お手本解析中 ${percent}%`);
    }
  }

  async function analyzeTrackPitch(trackId) {
    if (state.analyzingTrackId) {
      showToast('別の曲を解析中です。完了までお待ちください。', 'info');
      return;
    }
    state.analyzingTrackId = trackId;
    state.analyzeProgress = 0;
    renderLocalTracks();

    try {
      const record = await dbGetTrackById(trackId);
      if (!record || !record.blob) throw new Error('音源データが見つかりませんでした');

      showToast(`「${record.title}」のお手本音程を解析しています…`, 'info');
      setAnalyzeProgress(trackId, 2);
      const { left, right, sampleRate } = await prepareVocalBandSamples(record.blob);
      setAnalyzeProgress(trackId, 15);

      const pitchTrack = await runPitchWorker({ left, right }, sampleRate, (pct) => {
        setAnalyzeProgress(trackId, 15 + Math.round(pct * 0.84));
      });

      const voiced = pitchTrack.frames.filter((v) => v !== null).length;
      if (voiced === 0) throw new Error('有声音が検出されませんでした');

      // 解析中に削除された可能性もあるため最新レコードへ書き込み
      const latest = await dbGetTrackMeta(trackId);
      if (!latest) throw new Error('解析中に音源が削除されました');
      latest.pitchTrack = pitchTrack;
      latest.pitchAnalyzedAt = new Date().toISOString();
      await dbPutTrack(latest);

      if (state.currentLocalTrack && state.currentLocalTrack.id === trackId) {
        setGuideTrack(pitchTrack);
      }
      showToast(`お手本音程の解析が完了しました（有声 ${Math.round((voiced / pitchTrack.frames.length) * 100)}%）`, 'success');
    } catch (err) {
      console.error('analyzeTrackPitch error:', err);
      showToast(`解析エラー: ${err.message}`, 'error');
      if (state.currentLocalTrack && state.currentLocalTrack.id === trackId && !state.guideTrack) {
        setGuideScoreBadge('');
      }
    } finally {
      state.analyzingTrackId = null;
      state.analyzeProgress = 0;
      await refreshLocalTracksList();
    }
  }

  /** フレーム列 → 同一音程の連続区間（DAM/JOYSOUND風バー）へ変換 */
  function buildGuideSegments(track) {
    const segments = [];
    if (track && Array.isArray(track.notes) && track.notes.length) {
      // 採譜済みの音符（拍にそろった半音単位のバー）をそのまま使う
      return track.notes
        .filter((n) => Number.isFinite(n.start) && Number.isFinite(n.end) && n.end > n.start && Number.isFinite(n.midi))
        .map((n) => ({ start: n.start, end: n.end, midi: Math.round(n.midi) }))
        .sort((a, b) => a.start - b.start);
    }
    if (!track || !Array.isArray(track.frames)) return segments;
    const dt = Number(track.dt) || GUIDE_DT;
    const t0 = getTrackT0(track);
    const frames = track.frames;
    const MAX_GAP = 1; // 1フレームの欠落は同一ノートとして連結
    const MIN_FRAMES = 3; // 120ms未満の断片は捨てる

    let cur = null;
    const close = () => {
      if (cur && cur.n >= MIN_FRAMES) {
        segments.push({
          start: t0 + (cur.startIdx - 0.5) * dt,
          end: t0 + (cur.endIdx + 0.5) * dt,
          midi: Math.round(cur.sum / cur.n),
        });
      }
      cur = null;
    };

    for (let i = 0; i < frames.length; i++) {
      const v = frames[i];
      if (v === null || v === undefined) {
        if (cur && i - cur.endIdx > MAX_GAP) close();
        continue;
      }
      const near = cur && i - cur.endIdx <= MAX_GAP + 1;
      const avg = cur ? cur.sum / cur.n : 0;
      if (near && (Math.round(v) === cur.note || Math.abs(v - avg) < 0.6)) {
        cur.endIdx = i;
        cur.sum += v;
        cur.n += 1;
      } else {
        close();
        cur = { note: Math.round(v), startIdx: i, endIdx: i, sum: v, n: 1 };
      }
    }
    close();
    return segments;
  }

  /** お手本の音域に合わせて表示レンジを決定（最低2オクターブ幅） */
  function computeGuideRange(segments) {
    if (!segments.length) return { min: MIN_MIDI, max: MAX_MIDI };
    const notes = segments.map((s) => s.midi).sort((a, b) => a - b);
    const lo = notes[Math.floor(notes.length * 0.03)];
    const hi = notes[Math.min(notes.length - 1, Math.floor(notes.length * 0.97))];
    let min = lo - 4;
    let max = hi + 4;
    const minSpan = 24;
    if (max - min < minSpan) {
      const mid = (min + max) / 2;
      min = Math.round(mid - minSpan / 2);
      max = min + minSpan;
    }
    return { min: Math.max(36, min), max: Math.min(96, max) };
  }

  function isGuideActive() {
    return Boolean(
      FEATURE_GUIDE &&
      state.playerMode === 'local' &&
        state.currentLocalTrack &&
        state.guideTrack &&
        state.guideSegments.length > 0
    );
  }

  function getTrackT0(track) {
    const t0 = Number(track && track.t0);
    return Number.isFinite(t0) && t0 >= 0 && t0 < 1 ? t0 : GUIDE_LEGACY_T0;
  }

  /** 時刻 t を含む音符の index（無ければ -1）。segments は start 昇順 */
  function findSegmentAt(t) {
    const segs = state.guideSegments;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].end <= t) lo = mid + 1;
      else if (segs[mid].start > t) hi = mid - 1;
      else return mid;
    }
    return -1;
  }

  /** お手本の音程（キー変更を反映）。採譜済みなら音符、未採譜なら音程カーブを参照 */
  function getGuideMidiAt(t) {
    const track = state.guideTrack;
    if (!track) return null;
    if (state.guideFromNotes) {
      const i = findSegmentAt(t);
      return i >= 0 ? state.guideSegments[i].midi + state.keyShift : null;
    }
    const idx = Math.round((t - getTrackT0(track)) / (track.dt || GUIDE_DT));
    const v = track.frames[idx];
    return v === undefined || v === null ? null : v + state.keyShift;
  }

  /** 再生中音源の位置を原曲の時間に換算（キー変更中は変換済み音源を 1/keyRatio 倍速で再生しているため） */
  function getMediaOriginalTime() {
    return (dom.localMediaEl.currentTime || 0) * state.keyRatio;
  }

  /** 拍を 4 分割した格子（秒）。python 側 build_grid と同じ考え方 */
  function buildGuideGrid(beats, duration) {
    if (!Array.isArray(beats) || beats.length < 2) return null;
    const b = beats.filter(Number.isFinite).sort((x, y) => x - y);
    const diffs = b.slice(1).map((v, i) => v - b[i]).sort((x, y) => x - y);
    const period = diffs[Math.floor(diffs.length / 2)] || 0.5;
    const all = [];
    for (let t = b[0] - period; t > -period; t -= period) all.unshift(t);
    all.push(...b);
    for (let t = b[b.length - 1] + period; t < duration + period; t += period) all.push(t);
    const grid = [];
    for (let i = 0; i < all.length - 1; i++) {
      for (let k = 0; k < 4; k++) grid.push(all[i] + ((all[i + 1] - all[i]) * k) / 4);
    }
    grid.push(all[all.length - 1]);
    return grid;
  }

  /**
   * いま耳に届いている音源の位置（お手本時間軸）。
   * 再生位置から BGM 出力遅延（ブラウザが報告する値）と手動/自動補正値を差し引く。
   */
  function getAudibleGuideTime() {
    const media = dom.localMediaEl;
    let t = getMediaOriginalTime();
    if (!media.paused) {
      const ctx = state.bgmAudioCtx;
      const outLat = ctx ? (Number(ctx.baseLatency) || 0) + (Number(ctx.outputLatency) || 0) : 0;
      t -= Math.min(0.5, outLat);
    }
    return t - state.guideOffsetMs / 1000;
  }

  /** マイクで拾った声が解析されるまでの遅延（入力バッファ＋解析窓の半分） */
  function getMicAnalysisDelay() {
    const ctx = state.audioCtx;
    if (!ctx) return 0;
    const windowDelay = state.dryAnalyser ? state.dryAnalyser.fftSize / 2 / ctx.sampleRate : 0;
    return Math.min(0.3, (Number(ctx.baseLatency) || 0) + windowDelay);
  }

  /** お手本の音程と照合（±1フレームの時間ゆらぎを許容）。最も近いお手本値と差を返す */
  function matchGuideAt(t, midi) {
    const dt = (state.guideTrack && state.guideTrack.dt) || GUIDE_DT;
    let best = null;
    for (const off of [0, -dt, dt]) {
      const g = getGuideMidiAt(t + off);
      if (g === null) continue;
      const shifted = midi - Math.round((midi - g) / 12) * 12; // オクターブ違いはお手本側へ寄せる
      const diff = Math.abs(shifted - g);
      if (!best || diff < best.diff) best = { guide: g, shifted, diff };
    }
    return best;
  }

  function resetGuideScore() {
    state.guideScore = { hits: 0, total: 0 };
    state.userTimeline = [];
    state.calibSamples = [];
    state.guideCurrentHit = false;
    updateGuideScoreUI(true);
  }

  function setGuideTrack(track) {
    if (state.noteEdit) exitNoteEdit(false);
    state.guideTrack = track && Array.isArray(track.frames) ? track : null;
    state.guideSegments = buildGuideSegments(state.guideTrack);
    state.guideFromNotes = Boolean(state.guideTrack && Array.isArray(state.guideTrack.notes) && state.guideTrack.notes.length);
    state.guideRange = computeGuideRange(state.guideSegments);
    const dur = (state.currentLocalTrack && state.currentLocalTrack.duration) || 600;
    state.guideGrid = state.guideTrack ? buildGuideGrid(state.guideTrack.beats, dur) : null;
    resetGuideScore();
    updatePitchOverlay();
    drawPitchCanvas();
    ensureGuideRenderLoop();
  }

  function setGuideScoreBadge(text) {
    if (!dom.guideScoreBadge) return;
    if (text === state.guideScoreText) return;
    state.guideScoreText = text;
    dom.guideScoreBadge.textContent = text;
    dom.guideScoreBadge.hidden = !text;
  }

  function updateGuideScoreUI(force = false) {
    if (!isGuideActive()) {
      if (force && !state.analyzingTrackId) setGuideScoreBadge('');
      return;
    }
    const { hits, total } = state.guideScore;
    if (!state.micActive || total < 10) {
      setGuideScoreBadge(state.micActive ? '🎯 判定中…' : '🎯 お手本表示中');
      return;
    }
    setGuideScoreBadge(`🎯 ${Math.round((hits / total) * 100)}点`);
  }

  /** マイク解析ループから毎フレーム呼ばれ、再生時刻に紐付けて自分の声を記録＆判定 */
  function recordGuideSample(midi) {
    if (!isGuideActive()) {
      state.guideLiveMidi = null;
      return;
    }
    const media = dom.localMediaEl;
    // 自分の声は「聞こえている位置」からマイク解析遅延ぶん前の音に合わせて歌ったものとみなす
    const t = getAudibleGuideTime() - getMicAnalysisDelay();
    const tl = state.userTimeline;
    if (tl.length && t < tl[tl.length - 1].t - 0.05) {
      tl.length = 0; // 巻き戻し検出
      state.calibSamples = [];
    }

    const guideNow = getGuideMidiAt(t);
    let displayMidi = midi;
    let hit = false;
    if (midi !== null) {
      const m = matchGuideAt(t, midi);
      if (m) {
        displayMidi = m.shifted;
        hit = m.diff <= GUIDE_HIT_TOLERANCE;
      }
    }
    state.guideLiveMidi = displayMidi;
    state.guideCurrentHit = hit;

    if (!media.paused) {
      if (guideNow !== null) {
        state.guideScore.total += 1;
        if (hit) state.guideScore.hits += 1;
      }
      tl.push({ t, midi: displayMidi, hit });
      const pastLimit = t - 8;
      while (tl.length && tl[0].t < pastLimit) tl.shift();
      if (midi !== null) {
        const cs = state.calibSamples;
        cs.push({ t, midi });
        while (cs.length && cs[0].t < t - 40) cs.shift();
      }
      maybeAutoFollowGuide(t);
    }
    updateGuideScoreUI();
  }

  function setGuideOffset(ms, persist = true, keepHistory = false) {
    const v = Math.max(-500, Math.min(500, Math.round(Number(ms) || 0)));
    state.guideOffsetMs = v;
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEYS.GUIDE_OFFSET, String(v));
      } catch {
        // ignore storage errors
      }
    }
    if (dom.guideOffsetSlider) dom.guideOffsetSlider.value = String(v);
    if (dom.guideOffsetValue) dom.guideOffsetValue.textContent = `${v > 0 ? '+' : ''}${v}ms`;
    if (!keepHistory) {
      state.userTimeline = [];
      state.calibSamples = [];
    }
    if (!state.micActive) drawPitchCanvas();
  }

  /** samples の声とお手本の一致率が最大になる時間ずれ(秒)を探す */
  function searchBestGuideLag(samples, rangeMs, stepMs, minTotal) {
    const score = (lagSec) => {
      let hits = 0;
      let total = 0;
      for (const smp of samples) {
        const m = matchGuideAt(smp.t + lagSec, smp.midi);
        if (!m) continue;
        total += 1;
        if (m.diff <= GUIDE_HIT_TOLERANCE) hits += 1;
      }
      return total >= minTotal ? hits / total : 0;
    };
    const lags = [];
    const raw = [];
    for (let lagMs = -rangeMs; lagMs <= rangeMs; lagMs += stepMs) {
      lags.push(lagMs);
      raw.push(score(lagMs / 1000));
    }
    // 偶然の一致による誤検出を避けるため、隣接ずれと平滑化した曲線で最良値を選ぶ
    const smooth = raw.map((v, i) => (raw[Math.max(0, i - 1)] + 2 * v + raw[Math.min(raw.length - 1, i + 1)]) / 4);
    const zeroIdx = lags.indexOf(0);
    const base = smooth[zeroIdx];
    let bestIdx = zeroIdx;
    for (let i = 0; i < smooth.length; i++) {
      if (smooth[i] > smooth[bestIdx] + 1e-6) bestIdx = i;
    }
    return { base, bestLag: lags[bestIdx], bestScore: smooth[bestIdx] };
  }

  /**
   * 自動追従: 歌っている間 約5秒ごとに直近10秒の声でずれを再推定し、
   * 一致率が改善する場合のみ、ずれの7割ずつ補正する（平滑化した一致率曲線で判定し誤補正を抑制）。
   * 補正値はこのセッション中のみ（保存はしない）。
   */
  function maybeAutoFollowGuide(tNow) {
    if (!state.guideAutoFollow) return;
    const now = performance.now();
    if (now - state.lastAutoFollowAt < 5000) return;
    const recent = state.calibSamples.filter((smp) => smp.t >= tNow - 10);
    if (recent.length < 150) return; // 約2.5秒分以上の有声フレーム
    state.lastAutoFollowAt = now;
    const { base, bestLag, bestScore } = searchBestGuideLag(recent, 300, 20, 100);
    if (Math.abs(bestLag) < 40 || bestScore < 0.4 || bestScore - base < 0.03) return;
    const step = Math.round((bestLag * 0.7) / 10) * 10;
    // 声(t)がお手本(t+lag)と合う → 補正値を lag 方向に減らす。過去の声の時刻も同じだけずらして整合させる
    setGuideOffset(state.guideOffsetMs - step, false, true);
    const shiftSec = step / 1000;
    state.calibSamples.forEach((smp) => {
      smp.t += shiftSec;
    });
    state.userTimeline.forEach((p) => {
      p.t += shiftSec;
    });
    console.info(`guide auto-follow: ${-step}ms (match ${Math.round(base * 100)}% -> ${Math.round(bestScore * 100)}%)`);
  }

  /**
   * 直近に歌った声とお手本の一致率が最大になる時間ずれを探して補正する。
   * Bluetooth イヤホンなどブラウザが把握できない遅延や、解析のずれをまとめて吸収する。
   */
  function autoCalibrateGuideOffset() {
    const samples = state.calibSamples.filter((s) => getGuideMidiAt(s.t) !== null || getGuideMidiAt(s.t + 0.2) !== null);
    if (state.calibSamples.length < 150) {
      showToast('マイクONで、お手本に合わせて15秒以上歌ってから押してください。', 'info');
      return;
    }
    const { base, bestLag, bestScore } = searchBestGuideLag(state.calibSamples, 600, 20, 60);
    if (samples.length < 60 || bestScore < 0.2) {
      showToast('歌声とお手本の一致が少なく、ずれを判定できませんでした。サビなどはっきり歌う部分で試してください。', 'error');
      return;
    }
    if (bestLag === 0 || bestScore - base < 0.03) {
      showToast(`ずれは検出されませんでした（一致率 ${Math.round(base * 100)}%）。`, 'info');
      return;
    }
    // 声(t)がお手本(t+lag)と合う → お手本時間軸を lag だけ進める（補正値を lag 減らす）
    setGuideOffset(state.guideOffsetMs - bestLag);
    showToast(
      `タイミングを ${bestLag > 0 ? '' : '+'}${-bestLag}ms 補正しました（一致率 ${Math.round(base * 100)}% → ${Math.round(bestScore * 100)}%）。`,
      'success'
    );
  }

  function updatePitchOverlay() {
    if (dom.guideSyncRow) dom.guideSyncRow.hidden = !isGuideActive();
    if (!isGuideActive() && state.noteEdit) exitNoteEdit(false);
    if (!dom.pitchOverlay) return;
    dom.pitchOverlay.classList.toggle('hidden', state.micActive || isGuideActive());
  }

  /** マイクOFFでもお手本バーを再生に合わせて流すための描画ループ */
  function ensureGuideRenderLoop() {
    if (state.guideRafId || state.micActive) return;
    const tick = () => {
      state.guideRafId = null;
      if (state.micActive) return; // マイクループが描画を担当
      drawPitchCanvas();
      if (isGuideActive() && !dom.localMediaEl.paused) {
        state.guideRafId = requestAnimationFrame(tick);
      }
    };
    state.guideRafId = requestAnimationFrame(tick);
  }

  /* =========================================================================
   * Phase 5: Cloud Library (Google Drive via GIS + Spreadsheet "Library" via GAS)
   *  - 音源/お手本JSONのバイナリはブラウザ ⇔ Drive REST で直接転送（GAS中継しない）
   *  - スプレッドシートはメタデータ台帳、IndexedDB は端末キャッシュ
   * ========================================================================= */
  function normalizePitchTrack(obj) {
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.frames)) return null;
    const dt = Number(obj.dt);
    if (!(dt > 0 && dt < 1)) return null;
    const frames = obj.frames.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null));
    if (!frames.some((v) => v !== null)) return null;
    const t0 = Number(obj.t0);
    const out = Number.isFinite(t0) && t0 >= 0 && t0 < 1 ? { dt, t0, frames } : { dt, frames };
    if (Array.isArray(obj.notes)) {
      const notes = obj.notes
        .map((n) => ({
          start: Number(n && n.start),
          end: Number(n && n.end),
          midi: Math.round(Number(n && n.midi)),
          ...(Number.isFinite(Number(n && n.beats)) ? { beats: Number(n.beats) } : {}),
        }))
        .filter((n) => Number.isFinite(n.start) && Number.isFinite(n.end) && n.end > n.start && n.midi >= 20 && n.midi <= 108);
      if (notes.length) out.notes = notes.sort((a, b) => a.start - b.start);
    }
    if (Array.isArray(obj.beats)) {
      const beats = obj.beats.map(Number).filter(Number.isFinite);
      if (beats.length >= 2) out.beats = beats;
    }
    if (Number.isFinite(Number(obj.tempo))) out.tempo = Number(obj.tempo);
    return out;
  }

  function isCloudConfigured() {
    return Boolean(state.gasUrl && state.googleClientId);
  }

  function hasValidDriveToken() {
    return Boolean(state.driveToken && Date.now() < state.driveTokenExpiresAt - 60 * 1000);
  }

  function setGoogleClientId(clientId) {
    const next = (clientId || '').trim();
    if (next !== state.googleClientId) {
      // クライアントが変わったらトークン・フォルダキャッシュを破棄
      state.driveToken = null;
      state.driveTokenExpiresAt = 0;
      state.tokenClient = null;
      state.tokenClientId = '';
      localStorage.removeItem(STORAGE_KEYS.DRIVE_FOLDER_ID);
    }
    state.googleClientId = next;
    if (next) {
      localStorage.setItem(STORAGE_KEYS.GOOGLE_CLIENT_ID, next);
      loadGisScript().catch(() => {});
    } else {
      localStorage.removeItem(STORAGE_KEYS.GOOGLE_CLIENT_ID);
    }
    updateCloudStatusUI();
  }

  function loadGisScript() {
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      return Promise.resolve();
    }
    if (state.gisLoadPromise) return state.gisLoadPromise;
    state.gisLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        state.gisLoadPromise = null;
        script.remove();
        reject(new Error('Googleログイン用スクリプトを読み込めませんでした（ネットワークを確認してください）'));
      };
      document.head.appendChild(script);
    });
    return state.gisLoadPromise;
  }

  function getTokenClient() {
    if (state.tokenClient && state.tokenClientId === state.googleClientId) return state.tokenClient;
    const oauth2 = window.google.accounts.oauth2;
    state.tokenClient = oauth2.initTokenClient({
      client_id: state.googleClientId,
      scope: `${DRIVE_SCOPE} ${YOUTUBE_SCOPE}`,
      include_granted_scopes: true,
      callback: (resp) => {
        const pending = state.pendingToken;
        state.pendingToken = null;
        if (!pending) return;
        if (!resp || resp.error) {
          pending.reject(new Error(`Googleログインに失敗しました: ${(resp && (resp.error_description || resp.error)) || '不明なエラー'}`));
          return;
        }
        const granted = (scope) =>
          typeof oauth2.hasGrantedAllScopes === 'function' ? oauth2.hasGrantedAllScopes(resp, scope) : true;
        state.googleGranted = { drive: granted(DRIVE_SCOPE), youtube: granted(YOUTUBE_SCOPE) };
        state.driveToken = resp.access_token;
        state.driveTokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
        updateCloudStatusUI();
        if (pending.need && !state.googleGranted[pending.need]) {
          pending.reject(
            new Error(
              pending.need === 'youtube'
                ? 'YouTubeの閲覧権限が許可されませんでした（ログイン画面で YouTube のチェックを入れてください）'
                : 'Googleドライブへのアクセスが許可されませんでした（ログイン画面でチェックを入れてください）'
            )
          );
          return;
        }
        pending.resolve(state.driveToken);
      },
      error_callback: (err) => {
        const pending = state.pendingToken;
        state.pendingToken = null;
        if (!pending) return;
        const type = err && err.type;
        const msg =
          type === 'popup_closed'
            ? 'Googleログインがキャンセルされました'
            : type === 'popup_failed_to_open'
              ? 'ログインポップアップを開けませんでした（ポップアップブロックを解除してください）'
              : `Googleログインエラー: ${(err && err.message) || type || '不明'}`;
        pending.reject(new Error(msg));
      },
    });
    state.tokenClientId = state.googleClientId;
    return state.tokenClient;
  }

  function ensureDriveToken() {
    return ensureGoogleToken('drive');
  }

  /** need: 'drive' | 'youtube' | '' — 必要な権限付きのアクセストークンを返す（無ければログイン画面を開く） */
  async function ensureGoogleToken(need = '') {
    if (hasValidDriveToken() && (!need || state.googleGranted[need])) return state.driveToken;
    if (!state.googleClientId) {
      throw new Error('設定で「Google OAuth クライアントID」を登録してください');
    }
    await loadGisScript();
    if (state.pendingToken) {
      state.pendingToken.reject(new Error('新しいログイン要求により中断しました'));
      state.pendingToken = null;
    }
    const client = getTokenClient();
    // 既にログイン済みで権限だけ足りない場合は、同意画面を出して追加許可を求める
    const prompt = hasValidDriveToken() ? 'consent' : '';
    return new Promise((resolve, reject) => {
      state.pendingToken = { resolve, reject, need };
      try {
        client.requestAccessToken({ prompt });
      } catch (err) {
        state.pendingToken = null;
        reject(err);
      }
    });
  }

  async function driveFetch(url, options = {}) {
    const token = await ensureDriveToken();
    const res = await fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      state.driveToken = null;
      state.driveTokenExpiresAt = 0;
      updateCloudStatusUI();
      throw new Error('Googleログインの有効期限が切れました。もう一度実行してください');
    }
    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.json();
        detail = (body && body.error && body.error.message) || '';
      } catch {
        // non-JSON error body
      }
      if (res.status === 404) {
        throw new Error(`Googleドライブ上にファイルが見つかりません（削除済み、または別のOAuthクライアントで作成されたファイルの可能性）${detail ? `: ${detail}` : ''}`);
      }
      throw new Error(`Drive API ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return res;
  }

  async function ensureDriveFolder() {
    const cached = localStorage.getItem(STORAGE_KEYS.DRIVE_FOLDER_ID);
    if (cached) {
      try {
        const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(cached)}?fields=id,trashed`);
        const meta = await res.json();
        if (meta && meta.id && !meta.trashed) return meta.id;
      } catch (err) {
        if (/有効期限/.test(err.message)) throw err;
      }
      localStorage.removeItem(STORAGE_KEYS.DRIVE_FOLDER_ID);
    }

    const q = `name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const listRes = await driveFetch(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive&pageSize=1`);
    const list = await listRes.json();
    let folderId = list && Array.isArray(list.files) && list.files[0] ? list.files[0].id : '';

    if (!folderId) {
      const createRes = await driveFetch(`${DRIVE_API}/files?fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
      });
      folderId = (await createRes.json()).id;
    }
    if (!folderId) throw new Error('Googleドライブにフォルダを作成できませんでした');
    localStorage.setItem(STORAGE_KEYS.DRIVE_FOLDER_ID, folderId);
    return folderId;
  }

  /** Resumable Upload（大きな音源でも可・XHRで進捗取得） */
  async function driveUploadBlob(blob, { name, mimeType, parents }, onProgress) {
    const type = mimeType || blob.type || 'application/octet-stream';
    const initRes = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': type,
      },
      body: JSON.stringify({ name, mimeType: type, parents: parents || [] }),
    });
    const sessionUrl = initRes.headers.get('Location');
    if (!sessionUrl) throw new Error('アップロードセッションを開始できませんでした');

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', sessionUrl, true);
      xhr.setRequestHeader('Content-Type', type);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        if (xhr.status === 200 || xhr.status === 201) {
          try {
            const body = JSON.parse(xhr.responseText);
            if (body && body.id) {
              resolve(body.id);
              return;
            }
          } catch {
            // fall through
          }
        }
        reject(new Error(`アップロード失敗 (HTTP ${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('アップロード中に通信エラーが発生しました'));
      xhr.send(blob);
    });
  }

  async function driveDownloadBlob(fileId, mimeType, onProgress) {
    let total = 0;
    try {
      const metaRes = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=size`);
      total = Number((await metaRes.json()).size) || 0;
    } catch (err) {
      if (/見つかりません|有効期限/.test(err.message)) throw err;
    }
    const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`);
    const type = mimeType || res.headers.get('Content-Type') || 'application/octet-stream';
    if (!res.body || !total || typeof res.body.getReader !== 'function') {
      return new Blob([await res.arrayBuffer()], { type });
    }
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastPct = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      const pct = Math.min(100, Math.round((loaded / total) * 100));
      if (pct !== lastPct && onProgress) {
        lastPct = pct;
        onProgress(pct);
      }
    }
    return new Blob(chunks, { type });
  }

  async function driveDeleteFile(fileId) {
    if (!fileId) return;
    try {
      await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
    } catch (err) {
      if (!/見つかりません/.test(err.message)) throw err; // 既に無いなら成功扱い
    }
  }

  function guessFileExtension(record) {
    const fromName = (record.fileName || '').match(/\.[A-Za-z0-9]{2,5}$/);
    if (fromName) return fromName[0];
    const map = {
      'audio/mpeg': '.mp3',
      'audio/mp4': '.m4a',
      'audio/x-m4a': '.m4a',
      'audio/wav': '.wav',
      'audio/x-wav': '.wav',
      'audio/ogg': '.ogg',
      'audio/flac': '.flac',
      'video/mp4': '.mp4',
      'video/webm': '.webm',
      'audio/webm': '.webm',
    };
    return map[record.mimeType] || '';
  }

  function setCloudBusy(trackId, text) {
    if (text) {
      state.cloudBusy[trackId] = text;
    } else {
      delete state.cloudBusy[trackId];
    }
    renderLocalTracks();
    renderCloudLibrary();
  }

  async function fetchLibrary(silent = true) {
    if (!state.gasUrl) {
      state.libraryState = 'idle';
      renderCloudLibrary();
      return;
    }
    state.libraryState = 'loading';
    updateCloudStatusUI();
    try {
      const data = await gasGet('listLibrary');
      if (!Array.isArray(data.library)) {
        throw new Error('GASが Library 未対応の旧バージョンです（gas/Code.gs を貼り直して「新バージョン」で再デプロイしてください）');
      }
      state.libraryTracks = data.library
        .filter((row) => row && row.trackId && row.driveFileId)
        .map((row) => ({
          trackId: String(row.trackId),
          title: String(row.title || '(無題)'),
          artist: String(row.artist || ''),
          driveFileId: String(row.driveFileId),
          pitchJsonDriveId: String(row.pitchJsonDriveId || ''),
          duration: Number(row.duration) || 0,
          mimeType: String(row.mimeType || ''),
          updatedAt: String(row.updatedAt || ''),
        }));
      saveJson(STORAGE_KEYS.LIBRARY, state.libraryTracks);
      state.libraryState = 'ok';
      state.libraryError = '';
      if (!silent) showToast(`クラウドライブラリを同期しました（${state.libraryTracks.length}曲）`, 'success');
    } catch (err) {
      console.error('fetchLibrary error:', err);
      state.libraryState = 'error';
      state.libraryError = err.message;
      if (!silent) showToast(`ライブラリ同期エラー: ${err.message}`, 'error');
    }
    renderCloudLibrary();
  }

  async function uploadTrackToCloud(trackId) {
    if (!state.gasUrl) {
      showToast('設定で GAS Webアプリ URL を登録してください。', 'error');
      return;
    }
    if (!state.googleClientId) {
      showToast('設定で Google OAuth クライアントID を登録してください。', 'error');
      return;
    }
    if (state.cloudBusy[trackId]) return;

    setCloudBusy(trackId, '🔑 ログイン中…');
    try {
      await ensureDriveToken();
      let record = await dbGetTrackById(trackId);
      if (!record || !record.blob) throw new Error('音源データが見つかりませんでした');

      setCloudBusy(trackId, '📁 準備中…');
      const folderId = await ensureDriveFolder();

      if (!record.driveFileId) {
        const driveFileId = await driveUploadBlob(
          record.blob,
          { name: `${record.title}${guessFileExtension(record)}`, mimeType: record.mimeType, parents: [folderId] },
          (pct) => setCloudBusy(trackId, `⬆ 音源 ${pct}%`)
        );
        record = (await dbGetTrackMeta(trackId)) || record;
        record.driveFileId = driveFileId;
        await dbPutTrack(record);
      }

      if (record.pitchTrack && (!record.pitchJsonDriveId || (record.pitchUploadedAt || '') !== (record.pitchAnalyzedAt || ''))) {
        setCloudBusy(trackId, FEATURE_GUIDE ? '⬆ お手本…' : '⬆ 仕上げ中…');
        const oldPitchId = record.pitchJsonDriveId;
        const jsonBlob = new Blob([JSON.stringify(record.pitchTrack)], { type: 'application/json' });
        const pitchJsonDriveId = await driveUploadBlob(jsonBlob, {
          name: `${record.title}.pitch.json`,
          mimeType: 'application/json',
          parents: [folderId],
        });
        record = (await dbGetTrackMeta(trackId)) || record;
        record.pitchJsonDriveId = pitchJsonDriveId;
        record.pitchUploadedAt = record.pitchAnalyzedAt || '';
        await dbPutTrack(record);
        if (oldPitchId && oldPitchId !== pitchJsonDriveId) {
          driveDeleteFile(oldPitchId).catch((err) => console.warn('old pitch json delete failed:', err));
        }
      }

      setCloudBusy(trackId, '📝 台帳登録…');
      const nowIso = new Date().toISOString();
      await gasPost({
        action: 'addLibraryTrack',
        track: {
          trackId: record.id,
          title: record.title,
          artist: record.artist || '',
          driveFileId: record.driveFileId,
          pitchJsonDriveId: record.pitchJsonDriveId || '',
          duration: Number(record.duration) || 0,
          mimeType: record.mimeType || '',
          updatedAt: nowIso,
        },
      });
      record = (await dbGetTrackMeta(trackId)) || record;
      record.cloudSyncedAt = nowIso;
      await dbPutTrack(record);

      showToast(`「${record.title}」をGoogleドライブ＆スプレッドシートに保存しました。`, 'success');
      await fetchLibrary(true);
    } catch (err) {
      console.error('uploadTrackToCloud error:', err);
      showToast(`アップロードエラー: ${err.message}`, 'error');
    } finally {
      setCloudBusy(trackId, '');
      await refreshLocalTracksList();
    }
  }

  /** Drive から音源＋お手本JSONを取得して IndexedDB にキャッシュ（取得済み音源は再DLしない） */
  async function downloadLibraryTrack(trackId, { autoplay = true } = {}) {
    const item = state.libraryTracks.find((t) => t.trackId === trackId);
    if (!item || state.cloudBusy[trackId]) return;

    setCloudBusy(trackId, '🔑 ログイン中…');
    try {
      await ensureDriveToken();
      const existing = await dbGetTrackById(trackId);
      const reuseAudio = Boolean(existing && existing.blob && existing.driveFileId === item.driveFileId);

      let blob = reuseAudio ? existing.blob : null;
      if (!blob) {
        setCloudBusy(trackId, '⬇ 0%');
        blob = await driveDownloadBlob(item.driveFileId, item.mimeType, (pct) => setCloudBusy(trackId, `⬇ ${pct}%`));
      }

      let pitchTrack = existing && existing.pitchJsonDriveId === item.pitchJsonDriveId ? existing.pitchTrack || null : null;
      if (item.pitchJsonDriveId && !pitchTrack) {
        setCloudBusy(trackId, FEATURE_GUIDE ? '⬇ お手本…' : '⬇ 仕上げ中…');
        try {
          const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(item.pitchJsonDriveId)}?alt=media`);
          pitchTrack = normalizePitchTrack(await res.json());
          if (!pitchTrack) throw new Error('お手本JSONの形式が不正です');
        } catch (err) {
          console.warn('pitch json download failed:', err);
          if (FEATURE_GUIDE) showToast(`お手本データを取得できませんでした（音源のみ保存します）: ${err.message}`, 'error');
          pitchTrack = existing ? existing.pitchTrack || null : null;
        }
      }

      const duration = item.duration || (existing && existing.duration) || (await probeMediaDuration(blob));
      const pitchStamp = pitchTrack ? item.updatedAt || new Date().toISOString() : '';
      const record = {
        ...(existing || {}),
        id: item.trackId,
        title: item.title,
        artist: item.artist,
        fileName: (existing && existing.fileName) || item.title,
        mimeType: item.mimeType || blob.type || 'audio/mpeg',
        blob,
        duration,
        sourceType: (existing && existing.sourceType) || 'drive',
        driveFileId: item.driveFileId,
        pitchJsonDriveId: pitchTrack ? item.pitchJsonDriveId : '',
        pitchTrack,
        pitchAnalyzedAt: pitchTrack ? (existing && existing.pitchTrack === pitchTrack ? existing.pitchAnalyzedAt : pitchStamp) : '',
        pitchUploadedAt: pitchTrack ? (existing && existing.pitchTrack === pitchTrack ? existing.pitchUploadedAt : pitchStamp) : '',
        cloudSyncedAt: item.updatedAt || new Date().toISOString(),
        createdAt: (existing && existing.createdAt) || new Date().toISOString(),
      };
      await dbPutTrack(record, reuseAudio ? {} : { audio: blob });
      await refreshLocalTracksList();
      showToast(`「${item.title}」を端末にキャッシュしました（次回からオフライン再生可）。`, 'success');
      if (autoplay) await loadLocalTrack(item.trackId);
    } catch (err) {
      console.error('downloadLibraryTrack error:', err);
      showToast(`ダウンロードエラー: ${err.message}`, 'error');
    } finally {
      setCloudBusy(trackId, '');
    }
  }

  async function deleteLibraryTrack(trackId) {
    const item = state.libraryTracks.find((t) => t.trackId === trackId);
    if (!item || state.cloudBusy[trackId]) return;
    if (!window.confirm(`「${item.title}」をクラウドライブラリから削除しますか？\nGoogleドライブ上の${FEATURE_GUIDE ? '音源・お手本ファイル' : '音源ファイル'}も削除されます（端末のキャッシュは残ります）。`)) {
      return;
    }

    setCloudBusy(trackId, '🗑 削除中…');
    try {
      let driveWarning = '';
      try {
        await ensureDriveToken();
        await driveDeleteFile(item.driveFileId);
        await driveDeleteFile(item.pitchJsonDriveId);
      } catch (err) {
        driveWarning = `（ドライブ上のファイルは削除できませんでした: ${err.message}）`;
      }
      await gasPost({ action: 'deleteLibraryTrack', trackId });

      const local = await dbGetTrackMeta(trackId);
      if (local) {
        local.driveFileId = '';
        local.pitchJsonDriveId = '';
        local.pitchUploadedAt = '';
        local.cloudSyncedAt = '';
        await dbPutTrack(local);
      }
      showToast(`クラウドライブラリから削除しました${driveWarning}`, driveWarning ? 'error' : 'info');
      await fetchLibrary(true);
    } catch (err) {
      showToast(`削除エラー: ${err.message}`, 'error');
    } finally {
      setCloudBusy(trackId, '');
      await refreshLocalTracksList();
    }
  }

  async function handleDriveLoginClick() {
    if (hasValidDriveToken()) {
      const token = state.driveToken;
      state.driveToken = null;
      state.driveTokenExpiresAt = 0;
      try {
        if (window.google && window.google.accounts && window.google.accounts.oauth2) {
          window.google.accounts.oauth2.revoke(token, () => {});
        }
      } catch {
        // ignore revoke failure
      }
      updateCloudStatusUI();
      state.googleGranted = { drive: false, youtube: false };
      showToast('Googleからログアウトしました。', 'info');
      return;
    }
    try {
      await ensureGoogleToken('');
      showToast('Googleにログインしました（YouTube検索・ドライブが使えます）。', 'success');
      if (state.gasUrl) fetchLibrary(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function updateCloudStatusUI() {
    if (!dom.cloudStatusNote || !dom.driveLoginBtn) return;
    let note;
    if (!state.gasUrl) {
      note = 'GAS URL未設定（⚙️ 設定から登録）';
    } else if (state.libraryState === 'loading') {
      note = 'ライブラリ同期中…';
    } else if (state.libraryState === 'error') {
      note = `同期失敗: ${state.libraryError}`;
    } else if (!state.googleClientId) {
      note = 'OAuthクライアントID未設定（一覧表示のみ）';
    } else if (hasValidDriveToken()) {
      note = 'Google ログイン中';
    } else {
      note = 'Google未ログイン（DL/アップロード時にログイン）';
    }
    dom.cloudStatusNote.textContent = note;
    dom.cloudStatusNote.title = note;

    dom.driveLoginBtn.disabled = !state.googleClientId;
    dom.driveLoginBtn.textContent = hasValidDriveToken() ? '🚪 ログアウト' : '🔑 Googleログイン';
    dom.driveLoginBtn.classList.toggle('btn-primary', !hasValidDriveToken());
    dom.driveLoginBtn.classList.toggle('btn-secondary', hasValidDriveToken());
    dom.refreshLibraryBtn.disabled = !state.gasUrl;
  }

  function renderCloudLibrary() {
    updateCloudStatusUI();
    if (!dom.cloudLibraryList || !dom.cloudCountBadge) return;
    dom.cloudCountBadge.textContent = String(state.libraryTracks.length);
    dom.cloudLibraryList.innerHTML = '';

    if (state.libraryTracks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent = state.gasUrl
        ? 'クラウドライブラリはまだ空です（ローカル音源タブの「☁️ アップロード」で登録）'
        : '⚙️ 設定で GAS URL と OAuth クライアントID を登録すると使えます';
      dom.cloudLibraryList.appendChild(empty);
      return;
    }

    const localById = new Map(state.localTracks.map((t) => [t.id, t]));

    state.libraryTracks.forEach((item) => {
      const cached = localById.get(item.trackId);
      const cachedAudio = Boolean(cached && cached.driveFileId === item.driveFileId);
      // お手本機能を隠している間は「お手本更新」を出さない
      const pitchOutdated = Boolean(
        FEATURE_GUIDE && cachedAudio && item.pitchJsonDriveId && cached.pitchJsonDriveId !== item.pitchJsonDriveId && !cached.needsPitchSync
      );

      const row = document.createElement('div');
      row.className = 'song-item';

      const iconBox = document.createElement('div');
      iconBox.className = 'song-thumb';
      iconBox.style.display = 'grid';
      iconBox.style.placeItems = 'center';
      iconBox.style.fontSize = '1.35rem';
      iconBox.textContent = item.mimeType.startsWith('video/') ? '🎬' : '☁️';

      const info = document.createElement('div');
      info.className = 'song-info';
      const titleEl = document.createElement('div');
      titleEl.className = 'song-title';
      titleEl.textContent = item.artist ? `${item.title} / ${item.artist}` : item.title;
      const subEl = document.createElement('div');
      subEl.className = 'song-sub';
      subEl.textContent = item.duration > 0 ? formatMediaTime(item.duration) : '--:--';
      if (FEATURE_GUIDE && item.pitchJsonDriveId) {
        const tag = document.createElement('span');
        tag.className = 'guide-ready-tag';
        tag.textContent = '🎯 お手本あり';
        subEl.appendChild(tag);
      }
      if (cachedAudio) {
        const tag = document.createElement('span');
        tag.className = 'cloud-tag';
        tag.textContent = '📱 端末に保存済';
        subEl.appendChild(tag);
      }
      info.appendChild(titleEl);
      info.appendChild(subEl);

      const actions = document.createElement('div');
      actions.className = 'song-item-actions';
      const busy = state.cloudBusy[item.trackId];

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'btn btn-xs btn-primary';
      if (busy) {
        mainBtn.textContent = busy;
        mainBtn.disabled = true;
      } else if (cachedAudio && !pitchOutdated) {
        mainBtn.textContent = '▶ 歌う';
        mainBtn.addEventListener('click', () => loadLocalTrack(item.trackId));
      } else {
        mainBtn.textContent = pitchOutdated ? '⬇ お手本更新' : '⬇ DLして再生';
        mainBtn.disabled = !state.googleClientId;
        mainBtn.title = state.googleClientId
          ? 'Googleドライブから取得して端末(IndexedDB)にキャッシュします'
          : '設定で Google OAuth クライアントID を登録してください';
        mainBtn.addEventListener('click', () => downloadLibraryTrack(item.trackId));
      }
      actions.appendChild(mainBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-xs btn-danger-outline';
      delBtn.textContent = '削除';
      delBtn.disabled = Boolean(busy);
      delBtn.addEventListener('click', () => deleteLibraryTrack(item.trackId));
      actions.appendChild(delBtn);

      row.appendChild(iconBox);
      row.appendChild(info);
      row.appendChild(actions);
      dom.cloudLibraryList.appendChild(row);
    });
  }

  /* =========================================================================
   * Phase 6c: お手本音符の編集（Melodyne 風の簡易エディタ）
   * ========================================================================= */
  function cloneSegments(segs) {
    return segs.map((s) => ({ start: s.start, end: s.end, midi: s.midi }));
  }

  function snapTime(t) {
    const g = state.guideGrid;
    if (!g || !g.length) return Math.round(t / 0.05) * 0.05;
    let lo = 0;
    let hi = g.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (g[mid] <= t) lo = mid;
      else hi = mid;
    }
    return Math.abs(g[lo] - t) <= Math.abs(g[hi] - t) ? g[lo] : g[hi];
  }

  function gridStepAt(t) {
    const g = state.guideGrid;
    if (!g || g.length < 2) return 0.1;
    const s = snapTime(t);
    const i = g.indexOf(s);
    if (i >= 0 && i + 1 < g.length) return g[i + 1] - g[i];
    if (i > 0) return g[i] - g[i - 1];
    return 0.1;
  }

  function noteBeatsLabel(seg) {
    const g = state.guideGrid;
    if (!g) return `${(seg.end - seg.start).toFixed(2)}秒`;
    const a = g.indexOf(snapTime(seg.start));
    const b = g.indexOf(snapTime(seg.end));
    if (a < 0 || b < 0) return `${(seg.end - seg.start).toFixed(2)}秒`;
    const beats = (b - a) / 4;
    const names = { 0.25: '16分', 0.5: '8分', 0.75: '付点8分', 1: '4分', 1.5: '付点4分', 2: '2分', 3: '付点2分', 4: '全' };
    return names[beats] || `${beats}拍`;
  }

  function midiToName(m) {
    return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
  }

  function updateNoteEditUI() {
    const ne = state.noteEdit;
    if (dom.noteEditBar) dom.noteEditBar.hidden = !ne;
    if (dom.guideEditBtn) dom.guideEditBtn.textContent = ne ? '✏️ 編集中' : '✏️ 音符を編集';
    if (dom.guideEditBtn) dom.guideEditBtn.disabled = Boolean(ne);
    dom.pitchCanvas.classList.toggle('editing', Boolean(ne));
    if (!ne || !dom.noteEditInfo) return;
    const seg = state.guideSegments[ne.selected];
    dom.noteEditInfo.textContent = seg
      ? `選択中: ${midiToName(seg.midi + state.keyShift)} / ${noteBeatsLabel(seg)}${ne.dirty ? '（未保存）' : ''}`
      : `バーをタップで選択・ドラッグで移動、右端で長さ変更、空白ドラッグで前後へ移動${ne.dirty ? '（未保存）' : ''}`;
  }

  function enterNoteEdit() {
    if (!isGuideActive() || state.noteEdit) return;
    dom.localMediaEl.pause();
    state.noteEdit = {
      backup: cloneSegments(state.guideSegments),
      backupFromNotes: state.guideFromNotes,
      selected: -1,
      undo: [],
      dirty: false,
      drag: null,
    };
    state.guideFromNotes = true; // 編集中は音符で判定・表示
    updateNoteEditUI();
    drawPitchCanvas();
  }

  function exitNoteEdit(keepChanges) {
    const ne = state.noteEdit;
    if (!ne) return;
    if (!keepChanges) {
      state.guideSegments = ne.backup;
      state.guideFromNotes = ne.backupFromNotes;
    }
    state.noteEdit = null;
    updateNoteEditUI();
    drawPitchCanvas();
  }

  function pushNoteUndo() {
    const ne = state.noteEdit;
    if (!ne) return;
    ne.undo.push({ segs: cloneSegments(state.guideSegments), selected: ne.selected });
    if (ne.undo.length > 100) ne.undo.shift();
    ne.dirty = true;
  }

  function sortSegmentsKeepSelection() {
    const ne = state.noteEdit;
    const sel = ne && ne.selected >= 0 ? state.guideSegments[ne.selected] : null;
    state.guideSegments.sort((a, b) => a.start - b.start);
    if (ne) ne.selected = sel ? state.guideSegments.indexOf(sel) : -1;
  }

  function editNote(action) {
    const ne = state.noteEdit;
    if (!ne) return;
    const segs = state.guideSegments;
    const seg = segs[ne.selected];
    const tNow = getAudibleGuideTime();
    switch (action) {
      case 'up':
      case 'down':
        if (!seg) return;
        pushNoteUndo();
        seg.midi += action === 'up' ? 1 : -1;
        break;
      case 'left':
      case 'right': {
        if (!seg) return;
        pushNoteUndo();
        const step = gridStepAt(seg.start) * (action === 'left' ? -1 : 1);
        const len = seg.end - seg.start;
        seg.start = Math.max(0, snapTime(seg.start + step));
        seg.end = seg.start + len;
        break;
      }
      case 'shorter':
      case 'longer': {
        if (!seg) return;
        const step = gridStepAt(seg.end - 0.001);
        const next = action === 'longer' ? snapTime(seg.end + step) : snapTime(seg.end - step);
        if (next - seg.start < 0.05) return;
        pushNoteUndo();
        seg.end = next;
        break;
      }
      case 'split': {
        if (!seg) return;
        let at = tNow > seg.start + 0.05 && tNow < seg.end - 0.05 ? snapTime(tNow) : snapTime((seg.start + seg.end) / 2);
        if (at <= seg.start + 0.02 || at >= seg.end - 0.02) at = (seg.start + seg.end) / 2;
        pushNoteUndo();
        const tail = { start: at, end: seg.end, midi: seg.midi };
        seg.end = at;
        segs.splice(ne.selected + 1, 0, tail);
        break;
      }
      case 'delete':
        if (!seg) return;
        pushNoteUndo();
        segs.splice(ne.selected, 1);
        ne.selected = -1;
        break;
      case 'add': {
        pushNoteUndo();
        const start = snapTime(Math.max(0, tNow));
        const len = state.guideGrid ? gridStepAt(start) * 4 : 0.4;
        let midi = 60;
        const prev = segs.filter((x) => x.start <= start).pop();
        if (prev) midi = prev.midi;
        else if (segs.length) midi = segs[0].midi;
        const n = { start, end: start + len, midi };
        segs.push(n);
        segs.sort((a, b) => a.start - b.start);
        ne.selected = segs.indexOf(n);
        break;
      }
      case 'undo': {
        const last = ne.undo.pop();
        if (!last) return;
        state.guideSegments = last.segs;
        ne.selected = last.selected;
        ne.dirty = true;
        break;
      }
      default:
        return;
    }
    sortSegmentsKeepSelection();
    updateNoteEditUI();
    drawPitchCanvas();
  }

  async function saveNoteEdit() {
    const ne = state.noteEdit;
    const trackId = state.currentLocalTrack && state.currentLocalTrack.id;
    if (!ne || !trackId) return;
    // 重なりを解消（前の音符を次の音符の始点で切る）
    const segs = cloneSegments(state.guideSegments).sort((a, b) => a.start - b.start);
    for (let i = 0; i + 1 < segs.length; i++) {
      if (segs[i].end > segs[i + 1].start) segs[i].end = segs[i + 1].start;
    }
    const notes = segs
      .filter((x) => x.end - x.start >= 0.03)
      .map((x) => ({ start: Math.round(x.start * 1000) / 1000, end: Math.round(x.end * 1000) / 1000, midi: x.midi }));
    try {
      const meta = await dbGetTrackMeta(trackId);
      if (!meta) throw new Error('曲が見つかりません');
      const pt = { ...(meta.pitchTrack || state.guideTrack), notes };
      meta.pitchTrack = pt;
      meta.pitchAnalyzedAt = new Date().toISOString(); // クラウド側の「お手本を同期」対象にする
      await dbPutTrack(meta);
      state.guideTrack = pt;
      state.guideSegments = buildGuideSegments(pt);
      state.guideFromNotes = true;
      state.guideRange = computeGuideRange(state.guideSegments);
      state.noteEdit = null;
      updateNoteEditUI();
      drawPitchCanvas();
      await refreshLocalTracksList();
      showToast(`お手本の音符を保存しました（${notes.length} 個）。`, 'success');
    } catch (err) {
      showToast(`保存エラー: ${err.message}`, 'error');
    }
  }

  function canvasPoint(e) {
    const r = dom.pitchCanvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function hitTestNote(x, y) {
    const geo = state.guideGeo;
    if (!geo) return null;
    const toX = (t) => geo.playheadX + (t - geo.tNow) * geo.pxPerSec;
    let best = null;
    state.guideSegments.forEach((s, i) => {
      const x1 = toX(s.start);
      const x2 = toX(s.end);
      const yc = geo.midiToY(s.midi + state.keyShift);
      if (x >= x1 - 4 && x <= x2 + 4 && Math.abs(y - yc) <= geo.barH / 2 + 6) {
        const d = Math.abs(y - yc);
        if (!best || d < best.d) best = { i, d, edge: x >= x2 - 10 };
      }
    });
    return best;
  }

  function bindNoteEditorEvents() {
    const canvas = dom.pitchCanvas;
    canvas.addEventListener('pointerdown', (e) => {
      const ne = state.noteEdit;
      if (!ne || !state.guideGeo) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const p = canvasPoint(e);
      const hit = hitTestNote(p.x, p.y);
      if (hit) {
        ne.selected = hit.i;
        const s = state.guideSegments[hit.i];
        ne.drag = { type: hit.edge ? 'resize' : 'move', x0: p.x, y0: p.y, orig: { ...s }, seg: s, changed: false };
      } else {
        ne.selected = -1;
        ne.drag = { type: 'scrub', x0: p.x, t0: dom.localMediaEl.currentTime || 0 };
      }
      updateNoteEditUI();
      drawPitchCanvas();
    });
    canvas.addEventListener('pointermove', (e) => {
      const ne = state.noteEdit;
      if (!ne || !ne.drag || !state.guideGeo) return;
      const p = canvasPoint(e);
      const d = ne.drag;
      const geo = state.guideGeo;
      const dx = p.x - d.x0;
      if (d.type === 'scrub') {
        const media = dom.localMediaEl;
        const target = d.t0 - dx / geo.pxPerSec / state.keyRatio;
        media.currentTime = Math.max(0, Math.min(media.duration || target, target));
        drawPitchCanvas();
        return;
      }
      const s = d.seg;
      if (d.type === 'move') {
        const newStart = Math.max(0, snapTime(d.orig.start + dx / geo.pxPerSec));
        const dMidi = Math.round(-(p.y - d.y0) / geo.semitonePx);
        const len = d.orig.end - d.orig.start;
        if (newStart !== s.start || d.orig.midi + dMidi !== s.midi) {
          if (!d.changed) {
            Object.assign(s, d.orig);
            pushNoteUndo();
            d.changed = true;
          }
          s.start = newStart;
          s.end = newStart + len;
          s.midi = d.orig.midi + dMidi;
        }
      } else if (d.type === 'resize') {
        const newEnd = snapTime(d.orig.end + dx / geo.pxPerSec);
        if (newEnd - s.start >= 0.05 && newEnd !== s.end) {
          if (!d.changed) {
            pushNoteUndo();
            d.changed = true;
          }
          s.end = newEnd;
        }
      }
      updateNoteEditUI();
      drawPitchCanvas();
    });
    const endDrag = () => {
      const ne = state.noteEdit;
      if (!ne || !ne.drag) return;
      ne.drag = null;
      sortSegmentsKeepSelection();
      updateNoteEditUI();
      drawPitchCanvas();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    document.addEventListener('keydown', (e) => {
      if (!state.noteEdit) return;
      const tag = (e.target && e.target.tagName) || '';
      if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
      let action = null;
      if (e.key === 'ArrowUp') action = 'up';
      else if (e.key === 'ArrowDown') action = 'down';
      else if (e.key === 'ArrowLeft') action = e.shiftKey ? 'shorter' : 'left';
      else if (e.key === 'ArrowRight') action = e.shiftKey ? 'longer' : 'right';
      else if (e.key === 'Delete' || e.key === 'Backspace') action = 'delete';
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') action = 'undo';
      if (action) {
        e.preventDefault();
        editNote(action);
      }
    });

    if (dom.guideEditBtn) dom.guideEditBtn.addEventListener('click', enterNoteEdit);
    if (dom.noteEditBar) {
      dom.noteEditBar.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-edit]');
        if (!btn) return;
        const act = btn.dataset.edit;
        if (act === 'save') saveNoteEdit();
        else if (act === 'cancel') {
          if (state.noteEdit && state.noteEdit.dirty && !window.confirm('保存していない変更を破棄しますか？')) return;
          exitNoteEdit(false);
        } else editNote(act);
      });
    }
  }

  /* =========================================================================
   * Phase 6d: キー変更（伴奏の移調 ＋ お手本の移調）
   *   変換済み音源 = 原曲を keyRatio 倍速で再サンプリング（音程・テンポとも keyRatio 倍）
   *   → preservesPitch=true で 1/keyRatio 倍速再生してテンポだけ元に戻す（音程は keyRatio 倍のまま）
   * ========================================================================= */
  function encodeWav(buffer) {
    const ch = buffer.numberOfChannels;
    const len = buffer.length;
    const sr = buffer.sampleRate;
    const data = new DataView(new ArrayBuffer(44 + len * ch * 2));
    const writeStr = (o, str) => {
      for (let i = 0; i < str.length; i++) data.setUint8(o + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    data.setUint32(4, 36 + len * ch * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    data.setUint32(16, 16, true);
    data.setUint16(20, 1, true);
    data.setUint16(22, ch, true);
    data.setUint32(24, sr, true);
    data.setUint32(28, sr * ch * 2, true);
    data.setUint16(32, ch * 2, true);
    data.setUint16(34, 16, true);
    writeStr(36, 'data');
    data.setUint32(40, len * ch * 2, true);
    const chans = [];
    for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    let o = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < ch; c++) {
        const v = Math.max(-1, Math.min(1, chans[c][i]));
        data.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
        o += 2;
      }
    }
    return new Blob([data.buffer], { type: 'audio/wav' });
  }

  async function renderKeyShiftedBlob(blob, ratio) {
    const decoded = await decodeAudioDataCompat(createOfflineCtx(1, 1, 44100), await blob.arrayBuffer());
    const len = Math.ceil(decoded.length / ratio);
    const off = createOfflineCtx(decoded.numberOfChannels, len, decoded.sampleRate);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.playbackRate.value = ratio;
    src.connect(off.destination);
    src.start(0);
    return encodeWav(await renderOfflineCompat(off));
  }

  function setMediaRateForKey(ratio) {
    const media = dom.localMediaEl;
    media.preservesPitch = true;
    media.webkitPreservesPitch = true;
    media.mozPreservesPitch = true;
    media.defaultPlaybackRate = 1 / ratio;
    media.playbackRate = 1 / ratio;
  }

  function resetKeyShiftState() {
    state.keyCache.forEach((url) => URL.revokeObjectURL(url));
    state.keyCache.clear();
    state.keyShift = 0;
    state.keyRatio = 1;
    setMediaRateForKey(1);
    updateKeyUI();
  }

  function updateKeyUI(status = '') {
    if (!dom.keyValue) return;
    const k = state.keyShift;
    dom.keyValue.textContent = k === 0 ? '原曲キー' : `${k > 0 ? '♯ +' : '♭ '}${k}`;
    const isVideo = Boolean(state.currentLocalTrack && (state.currentLocalTrack.mimeType || '').startsWith('video/'));
    const busy = state.keyRendering;
    [dom.keyDownBtn, dom.keyUpBtn, dom.keyResetBtn].forEach((b) => {
      if (b) {
        b.disabled = busy || isVideo || !state.currentLocalTrack;
        b.title = isVideo ? '動画ファイルはキー変更に対応していません（音声ファイルで利用できます）' : '';
      }
    });
    if (dom.keyDownBtn && !isVideo) dom.keyDownBtn.disabled = busy || k <= -6;
    if (dom.keyUpBtn && !isVideo) dom.keyUpBtn.disabled = busy || k >= 6;
    if (dom.keyStatus) dom.keyStatus.textContent = status;
  }

  async function applyKeyShift(target) {
    const k = Math.max(-6, Math.min(6, Math.round(target)));
    const track = state.currentLocalTrack;
    if (!track || state.keyRendering || k === state.keyShift) return;
    if ((track.mimeType || '').startsWith('video/')) {
      showToast('動画ファイルはキー変更に対応していません。', 'info');
      return;
    }
    const media = dom.localMediaEl;
    const ratio = Math.pow(2, k / 12);
    const origTime = getMediaOriginalTime();
    const wasPlaying = !media.paused;

    let url = k === 0 ? state.currentObjectUrl : state.keyCache.get(k);
    if (!url) {
      state.keyRendering = true;
      updateKeyUI('🎹 キー変換中…');
      try {
        const record = await dbGetTrackById(track.id);
        if (!record || !record.blob) throw new Error('音源データが見つかりません');
        const blob = await renderKeyShiftedBlob(record.blob, ratio);
        url = URL.createObjectURL(blob);
      } catch (err) {
        state.keyRendering = false;
        updateKeyUI();
        showToast(`キー変更に失敗しました: ${err.message}`, 'error');
        return;
      }
      state.keyRendering = false;
      if (!state.currentLocalTrack || state.currentLocalTrack.id !== track.id) {
        URL.revokeObjectURL(url);
        return;
      }
      state.keyCache.set(k, url);
    }

    media.pause();
    setMediaRateForKey(ratio);
    media.src = url;
    await new Promise((resolve) => {
      const done = () => {
        media.removeEventListener('loadedmetadata', done);
        resolve();
      };
      media.addEventListener('loadedmetadata', done);
      setTimeout(done, 4000);
    });
    setMediaRateForKey(ratio);
    state.keyShift = k;
    state.keyRatio = ratio;
    try {
      media.currentTime = Math.max(0, origTime / ratio);
    } catch {
      // ignore seek error
    }
    state.userTimeline = [];
    state.calibSamples = [];
    updateKeyUI();
    drawPitchCanvas();
    if (wasPlaying) media.play().catch(() => {});

    // 曲ごとにキーを記憶
    try {
      const meta = await dbGetTrackMeta(track.id);
      if (meta && meta.keyShift !== k) {
        meta.keyShift = k;
        await dbPutTrack(meta);
      }
    } catch (err) {
      console.warn('keyShift save failed:', err);
    }
  }

  /* =========================================================================
   * Lyrics（LRCLIB から取得・時間同期表示・動画への重ね表示）
   * ========================================================================= */
  const LRCLIB_API = 'https://lrclib.net/api';

  function getCurrentSongKey() {
    if (state.playerMode === 'local' && state.currentLocalTrack) return `local:${state.currentLocalTrack.id}`;
    if (state.currentSong && state.currentSong.videoId) return `yt:${state.currentSong.videoId}`;
    return '';
  }

  function getPlaybackTimeSec() {
    if (state.playerMode === 'local' && state.currentLocalTrack) return getMediaOriginalTime();
    const p = state.ytPlayer;
    if (p && typeof p.getCurrentTime === 'function') {
      try {
        return Number(p.getCurrentTime()) || 0;
      } catch {
        return null;
      }
    }
    return null;
  }

  function getPlaybackDurationSec() {
    if (state.playerMode === 'local' && state.currentLocalTrack) {
      const d = dom.localMediaEl.duration;
      return Number.isFinite(d) && d > 0 ? d * state.keyRatio : state.currentLocalTrack.duration || 0;
    }
    const p = state.ytPlayer;
    if (p && typeof p.getDuration === 'function') {
      try {
        return Number(p.getDuration()) || 0;
      } catch {
        return 0;
      }
    }
    return 0;
  }

  function seekPlaybackTo(sec) {
    const t = Math.max(0, sec);
    if (state.playerMode === 'local' && state.currentLocalTrack) {
      dom.localMediaEl.currentTime = t / state.keyRatio;
      return;
    }
    if (state.ytPlayer && typeof state.ytPlayer.seekTo === 'function') state.ytPlayer.seekTo(t, true);
  }

  /** YouTube タイトル/ファイル名から 歌詞検索用の「曲名」「アーティスト」を推定 */
  function guessLyricsQuery() {
    // 英語の飾り言葉は単語として独立している時だけ除去（「Official髭男dism」等のバンド名を壊さない）
    const EN_NOISE =
      '(?:official\\s+music\\s+video|official\\s+video|music\\s+video|lyric\\s+video|official|lyrics?|mv|pv|full(?:\\s+ver\\.?)?|hd|4k|audio|live|karaoke|off\\s*vocal|instrumental|inst\\.?|cover|short)';
    const enNoiseRe = new RegExp(`(^|[\\s(（\\[【])${EN_NOISE}(?=$|[\\s)）\\]】])`, 'gi');
    const jaNoiseRe = /(カラオケ|歌ってみた|歌詞付き|歌詞|公式|ショート|フル)/g;
    const stripNoise = (x) => String(x || '').replace(enNoiseRe, '$1').replace(jaNoiseRe, ' ').replace(/\s+/g, ' ').trim();
    const cleanArtist = (x) =>
      stripNoise(String(x || '').replace(/\s*-\s*topic$/i, '').replace(/vevo$/i, ''))
        .replace(/(?:^|\s)(?:チャンネル|channel)$/i, '')
        .trim();
    if (state.playerMode === 'local' && state.currentLocalTrack) {
      const title = String(state.currentLocalTrack.title || '')
        .replace(/[_-](offvocal|off_vocal|instrumental|inst|no_vocals|karaoke|mix)$/i, '')
        .replace(/[_]+/g, ' ')
        .trim();
      const dash = title.split(/\s+[-–—]\s+/);
      if (dash.length >= 2) return { title: dash.slice(1).join(' '), artist: dash[0] };
      const slash = title.split(/\s*[／/]\s*/);
      if (slash.length >= 2) return { title: slash[0], artist: slash.slice(1).join(' ') };
      return { title, artist: '' };
    }
    const song = state.currentSong;
    if (!song) return { title: '', artist: '' };
    if ((!song.title || song.title.startsWith('YouTube動画 (')) && state.ytPlayer && typeof state.ytPlayer.getVideoData === 'function') {
      try {
        const data = state.ytPlayer.getVideoData();
        if (data && data.title) {
          song.title = data.title;
          song.channelTitle = data.author || song.channelTitle;
        }
      } catch {
        // player not ready
      }
    }
    if (!song.title || song.title.startsWith('YouTube動画 (')) return { title: '', artist: '' };
    let t = decodeHtmlEntities(song.title || '');
    const artistCandidate = cleanArtist(song.channelTitle);
    const norm = (x) => String(x).toLowerCase().replace(/\s+/g, '');
    // 「曲名」『曲名』があればそれを曲名とみなす
    const quoted = t.match(/[「『]([^」』]+)[」』]/);
    if (quoted) {
      const rest = t.replace(quoted[0], ' ').replace(/[【\[(（][^】\])）]*[】\])）]/g, ' ');
      const artist = cleanArtist(rest.replace(/[/|｜\-–—]+/g, ' ')) || artistCandidate;
      return { title: quoted[1].trim(), artist };
    }
    // 【MV】[Official] (Lyric Video) など飾りだけの括弧書きを除去し、残りの括弧記号は区切りとして扱う
    t = t.replace(/[【\[(（]([^】\])）]*)[】\])）]/g, (m, inner) => (stripNoise(inner) === '' ? ' ' : ` ${inner} `));
    t = stripNoise(t);
    const ca = norm(artistCandidate);
    const pick = (parts, artistFirst) => {
      const p = parts.map((x) => x.trim()).filter(Boolean);
      if (p.length < 2) return null;
      if (ca && norm(p[0]).includes(ca)) return { title: p.slice(1).join(' '), artist: p[0] };
      if (ca && norm(p[p.length - 1]).includes(ca)) return { title: p.slice(0, -1).join(' '), artist: p[p.length - 1] };
      return artistFirst ? { title: p.slice(1).join(' '), artist: p[0] } : { title: p[0], artist: p.slice(1).join(' ') };
    };
    // 「アーティスト - 曲名」/「曲名 / アーティスト」（日本の動画タイトルで多い並び）
    return (
      pick(t.split(/\s+[-–—]\s+/), true) ||
      pick(t.split(/\s*[／/|｜]\s*/), false) || { title: t, artist: artistCandidate }
    );
  }

  function parseLrc(text) {
    const lines = [];
    String(text || '')
      .split(/\r?\n/)
      .forEach((raw) => {
        const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
        if (!stamps.length) return;
        const withWords = raw.replace(/\[[^\]]*\]/g, '');
        // 拡張LRC（<mm:ss.xx>単語ごとの時刻）があればカラオケ表示の塗り分けに使う
        const words = [];
        const wordRe = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>([^<]*)/g;
        let wm;
        while ((wm = wordRe.exec(withWords))) {
          const wt = Number(wm[1]) * 60 + Number(String(wm[2]).replace(':', '.'));
          if (Number.isFinite(wt) && wm[3]) words.push({ t: wt, text: wm[3] });
        }
        const body = withWords.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
        stamps.forEach((m) => {
          const t = Number(m[1]) * 60 + Number(String(m[2]).replace(':', '.'));
          if (!Number.isFinite(t)) return;
          const line = { t, text: body };
          if (words.length && stamps.length === 1) line.words = words;
          lines.push(line);
        });
      });
    return lines.sort((a, b) => a.t - b.t);
  }

  const LYRICS_CACHE_MAX = 200;
  const LYRICS_PREFS_MAX = 2000;

  /* ---- 曲ごとの歌詞設定（選んだ歌詞の LRCLIB id とずれ）。本文キャッシュが消えても id から再取得できる ---- */
  function songKeyOf(entry) {
    if (!entry) return '';
    if (entry.type === 'local' || (entry.trackId && !entry.videoId)) return `local:${entry.trackId || entry.id}`;
    return entry.videoId ? `yt:${entry.videoId}` : '';
  }

  function loadLyricsPrefs() {
    return loadJson(STORAGE_KEYS.LYRICS_PREFS, {});
  }

  function getLyricsPref(key) {
    if (!key) return null;
    const p = loadLyricsPrefs()[key];
    return p && p.id ? p : null;
  }

  let lyricsPrefsRenderTimer = 0;
  function scheduleLyricsBadgeRefresh() {
    clearTimeout(lyricsPrefsRenderTimer);
    lyricsPrefsRenderTimer = setTimeout(() => {
      renderFavorites();
      renderHistory();
      renderSearchResults();
      if (typeof renderMylists === 'function') renderMylists();
      if (typeof renderLocalTracks === 'function') renderLocalTracks();
    }, 400);
  }

  /** pref=null で削除。fromGas=true のときは GAS へ送り返さない */
  function setLyricsPref(key, pref, { fromGas = false } = {}) {
    if (!key) return;
    const prefs = loadLyricsPrefs();
    if (pref) {
      prefs[key] = {
        id: pref.id,
        offset: Math.round((Number(pref.offset) || 0) * 10) / 10,
        synced: Boolean(pref.synced),
        trackName: pref.trackName || '',
        artistName: pref.artistName || '',
        updatedAt: pref.updatedAt || new Date().toISOString(),
      };
    } else {
      delete prefs[key];
    }
    const keys = Object.keys(prefs);
    if (keys.length > LYRICS_PREFS_MAX) {
      keys
        .sort((a, b) => String(prefs[a].updatedAt).localeCompare(String(prefs[b].updatedAt)))
        .slice(0, keys.length - LYRICS_PREFS_MAX)
        .forEach((k) => delete prefs[k]);
    }
    saveJson(STORAGE_KEYS.LYRICS_PREFS, prefs);
    scheduleLyricsBadgeRefresh();
    if (!fromGas && typeof queueGasLyricsPref === 'function') queueGasLyricsPref(key);
  }

  /** 一覧の行に付ける「📝 歌詞 +2.0秒」バッジ */
  function createLyricsBadge(key) {
    const pref = getLyricsPref(key);
    if (!pref) return null;
    const tag = document.createElement('span');
    tag.className = 'history-tag lyrics-badge';
    tag.textContent = pref.offset ? `📝 歌詞 ${formatLyricsOffset(pref.offset)}` : '📝 歌詞';
    tag.title = `${pref.trackName || ''}${pref.artistName ? ` / ${pref.artistName}` : ''}（次回もこの歌詞・ずれで表示）`;
    return tag;
  }

  /** 旧版（本文キャッシュのみ）からの移行: キャッシュにある曲の選択・ずれを歌詞設定に登録 */
  function migrateLyricsPrefs() {
    if (localStorage.getItem(STORAGE_KEYS.LYRICS_PREFS) !== null) return;
    const store = loadLyricsStore();
    const prefs = {};
    Object.entries(store).forEach(([key, e]) => {
      if (!e || !e.id) return;
      prefs[key] = {
        id: e.id,
        offset: Number(e.offset) || 0,
        synced: Boolean(e.syncedLyrics),
        trackName: e.trackName || '',
        artistName: e.artistName || '',
        updatedAt: e.savedAt || new Date().toISOString(),
      };
    });
    saveJson(STORAGE_KEYS.LYRICS_PREFS, prefs);
  }

  function loadLyricsStore() {
    return loadJson(STORAGE_KEYS.LYRICS, {});
  }

  function saveLyricsForSong(key, entry) {
    if (!key) return;
    const store = loadLyricsStore();
    store[key] = { ...entry, savedAt: new Date().toISOString() };
    const keys = Object.keys(store);
    if (keys.length > LYRICS_CACHE_MAX) {
      keys
        .sort((a, b) => String(store[a].savedAt).localeCompare(String(store[b].savedAt)))
        .slice(0, keys.length - LYRICS_CACHE_MAX)
        .forEach((k) => delete store[k]);
    }
    try {
      saveJson(STORAGE_KEYS.LYRICS, store);
    } catch (err) {
      console.warn('lyrics save failed:', err);
    }
  }

  async function fetchLrclib(params) {
    const url = `${LRCLIB_API}/search?${new URLSearchParams(params).toString()}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`歌詞サーバー HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  async function searchLyrics(title, artist) {
    const tries = [];
    if (title && artist) tries.push({ track_name: title, artist_name: artist });
    if (title) tries.push({ q: `${title} ${artist || ''}`.trim() });
    if (title && artist) tries.push({ q: title });
    const seen = new Map();
    for (const p of tries) {
      const rows = await fetchLrclib(p);
      rows.forEach((r) => {
        if (r && r.id && !seen.has(r.id) && !r.instrumental && (r.syncedLyrics || r.plainLyrics)) seen.set(r.id, r);
      });
      if (seen.size >= 12) break;
    }
    const dur = getPlaybackDurationSec();
    const score = (r) => (r.syncedLyrics ? 0 : 30) + (dur > 0 && r.duration ? Math.min(60, Math.abs(r.duration - dur)) : 15);
    return Array.from(seen.values()).sort((a, b) => score(a) - score(b));
  }

  function renderLyricsResults() {
    const list = dom.lyricsResults;
    list.innerHTML = '';
    const results = state.lyricsResults || [];
    if (!results.length) {
      list.hidden = true;
      return;
    }
    const dur = getPlaybackDurationSec();
    results.slice(0, 15).forEach((r) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lyrics-result' + (state.lyrics && state.lyrics.id === r.id ? ' active' : '');
      const title = document.createElement('span');
      title.className = 'lyrics-result-title';
      title.textContent = `${r.trackName} / ${r.artistName}`;
      const sub = document.createElement('span');
      sub.className = 'lyrics-result-sub';
      const diff =
        dur > 0 && r.duration ? ` (動画との差 ${r.duration - dur >= 0 ? '+' : ''}${Math.round(r.duration - dur)}秒)` : '';
      sub.textContent = r.duration ? `${formatMediaTime(r.duration)}${diff}` : '';
      const tag = document.createElement('span');
      tag.className = 'lyrics-tag' + (r.syncedLyrics ? '' : ' plain');
      tag.textContent = r.syncedLyrics ? '時間同期' : '歌詞のみ';
      btn.append(title, sub, tag);
      btn.addEventListener('click', () => {
        selectLyricsWithDefaultOffset(r);
        list.hidden = true;
      });
      list.appendChild(btn);
    });
    list.hidden = false;
  }

  const LYRICS_OFFSET_LIMIT = 300;

  function formatLyricsOffset(v) {
    return `${v >= 0 ? '+' : ''}${v.toFixed(1)}秒`;
  }

  /**
   * 候補の歌詞データと再生中の動画の長さの差を、初期のずれとして使う
   * （例: 歌詞が動画より37秒短い＝MVの前奏などが長い → +37秒 遅らせる）
   */
  function defaultLyricsOffset(r) {
    const dur = getPlaybackDurationSec();
    if (!(dur > 0) || !r || !r.duration || !r.syncedLyrics) return 0;
    const d = Math.round((dur - r.duration) * 10) / 10;
    return Math.abs(d) >= 1 ? Math.max(-LYRICS_OFFSET_LIMIT, Math.min(LYRICS_OFFSET_LIMIT, d)) : 0;
  }

  /**
   * 長さの差は MV の前奏・エンドロールのどちらに付いているか判別できない（実例: 差 −37秒でも正解は +2秒）ため、
   * 自動では適用せず 0 から始め、「長さの差を適用」ボタンで任意に使えるようにする
   */
  function selectLyricsWithDefaultOffset(r) {
    selectLyrics(r, 0);
  }

  function updateLyricsDiffButton() {
    const btn = dom.lyricsApplyDiffBtn;
    if (!btn) return;
    const L = state.lyrics;
    const off = L && L.synced ? defaultLyricsOffset({ duration: L.duration, syncedLyrics: '1' }) : 0;
    if (btn.dataset.diff === String(off) && btn.hidden === !off) return;
    btn.hidden = !off;
    btn.dataset.diff = String(off);
    btn.textContent = `長さの差を適用（${formatLyricsOffset(off).replace('.0秒', '秒')}）`;
  }

  /** recenter: スライダーの中心（±10秒の範囲）を今の値に合わせ直す */
  function updateLyricsOffsetUI(recenter) {
    const v = state.lyricsOffset;
    if (document.activeElement !== dom.lyricsOffsetInput) dom.lyricsOffsetInput.value = v.toFixed(1);
    if (recenter) {
      const center = Math.round(v);
      dom.lyricsOffsetSlider.min = String(center - 10);
      dom.lyricsOffsetSlider.max = String(center + 10);
      dom.lyricsOffsetRange.textContent = `${formatLyricsOffset(center - 10).replace('.0', '')} 〜 ${formatLyricsOffset(center + 10).replace('.0', '')}`;
    }
    dom.lyricsOffsetSlider.value = String(v);
    if (dom.fsLyricsOffset) dom.fsLyricsOffset.textContent = `📝 ${v ? formatLyricsOffset(v) : '±0.0秒'}`;
  }

  function setLyricsOffset(v, { recenter = true } = {}) {
    if (!state.lyrics) return;
    state.lyricsOffset = Math.max(-LYRICS_OFFSET_LIMIT, Math.min(LYRICS_OFFSET_LIMIT, Math.round(Number(v) * 10) / 10 || 0));
    updateLyricsOffsetUI(recenter);
    persistCurrentLyrics();
    updateLyricsSync(true);
  }

  function selectLyrics(r, offset = 0, persist = true) {
    state.lyrics = {
      id: r.id,
      trackName: r.trackName,
      artistName: r.artistName,
      duration: r.duration || 0,
      synced: r.syncedLyrics ? parseLrc(r.syncedLyrics) : null,
      plain: r.plainLyrics || '',
      raw: { syncedLyrics: r.syncedLyrics || '', plainLyrics: r.plainLyrics || '' },
    };
    if (state.lyrics.synced && !state.lyrics.synced.length) state.lyrics.synced = null;
    state.lyricsOffset = Number(offset) || 0;
    state.lyricsIndex = -2;
    if (persist) persistCurrentLyrics(persist === 'cacheOnly');
    renderLyricsView();
  }

  function persistCurrentLyrics(cacheOnly = false) {
    const L = state.lyrics;
    if (!L) return;
    const key = getCurrentSongKey();
    if (!cacheOnly) {
      setLyricsPref(key, {
        id: L.id,
        offset: state.lyricsOffset,
        synced: Boolean(L.synced),
        trackName: L.trackName,
        artistName: L.artistName,
      });
    }
    saveLyricsForSong(key, {
      id: L.id,
      trackName: L.trackName,
      artistName: L.artistName,
      duration: L.duration,
      syncedLyrics: L.raw.syncedLyrics,
      plainLyrics: L.raw.plainLyrics,
      offset: state.lyricsOffset,
    });
  }

  function clearLyricsView(message) {
    state.lyrics = null;
    state.lyricsIndex = -2;
    dom.lyricsMeta.hidden = true;
    dom.lyricsView.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'empty-list-msg';
    empty.textContent = message || '曲を再生して「🔍 歌詞を検索」を押すと、歌詞を表示します';
    dom.lyricsView.appendChild(empty);
    updateLyricsOverlay(null, null);
  }

  function renderLyricsView() {
    const L = state.lyrics;
    if (!L) {
      clearLyricsView();
      return;
    }
    dom.lyricsMeta.hidden = false;
    dom.lyricsSourceInfo.textContent = `${L.trackName} / ${L.artistName}${L.synced ? '（時間同期）' : '（歌詞のみ）'}`;
    dom.lyricsSourceInfo.title = dom.lyricsSourceInfo.textContent;
    dom.lyricsSyncControls.hidden = !L.synced;
    updateLyricsOffsetUI(true);
    updateLyricsDiffButton();
    dom.lyricsOtherBtn.hidden = !(state.lyricsResults && state.lyricsResults.length > 1);
    dom.lyricsView.innerHTML = '';
    if (L.synced) {
      L.synced.forEach((line, i) => {
        const div = document.createElement('div');
        div.className = 'lyrics-line';
        div.dataset.index = String(i);
        div.textContent = line.text || '♪';
        div.title = `${formatMediaTime(line.t)} から再生`;
        div.addEventListener('click', () => seekPlaybackTo(line.t + state.lyricsOffset));
        dom.lyricsView.appendChild(div);
      });
    } else {
      const pre = document.createElement('p');
      pre.className = 'lyrics-plain';
      pre.textContent = L.plain || '（歌詞がありません）';
      dom.lyricsView.appendChild(pre);
    }
    updateLyricsSync(true);
  }

  function updateLyricsOverlay(cur, next) {
    if (state.lyricsStyle === 'karaoke') {
      ensureKaraokeLoop();
      return;
    }
    dom.lyricsOverlay.classList.remove('karaoke');
    const show = Boolean(state.lyricsOverlayEnabled && cur !== null && (cur || next));
    dom.lyricsOverlay.hidden = !show;
    if (!show) return;
    if (dom.lyricsOverlayCurrent.textContent !== (cur || '')) dom.lyricsOverlayCurrent.textContent = cur || '';
    if (dom.lyricsOverlayNext.textContent !== (next || '')) dom.lyricsOverlayNext.textContent = next || '';
  }

  /* -------------------------------------------------------------------------
   * カラオケ風字幕: 2段交互（上=左寄せ / 下=右寄せ）＋歌った部分を左から塗り替え
   * ----------------------------------------------------------------------- */
  const KARA = { LEAD_IN: 3.5, HOLD_AFTER: 1.2, MIN_DUR: 1.2, SEC_PER_CHAR: 0.42 };
  const kara = { raf: 0, slots: null, built: null, rawT: null, baseT: 0, baseAt: 0, lastChangeAt: 0 };

  function buildKaraokeTimeline(synced) {
    const out = [];
    for (let i = 0; i < synced.length; i++) {
      const line = synced[i];
      if (!line.text) continue;
      const nextT = i + 1 < synced.length ? synced[i + 1].t : line.t + 8;
      const chars = Array.from(line.text.replace(/\s+/g, '')).length || 1;
      let end;
      if (line.words && line.words.length) {
        const last = line.words[line.words.length - 1];
        const lastLen = Array.from(last.text.trim()).length || 1;
        end = Math.min(nextT, last.t + Math.max(0.3, lastLen * 0.25));
      } else {
        end = line.t + Math.max(KARA.MIN_DUR, Math.min(nextT - line.t - 0.15, chars * KARA.SEC_PER_CHAR + 0.6));
      }
      end = Math.max(line.t + 0.3, end);
      const parts = line.words ? [line.text] : splitLongLyricLine(line.text);
      if (parts.length === 1) {
        out.push({ t: line.t, end, text: line.text, words: line.words || null });
        continue;
      }
      // 長い行は分割し、文字数に比例して時間を配分（上下の段に交互に表示）
      const total = parts.reduce((n, x) => n + Array.from(x).length, 0);
      let t0 = line.t;
      parts.forEach((part) => {
        const t1 = t0 + ((end - line.t) * Array.from(part).length) / total;
        out.push({ t: t0, end: t1, text: part, words: null });
        t0 = t1;
      });
    }
    return out;
  }

  /** 表示幅の目安（全角=1、半角=0.55）が上限を超える行を、空白・句読点を優先して均等に分割 */
  function splitLongLyricLine(text, maxUnits = 20) {
    const chars = Array.from(text);
    const unit = (c) => (/[\u0000-\u00ff\uff61-\uff9f]/.test(c) ? 0.55 : 1);
    const cum = [];
    let w = 0;
    chars.forEach((c) => {
      w += unit(c);
      cum.push(w);
    });
    if (w <= maxUnits) return [text];
    const pieces = Math.ceil(w / maxUnits);
    const isBreak = (i) => i >= 0 && i < chars.length - 1 && /[\s、。,.!?！？・」』）)]/.test(chars[i]);
    const cuts = [];
    for (let k = 1; k < pieces; k++) {
      const goal = (w * k) / pieces;
      let ideal = cum.findIndex((x) => x >= goal);
      let best = ideal;
      for (let d = 0; d <= 5; d++) {
        if (isBreak(ideal + d)) { best = ideal + d; break; }
        if (isBreak(ideal - d)) { best = ideal - d; break; }
      }
      if (best > (cuts[cuts.length - 1] ?? -1)) cuts.push(best);
    }
    const out = [];
    let start = 0;
    cuts.forEach((c) => {
      out.push(chars.slice(start, c + 1).join('').trim());
      start = c + 1;
    });
    out.push(chars.slice(start).join('').trim());
    return out.filter(Boolean);
  }


  /** 行内の進み具合（0〜1、文字数ベース） */
  function karaokeProgress(line, lt) {
    if (lt <= line.t) return 0;
    if (lt >= line.end) return 1;
    if (line.words) {
      const total = line.words.reduce((n, w) => n + Array.from(w.text).length, 0) || 1;
      let before = 0;
      for (let i = 0; i < line.words.length; i++) {
        const w = line.words[i];
        const len = Array.from(w.text).length;
        const wEnd = i + 1 < line.words.length ? line.words[i + 1].t : line.end;
        if (lt < w.t) return before / total;
        if (lt < wEnd) return (before + len * Math.min(1, (lt - w.t) / Math.max(0.05, wEnd - w.t))) / total;
        before += len;
      }
      return 1;
    }
    return (lt - line.t) / (line.end - line.t);
  }

  /** YouTube の getCurrentTime は更新が粗いので、再生中は経過時間で補間して塗りを滑らかにする */
  function getSmoothPlaybackTime() {
    const raw = getPlaybackTimeSec();
    if (raw === null) return null;
    const now = performance.now();
    if (state.playerMode === 'local') return raw;
    if (raw !== kara.rawT) {
      const wasPlaying = kara.rawT !== null && raw > kara.rawT && raw - kara.rawT < 1.5;
      kara.rawT = raw;
      // 補間値が少し先行していた場合は巻き戻さない（ちらつき防止）
      const predicted = kara.baseT + (now - kara.baseAt) / 1000;
      kara.baseT = wasPlaying && predicted > raw && predicted - raw < 0.35 ? predicted : raw;
      kara.baseAt = now;
      kara.lastChangeAt = now;
      return kara.baseT;
    }
    if (now - kara.lastChangeAt < 1200) {
      return kara.baseT + Math.min(0.6, (now - kara.baseAt) / 1000);
    }
    return raw;
  }

  function ensureKaraokeSlots() {
    if (kara.slots) return kara.slots;
    const mk = (cls) => {
      const line = document.createElement('div');
      line.className = `kara-line ${cls}`;
      const base = document.createElement('span');
      base.className = 'kara-base';
      const fill = document.createElement('span');
      fill.className = 'kara-fill';
      fill.setAttribute('aria-hidden', 'true');
      line.append(base, fill);
      dom.lyricsOverlay.appendChild(line);
      return { line, base, fill, idx: -1, p: -1 };
    };
    kara.slots = [mk('kara-top'), mk('kara-bottom')];
    const refit = () => kara.slots.forEach((sl) => (sl.idx = -2));
    window.addEventListener('resize', refit);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(refit).catch(() => {});
    return kara.slots;
  }

  function setKaraokeSlot(slot, line, idx, p) {
    if (slot.idx !== idx) {
      slot.idx = idx;
      const text = line ? line.text : '';
      slot.base.textContent = text;
      slot.fill.textContent = text;
      slot.line.hidden = !line;
      slot.p = -1;
      // 長い行は動画の幅に収まるよう文字を縮める
      slot.line.style.fontSize = '';
      if (line && slot.base.clientWidth > 0 && slot.base.scrollWidth > slot.base.clientWidth + 1) {
        slot.line.style.fontSize = `${Math.max(0.5, (slot.base.clientWidth / slot.base.scrollWidth) * 0.96).toFixed(3)}em`;
      }
    }
    const q = Math.round(Math.max(0, Math.min(1, p)) * 1000) / 10;
    if (q !== slot.p) {
      slot.p = q;
      slot.fill.style.clipPath = `inset(-20% ${100 - q}% -20% -2%)`;
    }
  }

  function renderKaraokeFrame() {
    const L = state.lyrics;
    const enabled = state.lyricsStyle === 'karaoke' && state.lyricsOverlayEnabled && L && L.synced && getCurrentSongKey();
    if (!enabled) {
      if (state.lyricsStyle === 'karaoke') dom.lyricsOverlay.hidden = true;
      return false;
    }
    if (kara.built !== L.synced) {
      kara.timeline = buildKaraokeTimeline(L.synced);
      kara.built = L.synced;
      if (kara.slots) kara.slots.forEach((s) => (s.idx = -2));
    }
    const tl = kara.timeline;
    const t = getSmoothPlaybackTime();
    if (t === null || !tl.length) return true;
    const lt = t - state.lyricsOffset;
    let k = -1;
    let lo = 0;
    let hi = tl.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tl[mid].t <= lt) {
        k = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const slots = ensureKaraokeSlots();
    dom.lyricsOverlay.classList.add('karaoke');
    const shown = [null, null];
    const nextStart = k + 1 < tl.length ? tl[k + 1].t : Infinity;
    if (k >= 0 && (lt <= tl[k].end + KARA.HOLD_AFTER || nextStart - lt <= KARA.LEAD_IN)) {
      // 歌唱中（または次の行が近い）: 今の行と次の行
      shown[k % 2] = { idx: k, p: karaokeProgress(tl[k], lt) };
      if (k + 1 < tl.length) shown[(k + 1) % 2] = { idx: k + 1, p: 0 };
    } else if (nextStart - lt <= KARA.LEAD_IN) {
      // 間奏明け・曲の頭: 次の2行を先に表示
      const a = k + 1;
      shown[a % 2] = { idx: a, p: 0 };
      if (a + 1 < tl.length) shown[(a + 1) % 2] = { idx: a + 1, p: 0 };
    }
    const any = shown[0] || shown[1];
    dom.lyricsOverlay.hidden = !any;
    slots.forEach((slot, i) => {
      const s = shown[i];
      setKaraokeSlot(slot, s ? tl[s.idx] : null, s ? s.idx : -1, s ? s.p : 0);
    });
    return true;
  }

  function ensureKaraokeLoop() {
    if (kara.raf) return;
    const tick = () => {
      kara.raf = 0;
      if (renderKaraokeFrame()) kara.raf = requestAnimationFrame(tick);
    };
    kara.raf = requestAnimationFrame(tick);
  }

  function applyLyricsStyle(style) {
    state.lyricsStyle = style === 'simple' ? 'simple' : 'karaoke';
    try {
      localStorage.setItem(STORAGE_KEYS.LYRICS_STYLE, state.lyricsStyle);
    } catch {
      // ignore
    }
    if (dom.lyricsStyleGroup) {
      dom.lyricsStyleGroup.querySelectorAll('[data-lyrics-style]').forEach((b) => {
        b.classList.toggle('active', b.dataset.lyricsStyle === state.lyricsStyle);
      });
    }
    if (kara.slots) kara.slots.forEach((s) => (s.line.hidden = state.lyricsStyle !== 'karaoke'));
    if (state.lyricsStyle === 'karaoke') {
      if (kara.slots) kara.slots.forEach((s) => (s.idx = -2));
    } else {
      dom.lyricsOverlay.classList.remove('karaoke');
    }
    updateLyricsSync(true);
  }

  /** 再生位置に合わせて今の行を強調・自動スクロール・字幕表示（約8回/秒） */
  function updateLyricsSync(force = false) {
    const L = state.lyrics;
    if (!L || !L.synced) {
      updateLyricsOverlay(null, null);
      return;
    }
    const t = getPlaybackTimeSec();
    if (t === null) return;
    const lt = t - state.lyricsOffset;
    let idx = -1;
    let lo = 0;
    let hi = L.synced.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (L.synced[mid].t <= lt) {
        idx = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (idx !== state.lyricsIndex || force) {
      state.lyricsIndex = idx;
      const nodes = dom.lyricsView.children;
      for (let i = 0; i < nodes.length; i++) {
        nodes[i].classList.toggle('current', i === idx);
        nodes[i].classList.toggle('past', i < idx);
      }
      const el = idx >= 0 ? nodes[idx] : null;
      if (el && Date.now() - state.lyricsUserScrollAt > 4000) {
        const view = dom.lyricsView;
        if (view.clientHeight > 0) {
          const delta = el.getBoundingClientRect().top - view.getBoundingClientRect().top;
          view.scrollTop = Math.max(0, view.scrollTop + delta - view.clientHeight / 2 + el.clientHeight / 2);
        }
      }
    }
    const cur = idx >= 0 ? L.synced[idx].text : '';
    const nextLine = L.synced.slice(idx + 1).find((x) => x.text);
    updateLyricsOverlay(getCurrentSongKey() ? cur : null, nextLine ? nextLine.text : '');
  }

  async function handleLyricsSearch(event) {
    if (event) event.preventDefault();
    const title = dom.lyricsQueryTitle.value.trim();
    const artist = dom.lyricsQueryArtist.value.trim();
    if (!title) {
      showToast('曲名を入力してください。', 'error');
      dom.lyricsQueryTitle.focus();
      return;
    }
    dom.lyricsSearchBtn.disabled = true;
    dom.lyricsSearchBtn.textContent = '検索中…';
    try {
      state.lyricsResults = await searchLyrics(title, artist);
      if (!state.lyricsResults.length) {
        dom.lyricsResults.hidden = true;
        if (!state.lyrics) clearLyricsView(`「${title}」の歌詞が見つかりませんでした。曲名・アーティスト名を変えて検索してください。`);
        showToast('歌詞が見つかりませんでした。曲名やアーティスト名を変えてお試しください。', 'info');
        return;
      }
      selectLyricsWithDefaultOffset(state.lyricsResults[0]);
      renderLyricsResults();
      dom.lyricsResults.hidden = state.lyricsResults.length <= 1;
      showToast(`歌詞を表示しました（候補 ${state.lyricsResults.length} 件）。違う場合は候補から選んでください。`, 'success');
    } catch (err) {
      showToast(`歌詞の検索に失敗しました: ${err.message}`, 'error');
    } finally {
      dom.lyricsSearchBtn.disabled = false;
      dom.lyricsSearchBtn.textContent = '🔍 歌詞を検索';
    }
  }

  function openLyricsSearch() {
    const formWasHidden = dom.lyricsSearchForm.hidden;
    dom.lyricsSearchForm.hidden = false;
    if (formWasHidden || !dom.lyricsQueryTitle.value) {
      const q = guessLyricsQuery();
      dom.lyricsQueryTitle.value = q.title;
      dom.lyricsQueryArtist.value = q.artist;
    }
    if (dom.lyricsQueryTitle.value.trim()) handleLyricsSearch();
    else dom.lyricsQueryTitle.focus();
  }

  /** 曲が切り替わったら、その曲に紐付けた歌詞を（通信なしで）復元 */
  function restoreLyricsForCurrentSong() {
    state.lyricsResults = [];
    dom.lyricsResults.hidden = true;
    dom.lyricsSearchForm.hidden = true;
    dom.lyricsQueryTitle.value = '';
    dom.lyricsQueryArtist.value = '';
    const key = getCurrentSongKey();
    const saved = loadLyricsStore()[key];
    const pref = getLyricsPref(key);
    const announce = (off) =>
      showToast(`保存済みの歌詞を適用しました（ずれ ${formatLyricsOffset(Number(off) || 0)}）`, 'info');
    if (saved && (!pref || pref.id === saved.id)) {
      const off = pref ? pref.offset : saved.offset || 0;
      selectLyrics(saved, off, false);
      state.lyricsOffset = Number(off) || 0;
      updateLyricsOffsetUI(true);
      announce(off);
      return;
    }
    if (pref) {
      // 本文キャッシュが無い（別端末から同期・キャッシュ溢れ）→ LRCLIB から id で再取得
      clearLyricsView('保存済みの歌詞を読み込んでいます…');
      fetchLyricsById(pref.id)
        .then((r) => {
          if (getCurrentSongKey() !== key) return; // 途中で曲が変わった
          selectLyrics(r, pref.offset, 'cacheOnly');
          announce(pref.offset);
        })
        .catch((err) => {
          if (getCurrentSongKey() !== key) return;
          clearLyricsView(`保存済みの歌詞を取得できませんでした（${err.message}）。「🔍 歌詞を検索」から選び直してください。`);
        });
      return;
    }
    clearLyricsView();
  }

  async function fetchLyricsById(id) {
    const res = await fetch(`${LRCLIB_API}/get/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`LRCLIB ${res.status}`);
    const r = await res.json();
    if (!r || !r.id) throw new Error('歌詞データが不正です');
    return r;
  }

  function bindLyricsEvents() {
    dom.lyricsSearchBtn.addEventListener('click', openLyricsSearch);
    dom.lyricsSearchForm.addEventListener('submit', handleLyricsSearch);
    dom.lyricsOtherBtn.addEventListener('click', () => {
      if (state.lyricsResults && state.lyricsResults.length) {
        renderLyricsResults();
        dom.lyricsResults.hidden = !dom.lyricsResults.hidden;
      } else {
        openLyricsSearch();
      }
    });
    dom.lyricsClearBtn.addEventListener('click', () => {
      const key = getCurrentSongKey();
      const store = loadLyricsStore();
      delete store[key];
      saveJson(STORAGE_KEYS.LYRICS, store);
      setLyricsPref(key, null);
      clearLyricsView();
    });
    dom.lyricsMeta.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lyrics-offset]');
      if (!b || !state.lyrics) return;
      setLyricsOffset(state.lyricsOffset + Number(b.dataset.lyricsOffset));
    });
    // 直接入力（確定時）とスライダー（±10秒の微調整）
    dom.lyricsOffsetInput.addEventListener('change', () => {
      const v = Number(String(dom.lyricsOffsetInput.value).replace('＋', '+').replace(/[−ー－]/g, '-'));
      if (Number.isFinite(v)) setLyricsOffset(v);
      else updateLyricsOffsetUI(false);
    });
    dom.lyricsOffsetInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') dom.lyricsOffsetInput.blur();
    });
    dom.lyricsOffsetSlider.addEventListener('input', () => {
      setLyricsOffset(Number(dom.lyricsOffsetSlider.value), { recenter: false });
    });
    dom.lyricsOffsetSlider.addEventListener('change', () => updateLyricsOffsetUI(true));
    dom.lyricsApplyDiffBtn.addEventListener('click', () => setLyricsOffset(Number(dom.lyricsApplyDiffBtn.dataset.diff) || 0));
    dom.lyricsResetOffsetBtn.addEventListener('click', () => setLyricsOffset(0));
    dom.lyricsOverlayToggle.checked = state.lyricsOverlayEnabled;
    dom.lyricsOverlayToggle.addEventListener('change', (e) => {
      state.lyricsOverlayEnabled = e.target.checked;
      try {
        localStorage.setItem(STORAGE_KEYS.LYRICS_OVERLAY, e.target.checked ? '1' : '0');
      } catch {
        // ignore
      }
      updateLyricsSync(true);
    });
    if (dom.lyricsStyleGroup) {
      dom.lyricsStyleGroup.addEventListener('click', (e) => {
        const b = e.target.closest('[data-lyrics-style]');
        if (b) applyLyricsStyle(b.dataset.lyricsStyle);
      });
    }
    applyLyricsStyle(state.lyricsStyle);
    ['wheel', 'touchmove'].forEach((ev) =>
      dom.lyricsView.addEventListener(ev, () => {
        state.lyricsUserScrollAt = Date.now();
      }, { passive: true })
    );
    setInterval(() => updateLyricsSync(false), 120);
    setInterval(updateLyricsDiffButton, 1000); // 曲の長さが後から分かった場合に反映
  }

  /* =========================================================================
   * YouTube Data API v3 Search (Triggered ONLY on Search Button Submit)
   * ========================================================================= */
  async function handleSearchSubmit(event) {
    event.preventDefault();
    const query = dom.searchInput.value.trim();
    if (!query) {
      showToast('検索キーワードを入力してください。', 'error');
      return;
    }

    // 認証方式: OAuth クライアントID（Googleログイン）を優先。未設定のときだけ旧方式の APIキーを使う
    const useOAuth = Boolean(state.googleClientId);
    if (!useOAuth && !state.ytApiKey) {
      showToast('YouTube検索には「Google OAuth クライアントID」の設定が必要です。設定画面から登録してください。', 'error');
      openSettingsModal();
      return;
    }

    dom.searchSubmitBtn.disabled = true;
    dom.searchSubmitBtn.textContent = '検索中...';

    try {
      const params = new URLSearchParams({
        part: 'snippet',
        type: 'video',
        videoEmbeddable: 'true',
        maxResults: '10',
        q: query,
      });
      const url = `https://www.googleapis.com/youtube/v3/search?${params.toString()}`;

      let res;
      if (useOAuth) {
        const token = await ensureGoogleToken('youtube');
        res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        if (res.status === 401) {
          state.driveToken = null;
          state.driveTokenExpiresAt = 0;
          updateCloudStatusUI();
          throw new Error('Googleログインの有効期限が切れました。もう一度検索してください');
        }
      } else {
        params.set('key', state.ytApiKey);
        res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params.toString()}`);
      }
      const json = await res.json().catch(() => ({}));

      if (!res.ok) {
        let apiMessage = json?.error?.message || `HTTP ${res.status}`;
        const reason = json?.error?.errors?.[0]?.reason || '';
        if (reason === 'quotaExceeded') {
          apiMessage = '本日の検索回数の上限に達しました（太平洋時間の0時＝日本時間16〜17時頃にリセット）';
        } else if (res.status === 403 && /not been used|disabled/i.test(apiMessage)) {
          apiMessage = 'Google Cloud で「YouTube Data API v3」を有効にしてください（README「2.」参照）';
        }
        throw new Error(apiMessage);
      }

      incrementQuotaCount();

      const items = Array.isArray(json.items) ? json.items : [];
      state.searchResults = items
        .filter((item) => item?.id?.videoId)
        .map((item) => ({
          videoId: item.id.videoId,
          title: decodeHtmlEntities(item.snippet?.title || '無題'),
          channelTitle: decodeHtmlEntities(item.snippet?.channelTitle || ''),
          thumbnail:
            item.snippet?.thumbnails?.medium?.url ||
            getThumbnailUrl(item.id.videoId),
        }));

      renderSearchResults();
      if (state.searchResults.length === 0) {
        showToast('埋め込み再生可能な動画が見つかりませんでした。', 'info');
      }
    } catch (err) {
      console.error('YouTube search error:', err);
      showToast(`検索エラー: ${err.message}`, 'error');
    } finally {
      dom.searchSubmitBtn.disabled = false;
      dom.searchSubmitBtn.textContent = '検索';
    }
  }

  function handleDirectUrlSubmit(event) {
    event.preventDefault();
    const raw = dom.directUrlInput.value.trim();
    const videoId = extractVideoId(raw);
    if (!videoId) {
      showToast('有効なYouTube URLまたは11桁の動画IDを入力してください。', 'error');
      return;
    }

    loadSong({
      videoId,
      title: `YouTube動画 (${videoId})`,
      channelTitle: '直接読込',
      thumbnail: getThumbnailUrl(videoId),
    });
    showToast('動画を読み込みました。', 'success');
  }

  /* =========================================================================
   * Web Audio API: Microphone, Voice Changer, Echo, Volume, Pitch Analyser
   * ========================================================================= */
  function createSoftClipCurve(amount = 30) {
    const nSamples = 44100;
    const curve = new Float32Array(nSamples);
    const deg = Math.PI / 180;
    for (let i = 0; i < nSamples; i++) {
      const x = (i * 2) / nSamples - 1;
      curve[i] = ((3 + amount) * x * 20 * deg) / (Math.PI + amount * Math.abs(x));
    }
    return curve;
  }

  function createZeroLatencyLimiterCurve() {
    const nSamples = 8193;
    const curve = new Float32Array(nSamples);
    const threshold = 0.85;
    for (let i = 0; i < nSamples; i++) {
      const x = (i * 2) / (nSamples - 1) - 1;
      const absX = Math.abs(x);
      if (absX <= threshold) {
        curve[i] = x;
      } else {
        const excess = (absX - threshold) / (1 - threshold);
        const compressed = threshold + (1 - threshold) * Math.tanh(excess);
        curve[i] = Math.sign(x) * compressed;
      }
    }
    return curve;
  }

  function updateLatencyRecommendNote(totalMs = 0) {
    if (!dom.latencyRecommendNote) return;
    const shouldRecommend =
      state.micActive &&
      state.monitorMode === 'full' &&
      (totalMs > 25 || !state.isMobile);
    if (shouldRecommend) {
      dom.latencyRecommendNote.hidden = false;
      dom.latencyRecommendNote.textContent =
        totalMs > 25
          ? `💡 出力遅延が約${totalMs}msのため「残響のみ」モニターにすると歌いやすくなります`
          : '💡 PC環境では「残響のみ」モニターにすると自分の生声と遅延がぶつかりません';
    } else {
      dom.latencyRecommendNote.hidden = true;
      dom.latencyRecommendNote.textContent = '';
    }
  }

  function updateLatencyBadge() {
    if (!state.micActive || !state.audioCtx) {
      dom.audioLatencyBadge.className = 'latency-badge';
      dom.audioLatencyBadge.textContent = '遅延: 待機中';
      updateLatencyRecommendNote(0);
      return;
    }

    const baseMs  = Math.round((state.audioCtx.baseLatency  || 0) * 1000);
    const outMs   = Math.round((state.audioCtx.outputLatency || 0) * 1000);
    const totalMs = baseMs + outMs;

    if (totalMs <= 0) {
      dom.audioLatencyBadge.className = 'latency-badge good';
      dom.audioLatencyBadge.textContent = state.lowLatencyMode ? '超低遅延モード' : '標準モード';
      updateLatencyRecommendNote(0);
      return;
    }

    let levelClass = 'good';
    if (totalMs > 50) levelClass = 'high';
    else if (totalMs > 25) levelClass = 'warn';

    dom.audioLatencyBadge.className = `latency-badge ${levelClass}`;
    // baseLatency(=入力バッファ) と outputLatency を両方表示
    if (outMs > 0) {
      dom.audioLatencyBadge.textContent = `出力遅延: 約${totalMs}ms (buf:${baseMs}+out:${outMs})`;
    } else {
      dom.audioLatencyBadge.textContent = `出力遅延: 約${totalMs}ms`;
    }
    updateLatencyRecommendNote(totalMs);
  }

  async function startMicrophone() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('このブラウザまたは環境(HTTPS必須)ではマイク入力を利用できません。', 'error');
      return;
    }

    try {
      const standardConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      };
      const lowLatencyConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      };

      // iOS: エコーキャンセル(音声処理)を有効にすると OS が「通話モード」になり、
      // YouTube/BGM を含む再生音全体の音量が大きく下げられるため、常に OFF で取得する。
      if (state.isIOS) {
        setIosAudioSessionType('play-and-record');
      }

      let stream;
      if (state.isIOS) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: lowLatencyConstraints });
      } else if (state.lowLatencyMode) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: lowLatencyConstraints });
        } catch (constraintErr) {
          console.warn('Low-latency constraints failed, falling back to standard:', constraintErr);
          state.lowLatencyMode = false;
          dom.lowLatencyToggle.checked = false;
          saveMixerPrefs();
          stream = await navigator.mediaDevices.getUserMedia({ audio: standardConstraints });
          showToast('お使いのマイクは超低遅延設定に非対応のため、標準設定で起動しました。', 'info');
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({ audio: standardConstraints });
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      // 超低遅延モード: latencyHint=0 でブラウザに最小バッファを要求（Chrome有効、他は無視）
      // 標準モード: 0.02秒ヒントで中間的な低遅延を狙う
      // sampleRate は指定しない（YouTube IFrame と競合する可能性があるため）
      const latencyHint = state.lowLatencyMode ? 0 : 0.02;
      const ctx = new AudioCtx({ latencyHint });
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      console.info(
        `AudioContext: sampleRate=${ctx.sampleRate}Hz` +
        ` baseLatency=${ctx.baseLatency != null ? Math.round(ctx.baseLatency * 1000) : '?'}ms` +
        ` outputLatency=${ctx.outputLatency != null ? Math.round(ctx.outputLatency * 1000) : '?'}ms`
      );

      const source = ctx.createMediaStreamSource(stream);

      // Dry analyser for pitch detection (isolated from echo/voice effects)
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.2;
      source.connect(analyser);

      // Voice changer stage input/output anchors
      const voiceIn = ctx.createGain();
      const voiceOut = ctx.createGain();
      source.connect(voiceIn);

      // Noise gate gain (inserted between voiceIn and voice preset chain)
      const noiseGate = ctx.createGain();
      noiseGate.gain.value = 1.0;
      voiceIn.connect(noiseGate);

      // Echo stage (Dry + Feedback Delay with Warm Lowpass)
      const echoDry = ctx.createGain();
      echoDry.gain.value = 1.0;

      const delayNode = ctx.createDelay(1.0);
      delayNode.delayTime.value = state.echoDelay / 1000;

      const echoFilter = ctx.createBiquadFilter();
      echoFilter.type = 'lowpass';
      echoFilter.frequency.value = 3400;

      const echoFeedback = ctx.createGain();
      const echoWet = ctx.createGain();

      // Reverb (ConvolverNode with synthesized impulse response)
      const reverbConv = ctx.createConvolver();
      try {
        reverbConv.buffer = createReverbImpulse(ctx, state.reverbDecay, state.reverbDecay * 0.8);
      } catch (reverbErr) {
        console.warn('Reverb impulse generation failed, reverb disabled:', reverbErr);
      }
      const reverbWet = ctx.createGain();
      reverbWet.gain.value = 0.0;

      // EQ nodes (3-band): placed right after voiceOut so both monitor & recording share the same EQ
      const eqLowNode = ctx.createBiquadFilter();
      eqLowNode.type = 'lowshelf';
      eqLowNode.frequency.value = 150;
      eqLowNode.gain.value = state.eqLow;

      const eqMidNode = ctx.createBiquadFilter();
      eqMidNode.type = 'peaking';
      eqMidNode.frequency.value = 1000;
      eqMidNode.Q.value = 1.2;
      eqMidNode.gain.value = state.eqMid;

      const eqHighNode = ctx.createBiquadFilter();
      eqHighNode.type = 'highshelf';
      eqHighNode.frequency.value = 5000;
      eqHighNode.gain.value = state.eqHigh;

      voiceOut.connect(eqLowNode);
      eqLowNode.connect(eqMidNode);
      eqMidNode.connect(eqHighNode);

      // Dry / Wet buses for Monitor vs Recording separation
      const dryBus = ctx.createGain();
      dryBus.gain.value = 1.0;
      const wetBus = ctx.createGain();
      wetBus.gain.value = 1.0;

      // Monitor gains (Full / Wet-Only / OFF)
      const monitorDryGain = ctx.createGain();
      const monitorWetGain = ctx.createGain();
      const micMaster = ctx.createGain();
      const limiter = ctx.createWaveShaper();
      limiter.curve = createZeroLatencyLimiterCurve();
      limiter.oversample = 'none';

      // Recording bus (always captures Dry + Wet regardless of monitorMode)
      const recMaster = ctx.createGain();
      const recLimiter = ctx.createWaveShaper();
      recLimiter.curve = createZeroLatencyLimiterCurve();
      recLimiter.oversample = 'none';
      const recDest = ctx.createMediaStreamDestination();

      // Wire EQ output into Dry, Echo, and Reverb -> Buses
      eqHighNode.connect(echoDry);
      echoDry.connect(dryBus);

      eqHighNode.connect(delayNode);
      delayNode.connect(echoFilter);
      echoFilter.connect(echoWet);
      echoWet.connect(wetBus);

      echoFilter.connect(echoFeedback);
      echoFeedback.connect(delayNode);

      eqHighNode.connect(reverbConv);
      reverbConv.connect(reverbWet);
      reverbWet.connect(wetBus);

      // Wire Monitor path -> destination
      dryBus.connect(monitorDryGain);
      monitorDryGain.connect(micMaster);
      wetBus.connect(monitorWetGain);
      monitorWetGain.connect(micMaster);
      micMaster.connect(limiter);
      limiter.connect(ctx.destination);

      // Wire Recording path -> recDest
      dryBus.connect(recMaster);
      wetBus.connect(recMaster);
      recMaster.connect(recLimiter);
      recLimiter.connect(recDest);

      // Store audio graph references
      state.mediaStream = stream;
      state.audioCtx = ctx;
      state.micSource = source;
      state.dryAnalyser = analyser;
      state.voiceInputGain = voiceIn;
      state.noiseGateGain = noiseGate;
      state.voiceOutGain = voiceOut;
      state.echoDryGain = echoDry;
      state.delayNode = delayNode;
      state.echoFilter = echoFilter;
      state.echoFeedbackGain = echoFeedback;
      state.echoWetGain = echoWet;
      state.reverbNode = reverbConv;
      state.reverbWetGain = reverbWet;
      state.monitorDryGain = monitorDryGain;
      state.monitorWetGain = monitorWetGain;
      state.micMasterGain = micMaster;
      state.recMasterGain = recMaster;
      state.eqLowNode = eqLowNode;
      state.eqMidNode = eqMidNode;
      state.eqHighNode = eqHighNode;
      state.safetyLimiter = limiter;
      state.recSafetyLimiter = recLimiter;
      state.recorderDest = recDest;
      state.pitchBuffer = new Float32Array(analyser.fftSize);
      state.corrBuffer = new Float32Array(analyser.fftSize);
      state.micActive = true;

      // Apply current mixer parameters
      applyVoicePreset(state.voicePreset);
      applyEchoLevel(state.echoLevel);
      applyEchoFeedback(state.echoFeedback);
      applyEchoDelay(state.echoDelay);
      applyReverbLevel(state.reverbLevel);
      applyReverbDecay(state.reverbDecay);
      applyMonitorMode(state.monitorMode);
      applyMicVolume(state.micVolume);

      updateMicUI(true);
      updateLatencyBadge();
      startPitchLoop();
      showToast(
        state.isIOS
          ? 'マイクをONにしました（iPhoneでは音量低下を防ぐためエコーキャンセルOFF・イヤホン必須）。'
          : 'マイクをONにしました。ハウリング防止のためイヤホンをご使用ください。',
        'success'
      );
    } catch (err) {
      console.error('Microphone error:', err);
      let msg = `マイクの起動に失敗しました。(${err.name})`;
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        msg = 'マイクの使用許可が拒否されました。ブラウザの設定からマイクを許可してください。';
      } else if (err.name === 'NotFoundError') {
        msg = 'マイクデバイスが見つかりませんでした。';
      }
      showToast(msg, 'error');
      console.error('Microphone startup error name:', err.name, 'message:', err.message, err);
      stopMicrophone();
    }
  }

  function stopMicrophone() {
    if (state.pitchRafId) {
      cancelAnimationFrame(state.pitchRafId);
      state.pitchRafId = null;
    }

    clearActiveVoiceNodes();

    if (state.mediaStream) {
      state.mediaStream.getTracks().forEach((track) => track.stop());
      state.mediaStream = null;
    }

    if (state.audioCtx) {
      state.audioCtx.close().catch(() => {});
      state.audioCtx = null;
    }

    state.micSource = null;
    state.dryAnalyser = null;
    state.voiceInputGain = null;
    state.noiseGateGain = null;
    state.voiceOutGain = null;
    state.echoDryGain = null;
    state.echoWetGain = null;
    state.delayNode = null;
    state.echoFilter = null;
    state.echoFeedbackGain = null;
    state.reverbNode = null;
    state.reverbWetGain = null;
    state.monitorDryGain = null;
    state.monitorWetGain = null;
    state.micMasterGain = null;
    state.recMasterGain = null;
    state.eqLowNode = null;
    state.eqMidNode = null;
    state.eqHighNode = null;
    state.safetyLimiter = null;
    state.recSafetyLimiter = null;
    state.recorderDest = null;
    state.noiseGateOpen = false;

    // Stop recording if active
    if (state.recorder && state.recorder.state !== 'inactive') {
      state.recorder.stop();
    }
    state.recorder = null;
    state.recorderChunks = [];

    state.pitchBuffer = null;
    state.corrBuffer = null;
    state.micActive = false;
    state.smoothedMidi = null;
    state.pitchHistory.fill(null);
    state.guideLiveMidi = null;
    state.guideCurrentHit = false;

    if (state.isIOS) {
      // マイク解放後に再生用セッションへ戻し、下がった再生音量を元に戻す
      setIosAudioSessionType('playback');
    }

    updateMicUI(false);
    updateLatencyBadge();
    resetPitchDisplay();
    updateGuideScoreUI();
    drawPitchCanvas();
    ensureGuideRenderLoop();
  }

  /** Safari 16.4+ の Audio Session API（未対応ブラウザでは何もしない） */
  function setIosAudioSessionType(type) {
    try {
      if (navigator.audioSession && 'type' in navigator.audioSession) {
        navigator.audioSession.type = type;
      }
    } catch (err) {
      console.warn('audioSession.type set failed:', err);
    }
  }

  function clearActiveVoiceNodes() {
    state.activeOscillators.forEach((osc) => {
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        // Ignore already stopped oscillators
      }
    });
    state.activeOscillators = [];

    // noiseGateGain の下流プリセットノードのみ切断する
    // voiceInputGain は source → voiceIn の接続を維持するため触らない
    if (state.noiseGateGain) {
      try {
        state.noiseGateGain.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }

    state.activeVoiceNodes.forEach((node) => {
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect error
      }
    });
    state.activeVoiceNodes = [];
  }

  function applyVoicePreset(preset) {
    state.voicePreset = preset;
    saveMixerPrefs();

    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.preset === preset);
    });

    if (!state.micActive || !state.audioCtx || !state.voiceInputGain || !state.voiceOutGain) {
      return;
    }

    const ctx = state.audioCtx;
    const input = state.noiseGateGain;
    const output = state.voiceOutGain;

    clearActiveVoiceNodes();

    // noiseGateGain.disconnect() で下流が全断されたので voiceOut への経路を再配線する
    // source → voiceIn → noiseGate の上流は切っていないのでそのまま

    if (preset === 'radio') {
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 320;

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1450;
      bp.Q.value = 1.9;

      const shaper = ctx.createWaveShaper();
      shaper.curve = createSoftClipCurve(24);
      shaper.oversample = '2x';

      const makeup = ctx.createGain();
      makeup.gain.value = 1.7;

      input.connect(hp);
      hp.connect(bp);
      bp.connect(shaper);
      shaper.connect(makeup);
      makeup.connect(output);

      state.activeVoiceNodes.push(hp, bp, shaper, makeup);
    } else if (preset === 'robot') {
      // Ring modulation + resonant bandpass for robotic / kerokero vocal character
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1200;
      bp.Q.value = 0.85;

      const ringGain = ctx.createGain();
      ringGain.gain.value = 0.5;

      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 58;

      const oscDepth = ctx.createGain();
      oscDepth.gain.value = 0.5;

      const makeup = ctx.createGain();
      makeup.gain.value = 1.65;

      osc.connect(oscDepth);
      oscDepth.connect(ringGain.gain);
      osc.start();

      input.connect(bp);
      bp.connect(ringGain);
      ringGain.connect(makeup);
      makeup.connect(output);

      state.activeOscillators.push(osc);
      state.activeVoiceNodes.push(bp, ringGain, oscDepth, makeup);
    } else if (preset === 'bass') {
      const lowShelf = ctx.createBiquadFilter();
      lowShelf.type = 'lowshelf';
      lowShelf.frequency.value = 190;
      lowShelf.gain.value = 12;

      const lowPass = ctx.createBiquadFilter();
      lowPass.type = 'lowpass';
      lowPass.frequency.value = 1850;
      lowPass.Q.value = 0.7;

      const makeup = ctx.createGain();
      makeup.gain.value = 1.25;

      input.connect(lowShelf);
      lowShelf.connect(lowPass);
      lowPass.connect(makeup);
      makeup.connect(output);

      state.activeVoiceNodes.push(lowShelf, lowPass, makeup);
    } else if (preset === 'high') {
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 320;

      const peak = ctx.createBiquadFilter();
      peak.type = 'peaking';
      peak.frequency.value = 2800;
      peak.Q.value = 1.2;
      peak.gain.value = 10;

      const highShelf = ctx.createBiquadFilter();
      highShelf.type = 'highshelf';
      highShelf.frequency.value = 4400;
      highShelf.gain.value = 7;

      const makeup = ctx.createGain();
      makeup.gain.value = 1.2;

      input.connect(hp);
      hp.connect(peak);
      peak.connect(highShelf);
      highShelf.connect(makeup);
      makeup.connect(output);

      state.activeVoiceNodes.push(hp, peak, highShelf, makeup);
    } else {
      // Normal: clean direct path
      input.connect(output);
    }
  }

  function applyEchoLevel(percent) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    state.echoLevel = p;
    dom.echoSlider.value = String(p);
    dom.echoValue.textContent = `${p}%`;
    saveMixerPrefs();

    if (state.audioCtx && state.echoWetGain) {
      const now = state.audioCtx.currentTime;
      state.echoWetGain.gain.setTargetAtTime(p / 100 * 0.85, now, 0.02);
    }
  }

  function applyEchoDelay(ms) {
    const v = Math.max(50, Math.min(500, Number(ms) || 240));
    state.echoDelay = v;
    dom.echoDelaySlider.value = String(v);
    dom.echoDelayValue.textContent = `${v}ms`;
    saveMixerPrefs();
    if (state.audioCtx && state.delayNode) {
      state.delayNode.delayTime.setTargetAtTime(v / 1000, state.audioCtx.currentTime, 0.02);
    }
  }

  function applyEchoFeedback(percent) {
    const p = Math.max(0, Math.min(80, Number(percent) || 0));
    state.echoFeedback = p;
    dom.echoFeedbackSlider.value = String(p);
    dom.echoFeedbackValue.textContent = `${p}%`;
    saveMixerPrefs();
    if (state.audioCtx && state.echoFeedbackGain) {
      state.echoFeedbackGain.gain.setTargetAtTime(p / 100, state.audioCtx.currentTime, 0.02);
    }
  }

  function applyMicVolume(percent) {
    const p = Math.max(0, Math.min(300, Number(percent) || 0));
    state.micVolume = p;
    dom.micVolumeSlider.value = String(p);
    dom.micVolumeValue.textContent = state.monitorMode === 'off' ? `${p}% (モニターOFF)` : `${p}%`;
    saveMixerPrefs();

    if (state.audioCtx) {
      const now = state.audioCtx.currentTime;
      const gainVal = p / 100;
      if (state.micMasterGain) {
        const monitorTarget = state.monitorMode === 'off' ? 0 : gainVal;
        state.micMasterGain.gain.setTargetAtTime(monitorTarget, now, 0.015);
      }
      if (state.recMasterGain) {
        state.recMasterGain.gain.setTargetAtTime(gainVal, now, 0.015);
      }
    }
  }

  function applyMonitorMode(mode) {
    const valid = ['full', 'wetOnly', 'off'].includes(mode) ? mode : 'full';
    state.monitorMode = valid;

    if (dom.monitorModeGroup) {
      dom.monitorModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.monitorMode === valid);
      });
    }

    if (state.audioCtx && state.monitorDryGain && state.monitorWetGain) {
      const now = state.audioCtx.currentTime;
      state.monitorDryGain.gain.setTargetAtTime(valid === 'full' ? 1.0 : 0.0, now, 0.015);
      state.monitorWetGain.gain.setTargetAtTime(valid === 'off' ? 0.0 : 1.0, now, 0.015);
    }

    if (valid === 'wetOnly' && state.echoLevel === 0 && state.reverbLevel === 0) {
      showToast('「残響のみ」モードはエコーまたはリバーブが1%以上のときに残響音が返ります。', 'info');
    }

    applyMicVolume(state.micVolume);
    updateLatencyBadge();
  }

  function updateMobileBgmNotice() {
    if (!dom.mobileBgmNotice) return;
    dom.mobileBgmNotice.hidden = !state.isMobile || state.playerMode === 'local';
  }

  async function applyLowLatencyMode(enabled) {
    state.lowLatencyMode = Boolean(enabled);
    dom.lowLatencyToggle.checked = state.lowLatencyMode;
    saveMixerPrefs();

    if (state.micActive) {
      stopMicrophone();
      await startMicrophone();
    }
  }

  /* =========================================================================
   * New Audio Functions: Reverb Impulse, Reverb Level, EQ, Recording
   * ========================================================================= */
  function createReverbImpulse(ctx, duration, decay) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * duration);
    const impulse = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return impulse;
  }

  function applyReverbLevel(percent) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    state.reverbLevel = p;
    dom.reverbSlider.value = String(p);
    dom.reverbValue.textContent = `${p}%`;
    saveMixerPrefs();
    if (state.audioCtx && state.reverbWetGain) {
      state.reverbWetGain.gain.setTargetAtTime(p / 100 * 0.75, state.audioCtx.currentTime, 0.02);
    }
  }

  function applyReverbDecay(seconds) {
    const v = Math.max(0.5, Math.min(4.0, Number(seconds) || 2.0));
    state.reverbDecay = v;
    dom.reverbDecaySlider.value = String(v);
    dom.reverbDecayValue.textContent = `${v.toFixed(1)}s`;
    saveMixerPrefs();
    if (state.audioCtx && state.reverbNode) {
      try {
        state.reverbNode.buffer = createReverbImpulse(state.audioCtx, v, v * 0.8);
      } catch (e) {
        console.warn('Reverb re-generation failed:', e);
      }
    }
  }

  function applyEQPreset(presetKey) {
    const preset = EQ_PRESETS[presetKey];
    if (!preset) return;
    applyEQ('low', preset.low);
    applyEQ('mid', preset.mid);
    applyEQ('high', preset.high);
    document.querySelectorAll('.eq-preset-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.eqPreset === presetKey);
    });
  }

  function applyEQ(band, db) {
    const val = Math.max(-12, Math.min(12, Number(db) || 0));
    const sign = val >= 0 ? '+' : '';
    if (band === 'low') {
      state.eqLow = val;
      dom.eqLowSlider.value = String(val);
      dom.eqLowValue.textContent = `${sign}${val}dB`;
      if (state.eqLowNode) state.eqLowNode.gain.value = val;
    } else if (band === 'mid') {
      state.eqMid = val;
      dom.eqMidSlider.value = String(val);
      dom.eqMidValue.textContent = `${sign}${val}dB`;
      if (state.eqMidNode) state.eqMidNode.gain.value = val;
    } else if (band === 'high') {
      state.eqHigh = val;
      dom.eqHighSlider.value = String(val);
      dom.eqHighValue.textContent = `${sign}${val}dB`;
      if (state.eqHighNode) state.eqHighNode.gain.value = val;
    }
    saveMixerPrefs();
  }

  function startRecording() {
    if (!state.micActive || !state.recorderDest) {
      showToast('マイクをONにしてから録音してください。', 'error');
      return;
    }
    state.recorderChunks = [];
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    try {
      state.recorder = new MediaRecorder(state.recorderDest.stream, { mimeType });
    } catch {
      state.recorder = new MediaRecorder(state.recorderDest.stream);
    }
    state.recorder.addEventListener('dataavailable', (e) => {
      if (e.data && e.data.size > 0) state.recorderChunks.push(e.data);
    });
    state.recorder.addEventListener('stop', () => {
      const blob = new Blob(state.recorderChunks, { type: 'audio/webm' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      a.href = url;
      a.download = `karaoke_${stamp}.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      state.recorderChunks = [];
      dom.recToggleBtn.className = 'btn btn-rec-idle';
      setBtnLabel(dom.recToggleBtn, '⏺', '録音');
      showToast('録音を保存しました。', 'success');
    });
    state.recorder.start();
    dom.recToggleBtn.className = 'btn btn-rec-active';
    setBtnLabel(dom.recToggleBtn, '⏹', '録音停止');
    showToast('録音を開始しました。', 'info');
  }

  function stopRecording() {
    if (state.recorder && state.recorder.state !== 'inactive') {
      state.recorder.stop();
    }
  }

  function applyBgmVolume(percent) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    state.bgmVolume = p;
    dom.bgmVolumeSlider.value = String(p);
    dom.bgmVolumeValue.textContent = `${p}%`;
    saveMixerPrefs();

    if (state.ytPlayer && typeof state.ytPlayer.setVolume === 'function') {
      state.ytPlayer.setVolume(p);
    }
    if (state.bgmAudioCtx && state.bgmMasterGain) {
      state.bgmMasterGain.gain.setTargetAtTime(p / 100, state.bgmAudioCtx.currentTime, 0.02);
    }
  }

  function updateMicUI(isOn) {
    dom.micToggleBtn.classList.toggle('btn-mic-on', isOn);
    dom.micToggleBtn.classList.toggle('btn-mic-off', !isOn);
    setBtnLabel(dom.micToggleBtn, '🎙️', isOn ? 'マイクをOFF' : 'マイクをON');

    if (dom.fsMicBtn) dom.fsMicBtn.classList.toggle('on', isOn);
    dom.micStatusBadge.classList.toggle('status-on', isOn);
    dom.micStatusBadge.classList.toggle('status-off', !isOn);
    dom.micStatusBadge.textContent = isOn ? 'マイク ON' : 'マイク OFF';

    updatePitchOverlay();

    dom.recToggleBtn.disabled = !isOn;
    if (!isOn) {
      dom.recToggleBtn.className = 'btn btn-rec-idle';
      setBtnLabel(dom.recToggleBtn, '⏺', '録音');
    }
  }

  /* =========================================================================
   * Autocorrelation Pitch Detection & Real-time Pitch Bar Canvas
   * ========================================================================= */
  function autoCorrelate(buf, sampleRate) {
    const len = buf.length;
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const val = buf[i];
      sumSq += val * val;
    }
    const rms = Math.sqrt(sumSq / len);

    // Silence gate
    if (rms < 0.015) {
      return { freq: -1, rms };
    }

    // Trim edges below 20% threshold without allocating a sliced array
    let r1 = 0;
    let r2 = len - 1;
    const threshold = 0.2;
    for (let i = 0; i < len / 2; i++) {
      if (Math.abs(buf[i]) < threshold) {
        r1 = i;
        break;
      }
    }
    for (let i = 1; i < len / 2; i++) {
      if (Math.abs(buf[len - i]) < threshold) {
        r2 = len - i;
        break;
      }
    }

    const size = r2 - r1;
    if (size < 64) {
      return { freq: -1, rms };
    }

    // Limit lag search to 75 Hz..1200 Hz to cut CPU work ~6x per frame
    const maxLag = Math.min(size - 1, Math.ceil(sampleRate / 75));
    const c = state.corrBuffer && state.corrBuffer.length >= maxLag + 1
      ? state.corrBuffer
      : new Float32Array(maxLag + 1);

    for (let lag = 0; lag <= maxLag; lag++) {
      let sum = 0;
      const limit = size - lag;
      for (let i = 0; i < limit; i++) {
        sum += buf[r1 + i] * buf[r1 + i + lag];
      }
      c[lag] = sum;
    }

    if (c[0] <= 0) {
      return { freq: -1, rms };
    }

    // Skip initial downward slope from lag 0
    let d = 0;
    while (d < maxLag && c[d] > c[d + 1]) {
      d++;
    }

    // Find strongest autocorrelation peak after first dip
    let maxVal = -1;
    let maxPos = -1;
    for (let i = d; i <= maxLag; i++) {
      if (c[i] > maxVal) {
        maxVal = c[i];
        maxPos = i;
      }
    }

    // Periodicity confidence check to ignore breath/noise consonants
    if (maxPos <= 0 || maxVal / c[0] < 0.55) {
      return { freq: -1, rms };
    }

    // Parabolic interpolation for sub-sample accuracy
    let t0 = maxPos;
    if (maxPos > 0 && maxPos < maxLag) {
      const x1 = c[maxPos - 1];
      const x2 = c[maxPos];
      const x3 = c[maxPos + 1];
      const a = (x1 + x3 - 2 * x2) / 2;
      const b = (x3 - x1) / 2;
      if (a !== 0) {
        t0 = maxPos - b / (2 * a);
      }
    }

    const freq = sampleRate / t0;
    if (freq < 75 || freq > 1200) {
      return { freq: -1, rms };
    }

    return { freq, rms };
  }

  function freqToNoteInfo(freq) {
    const midiFloat = 69 + 12 * Math.log2(freq / 440);
    const midiRounded = Math.round(midiFloat);
    const cents = Math.round((midiFloat - midiRounded) * 100);
    const noteName = NOTE_NAMES[((midiRounded % 12) + 12) % 12];
    const octave = Math.floor(midiRounded / 12) - 1;
    return {
      midiFloat,
      midiRounded,
      cents,
      label: `${noteName}${octave}`,
    };
  }

  function resetPitchDisplay() {
    dom.currentNoteDisplay.textContent = '--';
    dom.currentFreqDisplay.textContent = '--- Hz';
    dom.currentCentsDisplay.textContent = '±0¢';
    dom.micLevelFill.style.width = '0%';
    dom.mixerLevelFill.style.width = '0%';
  }

  function startPitchLoop() {
    const tick = () => {
      if (!state.micActive || !state.dryAnalyser || !state.audioCtx) return;

      state.dryAnalyser.getFloatTimeDomainData(state.pitchBuffer);
      const { freq, rms } = autoCorrelate(state.pitchBuffer, state.audioCtx.sampleRate);

      // Noise gate
      if (state.noiseGateEnabled && state.noiseGateGain && state.audioCtx) {
        const dbfs = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
        const shouldOpen = dbfs >= state.noiseGateThreshold;
        if (shouldOpen !== state.noiseGateOpen) {
          state.noiseGateOpen = shouldOpen;
          const now = state.audioCtx.currentTime;
          state.noiseGateGain.gain.setTargetAtTime(
            shouldOpen ? 1.0 : 0.0,
            now,
            shouldOpen ? 0.005 : 0.08
          );
        }
      }

      // Update level meter (scaled visually)
      const levelPct = Math.min(100, Math.round(rms * 420));
      dom.micLevelFill.style.width = `${levelPct}%`;
      dom.mixerLevelFill.style.width = `${levelPct}%`;

      if (freq > 0) {
        const info = freqToNoteInfo(freq);

        // Smooth pitch slightly while snapping immediately across large jumps or silence
        if (state.smoothedMidi === null || Math.abs(info.midiFloat - state.smoothedMidi) > 6) {
          state.smoothedMidi = info.midiFloat;
        } else {
          state.smoothedMidi = state.smoothedMidi * 0.65 + info.midiFloat * 0.35;
        }

        dom.currentNoteDisplay.textContent = info.label;
        dom.currentFreqDisplay.textContent = `${freq.toFixed(1)} Hz`;
        const sign = info.cents > 0 ? '+' : '';
        dom.currentCentsDisplay.textContent = `${sign}${info.cents}¢`;

        state.pitchHistory.push(state.smoothedMidi);
      } else {
        state.smoothedMidi = null;
        dom.currentNoteDisplay.textContent = '--';
        dom.currentFreqDisplay.textContent = '--- Hz';
        dom.currentCentsDisplay.textContent = '±0¢';

        state.pitchHistory.push(null);
      }

      if (state.pitchHistory.length > PITCH_HISTORY_LEN) {
        state.pitchHistory.shift();
      }

      recordGuideSample(state.smoothedMidi);
      drawPitchCanvas();
      state.pitchRafId = requestAnimationFrame(tick);
    };

    state.pitchRafId = requestAnimationFrame(tick);
  }

  function resizePitchCanvas() {
    const canvas = dom.pitchCanvas;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.floor(rect.width * dpr));
    const targetH = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
  }

  function drawPitchCanvas() {
    const canvas = dom.pitchCanvas;
    if (canvas.width === 0 || canvas.height === 0) {
      resizePitchCanvas();
    }
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const guideMode = isGuideActive();

    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#070a12';
    ctx.fillRect(0, 0, w, h);

    const gutterLeft = 40;
    const rightPad = guideMode ? 8 : 26;
    const playheadX = guideMode
      ? gutterLeft + (w - gutterLeft - rightPad) * GUIDE_PLAYHEAD_RATIO
      : w - rightPad;
    const plotWidth = Math.max(40, playheadX - gutterLeft);
    const padY = 14;
    const plotHeight = Math.max(40, h - padY * 2);

    const rangeMin = guideMode ? state.guideRange.min + state.keyShift : MIN_MIDI;
    const rangeMax = guideMode ? state.guideRange.max + state.keyShift : MAX_MIDI;
    const midiToY = (midi) => {
      const clamped = Math.max(rangeMin, Math.min(rangeMax, midi));
      const norm = (clamped - rangeMin) / (rangeMax - rangeMin);
      return padY + plotHeight * (1 - norm);
    };

    // Horizontal note guide lines
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const gridStart = rangeMin % 2 === 0 ? rangeMin : rangeMin + 1;
    for (let m = gridStart; m <= rangeMax; m += 2) {
      const y = midiToY(m);
      const isOctaveC = m % 12 === 0;

      ctx.strokeStyle = isOctaveC
        ? 'rgba(0, 229, 255, 0.22)'
        : 'rgba(148, 163, 184, 0.08)';
      ctx.lineWidth = isOctaveC ? 1.2 : 1;
      ctx.beginPath();
      ctx.moveTo(gutterLeft, y);
      ctx.lineTo(w, y);
      ctx.stroke();

      if (isOctaveC || m % 12 === 7) {
        const name = NOTE_NAMES[m % 12];
        const oct = Math.floor(m / 12) - 1;
        ctx.fillStyle = isOctaveC ? '#00e5ff' : '#64748b';
        ctx.fillText(`${name}${oct}`, gutterLeft - 7, y);
      }
    }

    // Playhead vertical line
    ctx.strokeStyle = 'rgba(255, 46, 147, 0.45)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playheadX, 0);
    ctx.lineTo(playheadX, h);
    ctx.stroke();

    if (guideMode) {
      drawGuideLayer(ctx, { w, h, gutterLeft, rightPad, playheadX, plotHeight, rangeMin, rangeMax, midiToY });
      ctx.restore();
      return;
    }

    // Pitch bar trajectory
    const len = state.pitchHistory.length;
    const stepX = plotWidth / Math.max(1, len - 1);

    if (state.voiceStyle === 'notes') {
      drawVoiceNoteBars(ctx, { gutterLeft, playheadX, plotHeight, stepX, len, midiToY });
      ctx.restore();
      return;
    }

    const grad = ctx.createLinearGradient(gutterLeft, 0, playheadX, 0);
    grad.addColorStop(0, 'rgba(139, 92, 246, 0.25)');
    grad.addColorStop(0.65, 'rgba(0, 229, 255, 0.85)');
    grad.addColorStop(1, '#ff2e93');

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = grad;
    ctx.lineWidth = 6;
    ctx.shadowColor = 'rgba(0, 229, 255, 0.55)';
    ctx.shadowBlur = 10;

    let drawingSegment = false;
    let prevMidi = null;

    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const midi = state.pitchHistory[i];
      const x = gutterLeft + i * stepX;

      if (midi === null) {
        if (drawingSegment) {
          ctx.stroke();
          ctx.beginPath();
          drawingSegment = false;
        }
        prevMidi = null;
        continue;
      }

      const y = midiToY(midi);
      if (!drawingSegment || (prevMidi !== null && Math.abs(midi - prevMidi) > 4.5)) {
        if (drawingSegment) {
          ctx.stroke();
          ctx.beginPath();
        }
        ctx.moveTo(x, y);
        drawingSegment = true;
      } else {
        ctx.lineTo(x, y);
      }
      prevMidi = midi;
    }
    if (drawingSegment) {
      ctx.stroke();
    }

    // Current pitch glowing cursor dot
    const latestMidi = state.pitchHistory[len - 1];
    if (latestMidi !== null) {
      const cy = midiToY(latestMidi);
      ctx.shadowColor = '#ff2e93';
      ctx.shadowBlur = 14;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(playheadX, cy, 5.5, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  /**
   * 自分の声の音程履歴を「半音単位の音符」に区切る（カラオケ風表示用）。
   * ビブラートや細かな揺れでちらつかないよう、今の音符の中心から 0.6 半音以上外れた状態が
   * 4 フレーム（約 70ms）続いた時だけ次の音符へ切り替える。5 フレーム未満の断片は出さない。
   */
  function quantizeVoiceHistory(hist) {
    const HYSTERESIS = 0.6;
    const AWAY_FRAMES = 4;
    const GAP_FRAMES = 4;
    const MIN_FRAMES = 5;
    const segs = [];
    let cur = null;
    let away = null; // { i0, sum, n }
    let gap = 0;
    const close = (endIdx) => {
      if (cur && endIdx - cur.i0 + 1 >= MIN_FRAMES) segs.push({ i0: cur.i0, i1: endIdx, midi: cur.midi });
      cur = null;
      away = null;
    };
    for (let i = 0; i < hist.length; i++) {
      const v = hist[i];
      if (v === null || v === undefined) {
        if (cur && ++gap > GAP_FRAMES) close(cur.last);
        continue;
      }
      gap = 0;
      if (!cur) {
        cur = { i0: i, last: i, sum: v, n: 1, midi: Math.round(v) };
        continue;
      }
      if (Math.abs(v - cur.midi) > HYSTERESIS) {
        if (!away) away = { i0: i, sum: 0, n: 0 };
        away.sum += v;
        away.n += 1;
        cur.last = i;
        if (away.n >= AWAY_FRAMES) {
          const start = away.i0;
          const avg = away.sum / away.n;
          const n = away.n;
          close(start - 1);
          cur = { i0: start, last: i, sum: avg * n, n, midi: Math.round(avg) };
        }
      } else {
        away = null;
        cur.last = i;
        if (cur.n < 8) {
          // 歌い出しのしゃくりに引っ張られないよう、最初の数フレームで音符の高さを確定
          cur.sum += v;
          cur.n += 1;
          cur.midi = Math.round(cur.sum / cur.n);
        }
      }
    }
    if (cur) close(cur.last);
    return segs;
  }

  function drawVoiceNoteBars(ctx, geo) {
    const { gutterLeft, playheadX, plotHeight, stepX, len, midiToY } = geo;
    const segs = quantizeVoiceHistory(state.pitchHistory);
    const semitonePx = plotHeight / (MAX_MIDI - MIN_MIDI);
    const barH = Math.max(7, Math.min(14, semitonePx * 1.3));
    const latest = state.pitchHistory[len - 1];

    segs.forEach((sg) => {
      const x1 = gutterLeft + sg.i0 * stepX;
      const x2 = gutterLeft + sg.i1 * stepX + stepX;
      const y = midiToY(sg.midi) - barH / 2;
      const isCurrent = latest !== null && sg.i1 >= len - 2;
      const age = 1 - sg.i1 / Math.max(1, len - 1); // 0 = 最新, 1 = 最古
      ctx.shadowBlur = 0;
      if (isCurrent) {
        const g = ctx.createLinearGradient(x1, 0, x2, 0);
        g.addColorStop(0, 'rgba(0, 229, 255, 0.85)');
        g.addColorStop(1, '#ff2e93');
        ctx.fillStyle = g;
        ctx.strokeStyle = '#ffffff';
        ctx.shadowColor = '#ff2e93';
        ctx.shadowBlur = 14;
      } else {
        ctx.fillStyle = `rgba(0, 229, 255, ${(0.85 - age * 0.6).toFixed(3)})`;
        ctx.strokeStyle = `rgba(165, 243, 252, ${(0.7 - age * 0.5).toFixed(3)})`;
        ctx.shadowColor = 'rgba(0, 229, 255, 0.5)';
        ctx.shadowBlur = age < 0.3 ? 8 : 0;
      }
      ctx.lineWidth = 1;
      fillRoundRect(ctx, x1, y, Math.max(3, Math.min(x2, playheadX) - x1), barH, barH / 2);
      ctx.fill();
      ctx.stroke();
    });
    ctx.shadowBlur = 0;

    // 今の声の細かな高さ（音符の枠の中でどれだけ上ずり/下がりしているか）を小さな点で表示
    if (latest !== null) {
      const cy = midiToY(latest);
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = '#ff2e93';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(playheadX, cy, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
  }

  function applyVoiceStyle(style) {
    state.voiceStyle = style === 'smooth' ? 'smooth' : 'notes';
    try {
      localStorage.setItem(STORAGE_KEYS.VOICE_STYLE, state.voiceStyle);
    } catch {
      // ignore
    }
    if (dom.voiceStyleToggle) {
      setBtnLabel(dom.voiceStyleToggle, state.voiceStyle === 'notes' ? '🎼' : '〰', state.voiceStyle === 'notes' ? '音符表示' : 'なめらか表示');
    }
    drawPitchCanvas();
  }

  function fillRoundRect(ctx, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.arcTo(x + width, y, x + width, y + r, r);
    ctx.lineTo(x + width, y + height - r);
    ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
    ctx.lineTo(x + r, y + height);
    ctx.arcTo(x, y + height, x, y + height - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
  }

  /** お手本音程バー（過去〜未来）＋ 再生時刻に紐付いた自分の声の軌跡 */
  function drawGuideLayer(ctx, geo) {
    const { w, gutterLeft, rightPad, playheadX, plotHeight, rangeMin, rangeMax, midiToY } = geo;
    const tNow = getAudibleGuideTime();
    const pxPerSec = (w - rightPad - playheadX) / GUIDE_FUTURE_SEC;
    const pastSec = (playheadX - gutterLeft) / pxPerSec;
    const tStart = tNow - pastSec;
    const tEnd = tNow + GUIDE_FUTURE_SEC;
    const timeToX = (t) => playheadX + (t - tNow) * pxPerSec;
    const semitonePx = plotHeight / Math.max(1, rangeMax - rangeMin);
    const barH = Math.max(6, Math.min(14, semitonePx * 1.15));

    state.guideGeo = { tNow, pxPerSec, playheadX, gutterLeft, semitonePx, barH, rangeMin, rangeMax, midiToY };

    ctx.save();
    ctx.beginPath();
    ctx.rect(gutterLeft, 0, w - gutterLeft, geo.h);
    ctx.clip();

    // --- Beat lines（採譜時に検出した拍） ---
    const beats = state.guideTrack && state.guideTrack.beats;
    if (Array.isArray(beats)) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const bt of beats) {
        if (bt < tStart || bt > tEnd) continue;
        const x = Math.round(timeToX(bt)) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, geo.h);
      }
      ctx.stroke();
    }

    // --- Guide bars ---
    const segs = state.guideSegments;
    const editing = Boolean(state.noteEdit);
    const selectedIdx = editing ? state.noteEdit.selected : -1;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.end < tStart) continue;
      if (s.start > tEnd) break;

      const x1 = Math.max(gutterLeft, timeToX(s.start));
      const x2 = timeToX(s.end);
      const y = midiToY(s.midi + state.keyShift) - barH / 2;
      const isCurrent = s.start <= tNow && s.end >= tNow;
      const isPast = s.end < tNow;

      ctx.shadowBlur = 0;
      if (editing) {
        const sel = i === selectedIdx;
        ctx.fillStyle = sel ? 'rgba(255, 46, 147, 0.55)' : 'rgba(255, 255, 255, 0.24)';
        ctx.strokeStyle = sel ? '#ff2e93' : 'rgba(0, 229, 255, 0.7)';
        if (sel) {
          ctx.shadowColor = '#ff2e93';
          ctx.shadowBlur = 12;
        }
      } else if (isCurrent) {
        ctx.fillStyle = state.guideCurrentHit ? 'rgba(255, 214, 10, 0.55)' : 'rgba(255, 255, 255, 0.32)';
        ctx.strokeStyle = state.guideCurrentHit ? '#ffd60a' : 'rgba(255, 255, 255, 0.85)';
        if (state.guideCurrentHit) {
          ctx.shadowColor = '#ffd60a';
          ctx.shadowBlur = 16;
        }
      } else if (isPast) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.14)';
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
      } else {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
        ctx.strokeStyle = 'rgba(0, 229, 255, 0.6)';
      }
      ctx.lineWidth = 1.2;
      fillRoundRect(ctx, x1, y, Math.max(2, x2 - x1), barH, barH / 2);
      ctx.fill();
      ctx.stroke();
      if (editing && i === selectedIdx) {
        // 長さ変更ハンドル（右端）
        ctx.shadowBlur = 0;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.max(x1, x2 - 4), y - 2, 4, barH + 4);
      }
    }
    ctx.shadowBlur = 0;

    // --- User trajectory (再生時刻ベース: ヒット区間は金色) ---
    const tl = state.userTimeline;
    const normalPath = new Path2D();
    const hitPath = new Path2D();
    for (let i = 1; i < tl.length; i++) {
      const a = tl[i - 1];
      const b = tl[i];
      if (a.midi === null || b.midi === null) continue;
      if (b.t < tStart || a.t > tNow + 0.05) continue;
      if (b.t - a.t > 0.25 || Math.abs(b.midi - a.midi) > 4.5) continue;
      const path = b.hit ? hitPath : normalPath;
      path.moveTo(timeToX(a.t), midiToY(a.midi));
      path.lineTo(timeToX(b.t), midiToY(b.midi));
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(0, 229, 255, 0.9)';
    ctx.shadowColor = 'rgba(0, 229, 255, 0.55)';
    ctx.shadowBlur = 8;
    ctx.stroke(normalPath);
    ctx.strokeStyle = '#ffd60a';
    ctx.shadowColor = 'rgba(255, 214, 10, 0.8)';
    ctx.shadowBlur = 12;
    ctx.stroke(hitPath);

    // --- Current pitch cursor at playhead ---
    if (state.micActive && state.guideLiveMidi !== null) {
      const cy = midiToY(state.guideLiveMidi);
      const hit = state.guideCurrentHit;
      ctx.shadowColor = hit ? '#ffd60a' : '#ff2e93';
      ctx.shadowBlur = hit ? 22 : 14;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(playheadX, cy, hit ? 7 : 5.5, 0, Math.PI * 2);
      ctx.fill();
      if (hit) {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(255, 214, 10, 0.7)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(playheadX, cy, 12, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  /* =========================================================================
   * GAS Backend Integration (CORS-free text/plain POST + GET)
   * ========================================================================= */
  function updateGasStatusUI(syncState = null, errorMessage = '') {
    if (!state.gasUrl) {
      dom.gasStatusBadge.className = 'status-pill status-local';
      dom.gasStatusBadge.textContent = 'ローカル保存';
      dom.gasStatusBadge.title = 'GAS未設定のためブラウザ内に保存';
      dom.favSyncNote.textContent = 'GAS未設定のためブラウザ内に保存';
      dom.historySyncNote.textContent = 'GAS未設定のためブラウザ内に保存';
      return;
    }

    if (syncState === 'syncing') {
      dom.gasStatusBadge.className = 'status-pill status-syncing';
      dom.gasStatusBadge.textContent = 'GAS同期中...';
      dom.gasStatusBadge.title = 'スプレッドシートと通信しています';
      return;
    }

    if (syncState === 'error') {
      dom.gasStatusBadge.className = 'status-pill status-error';
      dom.gasStatusBadge.textContent = 'GAS同期失敗';
      dom.gasStatusBadge.title = errorMessage || 'スプレッドシートとの通信に失敗しました';
      const note = errorMessage ? `同期失敗: ${errorMessage}` : 'スプレッドシートとの同期に失敗しました';
      dom.favSyncNote.textContent = note;
      dom.historySyncNote.textContent = note;
      return;
    }

    dom.gasStatusBadge.className = 'status-pill status-gas';
    dom.gasStatusBadge.textContent = syncState === 'ok' ? 'GAS連携OK' : 'GAS連携中';
    dom.gasStatusBadge.title = 'Googleスプレッドシートと同期';
    dom.favSyncNote.textContent = 'Googleスプレッドシートと同期';
    dom.historySyncNote.textContent = 'Googleスプレッドシートと同期';
  }

  async function parseGasJsonResponse(res, label) {
    if (!res.ok) {
      throw new Error(`${label} HTTP ${res.status}`);
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(
        `${label} 応答がJSONではありません（デプロイ設定「アクセスできるユーザー: 全員」とURL末尾 /exec を確認してください）`
      );
    }
    if (!data || data.status !== 'ok') {
      throw new Error(data?.message || `${label} エラーレスポンス`);
    }
    return data;
  }

  async function gasGet(action = 'list', targetUrl = state.gasUrl) {
    if (!targetUrl) return null;
    const sep = targetUrl.includes('?') ? '&' : '?';
    const url = `${targetUrl}${sep}action=${encodeURIComponent(action)}&_t=${Date.now()}`;
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
    });
    return parseGasJsonResponse(res, 'GAS GET');
  }

  async function gasPost(payload, targetUrl = state.gasUrl) {
    if (!targetUrl) return null;
    // Use text/plain to satisfy CORS simple-request rules (avoids OPTIONS preflight in GAS)
    const res = await fetch(targetUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(payload),
    });
    return parseGasJsonResponse(res, 'GAS POST');
  }

  /* ---- 歌詞設定の端末間同期（Phase 8-3）: 変更は 1.5 秒まとめて送信、同期時は updatedAt が新しい方を採用 ---- */
  const gasLyrics = { pending: new Set(), timer: 0, unsupported: false, busy: false };

  function queueGasLyricsPref(key) {
    if (!state.gasUrl || gasLyrics.unsupported || !key) return;
    gasLyrics.pending.add(key);
    clearTimeout(gasLyrics.timer);
    gasLyrics.timer = setTimeout(flushGasLyricsPrefs, 1500);
  }

  async function flushGasLyricsPrefs() {
    if (!state.gasUrl || gasLyrics.unsupported || !gasLyrics.pending.size) return;
    if (gasLyrics.busy) {
      gasLyrics.timer = setTimeout(flushGasLyricsPrefs, 1500);
      return;
    }
    const keys = Array.from(gasLyrics.pending);
    gasLyrics.pending.clear();
    const prefs = loadLyricsPrefs();
    const items = keys.map((k) => {
      const p = prefs[k];
      return p
        ? { songKey: k, lyricsId: p.id, offset: p.offset, trackName: p.trackName, artistName: p.artistName, updatedAt: p.updatedAt }
        : { songKey: k, deleted: true, updatedAt: new Date().toISOString() };
    });
    gasLyrics.busy = true;
    try {
      for (let i = 0; i < items.length; i += 200) {
        await gasPost({ action: 'setLyricsPrefs', prefs: items.slice(i, i + 200) });
      }
    } catch (err) {
      if (/未対応のアクション|setLyricsPrefs/.test(err.message || '')) {
        // GAS が古い（歌詞設定の同期に未対応）→ 以後は送らない
        gasLyrics.unsupported = true;
        console.warn('GAS does not support setLyricsPrefs:', err);
      } else {
        console.warn('lyrics prefs sync failed, retry later:', err);
        keys.forEach((k) => gasLyrics.pending.add(k));
        gasLyrics.timer = setTimeout(flushGasLyricsPrefs, 30000);
      }
    } finally {
      gasLyrics.busy = false;
    }
  }

  function mergeGasLyricsPrefs(rows) {
    const prefs = loadLyricsPrefs();
    const remote = {};
    let changed = false;
    rows.forEach((r) => {
      const key = String((r && r.songKey) || '');
      if (!/^(yt|local):/.test(key)) return;
      const upd = String(r.updatedAt || '');
      remote[key] = upd;
      const local = prefs[key];
      if (local && String(local.updatedAt || '') >= upd) return; // 端末側の方が新しい
      if (String(r.deleted) === '1' || r.deleted === true) {
        if (local) {
          delete prefs[key];
          changed = true;
        }
        return;
      }
      const id = Number(r.lyricsId) || r.lyricsId;
      if (!id) return;
      prefs[key] = {
        id,
        offset: Math.round((Number(r.offset) || 0) * 10) / 10,
        synced: true,
        trackName: String(r.trackName || ''),
        artistName: String(r.artistName || ''),
        updatedAt: upd,
      };
      changed = true;
    });
    // 端末にだけある / 端末の方が新しい設定はスプレッドシートへ送る
    Object.entries(prefs).forEach(([k, p]) => {
      if (!remote[k] || String(p.updatedAt || '') > remote[k]) gasLyrics.pending.add(k);
    });
    if (changed) {
      saveJson(STORAGE_KEYS.LYRICS_PREFS, prefs);
      scheduleLyricsBadgeRefresh();
      // 再生中の曲に歌詞が未選択で、同期で設定が届いた場合はその場で適用
      const cur = getCurrentSongKey();
      if (cur && !state.lyrics && prefs[cur]) restoreLyricsForCurrentSong();
    }
    if (gasLyrics.pending.size) {
      clearTimeout(gasLyrics.timer);
      gasLyrics.timer = setTimeout(flushGasLyricsPrefs, 1500);
    }
  }

  async function syncFromGas(silent = false) {
    if (!state.gasUrl) {
      updateGasStatusUI('local');
      renderFavorites();
      renderHistory();
      return;
    }

    updateGasStatusUI('syncing');
    try {
      const data = await gasGet('list');
      if (Array.isArray(data.favorites)) {
        state.favorites = data.favorites;
        saveJson(STORAGE_KEYS.FAVORITES, state.favorites);
      }
      if (Array.isArray(data.history)) {
        state.history = data.history;
        saveJson(STORAGE_KEYS.HISTORY, state.history);
      }
      if (Array.isArray(data.lyricsPrefs)) {
        mergeGasLyricsPrefs(data.lyricsPrefs);
      }
      renderFavorites();
      renderHistory();
      updateNowPlayingUI();
      updateGasStatusUI('ok');
      if (!silent) {
        showToast('スプレッドシートと同期しました。', 'success');
      }
    } catch (err) {
      console.error('GAS sync error:', err);
      updateGasStatusUI('error', err.message);
      if (!silent) {
        showToast(`GAS同期エラー: ${err.message}`, 'error');
      }
    }
  }

  async function toggleFavoriteSong(song) {
    if (!song || !song.videoId) return;
    const exists = state.favorites.some((f) => f.videoId === song.videoId);

    if (exists) {
      state.favorites = state.favorites.filter((f) => f.videoId !== song.videoId);
      saveJson(STORAGE_KEYS.FAVORITES, state.favorites);
      renderFavorites();
      renderSearchResults();
      updateNowPlayingUI();

      if (state.gasUrl) {
        try {
          await gasPost({ action: 'removeFavorite', videoId: song.videoId });
          updateGasStatusUI('ok');
        } catch (err) {
          updateGasStatusUI('error', err.message);
          showToast(`GAS削除エラー: ${err.message}`, 'error');
          return;
        }
      }
      showToast('お気に入りから削除しました。', 'info');
    } else {
      const entry = {
        videoId: song.videoId,
        title: song.title || `YouTube動画 (${song.videoId})`,
        channelTitle: song.channelTitle || 'YouTube',
        thumbnail: song.thumbnail || getThumbnailUrl(song.videoId),
        addedAt: new Date().toISOString(),
      };
      state.favorites.unshift(entry);
      saveJson(STORAGE_KEYS.FAVORITES, state.favorites);
      renderFavorites();
      renderSearchResults();
      updateNowPlayingUI();

      if (state.gasUrl) {
        try {
          await gasPost({ action: 'addFavorite', song: entry });
          updateGasStatusUI('ok');
        } catch (err) {
          updateGasStatusUI('error', err.message);
          showToast(`GAS保存エラー: ${err.message}`, 'error');
          return;
        }
      }
      showToast('お気に入りに登録しました！', 'success');
    }
  }

  const LOCAL_HISTORY_MAX = 50;

  /** 端末履歴に記録（同じ動画の古い記録は削除して先頭へ、最大 LOCAL_HISTORY_MAX 件） */
  function recordLocalHistory(song) {
    const entry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      videoId: song.videoId,
      title: song.title,
      channelTitle: song.channelTitle,
      thumbnail: song.thumbnail,
      sungAt: new Date().toISOString(),
    };
    state.localHistory = [entry, ...state.localHistory.filter((e) => e && e.videoId !== song.videoId)].slice(
      0,
      LOCAL_HISTORY_MAX
    );
    saveJson(STORAGE_KEYS.LOCAL_HISTORY, state.localHistory);
    renderHistory();
    return entry;
  }

  async function saveCurrentToHistory() {
    if (!state.currentSong) return;

    // 端末履歴には常に保存（自動記録済みの同じ動画は置き換え）
    const entry = recordLocalHistory(state.currentSong);
    state.autoHistoryId = entry.id;

    if (state.gasUrl) {
      try {
        await gasPost({ action: 'addHistory', entry });
        state.history.unshift(entry);
        state.history = state.history.slice(0, 100);
        saveJson(STORAGE_KEYS.HISTORY, state.history);
        renderHistory();
        updateGasStatusUI('ok');
        showToast('歌唱履歴を端末とスプレッドシートに保存しました！', 'success');
      } catch (err) {
        updateGasStatusUI('error', err.message);
        showToast(`端末には保存しましたが、GAS履歴保存に失敗しました: ${err.message}`, 'error');
      }
    } else {
      showToast('歌唱履歴を端末に保存しました。', 'success');
    }
  }

  async function clearAllHistory() {
    const filter = state.historyFilter;
    const clearLocal = filter !== 'gas';
    const clearGas = filter !== 'local' && Boolean(state.gasUrl);
    if ((!clearLocal || state.localHistory.length === 0) && (!clearGas || state.history.length === 0)) {
      showToast('削除する履歴がありません。', 'info');
      return;
    }
    const targetLabel =
      clearLocal && clearGas ? 'この端末とスプレッドシート(GAS)の両方' : clearLocal ? 'この端末' : 'スプレッドシート(GAS)';
    if (!window.confirm(`${targetLabel}の歌唱履歴をすべて削除しますか？`)) return;

    if (clearLocal) {
      state.localHistory = [];
      saveJson(STORAGE_KEYS.LOCAL_HISTORY, state.localHistory);
    }
    renderHistory();

    if (clearGas) {
      try {
        await gasPost({ action: 'clearHistory' });
        state.history = [];
        saveJson(STORAGE_KEYS.HISTORY, state.history);
        renderHistory();
        updateGasStatusUI('ok');
        showToast(`${targetLabel}の歌唱履歴をクリアしました。`, 'info');
      } catch (err) {
        updateGasStatusUI('error', err.message);
        showToast(`GAS履歴クリアエラー: ${err.message}`, 'error');
      }
    } else {
      showToast(`${targetLabel}の歌唱履歴をクリアしました。`, 'info');
    }
  }

  /* =========================================================================
   * Rendering Song Lists (Safe DOM Construction, No InnerHTML XSS)
   * ========================================================================= */
  function createSongItemElement(song, options) {
    const item = document.createElement('div');
    item.className = 'song-item';

    const img = document.createElement('img');
    img.className = 'song-thumb';
    img.src = song.thumbnail || getThumbnailUrl(song.videoId);
    img.alt = '';
    img.loading = 'lazy';

    const info = document.createElement('div');
    info.className = 'song-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'song-title';
    titleEl.textContent = song.title || `YouTube動画 (${song.videoId})`;

    const subEl = document.createElement('div');
    subEl.className = 'song-sub';
    subEl.textContent = options.subText || song.channelTitle || 'YouTube';

    const lyricsBadge = createLyricsBadge(songKeyOf(song));
    if (lyricsBadge) subEl.appendChild(lyricsBadge);

    info.appendChild(titleEl);
    info.appendChild(subEl);

    const actions = document.createElement('div');
    actions.className = 'song-item-actions';

    const playButton = document.createElement('button');
    playButton.type = 'button';
    playButton.className = 'btn btn-xs btn-primary';
    playButton.textContent = '▶ 歌う';
    playButton.addEventListener('click', () => (options.onPlay ? options.onPlay(song) : loadSong(song)));
    actions.appendChild(playButton);

    if (!options.hideAddToList) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn btn-xs btn-outline';
      addBtn.textContent = '＋';
      addBtn.title = 'マイリストに追加';
      addBtn.addEventListener('click', () => openMylistPicker(mylistItemFromSong(song)));
      actions.appendChild(addBtn);
    }

    if (options.showFavoriteToggle) {
      const isFav = state.favorites.some((f) => f.videoId === song.videoId);
      const favBtn = document.createElement('button');
      favBtn.type = 'button';
      favBtn.className = `btn btn-xs btn-outline${isFav ? ' favorited' : ''}`;
      favBtn.textContent = isFav ? '★' : '☆';
      favBtn.title = isFav ? 'お気に入り解除' : 'お気に入り登録';
      favBtn.addEventListener('click', () => toggleFavoriteSong(song));
      actions.appendChild(favBtn);
    }

    if (options.showRemoveFavorite) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-xs btn-danger-outline';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => toggleFavoriteSong(song));
      actions.appendChild(delBtn);
    }

    item.appendChild(img);
    item.appendChild(info);
    item.appendChild(actions);
    return item;
  }

  function renderSearchResults() {
    dom.searchResultsList.innerHTML = '';
    if (state.searchResults.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent =
        '検索キーワードを入力して「検索」ボタンを押してください。（ボタン押下時のみAPIを実行します）';
      dom.searchResultsList.appendChild(empty);
      return;
    }

    state.searchResults.forEach((song) => {
      dom.searchResultsList.appendChild(
        createSongItemElement(song, {
          subText: song.channelTitle,
          showFavoriteToggle: true,
        })
      );
    });
  }

  function renderFavorites() {
    dom.favCountBadge.textContent = String(state.favorites.length);
    dom.favoritesList.innerHTML = '';

    if (state.favorites.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent = 'お気に入り登録された曲はまだありません';
      dom.favoritesList.appendChild(empty);
      return;
    }

    state.favorites.forEach((song) => {
      const dateStr = formatTimestamp(song.addedAt);
      const subText = dateStr ? `${song.channelTitle} • 登録 ${dateStr}` : song.channelTitle;
      dom.favoritesList.appendChild(
        createSongItemElement(song, {
          subText,
          showRemoveFavorite: true,
        })
      );
    });
  }

  /**
   * 端末履歴とGAS履歴を「同じ動画（videoId）」で 1 行にまとめる。
   * 表示は一番新しい記録、タグは両方の出どころ、count は歌った回数（記録 id の数）。
   */
  function getMergedHistory() {
    const byVideo = new Map();
    const add = (entry, source) => {
      if (!entry || !entry.videoId) return;
      const recId = entry.id || `${entry.videoId}_${entry.sungAt}`;
      let cur = byVideo.get(entry.videoId);
      if (!cur) {
        cur = { entry, sources: new Set(), ids: new Set() };
        byVideo.set(entry.videoId, cur);
      }
      cur.sources.add(source);
      cur.ids.add(recId);
      if (String(entry.sungAt || '') > String(cur.entry.sungAt || '')) {
        // 新しい記録を代表に。仮タイトル（URL直接読込）しか無ければ既知の曲名を引き継ぐ
        const knownTitle = isPlaceholderTitle(entry.title) && !isPlaceholderTitle(cur.entry.title) ? cur.entry : null;
        cur.entry = knownTitle ? { ...entry, title: knownTitle.title, channelTitle: knownTitle.channelTitle } : entry;
      } else if (isPlaceholderTitle(cur.entry.title) && !isPlaceholderTitle(entry.title)) {
        cur.entry = { ...cur.entry, title: entry.title, channelTitle: entry.channelTitle };
      }
    };
    state.localHistory.forEach((e) => add(e, 'local'));
    if (state.gasUrl) state.history.forEach((e) => add(e, 'gas'));
    return Array.from(byVideo.values())
      .map((row) => ({ entry: row.entry, sources: row.sources, count: row.ids.size }))
      .sort((a, b) => String(b.entry.sungAt || '').localeCompare(String(a.entry.sungAt || '')));
  }

  function isPlaceholderTitle(title) {
    return !title || String(title).startsWith('YouTube動画 (');
  }

  function renderHistory() {
    const merged = getMergedHistory();
    const filter = state.historyFilter;
    const visible = merged.filter((row) => filter === 'all' || row.sources.has(filter));

    dom.historyCountBadge.textContent = String(merged.length);
    dom.historyList.innerHTML = '';

    if (dom.historyFilterGroup) {
      dom.historyFilterGroup.querySelectorAll('.seg-btn').forEach((btn) => {
        const f = btn.dataset.historyFilter;
        btn.classList.toggle('active', f === filter);
        const count = f === 'all' ? merged.length : merged.filter((r) => r.sources.has(f)).length;
        const base = f === 'all' ? 'すべて' : f === 'local' ? '📱 この端末' : '☁️ GAS';
        btn.textContent = `${base} (${count})`;
        if (f === 'gas') btn.disabled = !state.gasUrl;
      });
    }
    if (dom.clearHistoryBtn) {
      dom.clearHistoryBtn.textContent =
        filter === 'local' ? '🗑 端末の履歴をクリア' : filter === 'gas' ? '🗑 GAS履歴をクリア' : '🗑 履歴クリア';
    }

    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent =
        filter === 'gas' && !state.gasUrl ? 'GAS URL が未設定です' : '歌唱履歴はまだありません';
      dom.historyList.appendChild(empty);
      return;
    }

    visible.forEach(({ entry, sources, count }) => {
      const dateStr = formatTimestamp(entry.sungAt);
      const subText = dateStr ? `${dateStr} • ${entry.channelTitle}` : entry.channelTitle;
      const item = createSongItemElement(entry, {
        subText,
        showFavoriteToggle: true,
      });
      const subEl = item.querySelector('.song-sub');
      if (subEl) {
        if (count > 1) {
          const tag = document.createElement('span');
          tag.className = 'history-tag history-tag-count';
          tag.textContent = `🔁 ${count}回`;
          tag.title = `この曲の記録が ${count} 件あります（同じ曲は1行にまとめて表示）`;
          subEl.appendChild(tag);
        }
        if (sources.has('local')) {
          const tag = document.createElement('span');
          tag.className = 'history-tag history-tag-local';
          tag.textContent = '📱 端末';
          subEl.appendChild(tag);
        }
        if (sources.has('gas')) {
          const tag = document.createElement('span');
          tag.className = 'history-tag history-tag-gas';
          tag.textContent = '☁️ GAS';
          subEl.appendChild(tag);
        }
      }
      dom.historyList.appendChild(item);
    });
  }


  /* =========================================================================
   * Settings Modal & Mixer Preferences
   * ========================================================================= */
  function saveMixerPrefs() {
    saveJson(STORAGE_KEYS.MIXER, {
      prefsVersion: 5,
      bgmVolume: state.bgmVolume,
      micVolume: state.micVolume,
      echoLevel: state.echoLevel,
      echoDelay: state.echoDelay,
      echoFeedback: state.echoFeedback,
      reverbLevel: state.reverbLevel,
      reverbDecay: state.reverbDecay,
      voicePreset: state.voicePreset,
      lowLatencyMode: state.lowLatencyMode,
      monitorMode: state.monitorMode,
      vocalMode: state.vocalMode,
      noiseGateEnabled: state.noiseGateEnabled,
      eqLow: state.eqLow,
      eqMid: state.eqMid,
      eqHigh: state.eqHigh,
    });
  }

  function restoreMixerPrefs() {
    const prefs = loadJson(STORAGE_KEYS.MIXER, null);
    if (!prefs) {
      dom.lowLatencyToggle.checked = state.lowLatencyMode;
      dom.noiseGateToggle.checked = state.noiseGateEnabled;
      applyMonitorMode(state.monitorMode);
      applyVocalMode(state.vocalMode);
      return;
    }
    if (prefs.prefsVersion >= 2 && typeof prefs.lowLatencyMode === 'boolean') {
      state.lowLatencyMode = prefs.lowLatencyMode;
    } else {
      state.lowLatencyMode = false;
    }
    dom.lowLatencyToggle.checked = state.lowLatencyMode;

    if (prefs.prefsVersion >= 5 && ['full', 'wetOnly', 'off'].includes(prefs.monitorMode)) {
      state.monitorMode = prefs.monitorMode;
    } else if (typeof prefs.monitorEnabled === 'boolean') {
      state.monitorMode = prefs.monitorEnabled ? 'full' : 'off';
    }
    applyMonitorMode(state.monitorMode);

    if (['original', 'offVocal', 'vocalFocus'].includes(prefs.vocalMode)) {
      applyVocalMode(prefs.vocalMode);
    }
    if (typeof prefs.noiseGateEnabled === 'boolean') {
      state.noiseGateEnabled = prefs.noiseGateEnabled;
      dom.noiseGateToggle.checked = prefs.noiseGateEnabled;
    }
    if (typeof prefs.bgmVolume === 'number') applyBgmVolume(prefs.bgmVolume);
    if (typeof prefs.micVolume === 'number') applyMicVolume(prefs.micVolume);
    if (typeof prefs.echoLevel === 'number') applyEchoLevel(prefs.echoLevel);
    if (typeof prefs.echoDelay === 'number') applyEchoDelay(prefs.echoDelay);
    if (typeof prefs.echoFeedback === 'number') applyEchoFeedback(prefs.echoFeedback);
    if (typeof prefs.reverbLevel === 'number') applyReverbLevel(prefs.reverbLevel);
    if (typeof prefs.reverbDecay === 'number') applyReverbDecay(prefs.reverbDecay);
    if (typeof prefs.voicePreset === 'string') applyVoicePreset(prefs.voicePreset);
    if (typeof prefs.eqLow === 'number') applyEQ('low', prefs.eqLow);
    if (typeof prefs.eqMid === 'number') applyEQ('mid', prefs.eqMid);
    if (typeof prefs.eqHigh === 'number') applyEQ('high', prefs.eqHigh);
  }

  function encodeUtf8Base64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeUtf8Base64(base64Url) {
    const b64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const binary = atob(b64 + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }

  function validateGasUrlInput(rawUrl) {
    const url = (rawUrl || '').trim();
    if (!dom.gasUrlWarning) return;
    if (!url) {
      dom.gasUrlWarning.hidden = true;
      dom.gasUrlWarning.textContent = '';
      return;
    }
    if (/\/dev(?:$|[?#])/.test(url)) {
      dom.gasUrlWarning.hidden = false;
      dom.gasUrlWarning.textContent =
        '⚠️ 末尾が /dev（テスト用URL）になっています。本番デプロイの /exec URL を使用してください。';
      return;
    }
    if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec(?:$|[?#])/.test(url)) {
      dom.gasUrlWarning.hidden = false;
      dom.gasUrlWarning.textContent =
        '⚠️ GAS ウェブアプリURLは通常 https://script.google.com/macros/s/.../exec の形式になります。';
      return;
    }
    dom.gasUrlWarning.hidden = true;
    dom.gasUrlWarning.textContent = '';
  }

  function applyShareConfigFromHash() {
    const hash = window.location.hash || '';
    if (!hash.startsWith('#cfg=')) return;
    try {
      applySharedConfigPayload(hash.slice(5));
    } finally {
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }
  }

  /** 設定共有URL（…#cfg=xxx）を貼り付けて取り込む（ホーム画面アプリはURLを開けないため） */
  function handleImportShareConfig() {
    const raw = (dom.shareConfigImportInput.value || '').trim();
    const m = raw.match(/#cfg=([A-Za-z0-9+/=_-]+)/);
    if (!m) {
      showToast('「#cfg=」を含む設定共有URLを貼り付けてください。', 'error');
      return;
    }
    if (applySharedConfigPayload(m[1])) {
      dom.shareConfigImportInput.value = '';
      openSettingsModal(); // 入力欄に取り込んだ値を反映（保存は取り込み時に完了）
      updateGasStatusUI();
      renderLocalTracks();
      renderCloudLibrary();
      if (state.gasUrl) {
        syncFromGas(true);
        fetchLibrary(true);
      }
    }
  }

  function applySharedConfigPayload(encoded) {
    try {
      const parsed = JSON.parse(decodeUtf8Base64(encoded));
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.ytApiKey === 'string') {
          state.ytApiKey = parsed.ytApiKey.trim();
          if (state.ytApiKey) {
            localStorage.setItem(STORAGE_KEYS.YT_API_KEY, state.ytApiKey);
          } else {
            localStorage.removeItem(STORAGE_KEYS.YT_API_KEY);
          }
        }
        if (typeof parsed.gasUrl === 'string') {
          state.gasUrl = parsed.gasUrl.trim();
          if (state.gasUrl) {
            localStorage.setItem(STORAGE_KEYS.GAS_URL, state.gasUrl);
          } else {
            localStorage.removeItem(STORAGE_KEYS.GAS_URL);
          }
        }
        if (typeof parsed.googleClientId === 'string') {
          setGoogleClientId(parsed.googleClientId.trim());
        }
        showToast('共有リンクから設定を読み込みました。', 'success');
        return true;
      }
    } catch (err) {
      console.warn('Failed to parse #cfg hash:', err);
      showToast('共有リンクの設定データの読み込みに失敗しました。', 'error');
    }
    return false;
  }

  async function handleCopyShareConfig() {
    const gasUrl = (dom.gasUrlInput.value || state.gasUrl || '').trim();
    const ytApiKey = (dom.ytApiKeyInput.value || state.ytApiKey || '').trim();
    const googleClientId = (dom.googleClientIdInput.value || state.googleClientId || '').trim();
    if (!gasUrl && !ytApiKey && !googleClientId) {
      showToast('コピーする設定（GAS URL / APIキー / クライアントID）が入力されていません。', 'error');
      return;
    }
    const payload = encodeUtf8Base64(JSON.stringify({ gasUrl, ytApiKey, googleClientId }));
    const shareUrl = `${window.location.origin}${window.location.pathname}${window.location.search}#cfg=${payload}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        showToast('設定共有URLをコピーしました。スマホ等で開くと設定が反映されます。', 'success');
        return;
      }
    } catch {
      // Fallback prompt below
    }
    window.prompt('以下のURLをコピーして別端末で開いてください（他人に共有しないでください）:', shareUrl);
  }

  /* ---- 「戻る」操作でページを離れず、開いているシート・設定画面を閉じる ---- */
  const backGuard = { depth: 0, closing: false };

  function pushBackLayer() {
    try {
      window.history.pushState({ gkLayer: Date.now() }, '');
      backGuard.depth += 1;
    } catch {
      // ignore
    }
  }

  /** UI 操作で閉じたときは、積んだ履歴を1つ消費する */
  function popBackLayer() {
    if (backGuard.depth > 0 && !backGuard.closing) {
      backGuard.depth -= 1;
      backGuard.closing = true;
      window.history.back();
    }
  }

  window.addEventListener('popstate', () => {
    if (backGuard.closing) {
      backGuard.closing = false;
      return;
    }
    if (backGuard.depth > 0) backGuard.depth -= 1;
    if (dom.mylistPicker && !dom.mylistPicker.hidden) {
      closeMylistPicker(true);
    } else if (dom.videoWrapper && dom.videoWrapper.classList.contains('pseudo-fullscreen')) {
      exitPseudoFullscreen(true);
    } else if (!dom.settingsModal.hidden) {
      closeSettingsModal(true);
    } else if (ui.sheetOpen) {
      setDockOpen(false, true);
    }
  });

  function openSettingsModal(opts) {
    if (dom.settingsModal.hidden && !(opts && opts.reuseLayer === true)) pushBackLayer();
    dom.ytApiKeyInput.value = state.ytApiKey;
    dom.gasUrlInput.value = state.gasUrl;
    dom.googleClientIdInput.value = state.googleClientId;
    dom.gasTestResult.textContent = '';
    validateGasUrlInput(state.gasUrl);
    dom.settingsModal.hidden = false;
  }

  function closeSettingsModal(fromBack = false) {
    if (dom.settingsModal.hidden) return;
    dom.settingsModal.hidden = true;
    if (fromBack !== true) popBackLayer();
    dom.ytApiKeyInput.type = 'password';
    dom.toggleApiKeyVisBtn.textContent = '表示';
  }

  function handleSaveSettings(event) {
    event.preventDefault();
    const apiKey = dom.ytApiKeyInput.value.trim();
    const gasUrl = dom.gasUrlInput.value.trim();
    const clientId = dom.googleClientIdInput.value.trim();

    state.ytApiKey = apiKey;
    state.gasUrl = gasUrl;
    setGoogleClientId(clientId);

    if (apiKey) {
      localStorage.setItem(STORAGE_KEYS.YT_API_KEY, apiKey);
    } else {
      localStorage.removeItem(STORAGE_KEYS.YT_API_KEY);
    }

    if (gasUrl) {
      localStorage.setItem(STORAGE_KEYS.GAS_URL, gasUrl);
    } else {
      localStorage.removeItem(STORAGE_KEYS.GAS_URL);
    }

    updateGasStatusUI();
    closeSettingsModal();
    showToast('設定を localStorage に保存しました。', 'success');

    if (state.gasUrl) {
      syncFromGas(false);
      fetchLibrary(true);
    }
    renderLocalTracks();
    renderCloudLibrary();
  }

  function handleClearSettings() {
    if (!window.confirm('保存されているAPIキーとGAS URLを削除しますか？')) return;
    state.ytApiKey = '';
    state.gasUrl = '';
    localStorage.removeItem(STORAGE_KEYS.YT_API_KEY);
    localStorage.removeItem(STORAGE_KEYS.GAS_URL);
    setGoogleClientId('');
    dom.ytApiKeyInput.value = '';
    dom.gasUrlInput.value = '';
    dom.googleClientIdInput.value = '';
    dom.gasTestResult.textContent = '';
    validateGasUrlInput('');
    updateGasStatusUI();
    renderLocalTracks();
    renderCloudLibrary();
    showToast('API・GAS設定をリセットしました。', 'info');
  }

  async function handleTestGasConnection() {
    const testUrl = dom.gasUrlInput.value.trim();
    if (!testUrl) {
      dom.gasTestResult.textContent = 'GAS Webアプリ URLを入力してください。';
      return;
    }

    validateGasUrlInput(testUrl);
    dom.gasTestResult.textContent = 'GET / POST 接続確認中...';
    try {
      const diag = await gasGet('diagnose', testUrl);
      const favCount =
        typeof diag.favoritesCount === 'number'
          ? diag.favoritesCount
          : Array.isArray(diag.favorites)
            ? diag.favorites.length
            : 0;
      const histCount =
        typeof diag.historyCount === 'number'
          ? diag.historyCount
          : Array.isArray(diag.history)
            ? diag.history.length
            : 0;

      let postResult = 'POST OK';
      try {
        await gasPost({ action: 'ping' }, testUrl);
      } catch (postErr) {
        if (String(postErr.message).includes('未対応のアクション')) {
          postResult = 'POST疎通OK(旧GAS)';
        } else {
          throw postErr;
        }
      }

      const sheetInfo = diag.spreadsheetName ? `シート「${diag.spreadsheetName}」` : '(旧GASバージョン)';
      const libInfo =
        typeof diag.libraryCount === 'number'
          ? ` / ライブラリ ${diag.libraryCount}件`
          : '（※ Library未対応の旧GAS: Code.gs を更新して再デプロイしてください）';
      dom.gasTestResult.textContent =
        `接続成功！${sheetInfo} GET・${postResult}（お気に入り ${favCount}件 / 履歴 ${histCount}件${libInfo}）`;
    } catch (err) {
      dom.gasTestResult.textContent = `接続失敗: ${err.message}`;
    }
  }

  /* =========================================================================
   * Event Binding & Bootstrap
   * ========================================================================= */
  function bindEvents() {
    // null チェック: dom要素が取得できていない場合はエラーを出して継続
    Object.entries(dom).forEach(([key, el]) => {
      if (el === null) console.warn(`dom.${key} is null — HTML に id="${key}" が存在しない可能性`);
    });

    // Player Transport & Song Actions
    dom.playBtn.addEventListener('click', () => {
      if (state.playerMode === 'local') {
        ensureBgmAudioGraph();
        dom.localMediaEl.play().catch((err) => showToast(`再生エラー: ${err.message}`, 'error'));
      } else if (state.ytPlayer && typeof state.ytPlayer.playVideo === 'function') {
        state.ytPlayer.playVideo();
      }
    });

    dom.pauseBtn.addEventListener('click', () => {
      if (state.playerMode === 'local') {
        dom.localMediaEl.pause();
      } else if (state.ytPlayer && typeof state.ytPlayer.pauseVideo === 'function') {
        state.ytPlayer.pauseVideo();
      }
    });

    dom.rewindBtn.addEventListener('click', () => {
      if (state.playerMode === 'local') {
        ensureBgmAudioGraph();
        dom.localMediaEl.currentTime = 0;
        resetGuideScore();
        dom.localMediaEl.play().catch(() => {});
      } else if (state.ytPlayer && typeof state.ytPlayer.seekTo === 'function') {
        state.ytPlayer.seekTo(0, true);
        state.ytPlayer.playVideo();
      }
    });

    // Local Media Seek, Vocal Mode, & Drop Zone
    dom.localMediaEl.addEventListener('timeupdate', () => {
      if (state.isSeekingLocal || state.playerMode !== 'local') return;
      const dur = dom.localMediaEl.duration || 0;
      const cur = dom.localMediaEl.currentTime || 0;
      if (dur > 0) {
        dom.localSeekSlider.value = String(Math.round((cur / dur) * 1000));
      }
      // キー変更中は再生用音源の時間を原曲の時間に換算して表示
      dom.localTimeDisplay.textContent = `${formatMediaTime(cur * state.keyRatio)} / ${formatMediaTime(dur * state.keyRatio)}`;
    });

    dom.localMediaEl.addEventListener('error', () => {
      if (state.playerMode !== 'local' || !state.currentLocalTrack || !dom.localMediaEl.getAttribute('src')) return;
      const code = dom.localMediaEl.error ? dom.localMediaEl.error.code : 0;
      showToast(
        `音源を再生できません（エラー${code}）。データ破損の可能性があります。曲を削除して取り込み直すか、クラウドから再DLしてください。`,
        'error'
      );
    });

    // Guide timing offset (manual slider & auto calibration)
    if (dom.guideOffsetSlider) {
      dom.guideOffsetSlider.addEventListener('input', (e) => setGuideOffset(e.target.value, false));
      dom.guideOffsetSlider.addEventListener('change', (e) => setGuideOffset(e.target.value, true));
    }
    if (dom.guideAutoSyncBtn) {
      dom.guideAutoSyncBtn.addEventListener('click', autoCalibrateGuideOffset);
    }
    if (dom.guideAutoFollowToggle) {
      dom.guideAutoFollowToggle.checked = state.guideAutoFollow;
      dom.guideAutoFollowToggle.addEventListener('change', (e) => {
        state.guideAutoFollow = e.target.checked;
        try {
          localStorage.setItem(STORAGE_KEYS.GUIDE_AUTOFOLLOW, e.target.checked ? '1' : '0');
        } catch {
          // ignore
        }
      });
    }

    // Key change & note editor
    if (dom.keyDownBtn) dom.keyDownBtn.addEventListener('click', () => applyKeyShift(state.keyShift - 1));
    if (dom.keyUpBtn) dom.keyUpBtn.addEventListener('click', () => applyKeyShift(state.keyShift + 1));
    if (dom.keyResetBtn) dom.keyResetBtn.addEventListener('click', () => applyKeyShift(0));
    bindNoteEditorEvents();
    bindLyricsEvents();
    if (dom.voiceStyleToggle) {
      dom.voiceStyleToggle.addEventListener('click', () =>
        applyVoiceStyle(state.voiceStyle === 'notes' ? 'smooth' : 'notes')
      );
    }

    // Guide pitch bar rendering hooks
    dom.localMediaEl.addEventListener('play', () => {
      if (dom.localMediaEl.currentTime < 0.3) resetGuideScore();
      ensureGuideRenderLoop();
    });
    ['pause', 'seeked', 'ended'].forEach((evt) => {
      dom.localMediaEl.addEventListener(evt, () => {
        if (evt === 'seeked') state.userTimeline = [];
        if (!state.micActive) drawPitchCanvas();
      });
    });

    dom.localSeekSlider.addEventListener('input', () => {
      state.isSeekingLocal = true;
      const dur = dom.localMediaEl.duration || 0;
      const target = (Number(dom.localSeekSlider.value) / 1000) * dur;
      dom.localTimeDisplay.textContent = `${formatMediaTime(target * state.keyRatio)} / ${formatMediaTime(dur * state.keyRatio)}`;
    });

    dom.localSeekSlider.addEventListener('change', () => {
      const dur = dom.localMediaEl.duration || 0;
      if (dur > 0) {
        dom.localMediaEl.currentTime = (Number(dom.localSeekSlider.value) / 1000) * dur;
      }
      state.isSeekingLocal = false;
    });

    if (dom.vocalModeGroup) {
      dom.vocalModeGroup.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !btn.dataset.vocalMode) return;
        applyVocalMode(btn.dataset.vocalMode);
      });
    }

    dom.selectLocalFilesBtn.addEventListener('click', () => {
      dom.localFileInput.click();
    });

    dom.localFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        importLocalFiles(e.target.files);
        e.target.value = '';
      }
    });

    dom.localDropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dom.localDropZone.classList.add('drag-over');
    });

    dom.localDropZone.addEventListener('dragleave', () => {
      dom.localDropZone.classList.remove('drag-over');
    });

    dom.localDropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dom.localDropZone.classList.remove('drag-over');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        importLocalFiles(e.dataTransfer.files);
      }
    });

    dom.favoriteCurrentBtn.addEventListener('click', () => {
      if (state.currentSong) {
        toggleFavoriteSong(state.currentSong);
      }
    });

    dom.saveHistoryBtn.addEventListener('click', saveCurrentToHistory);

    // Microphone & Mixer
    dom.micToggleBtn.addEventListener('click', () => {
      if (state.micActive) {
        stopMicrophone();
        showToast('マイクをOFFにしました。', 'info');
      } else {
        startMicrophone();
      }
    });

    dom.lowLatencyToggle.addEventListener('change', (e) => {
      applyLowLatencyMode(e.target.checked);
    });

    if (dom.monitorModeGroup) {
      dom.monitorModeGroup.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !btn.dataset.monitorMode) return;
        applyMonitorMode(btn.dataset.monitorMode);
      });
    }

    dom.bgmVolumeSlider.addEventListener('input', (e) => {
      applyBgmVolume(e.target.value);
    });

    dom.micVolumeSlider.addEventListener('input', (e) => {
      applyMicVolume(e.target.value);
    });

    dom.echoSlider.addEventListener('input', (e) => {
      applyEchoLevel(e.target.value);
    });

    dom.reverbSlider.addEventListener('input', (e) => {
      applyReverbLevel(e.target.value);
    });

    // Noise gate toggle
    dom.noiseGateToggle.addEventListener('change', (e) => {
      state.noiseGateEnabled = e.target.checked;
      if (!state.noiseGateEnabled && state.noiseGateGain && state.audioCtx) {
        state.noiseGateGain.gain.setTargetAtTime(1.0, state.audioCtx.currentTime, 0.005);
        state.noiseGateOpen = false;
      }
      saveMixerPrefs();
    });

    // EQ sliders
    dom.eqLowSlider.addEventListener('input', (e) => applyEQ('low', e.target.value));
    dom.eqMidSlider.addEventListener('input', (e) => applyEQ('mid', e.target.value));
    dom.eqHighSlider.addEventListener('input', (e) => applyEQ('high', e.target.value));

    // EQ presets
    document.querySelectorAll('.eq-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyEQPreset(btn.dataset.eqPreset));
    });

    // Echo detail sliders
    dom.echoDelaySlider.addEventListener('input', (e) => applyEchoDelay(e.target.value));
    dom.echoFeedbackSlider.addEventListener('input', (e) => applyEchoFeedback(e.target.value));

    // Reverb decay slider
    dom.reverbDecaySlider.addEventListener('input', (e) => applyReverbDecay(e.target.value));

    // Recording button
    dom.recToggleBtn.addEventListener('click', () => {
      if (!state.recorder || state.recorder.state === 'inactive') {
        startRecording();
      } else {
        stopRecording();
      }
    });

    dom.voicePresetGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.preset-btn');
      if (!btn || !btn.dataset.preset) return;
      applyVoicePreset(btn.dataset.preset);
    });

    // Tabs
    dom.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetTab = btn.dataset.tab;
        dom.tabBtns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        });
        dom.tabPanels.forEach((panel) => {
          panel.classList.toggle('active', panel.id === `tab-${targetTab}`);
        });
      });
    });

    // Cloud Library
    dom.driveLoginBtn.addEventListener('click', handleDriveLoginClick);
    dom.refreshLibraryBtn.addEventListener('click', () => fetchLibrary(false));

    // Search & Direct URL
    dom.directUrlForm.addEventListener('submit', handleDirectUrlSubmit);
    dom.searchForm.addEventListener('submit', handleSearchSubmit);

    // GAS Sync & History Actions
    dom.refreshGasBtn1.addEventListener('click', () => syncFromGas(false));
    dom.refreshGasBtn2.addEventListener('click', () => syncFromGas(false));
    dom.clearHistoryBtn.addEventListener('click', clearAllHistory);
    if (dom.historyFilterGroup) {
      dom.historyFilterGroup.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !btn.dataset.historyFilter || btn.disabled) return;
        state.historyFilter = btn.dataset.historyFilter;
        renderHistory();
      });
    }

    // Settings Modal
    dom.openSettingsBtn.addEventListener('click', openSettingsModal);
    dom.closeSettingsBtn.addEventListener('click', closeSettingsModal);
    dom.cancelSettingsBtn.addEventListener('click', closeSettingsModal);
    dom.settingsForm.addEventListener('submit', handleSaveSettings);
    dom.clearSettingsBtn.addEventListener('click', handleClearSettings);
    dom.testGasBtn.addEventListener('click', handleTestGasConnection);
    dom.gasUrlInput.addEventListener('input', () => validateGasUrlInput(dom.gasUrlInput.value));
    dom.copyShareConfigBtn.addEventListener('click', handleCopyShareConfig);
    dom.importShareConfigBtn.addEventListener('click', handleImportShareConfig);

    dom.toggleApiKeyVisBtn.addEventListener('click', () => {
      const isHidden = dom.ytApiKeyInput.type === 'password';
      dom.ytApiKeyInput.type = isHidden ? 'text' : 'password';
      dom.toggleApiKeyVisBtn.textContent = isHidden ? '隠す' : '表示';
    });

    dom.settingsModal.addEventListener('click', (e) => {
      if (e.target === dom.settingsModal) {
        closeSettingsModal();
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        resizePitchCanvas();
        drawPitchCanvas();
      });
      ro.observe(dom.pitchCanvas);
    }

    window.addEventListener('resize', () => {
      resizePitchCanvas();
      drawPitchCanvas();
    });
  }

  /* =========================================================================
   * UI Shell: パネル（曲を探す / 歌詞 / ミキサー）の切替・スマホ用シート・アコーディオン
   *   PC（幅 > 1024px）: 右カラムにタブ切替で常時表示
   *   スマホ/タブレット: 縦画面は下部メニュー＋ボトムシート、横画面は右レール＋ドロワー
   * ========================================================================= */
  const UI_KEYS = { PANEL: 'gitkaraoke_dock_panel', ACC: 'gitkaraoke_acc_state' };
  const DOCK_TITLES = { songs: '🎵 曲を探す', lyrics: '📝 歌詞', mixer: '🎛️ ミキサー' };
  const ui = { panel: 'songs', sheetOpen: false, compactMq: null };

  function isCompactLayout() {
    return !!(ui.compactMq && ui.compactMq.matches);
  }

  function setDockPanel(panel) {
    if (!DOCK_TITLES[panel]) panel = 'songs';
    ui.panel = panel;
    try {
      localStorage.setItem(UI_KEYS.PANEL, panel);
    } catch {
      // ignore
    }
    document.querySelectorAll('.dock-nav-btn[data-panel]').forEach((b) => {
      const active = b.dataset.panel === panel;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.dock-panel').forEach((el) => {
      el.hidden = el.dataset.panel !== panel;
    });
    const title = document.getElementById('dockSheetTitle');
    if (title) title.textContent = DOCK_TITLES[panel];
    if (panel === 'lyrics') {
      // 表示された瞬間に現在行へスクロールさせる
      state.lyricsIndex = -2;
    }
  }

  function setDockOpen(open, fromBack = false) {
    const was = ui.sheetOpen;
    ui.sheetOpen = !!open && isCompactLayout();
    if (!was && ui.sheetOpen) pushBackLayer();
    else if (was && !ui.sheetOpen && !fromBack) popBackLayer();
    document.body.classList.toggle('dock-open', ui.sheetOpen);
    const backdrop = document.getElementById('dockBackdrop');
    if (backdrop) backdrop.hidden = !ui.sheetOpen;
    document.querySelectorAll('.dock-nav-btn[data-panel]').forEach((b) => {
      b.classList.toggle('sheet-current', ui.sheetOpen && b.dataset.panel === ui.panel);
    });
  }

  function openDockPanel(panel) {
    setDockPanel(panel);
    if (isCompactLayout()) {
      setDockOpen(true);
    } else {
      const nav = document.getElementById('dockNav');
      if (nav && nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  function closeDockIfCompact() {
    if (ui.sheetOpen) setDockOpen(false);
  }

  function initUiShell() {
    ui.compactMq = window.matchMedia('(max-width: 1024px)');
    let saved = 'songs';
    try {
      saved = localStorage.getItem(UI_KEYS.PANEL) || 'songs';
    } catch {
      // ignore
    }
    setDockPanel(saved);
    setDockOpen(false);

    const nav = document.getElementById('dockNav');
    if (nav) {
      nav.addEventListener('click', (e) => {
        const btn = e.target.closest('.dock-nav-btn');
        if (!btn) return;
        if (btn.dataset.action === 'settings') {
          if (ui.sheetOpen) {
            // シート用に積んだ「戻る」履歴を設定画面にそのまま引き継ぐ
            setDockOpen(false, true);
            openSettingsModal({ reuseLayer: true });
          } else {
            openSettingsModal();
          }
          return;
        }
        const panel = btn.dataset.panel;
        if (isCompactLayout() && ui.sheetOpen && ui.panel === panel) {
          setDockOpen(false);
        } else {
          openDockPanel(panel);
        }
      });
    }
    document.querySelectorAll('[data-open-panel]').forEach((btn) => {
      btn.addEventListener('click', () => openDockPanel(btn.dataset.openPanel));
    });
    const closeBtn = document.getElementById('dockCloseBtn');
    if (closeBtn) closeBtn.addEventListener('click', () => setDockOpen(false));
    const backdrop = document.getElementById('dockBackdrop');
    if (backdrop) backdrop.addEventListener('click', () => setDockOpen(false));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ui.sheetOpen && dom.settingsModal.hidden) setDockOpen(false);
    });
    const onLayoutChange = () => {
      if (!isCompactLayout()) setDockOpen(false);
      resizePitchCanvas();
      drawPitchCanvas();
    };
    if (ui.compactMq.addEventListener) ui.compactMq.addEventListener('change', onLayoutChange);
    else if (ui.compactMq.addListener) ui.compactMq.addListener(onLayoutChange);
    window.addEventListener('orientationchange', () => setTimeout(onLayoutChange, 250));

    // アコーディオンの開閉状態を記憶
    let accState = {};
    try {
      accState = JSON.parse(localStorage.getItem(UI_KEYS.ACC) || '{}') || {};
    } catch {
      accState = {};
    }
    document.querySelectorAll('details.acc[data-acc]').forEach((d) => {
      const key = d.dataset.acc;
      if (typeof accState[key] === 'boolean') d.open = accState[key];
      d.addEventListener('toggle', () => {
        accState[key] = d.open;
        try {
          localStorage.setItem(UI_KEYS.ACC, JSON.stringify(accState));
        } catch {
          // ignore
        }
      });
    });
  }

  /* =========================================================================
   * 全画面（Phase 9）: YouTube の全画面ではなく、動画＋字幕を含む .video-wrapper を全画面化
   *   Fullscreen API 非対応（iPhone Safari）は CSS の「疑似全画面」で代替
   * ========================================================================= */
  const FS_IDLE_MS = 3000;
  const FS_FIRST_SHOW_MS = 6000;
  const fsState = { idleTimer: 0, hintShown: false };

  function nativeFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function canNativeFullscreen() {
    const el = dom.videoWrapper;
    return Boolean(
      el && (el.requestFullscreen || el.webkitRequestFullscreen) && (document.fullscreenEnabled || document.webkitFullscreenEnabled)
    );
  }

  function isStageFullscreen() {
    return nativeFullscreenElement() === dom.videoWrapper || dom.videoWrapper.classList.contains('pseudo-fullscreen');
  }

  async function enterStageFullscreen() {
    const el = dom.videoWrapper;
    if (canNativeFullscreen()) {
      try {
        if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
        else el.webkitRequestFullscreen();
        try {
          if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape');
        } catch {
          // 端末・ブラウザが向きの固定に未対応なら無視
        }
        return;
      } catch (err) {
        console.warn('requestFullscreen failed, fallback to pseudo:', err);
      }
    }
    // 疑似全画面（iPhone など）
    el.classList.add('pseudo-fullscreen');
    pushBackLayer();
    onStageFullscreenChange();
    if (!fsState.hintShown) {
      fsState.hintShown = true;
      showToast('横向きにすると大きく表示できます（ホーム画面に追加したアプリならアドレスバーも消えます）。', 'info');
    }
  }

  function exitPseudoFullscreen(fromBack = false) {
    if (!dom.videoWrapper.classList.contains('pseudo-fullscreen')) return;
    dom.videoWrapper.classList.remove('pseudo-fullscreen');
    if (!fromBack) popBackLayer();
    onStageFullscreenChange();
  }

  function exitStageFullscreen() {
    if (nativeFullscreenElement()) {
      try {
        if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
      } catch {
        // ignore
      }
      if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } else {
      exitPseudoFullscreen(false);
    }
  }

  function onStageFullscreenChange() {
    const on = isStageFullscreen();
    document.body.classList.toggle('is-fullscreen', on);
    setBtnLabel(dom.fullscreenBtn, on ? '🗗' : '⛶', on ? '全画面を終了' : '全画面');
    if (on) showFsControls(FS_FIRST_SHOW_MS);
    // レイアウトが変わるので字幕の文字サイズ合わせ・音程バーを再計算
    setTimeout(() => {
      window.dispatchEvent(new Event('resize'));
    }, 120);
  }

  function showFsControls(ms = FS_IDLE_MS) {
    if (!isStageFullscreen()) return;
    dom.videoWrapper.classList.add('fs-active');
    clearTimeout(fsState.idleTimer);
    fsState.idleTimer = setTimeout(() => dom.videoWrapper.classList.remove('fs-active'), typeof ms === 'number' ? ms : FS_IDLE_MS);
  }

  function isPlaybackPlaying() {
    if (state.playerMode === 'local') return Boolean(dom.localMediaEl && !dom.localMediaEl.paused && !dom.localMediaEl.ended);
    try {
      return Boolean(state.ytPlayer && state.ytPlayer.getPlayerState && state.ytPlayer.getPlayerState() === 1);
    } catch {
      return false;
    }
  }

  function initStageFullscreen() {
    if (!dom.videoWrapper || !dom.fullscreenBtn) return;
    dom.fullscreenBtn.addEventListener('click', () => (isStageFullscreen() ? exitStageFullscreen() : enterStageFullscreen()));
    ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, onStageFullscreenChange));
    dom.fsExitBtn.addEventListener('click', exitStageFullscreen);
    // 操作バーが隠れていても戻れるよう、常に表示する小さな ✕（スマホの上端はステータスバーでタップできないことがある）
    const mini = document.getElementById('fsExitMini');
    if (mini) mini.addEventListener('click', exitStageFullscreen);
    dom.fsPlayBtn.addEventListener('click', () => (isPlaybackPlaying() ? dom.pauseBtn.click() : dom.playBtn.click()));
    dom.fsRewindBtn.addEventListener('click', () => dom.rewindBtn.click());
    dom.fsMicBtn.addEventListener('click', () => dom.micToggleBtn.click());
    dom.fsControls.addEventListener('click', (e) => {
      const b = e.target.closest('[data-fs-lyrics]');
      if (b && state.lyrics) setLyricsOffset(state.lyricsOffset + Number(b.dataset.fsLyrics));
      showFsControls();
    });
    ['pointerdown', 'pointermove'].forEach((ev) => {
      dom.fsHotzone.addEventListener(ev, showFsControls);
      dom.fsControls.addEventListener(ev, showFsControls);
    });
    // ローカル動画/ジャケット部分のタップでも操作バーを出す（YouTube iframe 上のタップは取れない）
    dom.localMediaStage.addEventListener('pointerdown', showFsControls);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && dom.videoWrapper.classList.contains('pseudo-fullscreen')) exitPseudoFullscreen(false);
    });
  }

  /* =========================================================================
   * マイリスト（Phase 10）: 端末保存のリスト・追加先の選択・連続再生（キュー）・書き出し/取り込み
   * ========================================================================= */
  const MYLIST_MAX_LISTS = 50;
  const MYLIST_MAX_ITEMS = 300;
  let mylists = [];
  let mylistView = ''; // '' = 一覧, それ以外 = 表示中のリスト id
  let pickerItem = null;
  let queue = null; // { listId, keys: [...], pos, shuffle }
  let queueLoading = false;

  function loadMylists() {
    const data = loadJson(STORAGE_KEYS.MYLISTS, []);
    mylists = Array.isArray(data) ? data.filter((l) => l && l.id && Array.isArray(l.items)) : [];
  }

  function saveMylists() {
    saveJson(STORAGE_KEYS.MYLISTS, mylists);
  }

  function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  function mylistItemFromSong(song) {
    return {
      key: `yt:${song.videoId}`,
      type: 'yt',
      videoId: song.videoId,
      title: song.title || `YouTube動画 (${song.videoId})`,
      channelTitle: song.channelTitle || 'YouTube',
      thumbnail: song.thumbnail || getThumbnailUrl(song.videoId),
    };
  }

  function mylistItemFromLocal(track) {
    return {
      key: `local:${track.id}`,
      type: 'local',
      trackId: track.id,
      title: track.title,
      mimeType: track.mimeType || '',
    };
  }

  function currentMylistItem() {
    if (state.playerMode === 'local' && state.currentLocalTrack) return mylistItemFromLocal(state.currentLocalTrack);
    if (state.currentSong) return mylistItemFromSong(state.currentSong);
    return null;
  }

  function findMylist(id) {
    return mylists.find((l) => l.id === id) || null;
  }

  function createMylist(name) {
    const trimmed = String(name || '').trim().slice(0, 40);
    if (!trimmed) {
      showToast('リスト名を入力してください。', 'error');
      return null;
    }
    if (mylists.length >= MYLIST_MAX_LISTS) {
      showToast(`リストは最大 ${MYLIST_MAX_LISTS} 個までです。`, 'error');
      return null;
    }
    const now = new Date().toISOString();
    const list = { id: newId('l'), name: uniqueListName(trimmed), createdAt: now, updatedAt: now, items: [] };
    mylists.unshift(list);
    saveMylists();
    renderMylists();
    return list;
  }

  function uniqueListName(name) {
    if (!mylists.some((l) => l.name === name)) return name;
    let n = 2;
    while (mylists.some((l) => l.name === `${name} (${n})`)) n += 1;
    return `${name} (${n})`;
  }

  function addItemToList(list, item) {
    if (!list || !item) return false;
    if (list.items.some((x) => x.key === item.key)) {
      showToast(`「${list.name}」には既に入っています。`, 'info');
      return false;
    }
    if (list.items.length >= MYLIST_MAX_ITEMS) {
      showToast(`1つのリストは最大 ${MYLIST_MAX_ITEMS} 曲までです。`, 'error');
      return false;
    }
    list.items.push({ ...item, addedAt: new Date().toISOString() });
    list.updatedAt = new Date().toISOString();
    saveMylists();
    renderMylists();
    return true;
  }

  function removeItemFromList(list, key) {
    const before = list.items.length;
    list.items = list.items.filter((x) => x.key !== key);
    if (list.items.length !== before) {
      list.updatedAt = new Date().toISOString();
      saveMylists();
      renderMylists();
    }
  }

  /* ---- 追加先を選ぶ画面 ---- */
  function openMylistPicker(item) {
    if (!item) return;
    pickerItem = item;
    dom.mylistPickerSong.textContent = item.type === 'local' ? `📁 ${item.title}` : `🎬 ${item.title}`;
    dom.mylistPickerNewName.value = '';
    renderMylistPicker();
    if (dom.mylistPicker.hidden) {
      dom.mylistPicker.hidden = false;
      pushBackLayer();
    }
  }

  function closeMylistPicker(fromBack = false) {
    if (dom.mylistPicker.hidden) return;
    dom.mylistPicker.hidden = true;
    pickerItem = null;
    if (fromBack !== true) popBackLayer();
  }

  function renderMylistPicker() {
    const box = dom.mylistPickerLists;
    box.innerHTML = '';
    if (!mylists.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent = 'リストはまだありません。下で名前を入れて作成してください。';
      box.appendChild(empty);
      return;
    }
    mylists.forEach((list) => {
      const has = Boolean(pickerItem && list.items.some((x) => x.key === pickerItem.key));
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mylist-picker-row${has ? ' checked' : ''}`;
      const mark = document.createElement('span');
      mark.className = 'mylist-check';
      mark.textContent = has ? '✓' : '＋';
      const name = document.createElement('span');
      name.className = 'mylist-picker-name';
      name.textContent = list.name;
      const count = document.createElement('span');
      count.className = 'count-badge';
      count.textContent = String(list.items.length);
      btn.append(mark, name, count);
      btn.addEventListener('click', () => {
        if (!pickerItem) return;
        if (has) {
          removeItemFromList(list, pickerItem.key);
          showToast(`「${list.name}」から外しました。`, 'info');
        } else if (addItemToList(list, pickerItem)) {
          showToast(`「${list.name}」に追加しました。`, 'success');
        }
        renderMylistPicker();
      });
      box.appendChild(btn);
    });
  }

  /* ---- 一覧・詳細 ---- */
  function renderMylists() {
    if (!dom.mylistIndexList) return;
    dom.mylistCountBadge.textContent = String(mylists.length);
    const list = mylistView ? findMylist(mylistView) : null;
    if (mylistView && !list) mylistView = '';
    dom.mylistIndexView.hidden = Boolean(list);
    dom.mylistDetailView.hidden = !list;
    if (list) renderMylistDetail(list);
    else renderMylistIndex();
    if (dom.mylistPicker && !dom.mylistPicker.hidden) renderMylistPicker();
    updateQueueUI();
  }

  function renderMylistIndex() {
    const box = dom.mylistIndexList;
    box.innerHTML = '';
    if (!mylists.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent = '「＋ 新しいリスト」で作成するか、各曲の「＋」ボタンから追加してください。';
      box.appendChild(empty);
      return;
    }
    mylists.forEach((list) => {
      const item = document.createElement('div');
      item.className = 'song-item mylist-row';
      const thumb = document.createElement('div');
      thumb.className = 'song-thumb mylist-thumb';
      const firstYt = list.items.find((x) => x.type === 'yt');
      if (firstYt) {
        const img = document.createElement('img');
        img.src = firstYt.thumbnail || getThumbnailUrl(firstYt.videoId);
        img.alt = '';
        img.loading = 'lazy';
        thumb.appendChild(img);
      } else {
        thumb.textContent = '📃';
      }
      const info = document.createElement('div');
      info.className = 'song-info';
      const title = document.createElement('div');
      title.className = 'song-title';
      title.textContent = list.name;
      const sub = document.createElement('div');
      sub.className = 'song-sub';
      sub.textContent = `${list.items.length} 曲`;
      if (queue && queue.listId === list.id) {
        const tag = document.createElement('span');
        tag.className = 'history-tag lyrics-badge';
        tag.textContent = '▶ 再生中';
        sub.appendChild(tag);
      }
      info.append(title, sub);
      const actions = document.createElement('div');
      actions.className = 'song-item-actions';
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'btn btn-xs btn-primary';
      play.textContent = '▶';
      play.title = '最初から再生';
      play.disabled = !list.items.length;
      play.addEventListener('click', (e) => {
        e.stopPropagation();
        startQueue(list.id, false);
      });
      actions.appendChild(play);
      item.append(thumb, info, actions);
      item.addEventListener('click', () => {
        mylistView = list.id;
        renderMylists();
      });
      box.appendChild(item);
    });
  }

  function renderMylistDetail(list) {
    dom.mylistDetailName.textContent = list.name;
    dom.mylistDetailName.hidden = !dom.mylistRenameForm.hidden;
    dom.mylistPlayBtn.disabled = !list.items.length;
    dom.mylistShuffleBtn.disabled = list.items.length < 2;
    dom.mylistAutoNextToggle.checked = isQueueAutoNext();
    const box = dom.mylistItems;
    box.innerHTML = '';
    if (!list.items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-msg';
      empty.textContent = '曲がありません。検索・お気に入り・履歴・ローカルの各曲の「＋」から追加できます。';
      box.appendChild(empty);
      return;
    }
    const localIds = new Set(state.localTracks.map((t) => t.id));
    list.items.forEach((it, idx) => {
      const row = document.createElement('div');
      row.className = 'song-item';
      const current = queue && queue.listId === list.id && queue.keys[queue.pos] === it.key;
      if (current) row.classList.add('mylist-current');
      let thumb;
      if (it.type === 'yt') {
        thumb = document.createElement('img');
        thumb.className = 'song-thumb';
        thumb.src = it.thumbnail || getThumbnailUrl(it.videoId);
        thumb.alt = '';
        thumb.loading = 'lazy';
      } else {
        thumb = document.createElement('div');
        thumb.className = 'song-thumb mylist-thumb';
        thumb.textContent = (it.mimeType || '').startsWith('video/') ? '🎬' : '🎵';
      }
      const info = document.createElement('div');
      info.className = 'song-info';
      const title = document.createElement('div');
      title.className = 'song-title';
      title.textContent = `${idx + 1}. ${it.title}`;
      const sub = document.createElement('div');
      sub.className = 'song-sub';
      const missing = it.type === 'local' && !localIds.has(it.trackId);
      sub.textContent = it.type === 'local' ? (missing ? '📁 端末に音源がありません' : '📁 ローカル音源') : it.channelTitle || 'YouTube';
      const badge = createLyricsBadge(it.key);
      if (badge) sub.appendChild(badge);
      info.append(title, sub);
      const actions = document.createElement('div');
      actions.className = 'song-item-actions';
      const mk = (text, tip, fn, cls = 'btn-secondary') => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `btn btn-xs ${cls}`;
        b.textContent = text;
        b.title = tip;
        b.addEventListener('click', fn);
        actions.appendChild(b);
        return b;
      };
      const play = mk('▶', 'ここから再生', () => startQueue(list.id, false, it.key), 'btn-primary');
      play.disabled = missing;
      mk('▲', '上へ', () => moveListItem(list, idx, -1)).disabled = idx === 0;
      mk('▼', '下へ', () => moveListItem(list, idx, 1)).disabled = idx === list.items.length - 1;
      mk('🗑', 'リストから外す', () => removeItemFromList(list, it.key), 'btn-danger-outline');
      row.append(thumb, info, actions);
      box.appendChild(row);
    });
  }

  function moveListItem(list, idx, dir) {
    const j = idx + dir;
    if (j < 0 || j >= list.items.length) return;
    const [x] = list.items.splice(idx, 1);
    list.items.splice(j, 0, x);
    list.updatedAt = new Date().toISOString();
    saveMylists();
    renderMylists();
  }

  /* ---- 連続再生（キュー） ---- */
  function isQueueAutoNext() {
    return localStorage.getItem(STORAGE_KEYS.QUEUE_AUTONEXT) !== '0';
  }

  function shuffled(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function startQueue(listId, shuffle, startKey = '') {
    const list = findMylist(listId);
    if (!list || !list.items.length) return;
    const localIds = new Set(state.localTracks.map((t) => t.id));
    let keys = list.items.filter((x) => x.type !== 'local' || localIds.has(x.trackId)).map((x) => x.key);
    if (!keys.length) {
      showToast('再生できる曲がありません（ローカル音源が端末にありません）。', 'error');
      return;
    }
    if (shuffle) {
      keys = shuffled(keys);
      if (startKey) keys = [startKey, ...keys.filter((k) => k !== startKey)];
    }
    const pos = startKey ? Math.max(0, keys.indexOf(startKey)) : 0;
    queue = { listId, keys, pos, shuffle: Boolean(shuffle) };
    playQueuePos(pos);
  }

  function playQueuePos(pos) {
    if (!queue) return false;
    const list = findMylist(queue.listId);
    if (!list) {
      clearQueue();
      return false;
    }
    // 削除された曲・端末に無いローカル音源は飛ばす
    const localIds = new Set(state.localTracks.map((t) => t.id));
    for (let p = pos; p < queue.keys.length; p++) {
      const it = list.items.find((x) => x.key === queue.keys[p]);
      if (!it || (it.type === 'local' && !localIds.has(it.trackId))) continue;
      queue.pos = p;
      queueLoading = true;
      try {
        if (it.type === 'local') loadLocalTrack(it.trackId);
        else loadSong(it);
      } finally {
        queueLoading = false;
      }
      renderMylists();
      return true;
    }
    showToast(`「${list.name}」を最後まで再生しました。`, 'info');
    clearQueue();
    return false;
  }

  /** キューの次の曲（終了画面の候補用）。無ければ null */
  function peekQueueNext() {
    if (!queue) return null;
    const list = findMylist(queue.listId);
    if (!list) return null;
    const localIds = new Set(state.localTracks.map((t) => t.id));
    for (let p = queue.pos + 1; p < queue.keys.length; p++) {
      const it = list.items.find((x) => x.key === queue.keys[p]);
      if (it && (it.type !== 'local' || localIds.has(it.trackId))) return { item: it, pos: p, list };
    }
    return null;
  }

  function clearQueue() {
    if (!queue) return;
    queue = null;
    renderMylists();
  }

  function updateQueueUI() {
    if (!dom.queueBar) return;
    const list = queue ? findMylist(queue.listId) : null;
    dom.queueBar.hidden = !list;
    if (!list) return;
    dom.queueInfo.textContent = `📃 ${list.name} ${queue.pos + 1}/${queue.keys.length}${queue.shuffle ? ' 🔀' : ''}`;
    dom.queuePrevBtn.disabled = queue.pos <= 0;
    dom.queueNextBtn.disabled = !peekQueueNext();
  }

  /* ---- 書き出し / 取り込み ---- */
  async function exportMylist(list) {
    const prefs = loadLyricsPrefs();
    const payload = {
      app: 'GitKaraoke',
      type: 'mylists',
      version: 1,
      lists: [
        {
          name: list.name,
          items: list.items.map((it) => {
            const p = prefs[it.key];
            return p ? { ...it, lyrics: { id: p.id, offset: p.offset, trackName: p.trackName, artistName: p.artistName } } : it;
          }),
        },
      ],
    };
    const text = JSON.stringify(payload);
    try {
      await navigator.clipboard.writeText(text);
      showToast(`「${list.name}」をコピーしました。別の端末の「📥 取り込み」に貼り付けてください。`, 'success');
    } catch {
      // クリップボードが使えない場合は取り込み欄に表示して手動コピー
      mylistView = '';
      renderMylists();
      dom.mylistImportBox.hidden = false;
      dom.mylistImportText.value = text;
      dom.mylistImportText.select();
      showToast('自動コピーできなかったため、表示したテキストを手動でコピーしてください。', 'info');
    }
  }

  function importMylists(text) {
    let data;
    try {
      data = JSON.parse(String(text || '').trim());
    } catch {
      showToast('取り込めませんでした（「📤 書き出し」でコピーしたテキストを貼り付けてください）。', 'error');
      return;
    }
    const lists = data && data.type === 'mylists' && Array.isArray(data.lists) ? data.lists : null;
    if (!lists) {
      showToast('マイリストのデータではありません。', 'error');
      return;
    }
    let added = 0;
    lists.forEach((l) => {
      if (mylists.length >= MYLIST_MAX_LISTS) return;
      const now = new Date().toISOString();
      const items = (Array.isArray(l.items) ? l.items : [])
        .filter((it) => it && (it.type === 'yt' ? /^[\w-]{11}$/.test(it.videoId || '') : it.type === 'local' && it.trackId))
        .slice(0, MYLIST_MAX_ITEMS)
        .map((it) => {
          const key = it.type === 'yt' ? `yt:${it.videoId}` : `local:${it.trackId}`;
          if (it.lyrics && it.lyrics.id && !getLyricsPref(key)) {
            setLyricsPref(key, { ...it.lyrics, synced: true });
          }
          const clean = {
            key,
            type: it.type,
            title: String(it.title || '').slice(0, 200),
            addedAt: it.addedAt || now,
          };
          if (it.type === 'yt') {
            clean.videoId = it.videoId;
            clean.channelTitle = String(it.channelTitle || 'YouTube').slice(0, 200);
            clean.thumbnail = getThumbnailUrl(it.videoId);
          } else {
            clean.trackId = String(it.trackId);
            clean.mimeType = String(it.mimeType || '');
          }
          return clean;
        });
      mylists.unshift({ id: newId('l'), name: uniqueListName(String(l.name || '取り込んだリスト').slice(0, 40)), createdAt: now, updatedAt: now, items });
      added += 1;
    });
    saveMylists();
    dom.mylistImportText.value = '';
    dom.mylistImportBox.hidden = true;
    renderMylists();
    showToast(`${added} 件のリストを取り込みました。`, 'success');
  }

  function initMylists() {
    loadMylists();
    dom.mylistNewBtn.addEventListener('click', () => {
      dom.mylistNewForm.hidden = !dom.mylistNewForm.hidden;
      if (!dom.mylistNewForm.hidden) dom.mylistNewName.focus();
    });
    dom.mylistNewForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (createMylist(dom.mylistNewName.value)) {
        dom.mylistNewName.value = '';
        dom.mylistNewForm.hidden = true;
      }
    });
    dom.mylistImportToggleBtn.addEventListener('click', () => {
      dom.mylistImportBox.hidden = !dom.mylistImportBox.hidden;
    });
    dom.mylistImportBtn.addEventListener('click', () => importMylists(dom.mylistImportText.value));
    dom.mylistBackBtn.addEventListener('click', () => {
      mylistView = '';
      dom.mylistRenameForm.hidden = true;
      renderMylists();
    });
    dom.mylistPlayBtn.addEventListener('click', () => startQueue(mylistView, false));
    dom.mylistShuffleBtn.addEventListener('click', () => startQueue(mylistView, true));
    dom.mylistAutoNextToggle.addEventListener('change', (e) => {
      localStorage.setItem(STORAGE_KEYS.QUEUE_AUTONEXT, e.target.checked ? '1' : '0');
    });
    dom.mylistRenameBtn.addEventListener('click', () => {
      const list = findMylist(mylistView);
      if (!list) return;
      dom.mylistRenameForm.hidden = !dom.mylistRenameForm.hidden;
      dom.mylistDetailName.hidden = !dom.mylistRenameForm.hidden;
      dom.mylistRenameInput.value = list.name;
      if (!dom.mylistRenameForm.hidden) dom.mylistRenameInput.focus();
    });
    dom.mylistRenameForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const list = findMylist(mylistView);
      const name = dom.mylistRenameInput.value.trim().slice(0, 40);
      if (!list || !name) return;
      list.name = name === list.name ? name : uniqueListName(name);
      list.updatedAt = new Date().toISOString();
      saveMylists();
      dom.mylistRenameForm.hidden = true;
      renderMylists();
    });
    dom.mylistExportBtn.addEventListener('click', () => {
      const list = findMylist(mylistView);
      if (list) exportMylist(list);
    });
    // 削除は 2 回押し（1回目で確認表示、4秒で元に戻る）
    let delArmTimer = 0;
    dom.mylistDeleteBtn.addEventListener('click', () => {
      const list = findMylist(mylistView);
      if (!list) return;
      if (!dom.mylistDeleteBtn.classList.contains('armed')) {
        dom.mylistDeleteBtn.classList.add('armed');
        dom.mylistDeleteBtn.textContent = 'もう一度押すと削除';
        clearTimeout(delArmTimer);
        delArmTimer = setTimeout(() => {
          dom.mylistDeleteBtn.classList.remove('armed');
          dom.mylistDeleteBtn.textContent = '🗑 削除';
        }, 4000);
        return;
      }
      clearTimeout(delArmTimer);
      dom.mylistDeleteBtn.classList.remove('armed');
      dom.mylistDeleteBtn.textContent = '🗑 削除';
      mylists = mylists.filter((l) => l.id !== list.id);
      if (queue && queue.listId === list.id) queue = null;
      saveMylists();
      mylistView = '';
      renderMylists();
      showToast(`「${list.name}」を削除しました。`, 'info');
    });
    dom.mylistPickerClose.addEventListener('click', () => closeMylistPicker());
    dom.mylistPicker.addEventListener('click', (e) => {
      if (e.target === dom.mylistPicker) closeMylistPicker();
    });
    dom.mylistPickerNewForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const list = createMylist(dom.mylistPickerNewName.value);
      if (list && pickerItem && addItemToList(list, pickerItem)) {
        showToast(`「${list.name}」を作成して追加しました。`, 'success');
      }
      dom.mylistPickerNewName.value = '';
      renderMylistPicker();
    });
    dom.addToMylistBtn.addEventListener('click', () => openMylistPicker(currentMylistItem()));
    dom.queuePrevBtn.addEventListener('click', () => {
      if (!queue) return;
      // 前の再生可能な曲を探す
      const list = findMylist(queue.listId);
      const localIds = new Set(state.localTracks.map((t) => t.id));
      for (let p = queue.pos - 1; p >= 0; p--) {
        const it = list && list.items.find((x) => x.key === queue.keys[p]);
        if (it && (it.type !== 'local' || localIds.has(it.trackId))) {
          playQueuePos(p);
          return;
        }
      }
    });
    dom.queueNextBtn.addEventListener('click', () => {
      const next = peekQueueNext();
      if (next) playQueuePos(next.pos);
    });
    dom.queueStopBtn.addEventListener('click', clearQueue);
    renderMylists();
  }

  /* =========================================================================
   * 再生終了後の画面（Phase 11）: もう一度 / 次の曲の候補 2 件 / マイリストは自動で次へ
   * ========================================================================= */
  const END_AUTONEXT_SEC = 10;
  const sessionPlayed = new Set(); // このセッションで再生した曲キー（候補で後回しにする）
  const endState = { timer: 0, remain: 0 };

  function currentSongKey() {
    return getCurrentSongKey();
  }

  /** 候補: マイリスト再生中は「リストの次」→ 履歴（新しい順・今回未再生を優先）→ お気に入り */
  function buildEndCandidates() {
    const out = [];
    const used = new Set([currentSongKey()]);
    const next = peekQueueNext();
    if (next) {
      out.push({ item: next.item, label: `次: ${next.list.name}`, queuePos: next.pos });
      used.add(next.item.key);
    }
    const pool = [];
    state.localHistory.forEach((e) => e && e.videoId && pool.push(mylistItemFromSong(e)));
    state.favorites.forEach((e) => e && e.videoId && pool.push(mylistItemFromSong(e)));
    const fresh = pool.filter((x) => !sessionPlayed.has(x.key));
    const played = pool.filter((x) => sessionPlayed.has(x.key));
    for (const it of [...fresh, ...played]) {
      if (out.length >= 2) break;
      if (used.has(it.key)) continue;
      used.add(it.key);
      out.push({ item: it, label: '履歴から', queuePos: null });
    }
    return out;
  }

  function playEndCandidate(c) {
    hideEndScreen();
    if (c.queuePos !== null && c.queuePos !== undefined && queue) {
      playQueuePos(c.queuePos);
    } else if (c.item.type === 'local') {
      loadLocalTrack(c.item.trackId);
    } else {
      loadSong(c.item);
    }
  }

  function isRecording() {
    return Boolean(state.recorder && state.recorder.state === 'recording');
  }

  function showEndScreen() {
    if (!dom.endScreen) return;
    stopEndCountdown();
    const cands = buildEndCandidates();
    dom.endCards.innerHTML = '';
    cands.forEach((c, i) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'end-card';
      const thumb = document.createElement('div');
      thumb.className = 'end-thumb';
      if (c.item.type === 'yt') {
        const img = document.createElement('img');
        img.src = c.item.thumbnail || getThumbnailUrl(c.item.videoId);
        img.alt = '';
        thumb.appendChild(img);
      } else {
        thumb.textContent = '🎵';
      }
      const label = document.createElement('span');
      label.className = 'end-label';
      label.textContent = c.label;
      thumb.appendChild(label);
      const title = document.createElement('span');
      title.className = 'end-card-title';
      title.textContent = c.item.title;
      card.append(thumb, title);
      if (i === 0) card.dataset.first = '1';
      card.addEventListener('click', () => playEndCandidate(c));
      dom.endCards.appendChild(card);
    });
    if (!cands.length) {
      const msg = document.createElement('div');
      msg.className = 'end-empty';
      msg.textContent = '履歴やマイリストの曲がここに表示されます';
      dom.endCards.appendChild(msg);
    }
    dom.endScreen.hidden = false;
    // マイリスト再生中は自動で次へ（録音中は自動では進まない）
    if (cands[0] && cands[0].queuePos !== null && isQueueAutoNext() && !isRecording()) {
      startEndCountdown(cands[0]);
    }
  }

  function startEndCountdown(c) {
    const card = dom.endCards.querySelector('[data-first="1"]');
    const badge = document.createElement('span');
    badge.className = 'end-countdown';
    if (card) card.querySelector('.end-thumb').appendChild(badge);
    endState.remain = END_AUTONEXT_SEC;
    const tick = () => {
      badge.textContent = `${endState.remain}秒後に再生`;
      if (endState.remain <= 0) {
        stopEndCountdown();
        playEndCandidate(c);
        return;
      }
      endState.remain -= 1;
      endState.timer = setTimeout(tick, 1000);
    };
    tick();
  }

  function stopEndCountdown() {
    clearTimeout(endState.timer);
    endState.timer = 0;
    if (dom.endCards) dom.endCards.querySelectorAll('.end-countdown').forEach((b) => b.remove());
  }

  function hideEndScreen() {
    stopEndCountdown();
    if (dom.endScreen) dom.endScreen.hidden = true;
  }

  function initEndScreen() {
    if (!dom.endScreen) return;
    dom.endReplayBtn.addEventListener('click', () => {
      hideEndScreen();
      dom.rewindBtn.click();
    });
    dom.endCloseBtn.addEventListener('click', hideEndScreen);
    dom.localMediaEl.addEventListener('ended', () => {
      if (state.playerMode === 'local') showEndScreen();
    });
    dom.localMediaEl.addEventListener('play', hideEndScreen);
  }

  /* =========================================================================
   * BGM EQ（ローカル音源のみ。YouTube の音は iframe 内のため加工できない）
   * ========================================================================= */
  const BGM_EQ_BANDS = [
    { freq: 60, type: 'lowshelf' },
    { freq: 250, type: 'peaking', q: 1.0 },
    { freq: 1000, type: 'peaking', q: 1.0 },
    { freq: 3500, type: 'peaking', q: 1.0 },
    { freq: 10000, type: 'highshelf' },
  ];
  // dB: [60Hz, 250Hz, 1kHz, 3.5kHz, 10kHz]
  const BGM_EQ_PRESETS = {
    flat: [0, 0, 0, 0, 0],
    bass: [6, 3, 0, 0, 1], // 低音強調
    vocalDown: [0, 0, -2, -6, -1], // 歌声の残り低減（ボーカルカットと併用向け）
    clear: [0, -4, 0, 2, 3], // こもり解消
    loudness: [5, 2, 0, 1, 4], // 小音量向け（ラウドネス補正）
    soft: [0, 0, 0, -3, -6], // 高音を抑える（耳あたりを柔らかく）
  };
  const bgmEq = (() => {
    const saved = loadJson(STORAGE_KEYS.BGM_EQ, null);
    const gains =
      saved && Array.isArray(saved.gains) && saved.gains.length === 5
        ? saved.gains.map((g) => Math.max(-12, Math.min(12, Math.round(Number(g) || 0))))
        : [0, 0, 0, 0, 0];
    return { gains, preset: (saved && saved.preset) || 'flat' };
  })();

  function applyBgmEq({ save = true } = {}) {
    bgmEq.gains.forEach((g, i) => {
      const slider = document.getElementById(`bgmEq${i}Slider`);
      const value = document.getElementById(`bgmEq${i}Value`);
      if (slider) slider.value = String(g);
      if (value) value.textContent = `${g > 0 ? '+' : ''}${g}dB`;
      const node = state.bgmEqNodes && state.bgmEqNodes[i];
      if (node && state.bgmAudioCtx) node.gain.setTargetAtTime(g, state.bgmAudioCtx.currentTime, 0.03);
    });
    document.querySelectorAll('.bgm-eq-preset-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.bgmEq === bgmEq.preset);
    });
    if (save) saveJson(STORAGE_KEYS.BGM_EQ, { gains: bgmEq.gains, preset: bgmEq.preset });
  }

  function updateBgmEqAvailability() {
    const notice = document.getElementById('bgmEqNotice');
    if (notice) notice.hidden = state.playerMode === 'local' || !state.currentSong;
  }

  function initBgmEq() {
    document.querySelectorAll('.bgm-eq-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const g = BGM_EQ_PRESETS[btn.dataset.bgmEq];
        if (!g) return;
        bgmEq.gains = g.slice();
        bgmEq.preset = btn.dataset.bgmEq;
        applyBgmEq();
      });
    });
    document.querySelectorAll('.bgm-eq-slider').forEach((sl) => {
      sl.addEventListener('input', () => {
        const i = Number(sl.dataset.band);
        bgmEq.gains[i] = Math.round(Number(sl.value) || 0);
        // 手で動かしたらプリセット表示を外す（一致すればそのプリセットを点灯）
        const match = Object.entries(BGM_EQ_PRESETS).find(([, g]) => g.every((v, j) => v === bgmEq.gains[j]));
        bgmEq.preset = match ? match[0] : 'custom';
        applyBgmEq();
      });
    });
    applyBgmEq({ save: false });
    updateBgmEqAvailability();
  }

  function init() {
    document.body.classList.toggle('no-guide', !FEATURE_GUIDE);
    // ビルドバージョンをフッターに表示
    // GitHub Pages上ではAPIから最新コミットを取得、ローカルはmetaタグの値を使用
    const buildMeta = document.querySelector('meta[name="build-version"]');
    const metaVersion = buildMeta ? buildMeta.getAttribute('content') : 'dev';
    const footer = document.getElementById('buildFooter');

    function showBuildVersion(text) {
      if (footer) footer.textContent = `build: ${text}`;
    }

    showBuildVersion(metaVersion);

    // GitHub Pages の場合は GitHub API で最新コミットハッシュを取得
    const ghPagesMatch = window.location.hostname.match(/^([^.]+)\.github\.io$/);
    if (ghPagesMatch) {
      const owner = ghPagesMatch[1];
      // パス先頭セグメントをリポジトリ名と推定
      const repo = window.location.pathname.split('/').filter(Boolean)[0] || '';
      if (repo) {
        fetch(`https://api.github.com/repos/${owner}/${repo}/commits/HEAD`, {
          headers: { Accept: 'application/vnd.github.v3+json' },
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data && data.sha) {
              const short = data.sha.slice(0, 7);
              const date = data.commit && data.commit.committer
                ? data.commit.committer.date.slice(0, 16).replace('T', ' ')
                : '';
              showBuildVersion(`${short}${date ? ' (' + date + ')' : ''}`);
            }
          })
          .catch(() => {}); // API失敗時はmetaタグの値のまま
      }
    }

    applyShareConfigFromHash();
    restoreMixerPrefs();
    if (state.isIOS && dom.lowLatencyToggle) {
      dom.lowLatencyToggle.checked = true;
      dom.lowLatencyToggle.disabled = true;
      dom.lowLatencyToggle.parentElement.title =
        'iPhone/iPad では再生音量の低下（通話モード）を防ぐため、エコーキャンセルは常にOFFです';
    }
    updateMobileBgmNotice();
    updateQuotaUI();
    updateGasStatusUI();
    migrateLyricsPrefs();
    initStageFullscreen();
    initMylists();
    initEndScreen();
    initBgmEq();
    updateMicUI(false);
    updateLatencyBadge();
    renderFavorites();
    renderHistory();
    refreshLocalTracksList();
    renderCloudLibrary();
    setGuideOffset(state.guideOffsetMs, false);
    applyVoiceStyle(state.voiceStyle);
    initUiShell();
    if (state.googleClientId) {
      loadGisScript().catch(() => {}); // ログインポップアップをクリック直後に開けるよう先読み
    }
    resizePitchCanvas();
    drawPitchCanvas();
    bindEvents();
    initYouTubeIframeAPI();

    if (state.gasUrl) {
      syncFromGas(true);
      fetchLibrary(true);
    }
  }

  init();
})();
