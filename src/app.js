import {
  DAILY_LIMIT_DEFAULT,
  META_JSON_SOFT_LIMIT_CHARS,
  SCHEMA_VERSION,
  STUDY_ROLLOVER_HOUR,
  STUDY_TIMEZONE,
  createActionId,
  parseMetaJson,
  serializeMetaWithCap,
} from './schema.js';
import {
  RATING,
  buildTodaySnapshot,
  computeFuture7DaysPlan,
  computeNextSrs,
  computeStreakDays,
  dayKeyToDueIso,
  findNextUpcomingReview,
  getStudyDayKey,
  isDueOnDay,
  compareDuePriority,
  previewIntervals,
  ratingFromSwipe,
} from './srs.js';
import { tokenizeContextSentence, lemmatizeWord } from './parser.js';
import { planFor, rebaseTodayAction, syncToday, todaysLogs } from './today.js';
import { cardMeaning, sortLibrary, todayRecap } from './cards.js';
import { bindDoubleTap, bindSentenceWordLookup } from './word-gestures.js';
import { createReviewSound } from './sound.js';
import { migrateRecords } from './migrate.js';
import {
  enqueuePendingAction,
  ackPendingActions,
  postGasAction,
  reconcileServerRecords,
} from './sync.js';
import {
  extractContainingSentence,
  fetchAiExampleBatch,
  fetchDictionaryContext,
  formatContextSourceBadge,
  lookupWordDetails,
  readContextCache,
  resolveBestExample,
  tokenizeSentenceForLookup,
  writeContextCache,
} from './context.js';

const API_URL = 'https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec';
const FIXTURE_MODE = new URLSearchParams(window.location.search).get('fixture') === '1';
const STORAGE_PREFIX = FIXTURE_MODE ? 'hv-v2-fixture' : 'hv-v2';
const AI_BULK_BATCH_SIZE = 35;      // Pack 25-50 words per Gemini Helium request
const AI_PRIMARY_MIN_BATCH = 10;    // Save Helium RPD for bulk chunks; tiny tails use 3.5 Flash-Lite
const AI_PRIMARY_SPACING_MS = 13000; // Protects Helium 5 RPM free tier (<= 4.6 RPM)
const AI_FALLBACK_SPACING_MS = 4000; // Protects 3.5 Flash-Lite 15 RPM free tier

const KEYS = {
  RECORDS: `${STORAGE_PREFIX}-records`,
  SNAPSHOT: `${STORAGE_PREFIX}-today-snapshot`,
  PENDING: `${STORAGE_PREFIX}-pending-actions`,
  DAILY_LIMIT: 'hv-v2-daily-limit',
  THEME: 'hv-v2-theme',
  SOUND: 'hv-v2-sound',
};

const state = {
  records: [],
  snapshot: null,
  pendingActions: readJson(KEYS.PENDING, []),
  contextCache: readContextCache(),
  dailyLimit: readDailyLimit(),
  tab: 'today',
  view: 'loading',
  capMode: 'sentence', // sentence | manual
  captureTokens: [],
  selectedTokenKeys: new Set(),
  manualLookupSeq: 0,
  manualLookupTimer: 0,
  manualMeta: {},
  libQuery: '',
  libFilter: 'all',
  recap: null,
  editingWordId: '',
  deleteConfirmArmed: false,
  isBackfilling: false,
  backfillPaused: false,
  isFlipped: false,
  isEditingContext: false,
  isGradingTransition: false,
  popoverSeq: 0,
  popoverWord: '',
  popoverSentence: '',
  popoverSourceRef: '',
  popoverLookupMeta: null,
  popoverAnchorEl: null,
  soundEnabled: readSound(),
  theme: localStorage.getItem(KEYS.THEME) || 'system',
  backendV2Ready: false,
  backendAiEnabled: false,
  translationSupported: false,
  translating: false,
  aiQuotaRemaining: null,
  primaryQuotaRemaining: null,
  primaryDailyCap: null,
  fallbackQuotaRemaining: null,
  fallbackDailyCap: null,
  aiBatchSize: AI_BULK_BATCH_SIZE,
  isOnline: navigator.onLine,
  isSyncing: false,
  refreshing: false,
  pwaStatus: '未启用',
  bannerMessage: '',
  bannerTone: 'warn',
};

const swipeState = { active: false, pointerId: null, startX: 0, startY: 0, axis: null, allowDown: false };
const $ = id => document.getElementById(id);

const els = {
  brandHome: $('brandHome'),
  syncBadge: $('syncBadge'),
  soundBtn: $('soundBtn'),
  statusBanner: $('statusBanner'),
  bottomNav: $('bottomNav'),
  navTabs: [...document.querySelectorAll('.nav-tab')],
  viewLoading: $('viewLoading'),
  viewToday: $('viewToday'),
  viewReview: $('viewReview'),
  viewComplete: $('viewComplete'),
  viewEmpty: $('viewEmpty'),
  viewCapture: $('viewCapture'),
  viewLibrary: $('viewLibrary'),
  viewMe: $('viewMe'),
  studyDayLabel: $('studyDayLabel'),
  streakChip: $('streakChip'),
  todayHeading: $('todayHeading'),
  todaySubtitle: $('todaySubtitle'),
  todayProgressWrap: $('todayProgressWrap'),
  homeProgressBar: $('homeProgressBar'),
  homeProgressFill: $('homeProgressFill'),
  homeProgressText: $('homeProgressText'),
  startBtn: $('startBtn'),
  extraFromHomeBtn: $('extraFromHomeBtn'),
  backTodayBtn: $('backTodayBtn'),
  reviewMetaHint: $('reviewMetaHint'),
  recapNav: $('recapNav'),
  recapPrev: $('recapPrev'),
  recapNext: $('recapNext'),
  reviewCounter: $('reviewCounter'),
  reviewProgressBar: $('reviewProgressBar'),
  reviewProgressFill: $('reviewProgressFill'),
  flashcard: $('flashcard'),
  swipeLeftHint: $('swipeLeftHint'),
  swipeRightHint: $('swipeRightHint'),
  swipeDownHint: $('swipeDownHint'),
  contextBadge: $('contextBadge'),
  quickAddContextBtn: $('quickAddContextBtn'),
  flagBadge: $('flagBadge'),
  cardSpeakBtn: $('cardSpeakBtn'),
  cardFront: $('cardFront'),
  cardBack: $('cardBack'),
  frontWord: $('frontWord'),
  frontContextWrap: $('frontContextWrap'),
  frontContext: $('frontContext'),
  backWord: $('backWord'),
  backPhoneticPos: $('backPhoneticPos'),
  backContextTranslation: $('backContextTranslation'),
  backShortMeaning: $('backShortMeaning'),
  collocationsWrap: $('collocationsWrap'),
  collocationsList: $('collocationsList'),
  editContextToggle: $('editContextToggle'),
  backContextText: $('backContextText'),
  backSourceRef: $('backSourceRef'),
  backNoteText: $('backNoteText'),
  editContextForm: $('editContextForm'),
  editSentenceInput: $('editSentenceInput'),
  editSourceInput: $('editSourceInput'),
  editNoteInput: $('editNoteInput'),
  cancelContextBtn: $('cancelContextBtn'),
  fullDetailBox: $('fullDetailBox'),
  fullTranslation: $('fullTranslation'),
  reviewActions: $('reviewActions'),
  gradeRow: $('gradeRow'),
  swipeTip: $('swipeTip'),
  intAgain: $('intAgain'),
  intHard: $('intHard'),
  intGood: $('intGood'),
  doneCount: $('doneCount'),
  lapsedCount: $('lapsedCount'),
  nextMeetingLabel: $('nextMeetingLabel'),
  completeDate: $('completeDate'),
  recapTodayBtn: $('recapTodayBtn'),
  completeSub: $('completeSub'),
  completeHomeBtn: $('completeHomeBtn'),
  completeExtraBtn: $('completeExtraBtn'),
  emptySub: $('emptySub'),
  emptyRefreshBtn: $('emptyRefreshBtn'),
  // Capture
  capSegBtns: [...document.querySelectorAll('[data-cap-mode]')],
  captureSentencePanel: $('captureSentencePanel'),
  captureManualPanel: $('captureManualPanel'),
  captureTextInput: $('captureTextInput'),
  captureSourceInput: $('captureSourceInput'),
  captureTokensWrap: $('captureTokensWrap'),
  captureTokenArea: $('captureTokenArea'),
  clearTokensBtn: $('clearTokensBtn'),
  captureFeedback: $('captureFeedback'),
  saveSelectedBtn: $('saveSelectedBtn'),
  manualWordInput: $('manualWordInput'),
  manualLookupBtn: $('manualLookupBtn'),
  manualSentenceInput: $('manualSentenceInput'),
  manualFillExampleBtn: $('manualFillExampleBtn'),
  manualMeaningInput: $('manualMeaningInput'),
  manualSourceInput: $('manualSourceInput'),
  manualFullInput: $('manualFullInput'),
  manualFeedback: $('manualFeedback'),
  manualSaveBtn: $('manualSaveBtn'),
  // Library
  libraryTotalCount: $('libraryTotalCount'),
  librarySort: $('librarySort'),
  librarySearch: $('librarySearch'),
  libraryFilterChips: [...document.querySelectorAll('[data-lib-filter]')],
  backfillCard: $('backfillCard'),
  backfillTitle: $('backfillTitle'),
  backfillSub: $('backfillSub'),
  translateRunBtn: $('translateRunBtn'),
  translateCard: $('translateCard'),
  translateTitle: $('translateTitle'),
  translateSub: $('translateSub'),
  backfillRunBtn: $('backfillRunBtn'),
  libraryList: $('libraryList'),
  // Editor Sheet
  wordEditorBackdrop: $('wordEditorBackdrop'),
  closeSheetBtn: $('closeSheetBtn'),
  sheetWordTitle: $('sheetWordTitle'),
  sheetWordMeta: $('sheetWordMeta'),
  sheetForm: $('sheetForm'),
  sheetMeaningInput: $('sheetMeaningInput'),
  sheetTranslationInput: $('sheetTranslationInput'),
  sheetSentenceInput: $('sheetSentenceInput'),
  sheetFetchExampleBtn: $('sheetFetchExampleBtn'),
  sheetCollocationsInput: $('sheetCollocationsInput'),
  sheetSourceInput: $('sheetSourceInput'),
  sheetNoteInput: $('sheetNoteInput'),
  sheetFullTranslation: $('sheetFullTranslation'),
  sheetFeedback: $('sheetFeedback'),
  sheetRelookupBtn: $('sheetRelookupBtn'),
  sheetDeleteBtn: $('sheetDeleteBtn'),
  // Me
  dailyLimitSelect: $('dailyLimitSelect'),
  themeSelect: $('themeSelect'),
  soundCheckbox: $('soundCheckbox'),
  soundPreview: $('soundPreview'),
  meSyncDetail: $('meSyncDetail'),
  meCoverageText: $('meCoverageText'),
  meRefreshBtn: $('meRefreshBtn'),
  exportJsonBtn: $('exportJsonBtn'),
  pwaStatusText: $('pwaStatusText'),
  fixtureResetRow: $('fixtureResetRow'),
  resetFixtureBtn: $('resetFixtureBtn'),
  meForecastLine: $('meForecastLine'),
  // Word Popover
  wordPopover: $('wordPopover'),
  popWord: $('popWord'),
  popPhonetic: $('popPhonetic'),
  popCloseBtn: $('popCloseBtn'),
  popMeaning: $('popMeaning'),
  popAddBtn: $('popAddBtn'),
};

const wordGestures = bindSentenceWordLookup(els.flashcard, wordEl => {
  if (state.view !== 'review' || state.isGradingTransition) return;
  const rec = currentWordRecord();
  if (!rec?.context_sentence) return;
  resetSwipe();
  void openWordPopover(wordEl.dataset.word, wordEl, rec.context_sentence, rec.source_ref || '');
});

const resetDoubleTap = bindDoubleTap(els.cardFront, () => {
  if (state.view === 'review' && !wordGestures.suppressNextFlip()) flipCard();
});

const reviewSound = createReviewSound({
  enabled: state.soundEnabled,
  getAudioUrl(word, signal) {
    const cached = state.contextCache[word.trim().toLowerCase()];
    if (cached?.audioUrl || !state.isOnline) return cached?.audioUrl || '';
    return fetchDictionaryContext(word, {
      cache: state.contextCache, pronunciationOnly: true, signal, timeoutMs: 1800,
    }).then(result => result.audioUrl);
  },
});

applyTheme(state.theme);
els.themeSelect.value = state.theme;
els.dailyLimitSelect.value = String(state.dailyLimit);
els.fixtureResetRow.hidden = !FIXTURE_MODE;
updateSoundUI();
bindEvents();
registerServiceWorker();
bootstrap();

function bindEvents() {
  els.brandHome.addEventListener('click', e => { e.preventDefault(); switchTab('today'); });
  els.navTabs.forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  // Start Web Audio inside the gesture, before swipe animation or network work.
  for (const event of ['pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(event, e => {
      if (!e.isTrusted || e.target.closest?.('#soundBtn, #soundCheckbox')) return;
      reviewSound.unlock();
    }, true);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      reviewSound.suspend();
      if (state.pendingActions.length) void flushQueue();
    }
  });
  els.soundBtn.addEventListener('click', () => toggleSound(!state.soundEnabled));
  els.soundPreview.addEventListener('click', () => {
    reviewSound.grade(RATING.HARD);
    void reviewSound.speak('hello');
  });
  els.soundCheckbox.addEventListener('change', () => toggleSound(els.soundCheckbox.checked));
  els.themeSelect.addEventListener('change', () => {
    state.theme = els.themeSelect.value;
    localStorage.setItem(KEYS.THEME, state.theme);
    applyTheme(state.theme);
  });
  els.dailyLimitSelect.addEventListener('change', () => {
    state.dailyLimit = Number(els.dailyLimitSelect.value || DAILY_LIMIT_DEFAULT);
    localStorage.setItem(KEYS.DAILY_LIMIT, String(state.dailyLimit));
    if (state.snapshot) {
      state.snapshot.dailyLimit = state.dailyLimit;
      publishPlan();
      persistState();
    }
    render();
  });

  els.startBtn.addEventListener('click', () => startSession());
  els.extraFromHomeBtn.addEventListener('click', () => addExtraBacklogWords(5));
  els.completeExtraBtn.addEventListener('click', () => addExtraBacklogWords(5));
  els.completeHomeBtn.addEventListener('click', () => switchTab('today'));
  els.backTodayBtn.addEventListener('click', exitReview);
  els.recapTodayBtn.addEventListener('click', () => {
    const items = todayRecap(state.snapshot, state.records);
    if (items.length) startSession({ items, index: 0 });
  });
  els.recapPrev.addEventListener('click', () => moveRecap(-1));
  els.recapNext.addEventListener('click', () => moveRecap(1));
  els.emptyRefreshBtn.addEventListener('click', () => refreshFromSource(false));
  els.meRefreshBtn.addEventListener('click', () => refreshFromSource(false));
  els.exportJsonBtn.addEventListener('click', () => exportBackupJson());
  els.resetFixtureBtn.addEventListener('click', () => resetFixtureCache());

  // Capture bindings
  els.capSegBtns.forEach(btn => btn.addEventListener('click', () => setCaptureMode(btn.dataset.capMode)));
  els.captureTextInput.addEventListener('input', () => updateCaptureTokens());
  els.clearTokensBtn.addEventListener('click', () => {
    state.selectedTokenKeys.clear();
    renderCaptureTokens();
  });
  els.saveSelectedBtn.addEventListener('click', () => saveSelectedCaptureTokens());

  els.manualWordInput.addEventListener('input', () => {
    updateManualSaveState();
    window.clearTimeout(state.manualLookupTimer);
    const w = els.manualWordInput.value.trim();
    if (w.length >= 2 && /^[a-z][a-z\s'-]*$/i.test(w)) {
      state.manualLookupTimer = window.setTimeout(() => void runManualLookup(), 550);
    }
  });
  els.manualMeaningInput.addEventListener('input', () => updateManualSaveState());
  els.manualSentenceInput.addEventListener('input', () => updateManualSaveState());
  els.manualLookupBtn.addEventListener('click', () => void runManualLookup());
  els.manualFillExampleBtn.addEventListener('click', () => void fillManualExample());
  els.captureManualPanel.addEventListener('submit', e => {
    e.preventDefault();
    saveManualEntry();
  });

  // Library & Backfill
  els.librarySort.addEventListener('change', renderLibrary);
  els.librarySearch.addEventListener('input', () => {
    state.libQuery = els.librarySearch.value.trim().toLowerCase();
    renderLibrary();
  });
  els.libraryFilterChips.forEach(chip => {
    chip.addEventListener('click', () => {
      state.libFilter = chip.dataset.libFilter;
      els.libraryFilterChips.forEach(c => c.classList.toggle('active', c === chip));
      renderLibrary();
    });
  });
  els.translateRunBtn.addEventListener('click', () => void translateMissing());
  els.sheetSentenceInput.addEventListener('input', () => {
    const input = els.sheetTranslationInput;
    if (input.dataset.sentence !== els.sheetSentenceInput.value.trim()) {
      input.value = '';
      input.dataset.sentence = els.sheetSentenceInput.value.trim();
    }
  });
  els.backfillRunBtn.addEventListener('click', () => void runBatchBackfill());

  // Word Editor Sheet
  els.closeSheetBtn.addEventListener('click', () => closeEditorSheet());
  els.wordEditorBackdrop.addEventListener('click', e => {
    if (e.target === els.wordEditorBackdrop) closeEditorSheet();
  });
  els.sheetForm.addEventListener('submit', e => { e.preventDefault(); saveEditorSheet(); });
  els.sheetFetchExampleBtn.addEventListener('click', () => void fetchExampleForSheet());
  els.sheetRelookupBtn.addEventListener('click', () => void relookupForSheet());
  els.sheetDeleteBtn.addEventListener('click', () => handleSheetDelete());

  // Review Card
  els.cardFront.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flipCard(); }
  });
  els.quickAddContextBtn.addEventListener('click', e => { e.stopPropagation(); openInlineEditor(true); });
  els.editContextToggle.addEventListener('click', () => {
    if (state.isEditingContext) {
      state.isEditingContext = false;
      els.editContextForm.hidden = true;
      updateSwipeMode();
    } else {
      openInlineEditor(false);
    }
  });
  els.cancelContextBtn.addEventListener('click', () => {
    state.isEditingContext = false;
    els.editContextForm.hidden = true;
    updateSwipeMode();
  });
  els.editContextForm.addEventListener('submit', e => { e.preventDefault(); saveInlineContext(); });
  els.gradeRow.querySelectorAll('[data-rating]').forEach(btn => {
    btn.addEventListener('click', () => gradeCurrent(Number(btn.dataset.rating)));
  });
  els.cardSpeakBtn.addEventListener('click', e => {
    e.stopPropagation();
    const rec = currentWordRecord();
    if (rec) void reviewSound.speak(rec.word);
  });

  // Inline example-sentence word lookup popover
  els.popCloseBtn.addEventListener('click', () => closeWordPopover());
  els.popAddBtn.addEventListener('click', () => addWordFromPopover());
  document.addEventListener('pointerdown', e => {
    if (els.wordPopover.hidden) return;
    if (e.target.closest('#wordPopover') || e.target.closest('.ctx-word')) return;
    closeWordPopover();
  });

  bindSwipeGestures();

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !els.wordPopover.hidden) {
      closeWordPopover();
      return;
    }
    if (e.key === 'Escape' && !els.wordEditorBackdrop.hidden) {
      closeEditorSheet();
      return;
    }
    if (state.view !== 'review') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'Escape') { exitReview(); return; }
    if (state.recap && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      moveRecap(e.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if ((tag === 'BUTTON' || tag === 'SUMMARY') && (e.key === ' ' || e.key === 'Enter')) return;
    if (!state.isFlipped && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); flipCard(); return; }
    if (!state.recap && state.isFlipped && (e.key === '1' || e.key === '2' || e.key === '3')) { e.preventDefault(); gradeCurrent(Number(e.key)); }
  });

  window.addEventListener('online', () => {
    reviewSound.preload([]);
    state.isOnline = true;
    renderSyncUI();
    if (!FIXTURE_MODE) void refreshFromSource(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !FIXTURE_MODE) void refreshFromSource(true);
  });
  window.addEventListener('pageshow', e => {
    if (e.persisted && !FIXTURE_MODE) void refreshFromSource(true);
  });
  window.addEventListener('offline', () => { state.isOnline = false; renderSyncUI(); });
}

function updateSwipeMode() {
  const enabled = state.view === 'review' && state.isFlipped && !state.recap
    && !state.isEditingContext && window.scrollY <= 0 && !els.fullDetailBox.open;
  els.flashcard.classList.toggle('can-grade', enabled);
  // On compact cards Safari can reserve both axes for grading without
  // preventing users from scrolling a long definition or pinching to zoom.
  els.flashcard.classList.toggle('fits-screen', enabled &&
    document.documentElement.scrollHeight <= window.innerHeight + 1);
}

function bindSwipeGestures() {
  const card = els.flashcard;
  const threshold = 88;
  window.addEventListener('scroll', updateSwipeMode, { passive: true });
  window.addEventListener('resize', updateSwipeMode);
  els.fullDetailBox.addEventListener('toggle', updateSwipeMode);
  card.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) { resetSwipe(); return; }
    if (state.recap || state.view !== 'review' || !state.isFlipped || state.isEditingContext || state.isGradingTransition) return;
    if (!els.wordPopover.hidden) return;
    if (e.target.closest('button, input, textarea, summary, pre')) return;
    swipeState.active = true;
    swipeState.pointerId = e.pointerId;
    swipeState.startX = e.clientX;
    swipeState.startY = e.clientY;
    swipeState.axis = null;
    swipeState.allowDown = window.scrollY <= 0 && !els.fullDetailBox.open;
  });

  // Safari does not consistently support directional touch-action. Cancel
  // native panning only for a downward grade at the top of the page.
  card.addEventListener('touchmove', e => {
    if (!swipeState.active || !swipeState.allowDown || e.touches.length !== 1 || !e.cancelable) return;
    const touch = e.touches[0];
    const dx = touch.clientX - swipeState.startX;
    const dy = touch.clientY - swipeState.startY;
    if (dy > Math.abs(dx) * 1.25) e.preventDefault();
  }, { passive: false });

  card.addEventListener('pointermove', e => {
    if (!swipeState.active || e.pointerId !== swipeState.pointerId) return;
    const dx = e.clientX - swipeState.startX;
    const dy = e.clientY - swipeState.startY;
    if (!swipeState.axis) {
      if (Math.hypot(dx, dy) <= 10) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.25) swipeState.axis = 'x';
      else if (swipeState.allowDown && dy > Math.abs(dx) * 1.25) swipeState.axis = 'y';
      else { resetSwipe(); return; }
      card.classList.add('dragging');
      card.setPointerCapture?.(e.pointerId);
    }
    const down = swipeState.axis === 'y';
    const distance = down ? Math.max(0, dy) : dx;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const rot = Math.max(-9, Math.min(9, dx / 22));
    card.style.transform = reduced ? '' : down ? `translateY(${distance}px)` : `translateX(${dx}px) rotate(${rot}deg)`;
    const ratio = String(Math.min(1, Math.abs(distance) / threshold));
    els.swipeLeftHint.style.opacity = !down && dx < -12 ? ratio : '0';
    els.swipeRightHint.style.opacity = !down && dx > 12 ? ratio : '0';
    els.swipeDownHint.style.opacity = down && dy > 12 ? ratio : '0';
    card.classList.toggle('swiping-left', !down && dx < -24);
    card.classList.toggle('swiping-right', !down && dx > 24);
    card.classList.toggle('swiping-down', down && dy > 24);
  });
  card.addEventListener('pointerup', e => {
    if (!swipeState.active || e.pointerId !== swipeState.pointerId) return;
    const rating = ratingFromSwipe(e.clientX - swipeState.startX, threshold, e.clientY - swipeState.startY);
    const axis = rating === RATING.HARD ? 'y' : 'x';
    if (rating === null || swipeState.axis !== axis) { resetSwipe(); return; }
    animateSwipeOutAndGrade(rating);
  });
  card.addEventListener('pointercancel', resetSwipe);
  window.addEventListener('blur', resetSwipe);
}

function animateSwipeOutAndGrade(rating) {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  resetSwipe();
  if (reduced) { gradeCurrent(rating); return; }
  // Keep audio inside the actual user gesture even with the exit animation.
  reviewSound.grade(rating);
  const rec = currentWordRecord();
  state.isGradingTransition = true;
  const exit = rating === RATING.AGAIN ? 'exit-left' : rating === RATING.HARD ? 'exit-down' : 'exit-right';
  els.flashcard.classList.add(exit);
  window.setTimeout(() => {
    els.flashcard.classList.remove(exit);
    state.isGradingTransition = false;
    if (currentWordRecord()?.id === rec?.id) gradeCurrent(rating, false);
  }, 170);
}

function resetSwipe() {
  swipeState.active = false;
  swipeState.pointerId = null;
  swipeState.axis = null;
  els.flashcard.classList.remove('dragging', 'swiping-left', 'swiping-right', 'swiping-down');
  els.flashcard.style.transform = '';
  els.swipeLeftHint.style.opacity = '0';
  els.swipeRightHint.style.opacity = '0';
  els.swipeDownHint.style.opacity = '0';
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) { state.pwaStatus = '当前浏览器不支持 Service Worker'; return; }
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !isLocal) { state.pwaStatus = '需 HTTPS 才可启用离线缓存'; return; }
  navigator.serviceWorker.register('./sw.js', { scope: './' })
    .then(reg => {
      state.pwaStatus = reg.active ? '离线缓存已就绪（hv-shell-v16）' : '离线缓存安装中…';
      if (reg.waiting) state.pwaStatus = '检测到新版本，刷新页面生效';
      renderMe();
    })
    .catch(() => { state.pwaStatus = '离线缓存注册失败'; renderMe(); });
}

async function bootstrap() {
  state.records = readJson(KEYS.RECORDS, []);
  state.snapshot = readJson(KEYS.SNAPSHOT, null);
  // Never present a stale second session while an online list is loading.
  if (state.records.length && (FIXTURE_MODE || !state.isOnline)) {
    state.snapshot = FIXTURE_MODE
      ? buildTodaySnapshot(state.records, state.snapshot, { dailyLimit: state.dailyLimit })
      : syncToday(state.records, state.snapshot, null, { dailyLimit: state.dailyLimit });
    state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
    render();
    if (!state.isOnline) return;
  }
  await refreshFromSource(false);
}

function applyToday(serverRows) {
  const previous = state.view === 'review' ? currentWordRecord()?.id : null;
  const before = state.snapshot?.dayKey;
  state.snapshot = syncToday(state.records, state.snapshot, serverRows, { dailyLimit: state.dailyLimit });
  if (state.snapshot.plan && state.dailyLimit !== state.snapshot.dailyLimit) {
    state.dailyLimit = state.snapshot.dailyLimit;
    localStorage.setItem(KEYS.DAILY_LIMIT, String(state.dailyLimit));
  }
  const newDay = before && before !== state.snapshot.dayKey;
  if (newDay || (state.view === 'review' && previous !== currentWordRecord()?.id)) {
    closeWordPopover();
    resetSwipe();
    state.isFlipped = state.isEditingContext = false;
  }
  if (newDay) state.recap = null;
  if (state.tab === 'today' && (newDay || ['loading', 'today', 'empty'].includes(state.view)
    || (state.view === 'complete' && remainingWordIds().length))) {
    state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
  }
  persistState();
}

async function refreshFromSource(silent) {
  if (FIXTURE_MODE) {
    try {
      const resp = await fetch('./tests/fixtures/words-legacy-sanitized.json');
      const data = await resp.json();
      if (!state.records.length) {
        const migrated = migrateRecords(data.records || [], {
          dailyLimit: state.dailyLimit, timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR,
        });
        state.records = migrated.records;
        state.snapshot = migrated.todaySnapshot;
      } else {
        state.snapshot = buildTodaySnapshot(state.records, state.snapshot, { dailyLimit: state.dailyLimit });
      }
      persistState();
      setBanner('当前为脱敏演示数据（?fixture=1），进度仅存本地。', 'warn');
      if (state.tab === 'today' && state.view !== 'review') state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
      render();
      void enrichTodayContexts();
    } catch (err) {
      setBanner(`演示数据加载失败：${err.message}`, 'error');
      render();
    }
    return;
  }

  if (state.refreshing) return;
  state.refreshing = true;
  try {
    if (!state.isOnline) throw new Error('网络不可用');
    const serverRecords = await fetchRemoteRecords();
    // GAS rows store V2 fields inside meta_json, including the review log.
    // Normalize the entire batch before merging so legacy ordering is stable.
    const deleted = new Set(state.pendingActions.filter(a => a.action === 'delete').map(a => a.id));
    const normalized = migrateRecords(serverRecords, { dailyLimit: state.dailyLimit }).records
      .filter(r => !deleted.has(r.id));
    state.records = reconcileServerRecords(state.records, normalized, state.pendingActions).records;
    // Rebase offline reviews before uploading, including a second device's
    // already-graded card. Keep the same action_id for idempotent retries.
    const byId = new Map(serverRecords.map(row => [String(row.id), row]));
    state.pendingActions = state.pendingActions.map(action => {
      const row = byId.get(action.id);
      if (!row || action.action !== 'review' || !Number.isFinite(Date.parse(action.lastReviewedAt))) return action;
      if (!todaysLogs(row, getStudyDayKey(action.lastReviewedAt)).length) return action;
      return rebaseTodayAction(action, row) || action;
    });
    applyToday(serverRecords);
    setBanner('');
    render();
    void enrichTodayContexts();
    void probeBackendV2();
  } catch (err) {
    if (state.records.length) applyToday(null);
    if (!silent || !state.records.length || state.view === 'loading') {
      setBanner(state.records.length
        ? `离线中，已加载本地缓存继续复习（待同步 ${state.pendingActions.length} 条）。`
        : `暂时无法拉取词库：${err.message}`, state.records.length ? 'warn' : 'error');
    }
    if (state.view === 'loading') state.view = 'empty';
    render();
  } finally {
    state.refreshing = false;
  }
}

async function fetchRemoteRecords() {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 10000);
  let data;
  try {
    const resp = await fetch(API_URL, { redirect: 'follow', cache: 'no-store', signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    data = await resp.json();
  } catch (error) {
    if (controller.signal.aborted) throw error;
    data = await loadJsonp(API_URL);
  } finally {
    clearTimeout(deadline);
  }
  if (!data?.ok || !Array.isArray(data.records)) throw new Error('无法读取同步数据');
  return data.records;
}

function loadJsonp(url) {
  return new Promise((resolve, reject) => {
    const cb = `hvCb_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const script = document.createElement('script');
    const sep = url.includes('?') ? '&' : '?';
    const cleanup = () => { clearTimeout(timer); delete window[cb]; script.remove(); };
    const failed = () => { cleanup(); reject(new Error('JSONP load failed')); };
    const timer = setTimeout(failed, 8000);
    window[cb] = payload => { cleanup(); resolve(payload); };
    script.onerror = failed;
    script.src = `${url}${sep}callback=${cb}`;
    document.body.appendChild(script);
  });
}

async function probeBackendV2() {
  try {
    const res = await postGasAction(API_URL, { action: 'ping' });
    state.backendV2Ready = Boolean(res?.ok && res?.pong && Number(res?.schemaVersion) >= SCHEMA_VERSION);
    state.translationSupported = res?.contextTranslation === true;
    state.backendAiEnabled = Boolean(state.backendV2Ready && res?.aiEnabled);
    state.primaryQuotaRemaining = res?.primaryQuotaRemaining !== undefined && res?.primaryQuotaRemaining !== null
      ? Number(res.primaryQuotaRemaining)
      : (res?.aiQuotaRemaining !== undefined && res?.aiQuotaRemaining !== null ? Number(res.aiQuotaRemaining) : null);
    state.primaryDailyCap = res?.primaryDailyCap !== undefined && res?.primaryDailyCap !== null ? Number(res.primaryDailyCap) : null;
    state.fallbackQuotaRemaining = res?.fallbackQuotaRemaining !== undefined && res?.fallbackQuotaRemaining !== null ? Number(res.fallbackQuotaRemaining) : null;
    state.fallbackDailyCap = res?.fallbackDailyCap !== undefined && res?.fallbackDailyCap !== null ? Number(res.fallbackDailyCap) : null;
    state.aiQuotaRemaining = state.primaryQuotaRemaining;
    const rawBatch = Number(res?.batchSizeDefault || AI_BULK_BATCH_SIZE);
    state.aiBatchSize = Math.max(25, Math.min(50, Number.isFinite(rawBatch) ? Math.floor(rawBatch) : AI_BULK_BATCH_SIZE));
  } catch {
    state.backendV2Ready = false;
    state.backendAiEnabled = false;
    state.aiQuotaRemaining = null;
    state.primaryQuotaRemaining = null;
    state.primaryDailyCap = null;
    state.fallbackQuotaRemaining = null;
    state.fallbackDailyCap = null;
  }
  renderSyncUI();
  if (state.view === 'library') renderLibrary();
  if (state.backendV2Ready && state.pendingActions.length) void flushQueue();
}

async function enrichTodayContexts() {
  if (!state.snapshot?.wordIds?.length) return;
  let dirty = false;
  for (const id of state.snapshot.wordIds) {
    const rec = state.records.find(r => r.id === id);
    if (!rec || rec.context_source === 'user' || rec.dataFlag === 'needs_check') continue;
    if (rec.context_sentence && rec.phonetic) continue;
    const info = await fetchDictionaryContext(rec.word, { cache: state.contextCache });
    if (info.source === 'error') continue;
    if (info.example && !rec.context_sentence) {
      rec.context_translation = '';
      rec.context_sentence = info.example;
      rec.context_source = 'dictionary';
      rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;
      dirty = true;
    }
    if (info.phonetic && !rec.phonetic) {
      rec.phonetic = info.phonetic;
      rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;
      dirty = true;
    }
  }
  writeContextCache(state.contextCache);
  if (dirty) {
    persistState();
    if (state.view === 'review') renderReviewCard();
    if (state.view === 'library') renderLibrary();
    if (state.view === 'me') renderMe();
  }
}

/* ==================== STAGE 4: CAPTURE LOOP ==================== */
function setCaptureMode(mode) {
  state.capMode = mode;
  els.capSegBtns.forEach(btn => {
    const active = btn.dataset.capMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  els.captureSentencePanel.hidden = mode !== 'sentence';
  els.captureManualPanel.hidden = mode !== 'manual';
  setInlineFeedback(els.captureFeedback, '');
  setInlineFeedback(els.manualFeedback, '');
}

function updateCaptureTokens() {
  const text = els.captureTextInput.value;
  if (!text.trim()) {
    state.captureTokens = [];
    state.selectedTokenKeys.clear();
    els.captureTokensWrap.hidden = true;
    renderCaptureTokens();
    return;
  }
  const existingWords = state.records.map(r => r.word);
  const knownPhrases = existingWords.filter(w => /\s/.test(w));
  const rawTokens = tokenizeContextSentence(text, existingWords, knownPhrases);

  // Deduplicate by lemma while keeping first char span for exact sentence extraction
  const seen = new Set();
  state.captureTokens = [];
  for (const tok of rawTokens) {
    if (seen.has(tok.lemma)) continue;
    seen.add(tok.lemma);
    state.captureTokens.push({
      ...tok,
      key: tok.lemma,
      sentence: extractContainingSentence(text, tok.start, tok.end),
    });
  }
  const validKeys = new Set(state.captureTokens.map(t => t.key));
  for (const k of [...state.selectedTokenKeys]) {
    if (!validKeys.has(k)) state.selectedTokenKeys.delete(k);
  }
  els.captureTokensWrap.hidden = state.captureTokens.length === 0;
  renderCaptureTokens();
}

function renderCaptureTokens() {
  els.captureTokenArea.innerHTML = '';
  for (const tok of state.captureTokens) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tok-chip';
    if (tok.alreadySaved) btn.classList.add('saved');
    if (tok.isPhrase || tok.isHyphenated) btn.classList.add('phrase');
    if (state.selectedTokenKeys.has(tok.key)) btn.classList.add('selected');
    btn.textContent = tok.alreadySaved ? `${tok.text} ✓` : tok.text;
    btn.title = tok.alreadySaved ? '已在词库：点选用此原句更新语境' : `例句：${tok.sentence}`;
    btn.addEventListener('click', () => {
      if (state.selectedTokenKeys.has(tok.key)) state.selectedTokenKeys.delete(tok.key);
      else state.selectedTokenKeys.add(tok.key);
      renderCaptureTokens();
    });
    els.captureTokenArea.appendChild(btn);
  }
  const count = state.selectedTokenKeys.size;
  els.saveSelectedBtn.disabled = count === 0;
  els.saveSelectedBtn.textContent = `连同原句保存（${count}）`;
}

async function saveSelectedCaptureTokens() {
  const chosen = state.captureTokens.filter(t => state.selectedTokenKeys.has(t.key));
  if (!chosen.length) return;
  const sourceRef = els.captureSourceInput.value.trim();
  const now = new Date();
  const nowIso = now.toISOString();
  const todayKey = getStudyDayKey(now, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });

  els.saveSelectedBtn.disabled = true;
  els.saveSelectedBtn.textContent = '正在查词并保存…';
  let added = 0;
  let updated = 0;

  for (const tok of chosen) {
    const existing = findByLemmaOrWord(tok.text);
    const details = await lookupWordDetails(tok.text, { cache: state.contextCache });
    const actionId = createActionId('cap');

    if (existing) {
      // Upgrade existing record with real user original sentence & source!
      if (existing.context_sentence !== tok.sentence) existing.context_translation = '';
      existing.context_sentence = tok.sentence;
      existing.context_source = 'user';
      if (sourceRef) existing.source_ref = sourceRef;
      if (!existing.short_meaning && details.short_meaning) existing.short_meaning = details.short_meaning;
      if (!existing.phonetic && details.phonetic) existing.phonetic = details.phonetic;
      if (!existing.pos && details.pos) existing.pos = details.pos;
      existing.metaRev = Number(existing.metaRev || 1) + 1;
      existing.updated_at = nowIso;
      existing.lastActionIds = [...(existing.lastActionIds || []), actionId].slice(-20);
      existing.meta_json = serializeMetaWithCap(extractMetaSlice(existing)).json;
      queueMutation(actionId, 'patch_meta', existing);
      updated += 1;
    } else {
      const rec = buildNewUserRecord({
        word: tok.text.toLowerCase(),
        short_meaning: details.short_meaning || '',
        pos: details.pos || '',
        phonetic: details.phonetic || '',
        translation: details.translation || details.short_meaning || '',
        service: details.service,
        context_sentence: tok.sentence,
        context_source: 'user',
        source_ref: sourceRef,
        todayKey,
        nowIso,
        actionId,
      });
      state.records.unshift(rec);
      queueMutation(actionId, 'upsert', rec);
      added += 1;
    }
  }

  writeContextCache(state.contextCache);
  persistState();
  state.selectedTokenKeys.clear();
  els.captureTextInput.value = '';
  updateCaptureTokens();
  setInlineFeedback(
    els.captureFeedback,
    `已保存：新增 ${added} 词，更新原句 ${updated} 词（全部携带原句）。`,
    'ok',
  );
  renderSyncUI();
}

async function runManualLookup() {
  const word = els.manualWordInput.value.trim();
  if (!word) {
    setInlineFeedback(els.manualFeedback, '请先输入单词或短语。', 'bad');
    return;
  }
  const seq = ++state.manualLookupSeq;
  els.manualLookupBtn.disabled = true;
  setInlineFeedback(els.manualFeedback, '查词中…', '');
  try {
    const res = await lookupWordDetails(word, { cache: state.contextCache });
    if (seq !== state.manualLookupSeq) return; // Prevents V1 race condition!
    writeContextCache(state.contextCache);
    state.manualMeta = res;
    if (res.short_meaning) els.manualMeaningInput.value = res.short_meaning;
    if (res.translation && !els.manualFullInput.value.trim()) els.manualFullInput.value = res.translation;
    if (!els.manualSentenceInput.value.trim() && res.example) {
      els.manualSentenceInput.value = res.example;
      els.manualSentenceInput.dataset.source = 'dictionary';
    }
    setInlineFeedback(
      els.manualFeedback,
      res.example ? '已匹配释义与真实词典例句。' : '已查到释义；建议补一句阅读原句。',
      res.example ? 'ok' : 'warn',
    );
  } catch {
    if (seq === state.manualLookupSeq) setInlineFeedback(els.manualFeedback, '查词失败，可手动填写保存。', 'bad');
  } finally {
    if (seq === state.manualLookupSeq) {
      els.manualLookupBtn.disabled = false;
      updateManualSaveState();
    }
  }
}

async function fillManualExample() {
  const word = els.manualWordInput.value.trim();
  if (!word) { setInlineFeedback(els.manualFeedback, '请先输入单词。', 'bad'); return; }
  els.manualFillExampleBtn.disabled = true;
  const ctx = await resolveBestExample(word, {
    apiUrl: API_URL,
    aiEnabled: !FIXTURE_MODE && state.backendV2Ready && state.backendAiEnabled && state.isOnline,
    meaning: els.manualMeaningInput.value.trim(),
    pos: state.manualMeta?.pos || '',
    save: false,
    cache: state.contextCache,
  });
  writeContextCache(state.contextCache);
  els.manualFillExampleBtn.disabled = false;
  if (ctx.aiQuotaRemaining !== null) state.aiQuotaRemaining = ctx.aiQuotaRemaining;
  if (ctx.example) {
    els.manualSentenceInput.value = ctx.example;
    els.manualSentenceInput.dataset.source = ctx.context_source;
    state.manualMeta = {
      ...state.manualMeta,
      example: ctx.example,
      context_translation: ctx.context_translation || '',
      context_source: ctx.context_source,
      phonetic: ctx.phonetic || state.manualMeta?.phonetic || '',
    };
    const msg = ctx.context_source === 'dictionary' && ctx.provider
      ? `已填入词典例句（${ctx.provider}）。`
      : '已填入例句。';
    setInlineFeedback(els.manualFeedback, msg, 'ok');
  } else {
    setInlineFeedback(els.manualFeedback, '暂无可用例句，请粘贴你的阅读原句。', 'warn');
  }
}

function updateManualSaveState() {
  els.manualSaveBtn.disabled = !(els.manualWordInput.value.trim() && els.manualMeaningInput.value.trim());
}

function saveManualEntry() {
  const word = els.manualWordInput.value.trim().replace(/\s+/g, ' ');
  const shortMeaning = els.manualMeaningInput.value.trim();
  const sentence = els.manualSentenceInput.value.trim();
  const sourceRef = els.manualSourceInput.value.trim();
  const fullText = els.manualFullInput.value.trim() || shortMeaning;
  if (!word || !shortMeaning) return;

  const now = new Date();
  const nowIso = now.toISOString();
  const todayKey = getStudyDayKey(now, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  const existing = findByLemmaOrWord(word);
  const dsSource = els.manualSentenceInput.dataset.source;
  const ctxSource = sentence
    ? ((dsSource === 'dictionary' || dsSource === 'ai') && sentence === state.manualMeta?.example ? dsSource : 'user')
    : 'placeholder';
  const translation = ctxSource === 'ai' ? state.manualMeta?.context_translation || '' : '';
  const actionId = createActionId('man');
  let targetRec = existing;

  if (existing) {
    existing.short_meaning = shortMeaning;
    existing.translation = fullText;
    if (sentence) {
      // Never downgrade an existing user original sentence with an automated sentence.
      if (!(existing.context_source === 'user' && existing.context_sentence && ctxSource !== 'user')) {
        if (existing.context_sentence !== sentence || translation) existing.context_translation = translation;
        existing.context_sentence = sentence;
        existing.context_source = ctxSource;
      }
    }
    if (sourceRef) existing.source_ref = sourceRef;
    existing.dataFlag = '';
    existing.metaRev = Number(existing.metaRev || 1) + 1;
    existing.updated_at = nowIso;
    existing.lastActionIds = [...(existing.lastActionIds || []), actionId].slice(-20);
    existing.meta_json = serializeMetaWithCap(extractMetaSlice(existing)).json;
    queueMutation(actionId, 'patch_meta', existing);
  } else {
    const rec = buildNewUserRecord({
      word,
      short_meaning: shortMeaning,
      pos: state.manualMeta?.pos || '',
      phonetic: state.manualMeta?.phonetic || '',
      translation: fullText,
      service: state.manualMeta?.service || 'Manual entry',
      context_sentence: sentence,
      context_source: ctxSource,
      context_translation: translation,
      source_ref: sourceRef,
      todayKey,
      nowIso,
      actionId,
    });
    state.records.unshift(rec);
    queueMutation(actionId, 'upsert', rec);
    targetRec = rec;
  }

  persistState();
  els.manualWordInput.value = '';
  els.manualMeaningInput.value = '';
  els.manualSentenceInput.value = '';
  delete els.manualSentenceInput.dataset.source;
  els.manualSourceInput.value = '';
  els.manualFullInput.value = '';
  state.manualMeta = {};
  updateManualSaveState();

  const shouldAutoFill = Boolean(!sentence && !targetRec.context_sentence && state.isOnline && !FIXTURE_MODE);
  setInlineFeedback(
    els.manualFeedback,
    sentence
      ? `已保存「${word}」（含语境句）。`
      : shouldAutoFill
        ? `已保存「${word}」，正在后台补齐例句…`
        : `已保存「${word}」（建议下次顺手补一句原句）。`,
    sentence ? 'ok' : 'warn',
  );
  renderSyncUI();
  if (shouldAutoFill) {
    void autoFillNewWordExample(targetRec.id);
  }
}

async function autoFillNewWordExample(recordId) {
  const initial = state.records.find(r => r.id === recordId);
  if (!initial || initial.context_source === 'user' || String(initial.context_sentence || '').trim()) return;
  const res = await resolveBestExample(initial.word, {
    id: initial.id,
    apiUrl: API_URL,
    aiEnabled: !FIXTURE_MODE && state.backendV2Ready && state.backendAiEnabled && state.isOnline,
    meaning: initial.short_meaning,
    pos: initial.pos,
    save: false,
    cache: state.contextCache,
  });
  writeContextCache(state.contextCache);
  if (res.aiQuotaRemaining !== null) state.aiQuotaRemaining = res.aiQuotaRemaining;
  if (!res.example) return;

  const latest = state.records.find(r => r.id === recordId);
  if (!latest || latest.context_source === 'user' || String(latest.context_sentence || '').trim()) return;
  applyResolvedExampleToRecord(latest, res);
  persistState();
  if (state.view === 'library') renderLibrary();
  if (state.view === 'me') renderMe();
  if (state.view === 'review') renderReviewCard();
  if (state.view === 'capture') {
    setInlineFeedback(els.manualFeedback, `已保存「${latest.word}」并自动补齐例句。`, 'ok');
  }
  renderSyncUI();
}

function applyResolvedExampleToRecord(rec, res, options = {}) {
  const serverRecord = res.record;
  if (serverRecord && serverRecord.meta_json) {
    try {
      const serverMeta = JSON.parse(serverRecord.meta_json);
      rec.context_translation = serverMeta.context_translation || '';
      rec.context_sentence = serverMeta.context_sentence || res.example;
      rec.context_source = serverMeta.context_source || res.context_source;
      if (serverMeta.metaRev) rec.metaRev = Number(serverMeta.metaRev);
      if (serverMeta.updated_at) rec.updated_at = serverMeta.updated_at;
      if (Array.isArray(serverMeta.lastActionIds)) rec.lastActionIds = serverMeta.lastActionIds;
      rec.meta_json = serverRecord.meta_json;
      return;
    } catch {
      // Fall through to local patch_meta update
    }
  }
  const actionId = createActionId('ctx');
  rec.context_translation = res.context_translation || '';
  rec.context_sentence = res.example;
  rec.context_source = res.context_source;
  if (res.phonetic && !rec.phonetic) rec.phonetic = res.phonetic;
  rec.metaRev = Number(rec.metaRev || 1) + 1;
  rec.updated_at = new Date().toISOString();
  rec.lastActionIds = [...(rec.lastActionIds || []), actionId].slice(-20);
  rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;
  if (options.queue !== false) {
    queueMutation(actionId, 'patch_meta', rec);
  }
}

function buildNewUserRecord(opts) {
  const meta = {
    schemaVersion: SCHEMA_VERSION,
    metaRev: 1,
    updated_at: opts.nowIso,
    srsState: 'new',
    due_at: dayKeyToDueIso(opts.todayKey, 0),
    interval: 0,
    stability: 0,
    difficulty: 5.0,
    reps: 0,
    lapses: 0,
    short_meaning: opts.short_meaning,
    pos: opts.pos || '',
    phonetic: opts.phonetic || '',
    collocations: [],
    context_translation: opts.context_translation || '',
    context_sentence: opts.context_sentence || '',
    context_source: opts.context_source || 'placeholder',
    source_ref: opts.source_ref || '',
    note: '',
    dataFlag: '',
    legacy_created_at: '',
    review_log: [],
    lastActionIds: [opts.actionId],
  };
  return {
    id: (typeof crypto?.randomUUID === 'function') ? crypto.randomUUID() : `w-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    word: opts.word,
    translation: opts.translation,
    service: opts.service || 'Manual entry',
    source: 'Vocabulary web',
    fromLanguage: 'en',
    toLanguage: 'zh-CN',
    createdAt: opts.nowIso,
    lastReviewedAt: '',
    reviewCount: 0,
    status: 'learning',
    ...meta,
    meta_json: serializeMetaWithCap(meta).json,
  };
}

function findByLemmaOrWord(word) {
  const lower = String(word || '').trim().toLowerCase();
  const lemma = lemmatizeWord(lower);
  return state.records.find(r => {
    const rw = String(r.word || '').trim().toLowerCase();
    return rw === lower || lemmatizeWord(rw) === lemma;
  }) || null;
}

function canUseBackendAiNow() {
  return Boolean(!FIXTURE_MODE && state.backendV2Ready && state.backendAiEnabled && state.isOnline);
}

function getBackfillTargets(preferAi = canUseBackendAiNow()) {
  return state.records.filter(r => {
    if (r.dataFlag === 'needs_check' || r.context_source === 'user') return false;
    const hasCtx = Boolean(String(r.context_sentence || '').trim());
    if (!hasCtx) return true;
    return preferAi && r.context_source === 'dictionary';
  });
}

/* ==================== STAGE 4: LIBRARY & EDITOR ==================== */
function renderLibrary() {
  const missingRecords = state.records.filter(r => !String(r.context_sentence || '').trim());
  const dictUpgradeRecords = canUseBackendAiNow()
    ? state.records.filter(r => r.dataFlag !== 'needs_check' && r.context_source === 'dictionary' && String(r.context_sentence || '').trim())
    : [];
  const withCtx = state.records.length - missingRecords.length;
  const pct = state.records.length ? Math.round((withCtx / state.records.length) * 100) : 0;

  renderTranslationAction();
  els.backfillCard.hidden = missingRecords.length === 0 && dictUpgradeRecords.length === 0 && !state.isBackfilling;
  if (!state.isBackfilling) {
    els.backfillTitle.textContent = `语境覆盖率 ${pct}%（${withCtx} / ${state.records.length}）`;
    if (missingRecords.length > 0 && dictUpgradeRecords.length > 0) {
      els.backfillSub.textContent = `还有 ${missingRecords.length} 词缺语境、${dictUpgradeRecords.length} 词可优化词典例句（保留原句），支持暂停续跑`;
    } else if (dictUpgradeRecords.length > 0) {
      els.backfillSub.textContent = `有 ${dictUpgradeRecords.length} 词仍为词典例句，可批量升级为个性化例句（保留原句）`;
    } else {
      els.backfillSub.textContent = `还有 ${missingRecords.length} 个词缺语境句，补齐时自动回退词典，支持暂停续跑`;
    }
    els.backfillRunBtn.disabled = state.translating;
    els.backfillRunBtn.textContent = '补齐例句';
  }

  const filtered = state.records.filter(rec => {
    const hasCtx = Boolean(String(rec.context_sentence || '').trim());
    const matchFilter = (
      state.libFilter === 'all'
      || (state.libFilter === 'missing_context' && !hasCtx)
      || (state.libFilter === 'learning' && rec.srsState !== 'mastered_check')
      || (state.libFilter === 'mastered_check' && rec.srsState === 'mastered_check')
      || (state.libFilter === 'needs_check' && rec.dataFlag === 'needs_check')
    );
    if (!matchFilter) return false;
    if (!state.libQuery) return true;
    const hay = `${rec.context_translation || ''} ${rec.word} ${rec.short_meaning} ${rec.translation} ${rec.context_sentence} ${rec.source_ref || ''} ${rec.note || ''}`.toLowerCase();
    return hay.includes(state.libQuery);
  });

  els.libraryTotalCount.textContent = String(filtered.length);
  if (!filtered.length) {
    els.libraryList.innerHTML = '<div class="lib-empty">没有匹配的词条。</div>';
    return;
  }

  els.libraryList.innerHTML = sortLibrary(filtered, els.librarySort.value).map(rec => {
    const hasCtx = Boolean(String(rec.context_sentence || '').trim());
    const tagClass = rec.dataFlag === 'needs_check' ? 'needs_check' : rec.srsState;
    const tagText = rec.dataFlag === 'needs_check'
      ? '待核对'
      : rec.srsState === 'mastered_check' ? '长间隔' : rec.srsState === 'new' ? '新词' : '复习中';
    return `
      <button class="lib-item" type="button" data-word-id="${escapeAttr(rec.id)}">
        <span class="lib-main">
          <span class="lib-title-line">
            <i class="lib-ctx-dot ${hasCtx ? '' : 'missing'}" title="${hasCtx ? '已有语境句' : '缺语境句'}"></i>
            <strong>${escapeHtml(rec.word)}</strong>
          </span>
          <small>${escapeHtml(cardMeaning(rec))}</small>
        </span>
        <span class="lib-tag ${tagClass}">${tagText}</span>
      </button>
    `;
  }).join('');

  els.libraryList.querySelectorAll('[data-word-id]').forEach(btn => {
    btn.addEventListener('click', () => openEditorSheet(btn.dataset.wordId));
  });
}

function sleepRespectingPause(ms) {
  const step = 250;
  let waited = 0;
  return new Promise(resolve => {
    const tick = () => {
      if (state.backfillPaused || waited >= ms) {
        resolve();
        return;
      }
      const next = Math.min(step, ms - waited);
      waited += next;
      setTimeout(tick, next);
    };
    tick();
  });
}

function updateDualQuotaState(res) {
  if (!res) return;
  if (res.primaryQuotaRemaining !== null && res.primaryQuotaRemaining !== undefined) {
    state.primaryQuotaRemaining = res.primaryQuotaRemaining;
    state.aiQuotaRemaining = res.primaryQuotaRemaining;
  }
  if (res.primaryDailyCap !== null && res.primaryDailyCap !== undefined) state.primaryDailyCap = res.primaryDailyCap;
  if (res.fallbackQuotaRemaining !== null && res.fallbackQuotaRemaining !== undefined) state.fallbackQuotaRemaining = res.fallbackQuotaRemaining;
  if (res.fallbackDailyCap !== null && res.fallbackDailyCap !== undefined) state.fallbackDailyCap = res.fallbackDailyCap;
}

function applyBatchResultsToChunk(chunkRecords, results) {
  const byId = new Map(chunkRecords.map(r => [r.id, r]));
  const byWord = new Map(chunkRecords.map(r => [String(r.word || '').trim().toLowerCase(), r]));
  const resolvedIds = new Set();
  let addedCount = 0;

  for (const item of results || []) {
    if (!item || !item.ok) continue;
    const rec = (item.id && byId.get(item.id)) || byWord.get(String(item.word || '').trim().toLowerCase());
    if (!rec) continue;
    resolvedIds.add(rec.id);
    if (item.skipped) continue;
    // Allow AI results to upgrade missing or dictionary sentences; NEVER overwrite user originals or existing AI sentences.
    if (!item.sentence || rec.context_source === 'user' || rec.context_source === 'ai') continue;
    applyResolvedExampleToRecord(rec, {
      example: item.sentence,
      context_translation: item.context_translation || '',
      context_source: 'ai',
      record: item.record || null,
    }, { queue: !FIXTURE_MODE });
    addedCount += 1;
  }

  const remaining = chunkRecords.filter(r => !resolvedIds.has(r.id) && r.context_source !== 'user' && r.context_source !== 'ai');
  return { addedCount, resolvedIds, remaining };
}

function needsTranslation(rec) {
  return Boolean(rec?.context_sentence?.trim() && !rec.context_translation?.trim());
}

function renderTranslationAction() {
  const count = state.records.filter(needsTranslation).length;
  els.translateCard.hidden = !count && !state.translating;
  if (state.translating) return;
  els.translateTitle.textContent = `还有 ${count} 句待翻译`;
  els.translateRunBtn.textContent = '补齐翻译';
  els.translateRunBtn.disabled = state.isBackfilling || !canUseBackendAiNow() || !state.translationSupported;
  els.translateSub.textContent = !state.isOnline ? '联网后可批量补齐'
    : !state.backendV2Ready ? '等待连接后端'
    : !state.translationSupported ? '请先更新并重新部署 Code.gs'
    : !state.backendAiEnabled ? '请先启用后端 AI 服务'
    : '仅翻译缺失的句子，保留英文原句和已有译文，可暂停';
}

async function translateMissing() {
  if (state.translating) {
    state.backfillPaused = true;
    els.translateRunBtn.disabled = true;
    els.translateRunBtn.textContent = '暂停中…';
    return;
  }
  if (state.isBackfilling || !canUseBackendAiNow() || !state.translationSupported) return;
  const targets = state.records.filter(needsTranslation).map(r => r.id);
  state.translating = true;
  state.backfillPaused = false;
  els.backfillRunBtn.disabled = true;
  els.translateRunBtn.textContent = '暂停';
  els.translateTitle.textContent = '正在翻译语境句';
  els.translateSub.textContent = `已补齐 0 / ${targets.length} 句`;
  let added = 0;
  let message = '翻译完成';
  const size = state.aiBatchSize || AI_BULK_BATCH_SIZE;
  try {
    for (let i = 0; i < targets.length && !state.backfillPaused; i += size) {
      const byId = new Map(state.records.map(r => [r.id, r]));
      const items = targets.slice(i, i + size).map(id => byId.get(id)).filter(needsTranslation)
        .map(({ id, word, context_sentence }) => ({ id, word, context_sentence }));
      if (!items.length) continue;
      if (!canUseBackendAiNow()) { message = '连接中断，可稍后续跑'; break; }
      const result = await fetchAiExampleBatch(API_URL, items, {
        translateOnly: true, save: true, modelTier: items.length >= AI_PRIMARY_MIN_BATCH ? 'auto' : 'fallback',
      });
      updateDualQuotaState(result);
      for (const item of result.results) {
        const rec = state.records.find(r => r.id === item.id);
        if (!item.ok || !needsTranslation(rec)) continue;
        const meta = parseMetaJson(item.record?.meta_json);
        const sentence = meta.context_sentence || item.sentence;
        const translation = meta.context_translation || item.context_translation;
        if (!translation || sentence !== rec.context_sentence || !items.some(r => r.id === rec.id && r.context_sentence === sentence)) continue;
        applyResolvedExampleToRecord(rec, {
          example: sentence, context_source: rec.context_source, context_translation: translation, record: item.record,
        });
        if (state.editingWordId === rec.id && els.sheetSentenceInput.value.trim() === sentence && !els.sheetTranslationInput.value) {
          els.sheetTranslationInput.value = translation;
        }
        added++;
      }
      persistState();
      els.translateSub.textContent = `已补齐 ${added} / ${targets.length} 句`;
      if (!result.ok) {
        message = result.reason === 'quota_exceeded' ? '今日额度已用完，明天可继续' : '翻译中断，可稍后续跑';
        break;
      }
      if (i + size < targets.length) {
        await sleepRespectingPause(result.modelTier === 'primary' ? AI_PRIMARY_SPACING_MS : AI_FALLBACK_SPACING_MS);
      }
    }
  } finally {
    if (state.backfillPaused) message = '翻译已暂停';
    else if (added < targets.length && message === '翻译完成') message = '部分句子未翻译，可重试';
    state.translating = state.backfillPaused = false;
    setBanner(`${message}，本次补齐 ${added} 句。`, 'warn');
    render();
  }
}

async function runBatchBackfill() {
  if (state.translating) return;
  if (state.isBackfilling) {
    state.backfillPaused = true;
    els.backfillRunBtn.disabled = true;
    els.backfillRunBtn.textContent = '暂停中…';
    return;
  }
  let useAi = canUseBackendAiNow();
  const targets = getBackfillTargets(useAi);
  if (!targets.length) return;

  state.isBackfilling = true;
  renderTranslationAction();
  state.backfillPaused = false;
  els.backfillRunBtn.disabled = false;
  els.backfillRunBtn.textContent = '暂停';

  const dictFallbackQueue = [];
  let checked = 0;
  let added = 0;
  let stoppedForPause = false;
  let fellBackNote = '';

  const batchSize = Math.max(25, Math.min(50, Number(state.aiBatchSize || AI_BULK_BATCH_SIZE)));
  let idx = 0;

  while (idx < targets.length && useAi) {
    if (state.backfillPaused) {
      stoppedForPause = true;
      break;
    }

    const rawChunk = targets.slice(idx, idx + batchSize);
    idx += rawChunk.length;
    // AI pass upgrades empty AND dictionary-only sentences while leaving user originals & already-AI sentences untouched.
    const chunk = rawChunk.filter(r => r.context_source !== 'user' && r.context_source !== 'ai');
    if (!chunk.length) {
      checked += rawChunk.length;
      continue;
    }

    const payloadItems = chunk.map(r => ({
      id: r.id,
      word: r.word,
      meaning: r.short_meaning || '',
      pos: r.pos || '',
    }));
    const requestedTier = chunk.length >= AI_PRIMARY_MIN_BATCH ? 'auto' : 'fallback';
    const res = await fetchAiExampleBatch(API_URL, payloadItems, {
      save: true,
      force: false,
      modelTier: requestedTier,
    });
    updateDualQuotaState(res);

    let stillMissing = chunk;
    if (res.ok || (Array.isArray(res.results) && res.results.length)) {
      const applied = applyBatchResultsToChunk(chunk, res.results);
      added += applied.addedCount;
      checked += applied.resolvedIds.size;
      stillMissing = applied.remaining;
    }

    if (!res.ok) {
      if (res.reason === 'missing_api_key' || res.reason === 'quota_exceeded' || res.reason === 'bad_request') {
        useAi = false;
        if (res.reason === 'missing_api_key') state.backendAiEnabled = false;
        fellBackNote = res.reason === 'quota_exceeded' ? '（今日额度已满，其余已改用词典兜底）' : '（其余已改用词典兜底）';
      }
      dictFallbackQueue.push(...stillMissing);
    } else if (
      stillMissing.length > 0
      && res.modelTier === 'primary'
      && (state.fallbackQuotaRemaining === null || state.fallbackQuotaRemaining > 0)
      && !state.backfillPaused
    ) {
      // Missing/misaligned words only — never re-send already valid words.
      const repairItems = stillMissing.map(r => ({
        id: r.id,
        word: r.word,
        meaning: r.short_meaning || '',
        pos: r.pos || '',
      }));
      const repairRes = await fetchAiExampleBatch(API_URL, repairItems, {
        save: true,
        force: false,
        modelTier: 'fallback',
      });
      updateDualQuotaState(repairRes);
      if (repairRes.ok || (Array.isArray(repairRes.results) && repairRes.results.length)) {
        const repaired = applyBatchResultsToChunk(stillMissing, repairRes.results);
        added += repaired.addedCount;
        checked += repaired.resolvedIds.size;
        stillMissing = repaired.remaining;
      }
      if (!repairRes.ok && repairRes.reason === 'quota_exceeded') {
        useAi = false;
        fellBackNote = '（今日额度已满，其余已改用词典兜底）';
      }
      if (stillMissing.length) dictFallbackQueue.push(...stillMissing);
    } else if (stillMissing.length) {
      dictFallbackQueue.push(...stillMissing);
    }

    writeContextCache(state.contextCache);
    persistState();
    els.backfillSub.textContent = `已检查 ${checked} / ${targets.length} · 已补齐 ${added} 句`;

    if (idx < targets.length && useAi && !state.backfillPaused) {
      const nextLen = Math.min(batchSize, targets.length - idx);
      const waitMs = (res.modelTier === 'primary' && nextLen >= AI_PRIMARY_MIN_BATCH)
        ? AI_PRIMARY_SPACING_MS
        : AI_FALLBACK_SPACING_MS;
      await sleepRespectingPause(waitMs);
    }
  }

  if (!stoppedForPause && idx < targets.length) {
    dictFallbackQueue.push(...targets.slice(idx));
  }

  const emptyOnlyFallback = dictFallbackQueue.filter(r => !String(r.context_sentence || '').trim() && r.context_source !== 'user');
  checked += dictFallbackQueue.length - emptyOnlyFallback.length;

  let dIdx = 0;
  while (dIdx < emptyOnlyFallback.length && !stoppedForPause) {
    if (state.backfillPaused) {
      stoppedForPause = true;
      break;
    }
    const chunk = emptyOnlyFallback.slice(dIdx, dIdx + 2);
    dIdx += chunk.length;
    const results = await Promise.all(chunk.map(r => fetchDictionaryContext(r.word, { cache: state.contextCache })));
    results.forEach((info, cIdx) => {
      const rec = chunk[cIdx];
      if (info.example && rec.context_source !== 'user' && !String(rec.context_sentence || '').trim()) {
        applyResolvedExampleToRecord(rec, {
          example: info.example,
          context_source: 'dictionary',
          phonetic: info.phonetic || '',
        }, { queue: !FIXTURE_MODE });
        added += 1;
      }
    });
    checked += chunk.length;
    writeContextCache(state.contextCache);
    persistState();
    els.backfillSub.textContent = `已检查 ${checked} / ${targets.length} · 已补齐 ${added} 句`;
    if (dIdx < emptyOnlyFallback.length && !state.backfillPaused) {
      await sleepRespectingPause(200);
    }
  }

  state.isBackfilling = false;
  state.backfillPaused = false;
  renderLibrary();
  renderMe();
  setBanner(
    stoppedForPause
      ? `已暂停补齐：本轮检查 ${checked} 词、新增 ${added} 句，下次点击可断点续跑。`
      : `批量补齐完成：新增 ${added} 句例句${fellBackNote}。`,
    'warn',
  );
  render();
}

function openEditorSheet(wordId) {
  const rec = state.records.find(r => r.id === wordId);
  if (!rec) return;
  state.editingWordId = wordId;
  state.deleteConfirmArmed = false;

  els.sheetWordTitle.textContent = rec.word;
  const dueShort = rec.due_at ? getStudyDayKey(rec.due_at) : '—';
  els.sheetWordMeta.textContent = [
    rec.phonetic,
    rec.pos,
    `间隔 ${rec.interval || 0} 天`,
    `下次 ${dueShort}`,
    `复习 ${rec.reps || 0} 次`,
  ].filter(Boolean).join(' · ');

  els.sheetMeaningInput.value = rec.short_meaning || '';
  els.sheetTranslationInput.value = rec.context_translation || '';
  els.sheetTranslationInput.dataset.sentence = rec.context_sentence || '';
  els.sheetSentenceInput.value = rec.context_sentence || '';
  els.sheetSentenceInput.dataset.source = rec.context_source || 'placeholder';
  els.sheetSentenceInput.dataset.autoExample = '';
  els.sheetCollocationsInput.value = Array.isArray(rec.collocations) ? rec.collocations.join('\n') : '';
  els.sheetSourceInput.value = rec.source_ref || '';
  els.sheetNoteInput.value = rec.note || '';
  els.sheetFullTranslation.textContent = rec.translation || '无原文记录。';
  els.sheetDeleteBtn.textContent = '删除';
  setInlineFeedback(els.sheetFeedback, rec.dataFlag === 'needs_check' ? '该词释义疑似错位，可点“重新查词核对”。' : '', rec.dataFlag === 'needs_check' ? 'warn' : '');

  els.wordEditorBackdrop.hidden = false;
  els.sheetSentenceInput.focus();
}

function closeEditorSheet() {
  state.editingWordId = '';
  state.deleteConfirmArmed = false;
  els.wordEditorBackdrop.hidden = true;
}

function saveEditorSheet() {
  const rec = state.records.find(r => r.id === state.editingWordId);
  if (!rec) return;

  const sentence = els.sheetSentenceInput.value.trim();
  const prevSentence = rec.context_sentence || '';
  const dsSource = els.sheetSentenceInput.dataset.source;
  const autoExample = els.sheetSentenceInput.dataset.autoExample || '';
  const actionId = createActionId('edt');

  rec.short_meaning = els.sheetMeaningInput.value.trim();
  rec.context_translation = sentence ? els.sheetTranslationInput.value.trim() : '';
  rec.context_sentence = sentence;
  if (!sentence) {
    rec.context_source = 'placeholder';
  } else if (rec.context_source === 'user' && prevSentence) {
    // Explicitly replacing a protected quote in the editor is a user edit.
    rec.context_source = 'user';
  } else if ((dsSource === 'ai' || dsSource === 'dictionary') && sentence === autoExample) {
    rec.context_source = dsSource;
  } else if (sentence !== prevSentence) {
    rec.context_source = 'user';
  }
  rec.collocations = els.sheetCollocationsInput.value.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 6);
  rec.source_ref = els.sheetSourceInput.value.trim();
  rec.note = els.sheetNoteInput.value.trim();
  rec.metaRev = Number(rec.metaRev || 1) + 1;
  rec.updated_at = new Date().toISOString();
  rec.lastActionIds = [...(rec.lastActionIds || []), actionId].slice(-20);
  rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;

  queueMutation(actionId, 'patch_meta', rec);
  persistState();
  closeEditorSheet();
  render();
}

async function fetchExampleForSheet() {
  const rec = state.records.find(r => r.id === state.editingWordId);
  if (!rec) return;
  if (rec.context_source === 'user' && els.sheetSentenceInput.value.trim()) {
    setInlineFeedback(els.sheetFeedback, '已有阅读原句，为避免覆盖请先清空后再获取例句。', 'warn');
    return;
  }
  const before = [els.sheetSentenceInput.value, els.sheetTranslationInput.value];
  els.sheetFetchExampleBtn.disabled = true;
  const info = await resolveBestExample(rec.word, {
    id: rec.id,
    apiUrl: API_URL,
    aiEnabled: !FIXTURE_MODE && state.backendV2Ready && state.backendAiEnabled && state.isOnline,
    meaning: els.sheetMeaningInput.value.trim() || rec.short_meaning,
    pos: rec.pos,
    save: false,
    force: true,
    cache: state.contextCache,
  });
  writeContextCache(state.contextCache);
  els.sheetFetchExampleBtn.disabled = false;
  if (state.editingWordId !== rec.id || before[0] !== els.sheetSentenceInput.value
      || before[1] !== els.sheetTranslationInput.value) return;
  if (info.aiQuotaRemaining !== null) state.aiQuotaRemaining = info.aiQuotaRemaining;
  if (info.example) {
    els.sheetTranslationInput.value = info.context_translation || '';
    els.sheetTranslationInput.dataset.sentence = info.example;
    els.sheetSentenceInput.value = info.example;
    els.sheetSentenceInput.dataset.source = info.context_source;
    els.sheetSentenceInput.dataset.autoExample = info.example;
    const msg = info.context_source === 'dictionary' && info.provider
      ? `已填入词典例句（${info.provider}），记得保存。`
      : '已填入例句，记得保存。';
    setInlineFeedback(els.sheetFeedback, msg, 'ok');
  } else {
    setInlineFeedback(els.sheetFeedback, '暂无可用例句，请手动粘贴阅读原句。', 'warn');
  }
}

async function relookupForSheet() {
  const rec = state.records.find(r => r.id === state.editingWordId);
  if (!rec) return;
  els.sheetRelookupBtn.disabled = true;
  setInlineFeedback(els.sheetFeedback, '重新查词中…', '');
  const details = await lookupWordDetails(rec.word, { cache: state.contextCache });
  writeContextCache(state.contextCache);
  els.sheetRelookupBtn.disabled = false;

  if (details.short_meaning) els.sheetMeaningInput.value = details.short_meaning;
  if (details.example && !els.sheetSentenceInput.value.trim()) {
    els.sheetTranslationInput.value = '';
    els.sheetTranslationInput.dataset.sentence = details.example;
    els.sheetSentenceInput.value = details.example;
    els.sheetSentenceInput.dataset.source = 'dictionary';
  }
  if (details.translation) {
    rec.translation = details.translation;
    rec.dataFlag = '';
    els.sheetFullTranslation.textContent = details.translation;
  }
  if (details.phonetic) rec.phonetic = details.phonetic;
  if (details.pos) rec.pos = details.pos;
  setInlineFeedback(els.sheetFeedback, '已更新释义，请核对后点击“保存修改”。', 'ok');
}

function handleSheetDelete() {
  const rec = state.records.find(r => r.id === state.editingWordId);
  if (!rec) return;
  if (!state.deleteConfirmArmed) {
    state.deleteConfirmArmed = true;
    els.sheetDeleteBtn.textContent = '确认删除';
    setInlineFeedback(els.sheetFeedback, `再点一次“确认删除”将移除「${rec.word}」。`, 'bad');
    return;
  }
  const actionId = createActionId('del');
  state.records = state.records.filter(r => r.id !== rec.id);
  if (state.snapshot) {
    state.snapshot.wordIds = state.snapshot.wordIds.filter(id => id !== rec.id);
    state.snapshot.completedIds = state.snapshot.completedIds.filter(id => id !== rec.id);
  }
  queueMutation(actionId, 'delete', rec);
  persistState();
  closeEditorSheet();
  render();
}

/* ==================== SHARED HELPERS ==================== */
// Publish a roster when a session starts or the user explicitly changes it.
// Use a metadata-only patch on a member of the list, never a synthetic word.
function publishPlan() {
  if (FIXTURE_MODE || !state.snapshot?.wordIds.length) return;
  const anchor = state.records.find(r => r.id === state.snapshot.wordIds.at(-1));
  if (!anchor) return;
  const plan = planFor(state.snapshot);
  state.snapshot.plan = plan;
  state.pendingActions = enqueuePendingAction(state.pendingActions, {
    action_id: createActionId('plan'), action: 'patch_meta', id: anchor.id, word: anchor.word,
    meta_json: JSON.stringify({ todayPlan: plan, metaRev: anchor.metaRev || 1 }),
  });
  persistState();
  void flushQueue();
}

function queueMutation(actionId, action, rec) {
  if (FIXTURE_MODE) return;
  const payload = { action_id: actionId, action, id: rec.id, word: rec.word };
  if (action === 'review') {
    payload.status = rec.status;
    payload.lastReviewedAt = rec.lastReviewedAt;
    const meta = parseMetaJson(rec.meta_json);
    const withPlan = JSON.stringify({ ...meta, todayPlan: state.snapshot.plan });
    payload.meta_json = state.snapshot.plan && withPlan.length <= META_JSON_SOFT_LIMIT_CHARS ? withPlan : rec.meta_json;
  } else if (action === 'patch_meta') {
    payload.meta_json = rec.meta_json;
  } else if (action === 'upsert') {
    Object.assign(payload, {
      translation: rec.translation,
      service: rec.service,
      source: rec.source,
      fromLanguage: rec.fromLanguage,
      toLanguage: rec.toLanguage,
      createdAt: rec.createdAt,
      status: rec.status,
      meta_json: rec.meta_json,
    });
  }
  state.pendingActions = enqueuePendingAction(state.pendingActions, payload);
  void flushQueue();
}

function switchTab(tab) {
  state.recap = null;
  resetSwipe();
  closeWordPopover();
  state.tab = tab;
  state.isFlipped = false;
  state.isEditingContext = false;
  if (tab === 'today') state.view = state.snapshot?.wordIds?.length ? 'today' : 'empty';
  else state.view = tab;
  render();
}

// Recap has its own cursor. Never reopen or reset the graded snapshot.
function moveRecap(step) {
  const recap = state.recap;
  if (!recap || recap.index + step < 0) return;
  if (recap.index + step >= recap.items.length) { exitReview(); return; }
  closeWordPopover();
  recap.index += step;
  preloadTodayAudio();
  state.isFlipped = false;
  renderReviewCard();
  els.cardFront.focus({ preventScroll: true });
}

function exitReview() {
  if (!state.recap) { switchTab('today'); return; }
  closeWordPopover();
  state.recap = null;
  state.isFlipped = false;
  state.view = 'complete';
  render();
}

function refreshIfDayChanged() {
  if (FIXTURE_MODE || state.snapshot?.dayKey === getStudyDayKey()) return false;
  void refreshFromSource(false);
  return true;
}

function startSession(recap = null) {
  if (refreshIfDayChanged()) return;
  state.recap = recap;
  if (!recap && !remainingWordIds().length) { state.view = 'complete'; render(); return; }
  if (!recap && !state.snapshot.plan) publishPlan();
  closeWordPopover();
  state.tab = 'today';
  state.isFlipped = false;
  state.isEditingContext = false;
  reviewSound.unlock();
  state.view = 'review';
  resetSwipe();
  render();
}

function flipCard() {
  if (state.isFlipped) return;
  closeWordPopover();
  state.isFlipped = true;
  renderReviewCard();
}

function openInlineEditor(flipFirst) {
  if (state.recap) return;
  const rec = currentWordRecord();
  if (!rec) return;
  closeWordPopover();
  if (flipFirst && !state.isFlipped) state.isFlipped = true;
  state.isEditingContext = true;
  renderReviewCard();
  els.editSentenceInput.value = rec.context_sentence || '';
  els.editSourceInput.value = rec.source_ref || '';
  els.editNoteInput.value = rec.note || '';
  els.editContextForm.hidden = false;
  els.editSentenceInput.focus();
}

function gradeCurrent(rating, playTone = true) {
  if (state.recap || refreshIfDayChanged()) return;
  const rec = currentWordRecord();
  if (state.view !== 'review' || !rec || !state.isFlipped || state.isGradingTransition) return;
  if (playTone) reviewSound.grade(rating);
  closeWordPopover();
  const now = new Date();
  const next = computeNextSrs(rec, rating, now, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  const actionId = createActionId('rev');

  Object.assign(rec, {
    srsState: next.srsState,
    status: next.status,
    due_at: next.due_at,
    interval: next.interval,
    stability: next.stability,
    difficulty: next.difficulty,
    reps: next.reps,
    lapses: next.lapses,
    review_log: next.review_log,
    lastReviewedAt: now.toISOString(),
    reviewCount: Number(rec.reviewCount || 0) + 1,
    metaRev: Number(rec.metaRev || 1) + 1,
    updated_at: now.toISOString(),
    lastActionIds: [...(rec.lastActionIds || []), actionId].slice(-20),
  });
  rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;

  if (!state.snapshot.completedIds.includes(rec.id)) state.snapshot.completedIds.push(rec.id);
  if (rating === RATING.AGAIN && !state.snapshot.lapsedIds.includes(rec.id)) state.snapshot.lapsedIds.push(rec.id);
  queueMutation(actionId, 'review', rec);

  state.isFlipped = false;
  state.isEditingContext = false;
  resetSwipe();
  persistState();
  if (!remainingWordIds().length) state.view = 'complete';
  render();
}

function saveInlineContext() {
  if (state.recap) return;
  const rec = currentWordRecord();
  if (!rec) return;
  const sentence = els.editSentenceInput.value.trim();
  const sourceRef = els.editSourceInput.value.trim();
  const note = els.editNoteInput.value.trim();
  const actionId = createActionId('ctx');

  if (rec.context_sentence !== sentence) rec.context_translation = '';
  rec.context_sentence = sentence;
  rec.context_source = sentence ? 'user' : 'placeholder';
  rec.source_ref = sourceRef;
  rec.note = note;
  rec.metaRev = Number(rec.metaRev || 1) + 1;
  rec.updated_at = new Date().toISOString();
  rec.lastActionIds = [...(rec.lastActionIds || []), actionId].slice(-20);
  rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;

  queueMutation(actionId, 'patch_meta', rec);
  state.isEditingContext = false;
  els.editContextForm.hidden = true;
  persistState();
  renderReviewCard();
  renderSyncUI();
}

function addExtraBacklogWords(count) {
  if (!state.snapshot || refreshIfDayChanged()) return;
  const dayKey = getStudyDayKey(new Date(), { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  const inSnapshot = new Set(state.snapshot.wordIds);
  const extras = state.records
    .filter(r => !inSnapshot.has(r.id) && isDueOnDay(r, dayKey, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR }))
    .sort((a, b) => compareDuePriority(a, b, dayKey, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR }))
    .slice(0, count);
  if (!extras.length) return;
  state.snapshot.wordIds.push(...extras.map(r => r.id));
  state.snapshot.extraAddedCount = Number(state.snapshot.extraAddedCount || 0) + extras.length;
  state.snapshot.backlogRemaining = Math.max(0, Number(state.snapshot.backlogRemaining || 0) - extras.length);
  publishPlan();
  persistState();
  startSession();
}

async function flushQueue() {
  if (FIXTURE_MODE || !state.backendV2Ready || !state.isOnline || state.isSyncing || !state.pendingActions.length) {
    renderSyncUI();
    return;
  }
  state.isSyncing = true;
  renderSyncUI();
  try {
    // New grades may arrive during a slow GAS request. Drain them too.
    const retried = new Set();
    while (state.isOnline && state.pendingActions.length) {
      const batch = state.pendingActions.slice(0, 10);
      const res = await postGasAction(API_URL, { action: 'batch', items: batch }, { keepalive: true });
      if (!res?.ok || !Array.isArray(res.results)) break;
      const ackIds = res.results.filter(item => item?.ok || item?.duplicate).map(item => item.action_id);
      state.pendingActions = ackPendingActions(state.pendingActions, ackIds);
      let retrying = false;
      for (const result of res.results) {
        if (!result?.conflict || !result.record || retried.has(result.action_id)) continue;
        const index = state.pendingActions.findIndex(action => action.action_id === result.action_id);
        if (index < 0) continue;
        const retry = rebaseTodayAction(state.pendingActions[index], result.record);
        if (!retry) continue;
        retried.add(result.action_id);
        state.pendingActions[index] = retry;
        retrying = true;
      }
      persistState();
      if (!ackIds.length && !retrying) break;
    }
    // A concurrent review may have won on the server while we were offline.
    if (retried.size && !state.pendingActions.length) void refreshFromSource(true);
  } catch {
    // Retry on next online event
  } finally {
    state.isSyncing = false;
    renderSyncUI();
  }
}

function exportBackupJson() {
  const payload = {
    exportedAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    mode: FIXTURE_MODE ? 'fixture' : 'live-local',
    records: state.records,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `hongxiang-vocab-v2-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function resetFixtureCache() {
  if (!FIXTURE_MODE) return;
  localStorage.removeItem(KEYS.RECORDS);
  localStorage.removeItem(KEYS.SNAPSHOT);
  localStorage.removeItem(KEYS.PENDING);
  state.records = [];
  state.snapshot = null;
  state.pendingActions = [];
  state.tab = 'today';
  state.view = 'loading';
  render();
  void refreshFromSource(false);
}

function remainingWordIds() {
  if (!state.snapshot) return [];
  const done = new Set(state.snapshot.completedIds || []);
  return state.snapshot.wordIds.filter(id => !done.has(id));
}

function currentWordRecord() {
  if (state.recap) return state.recap.items[state.recap.index];
  const nextId = remainingWordIds()[0];
  return nextId ? (state.records.find(r => r.id === nextId) || null) : null;
}

function availableBacklogCount() {
  if (!state.snapshot) return 0;
  const dayKey = getStudyDayKey(new Date(), { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  const inSnapshot = new Set(state.snapshot.wordIds);
  return state.records.filter(r => !inSnapshot.has(r.id) && isDueOnDay(r, dayKey, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR })).length;
}

function preloadTodayAudio() {
  if (!state.soundEnabled || !state.snapshot) return;
  const words = new Map(state.records.map(r => [r.id, r.word]));
  const ids = state.recap ? state.recap.items.slice(state.recap.index).map(r => r.id)
    : [...remainingWordIds(), ...state.snapshot.completedIds];
  reviewSound.preload(ids.map(id => words.get(id)).filter(Boolean));
}

function render() {
  if (state.view !== 'loading') preloadTodayAudio();
  const inReview = state.view === 'review';
  if (!inReview) reviewSound.leave();
  document.body.classList.toggle('in-review', inReview);

  els.viewLoading.hidden = state.view !== 'loading';
  els.viewToday.hidden = state.view !== 'today';
  els.viewReview.hidden = state.view !== 'review';
  els.viewComplete.hidden = state.view !== 'complete';
  els.viewEmpty.hidden = state.view !== 'empty';
  els.viewCapture.hidden = state.view !== 'capture';
  els.viewLibrary.hidden = state.view !== 'library';
  els.viewMe.hidden = state.view !== 'me';

  els.bottomNav.hidden = state.view === 'loading' || inReview;
  els.navTabs.forEach(btn => {
    const active = btn.dataset.tab === state.tab;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  renderSyncUI();
  els.statusBanner.hidden = !state.bannerMessage;
  els.statusBanner.textContent = state.bannerMessage;
  els.statusBanner.dataset.tone = state.bannerTone;

  if (state.view === 'today') renderToday();
  if (state.view === 'review') renderReviewCard();
  if (state.view === 'complete') renderComplete();
  if (state.view === 'capture') renderCaptureTokens();
  if (state.view === 'library') renderLibrary();
  if (state.view === 'me') renderMe();
  if (state.view === 'empty') {
    const next = findNextUpcomingReview(state.records);
    els.emptySub.textContent = next ? `下次到期：${next.label}（${next.count} 词）` : '词库中暂无已排期词条。';
  }
}

function renderToday() {
  const snap = state.snapshot;
  const totalToday = snap.wordIds.length;
  const doneToday = snap.completedIds.length;
  const remaining = Math.max(0, totalToday - doneToday);
  const estMinutes = Math.max(1, Math.round((remaining || totalToday) * 12 / 60));
  const streak = computeStreakDays(state.records);
  const extraAvail = availableBacklogCount();

  els.studyDayLabel.textContent = snap.dayKey;
  els.streakChip.textContent = `连续 ${streak} 天`;
  if (remaining === 0 && totalToday > 0) {
    els.todayHeading.textContent = '今日已完成';
    els.todaySubtitle.textContent = `已完成 ${doneToday} 个词 · 明天再见`;
    els.startBtn.textContent = '查看今日小结';
    els.extraFromHomeBtn.hidden = extraAvail === 0;
    els.extraFromHomeBtn.textContent = `再加 ${Math.min(5, extraAvail)} 个积压词`;
  } else {
    els.todayHeading.textContent = `今天 ${remaining} 个词`;
    els.todaySubtitle.textContent = `约 ${estMinutes} 分钟`;
    els.startBtn.textContent = doneToday > 0 ? '继续今日复习' : '开始今日复习';
    els.extraFromHomeBtn.hidden = true;
  }

  els.todayProgressWrap.hidden = doneToday === 0;
  const pct = totalToday ? Math.round((doneToday / totalToday) * 100) : 0;
  els.homeProgressFill.style.width = `${pct}%`;
  els.homeProgressBar.setAttribute('aria-valuemax', String(totalToday));
  els.homeProgressBar.setAttribute('aria-valuenow', String(doneToday));
  els.homeProgressText.textContent = `${doneToday} / ${totalToday}`;
}

function renderReviewCard() {
  const rec = currentWordRecord();
  if (!rec) { state.view = 'complete'; render(); return; }

  const recap = state.recap;
  const total = recap ? recap.items.length : state.snapshot.wordIds.length;
  const currentNum = recap ? recap.index + 1 : Math.min(total, state.snapshot.completedIds.length + 1);
  const pct = total ? Math.round(((currentNum - 1) / total) * 100) : 0;
  const hasSentence = Boolean(rec.context_sentence && rec.context_sentence.trim());

  els.backTodayBtn.textContent = recap ? '← 小结' : '← Today';
  els.reviewMetaHint.textContent = recap ? '回顾 · 不评分' : '左忘 · 下模糊 · 右记';
  els.recapNav.hidden = !recap;
  if (recap) {
    els.recapPrev.disabled = recap.index === 0;
    els.recapNext.textContent = currentNum === total ? '结束回顾' : '下一个';
  }
  els.reviewCounter.textContent = `${currentNum} / ${total}`;
  els.reviewProgressFill.style.width = `${pct}%`;
  els.reviewProgressBar.setAttribute('aria-valuemax', String(total));
  els.reviewProgressBar.setAttribute('aria-valuenow', String(currentNum));

  if (hasSentence) {
    const badgeLabel = formatContextSourceBadge(rec.context_source);
    if (badgeLabel) {
      els.contextBadge.hidden = false;
      els.contextBadge.textContent = badgeLabel;
      els.contextBadge.className = `ctx-badge ${rec.context_source || 'dictionary'}`;
    } else {
      els.contextBadge.hidden = true;
      els.contextBadge.textContent = '';
    }
    els.quickAddContextBtn.hidden = true;
  } else {
    els.contextBadge.hidden = true;
    els.quickAddContextBtn.hidden = Boolean(recap) || state.isFlipped;
  }
  els.flagBadge.hidden = rec.dataFlag !== 'needs_check';

  const translated = state.isFlipped && hasSentence ? rec.context_translation || '' : '';
  els.backContextTranslation.hidden = !translated;
  els.backContextTranslation.textContent = translated;
  els.cardFront.hidden = state.isFlipped;
  els.cardBack.hidden = !state.isFlipped;
  void reviewSound.show(rec, state.isFlipped);
  const canGrade = state.isFlipped && !recap;
  els.reviewActions.hidden = !recap && !state.isFlipped;
  els.gradeRow.hidden = !canGrade;
  els.swipeTip.hidden = !canGrade;
  els.editContextToggle.hidden = Boolean(recap);

  if (!state.isFlipped) {
    els.frontWord.textContent = rec.word;
    updateSwipeMode();
    if (hasSentence) {
      els.frontContextWrap.hidden = false;
      renderHighlightedText(els.frontContext, rec.context_sentence, rec.word);
    } else {
      els.frontContextWrap.hidden = true;
      els.frontContext.textContent = '';
    }
    return;
  }

  els.backWord.textContent = rec.word;
  els.backPhoneticPos.textContent = [rec.phonetic, rec.pos].filter(Boolean).join(' · ');
  els.backShortMeaning.textContent = cardMeaning(rec);

  if (Array.isArray(rec.collocations) && rec.collocations.length) {
    els.collocationsWrap.hidden = false;
    els.collocationsList.innerHTML = rec.collocations.slice(0, 4).map(c => `<li>${escapeHtml(c)}</li>`).join('');
  } else {
    els.collocationsWrap.hidden = true;
    els.collocationsList.innerHTML = '';
  }

  els.editContextToggle.textContent = hasSentence ? '编辑原句' : '+ 补原句';
  if (hasSentence) {
    els.backContextText.hidden = false;
    renderHighlightedText(els.backContextText, rec.context_sentence, rec.word);
  } else {
    els.backContextText.hidden = true;
    els.backContextText.textContent = '';
  }

  if (rec.source_ref) {
    els.backSourceRef.hidden = false;
    els.backSourceRef.textContent = `来源：${rec.source_ref}`;
  } else {
    els.backSourceRef.hidden = true;
  }

  if (rec.note) {
    els.backNoteText.hidden = false;
    els.backNoteText.textContent = `备注：${rec.note}`;
  } else {
    els.backNoteText.hidden = true;
  }

  els.editContextForm.hidden = !state.isEditingContext;
  els.fullDetailBox.open = false;
  els.fullTranslation.textContent = rec.translation || '无详细释义记录。';

  updateSwipeMode();
  if (recap) return;
  const previews = previewIntervals(rec, new Date(), { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  els.intAgain.textContent = previews[RATING.AGAIN];
  els.intHard.textContent = previews[RATING.HARD];
  els.intGood.textContent = previews[RATING.GOOD];
  els.swipeLeftHint.textContent = `忘了 · ${previews[RATING.AGAIN]}`;
  els.swipeDownHint.textContent = `模糊 · ${previews[RATING.HARD]}`;
  els.swipeRightHint.textContent = `记得 · ${previews[RATING.GOOD]}`;
}

function renderComplete() {
  const done = state.snapshot?.completedIds?.length || 0;
  const lapsed = state.snapshot?.lapsedIds?.length || 0;
  const next = findNextUpcomingReview(state.records);
  const extraAvail = availableBacklogCount();

  els.completeDate.dateTime = state.snapshot?.dayKey || '';
  els.completeDate.textContent = els.completeDate.dateTime;
  els.recapTodayBtn.hidden = !todayRecap(state.snapshot, state.records).length;
  els.doneCount.textContent = String(done);
  els.lapsedCount.textContent = String(lapsed);
  els.nextMeetingLabel.textContent = next ? next.label : '待定';
  els.completeSub.textContent = next
    ? `下次见面：${next.label} ${next.count} 词（每日上限 ${state.snapshot?.dailyLimit || state.dailyLimit} 词分摊）`
    : '今日队列已清空。';
  els.completeExtraBtn.hidden = extraAvail === 0;
  els.completeExtraBtn.textContent = `再加 ${Math.min(5, extraAvail)} 个积压词`;
}

function renderMe() {
  els.dailyLimitSelect.value = String(state.dailyLimit);
  els.pwaStatusText.textContent = state.pwaStatus;

  const withCtx = state.records.filter(r => String(r.context_sentence || '').trim()).length;
  const pct = state.records.length ? Math.round((withCtx / state.records.length) * 100) : 0;
  els.meCoverageText.textContent = `${withCtx} / ${state.records.length} 词已有语境句（${pct}%）`;

  const plan = computeFuture7DaysPlan(state.records, new Date(), {
    dailyLimit: state.dailyLimit, timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR,
  });
  const total7 = plan.reduce((acc, d) => acc + d.rawDue, 0);
  const tomorrow = plan[1];
  els.meForecastLine.textContent = tomorrow
    ? `未来 7 天约 ${total7} 词到期（明天新增 ${tomorrow.rawDue} 词，按每日上限 ${state.dailyLimit} 词顺延分摊）。`
    : '';
}

function renderSyncUI() {
  let badge = '本地 V2 · 后端待部署';
  let tone = '';
  let detail = '仅保存在当前设备（待部署 Code.gs 完成 ping 实测后开启跨设备同步）';
  if (FIXTURE_MODE) {
    badge = '演示数据'; tone = 'warn'; detail = '演示模式（?fixture=1），不写入真实词库';
  } else if (!state.isOnline) {
    badge = `离线可用 · 队列 ${state.pendingActions.length}`; tone = 'warn';
    detail = `离线中：可继续复习已缓存队列，恢复网络后自动补传（${state.pendingActions.length} 条）`;
  } else if (state.isSyncing) {
    badge = '同步中…'; detail = '正在提交待同步队列…';
  } else if (state.backendV2Ready) {
    badge = state.pendingActions.length ? `待同步 ${state.pendingActions.length}` : 'V2 已连接';
    tone = state.pendingActions.length ? 'warn' : 'ok';
    detail = `V2 后端已连通 · 待同步 ${state.pendingActions.length} 条`;
  }
  els.syncBadge.textContent = badge;
  els.syncBadge.dataset.tone = tone;
  if (els.meSyncDetail) els.meSyncDetail.textContent = detail;
}

function setInlineFeedback(el, msg, tone = '') {
  el.hidden = !msg;
  el.textContent = msg;
  el.dataset.tone = tone;
}

function renderHighlightedText(el, sentence, targetWord) {
  el.textContent = '';
  for (const seg of tokenizeSentenceForLookup(sentence, targetWord)) {
    if (!seg.isWord) {
      el.appendChild(document.createTextNode(seg.text));
      continue;
    }
    const span = document.createElement('span');
    span.className = 'ctx-word';
    span.dataset.word = seg.lookupWord;
    span.textContent = seg.text;
    if (seg.isTarget) {
      const mark = document.createElement('mark');
      mark.appendChild(span);
      el.appendChild(mark);
    } else {
      el.appendChild(span);
    }
  }
}

async function openWordPopover(rawWord, anchorEl, sentence, sourceRef = '') {
  const word = String(rawWord || '').trim().toLowerCase();
  if (!word || !anchorEl) return;

  if (state.popoverAnchorEl) state.popoverAnchorEl.classList.remove('pop-active');
  state.popoverAnchorEl = anchorEl;
  anchorEl.classList.add('pop-active');

  const seq = ++state.popoverSeq;
  state.popoverWord = word;
  state.popoverSentence = String(sentence || '').trim();
  state.popoverSourceRef = String(sourceRef || '').trim();
  state.popoverLookupMeta = null;

  els.popAddBtn.hidden = Boolean(state.recap);
  els.popWord.textContent = word;
  els.popPhonetic.textContent = '';
  const existing = findByLemmaOrWord(word);
  if (existing) {
    els.popAddBtn.textContent = '已收藏';
    els.popAddBtn.dataset.saved = 'true';
    els.popAddBtn.disabled = true;
    els.popMeaning.textContent = existing.short_meaning || '查词中…';
  } else {
    els.popAddBtn.textContent = '+ 加入词库';
    delete els.popAddBtn.dataset.saved;
    els.popAddBtn.disabled = true;
    els.popMeaning.textContent = '查词中…';
  }

  els.wordPopover.hidden = false;
  positionWordPopover(anchorEl);

  // Dictionary-only lookup — strictly 0 AI quota consumed!
  const details = await lookupWordDetails(word, { cache: state.contextCache });
  if (seq !== state.popoverSeq) return;
  writeContextCache(state.contextCache);

  state.popoverLookupMeta = details;
  els.popPhonetic.textContent = details.phonetic || '';
  els.popMeaning.textContent = details.short_meaning
    || existing?.short_meaning
    || '暂无简明释义，可加入后编辑补充';

  const latestExisting = findByLemmaOrWord(word);
  if (latestExisting) {
    els.popAddBtn.textContent = '已收藏';
    els.popAddBtn.dataset.saved = 'true';
    els.popAddBtn.disabled = true;
  } else {
    els.popAddBtn.textContent = '+ 加入词库';
    delete els.popAddBtn.dataset.saved;
    els.popAddBtn.disabled = false;
  }
  positionWordPopover(anchorEl);
}

function positionWordPopover(anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  const pop = els.wordPopover;
  const popW = pop.offsetWidth || 280;
  const popH = pop.offsetHeight || 120;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;

  let left = rect.left + rect.width / 2 - popW / 2;
  left = Math.max(margin, Math.min(vw - popW - margin, left));

  let top = rect.top - popH - 10;
  if (top < margin) {
    top = rect.bottom + 10;
  }
  if (top + popH > vh - margin) {
    top = Math.max(margin, vh - popH - margin);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function addWordFromPopover() {
  if (state.recap) return;
  const word = state.popoverWord;
  if (!word || findByLemmaOrWord(word)) return;

  const details = state.popoverLookupMeta || {};
  const now = new Date();
  const nowIso = now.toISOString();
  const todayKey = getStudyDayKey(now, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  const actionId = createActionId('pop');
  const shortMeaning = String(details.short_meaning || '').trim() || '待补释义';

  const rec = buildNewUserRecord({
    word,
    short_meaning: shortMeaning,
    pos: details.pos || '',
    phonetic: details.phonetic || '',
    translation: details.translation || shortMeaning,
    service: details.service || 'Web lookup',
    context_sentence: state.popoverSentence,
    context_source: state.popoverSentence ? 'user' : 'placeholder',
    source_ref: state.popoverSourceRef,
    todayKey,
    nowIso,
    actionId,
  });

  state.records.unshift(rec);
  queueMutation(actionId, 'upsert', rec);
  persistState();
  renderSyncUI();

  els.popAddBtn.textContent = '已收藏';
  els.popAddBtn.dataset.saved = 'true';
  els.popAddBtn.disabled = true;
}

function closeWordPopover() {
  resetDoubleTap();
  wordGestures.cancel();
  state.popoverSeq += 1;
  state.popoverWord = '';
  state.popoverSentence = '';
  state.popoverSourceRef = '';
  state.popoverLookupMeta = null;
  if (state.popoverAnchorEl) {
    state.popoverAnchorEl.classList.remove('pop-active');
    state.popoverAnchorEl = null;
  }
  if (els.wordPopover) els.wordPopover.hidden = true;
}

function toggleSound(enabled) {
  state.soundEnabled = Boolean(enabled);
  reviewSound.setEnabled(state.soundEnabled);
  preloadTodayAudio();
  updateSoundUI();
  try { localStorage.setItem(KEYS.SOUND, String(state.soundEnabled)); } catch { /* Session only. */ }
}

function updateSoundUI() {
  els.soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
  els.soundCheckbox.checked = state.soundEnabled;
  els.soundPreview.disabled = !state.soundEnabled;
}

function applyTheme(theme) {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

function extractMetaSlice(rec) {
  return {
    schemaVersion: SCHEMA_VERSION,
    metaRev: rec.metaRev || 1,
    updated_at: rec.updated_at || new Date().toISOString(),
    srsState: rec.srsState,
    due_at: rec.due_at,
    interval: rec.interval,
    stability: rec.stability,
    difficulty: rec.difficulty,
    reps: rec.reps,
    lapses: rec.lapses,
    short_meaning: rec.short_meaning,
    pos: rec.pos,
    phonetic: rec.phonetic,
    collocations: rec.collocations,
    context_sentence: rec.context_sentence,
    context_translation: rec.context_translation || '',
    context_source: rec.context_source,
    source_ref: rec.source_ref || '',
    note: rec.note,
    dataFlag: rec.dataFlag,
    legacy_created_at: rec.legacy_created_at || '',
    review_log: rec.review_log || [],
    lastActionIds: rec.lastActionIds || [],
  };
}

function setBanner(msg, tone = 'warn') { state.bannerMessage = msg; state.bannerTone = tone; }

function persistState() {
  try {
    localStorage.setItem(KEYS.RECORDS, JSON.stringify(state.records));
    localStorage.setItem(KEYS.SNAPSHOT, JSON.stringify(state.snapshot));
    localStorage.setItem(KEYS.PENDING, JSON.stringify(state.pendingActions));
  } catch {
    setBanner('浏览器存储空间不足，请前往「我的」导出备份。', 'error');
  }
}

function readDailyLimit() {
  const n = Number(localStorage.getItem(KEYS.DAILY_LIMIT) || DAILY_LIMIT_DEFAULT);
  return [10, 15, 20, 30].includes(n) ? n : DAILY_LIMIT_DEFAULT;
}
function readJson(key, fallback) {
  try { const val = JSON.parse(localStorage.getItem(key) || 'null'); return val ?? fallback; } catch { return fallback; }
}
function readSound() {
  try { return localStorage.getItem(KEYS.SOUND) !== 'false'; } catch { return true; }
}
function escapeHtml(text) {
  return String(text || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}
function escapeAttr(text) {
  return escapeHtml(text).replaceAll('`', '&#096;');
}
