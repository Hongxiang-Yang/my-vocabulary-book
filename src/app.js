import {
  DAILY_LIMIT_DEFAULT,
  SCHEMA_VERSION,
  STUDY_ROLLOVER_HOUR,
  STUDY_TIMEZONE,
  createActionId,
  serializeMetaWithCap,
} from './schema.js';
import {
  RATING,
  buildTodaySnapshot,
  computeFuture7DaysPlan,
  computeNextSrs,
  computeStreakDays,
  findNextUpcomingReview,
  getStudyDayKey,
  isDueOnDay,
  compareDuePriority,
  previewIntervals,
  ratingFromSwipe,
} from './srs.js';
import { migrateRecords } from './migrate.js';
import {
  enqueuePendingAction,
  ackPendingActions,
  postGasAction,
  reconcileServerRecords,
} from './sync.js';
import {
  fetchDictionaryContext,
  highlightTargetInSentence,
  readContextCache,
  writeContextCache,
} from './context.js';

const API_URL = 'https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec';
const FIXTURE_MODE = new URLSearchParams(window.location.search).get('fixture') === '1';
const STORAGE_PREFIX = FIXTURE_MODE ? 'hv-v2-fixture' : 'hv-v2';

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
  tab: 'today', // today | capture | library | me
  view: 'loading', // loading | today | review | complete | empty | capture | library | me
  libQuery: '',
  libFilter: 'all',
  isFlipped: false,
  isEditingContext: false,
  isGradingTransition: false,
  soundEnabled: readSound(),
  theme: localStorage.getItem(KEYS.THEME) || 'system',
  backendV2Ready: false,
  isOnline: navigator.onLine,
  isSyncing: false,
  pwaStatus: '未启用',
  activeAudio: null,
  bannerMessage: '',
  bannerTone: 'warn',
};

const swipeState = {
  active: false,
  pointerId: null,
  startX: 0,
  startY: 0,
  dx: 0,
  lockedHorizontal: false,
};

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
  reviewCounter: $('reviewCounter'),
  reviewProgressBar: $('reviewProgressBar'),
  reviewProgressFill: $('reviewProgressFill'),
  flashcard: $('flashcard'),
  swipeLeftHint: $('swipeLeftHint'),
  swipeRightHint: $('swipeRightHint'),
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
  backShortMeaning: $('backShortMeaning'),
  collocationsWrap: $('collocationsWrap'),
  collocationsList: $('collocationsList'),
  editContextToggle: $('editContextToggle'),
  backContextText: $('backContextText'),
  backNoteText: $('backNoteText'),
  editContextForm: $('editContextForm'),
  editSentenceInput: $('editSentenceInput'),
  editNoteInput: $('editNoteInput'),
  cancelContextBtn: $('cancelContextBtn'),
  fullDetailBox: $('fullDetailBox'),
  fullTranslation: $('fullTranslation'),
  flipBtn: $('flipBtn'),
  gradeRow: $('gradeRow'),
  swipeTip: $('swipeTip'),
  intAgain: $('intAgain'),
  intHard: $('intHard'),
  intGood: $('intGood'),
  doneCount: $('doneCount'),
  lapsedCount: $('lapsedCount'),
  nextMeetingLabel: $('nextMeetingLabel'),
  completeSub: $('completeSub'),
  completeHomeBtn: $('completeHomeBtn'),
  completeExtraBtn: $('completeExtraBtn'),
  emptySub: $('emptySub'),
  emptyRefreshBtn: $('emptyRefreshBtn'),
  libraryTotalCount: $('libraryTotalCount'),
  librarySearch: $('librarySearch'),
  libraryFilterChips: [...document.querySelectorAll('[data-lib-filter]')],
  libraryList: $('libraryList'),
  dailyLimitSelect: $('dailyLimitSelect'),
  themeSelect: $('themeSelect'),
  soundCheckbox: $('soundCheckbox'),
  meSyncDetail: $('meSyncDetail'),
  meRefreshBtn: $('meRefreshBtn'),
  exportJsonBtn: $('exportJsonBtn'),
  pwaStatusText: $('pwaStatusText'),
  fixtureResetRow: $('fixtureResetRow'),
  resetFixtureBtn: $('resetFixtureBtn'),
  meForecastLine: $('meForecastLine'),
};

applyTheme(state.theme);
els.themeSelect.value = state.theme;
els.dailyLimitSelect.value = String(state.dailyLimit);
els.fixtureResetRow.hidden = !FIXTURE_MODE;
updateSoundUI();
bindEvents();
registerServiceWorker();
bootstrap();

function bindEvents() {
  els.brandHome.addEventListener('click', e => {
    e.preventDefault();
    switchTab('today');
  });

  els.navTabs.forEach(tabBtn => {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.tab));
  });

  els.soundBtn.addEventListener('click', () => toggleSound(!state.soundEnabled));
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
      persistState();
    }
    render();
  });

  els.startBtn.addEventListener('click', () => startSession());
  els.extraFromHomeBtn.addEventListener('click', () => addExtraBacklogWords(5));
  els.completeExtraBtn.addEventListener('click', () => addExtraBacklogWords(5));
  els.completeHomeBtn.addEventListener('click', () => switchTab('today'));
  els.backTodayBtn.addEventListener('click', () => switchTab('today'));
  els.emptyRefreshBtn.addEventListener('click', () => refreshFromSource(false));
  els.meRefreshBtn.addEventListener('click', () => refreshFromSource(false));

  els.exportJsonBtn.addEventListener('click', () => exportBackupJson());
  els.resetFixtureBtn.addEventListener('click', () => resetFixtureCache());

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

  els.cardFront.addEventListener('click', () => flipCard());
  els.cardFront.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      flipCard();
    }
  });
  els.flipBtn.addEventListener('click', () => flipCard());

  els.quickAddContextBtn.addEventListener('click', e => {
    e.stopPropagation();
    openInlineEditor(true);
  });

  els.editContextToggle.addEventListener('click', () => {
    if (state.isEditingContext) {
      state.isEditingContext = false;
      els.editContextForm.hidden = true;
    } else {
      openInlineEditor(false);
    }
  });

  els.cancelContextBtn.addEventListener('click', () => {
    state.isEditingContext = false;
    els.editContextForm.hidden = true;
  });

  els.editContextForm.addEventListener('submit', e => {
    e.preventDefault();
    saveInlineContext();
  });

  els.gradeRow.querySelectorAll('[data-rating]').forEach(btn => {
    btn.addEventListener('click', () => gradeCurrent(Number(btn.dataset.rating)));
  });

  els.cardSpeakBtn.addEventListener('click', e => {
    e.stopPropagation();
    const rec = currentWordRecord();
    if (rec) speakWord(rec.word);
  });

  bindSwipeGestures();

  document.addEventListener('keydown', e => {
    if (state.view !== 'review') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (e.key === 'Escape') {
      switchTab('today');
      return;
    }
    if (!state.isFlipped && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      flipCard();
      return;
    }
    if (state.isFlipped && (e.key === '1' || e.key === '2' || e.key === '3')) {
      e.preventDefault();
      gradeCurrent(Number(e.key));
    }
  });

  window.addEventListener('online', () => {
    state.isOnline = true;
    renderSyncUI();
    if (!FIXTURE_MODE) void flushQueue();
  });

  window.addEventListener('offline', () => {
    state.isOnline = false;
    renderSyncUI();
  });
}

function bindSwipeGestures() {
  const card = els.flashcard;
  const threshold = 88;

  card.addEventListener('pointerdown', e => {
    if (state.view !== 'review' || !state.isFlipped || state.isEditingContext || state.isGradingTransition) return;
    if (e.target.closest('button, input, textarea, summary, pre')) return;
    swipeState.active = true;
    swipeState.pointerId = e.pointerId;
    swipeState.startX = e.clientX;
    swipeState.startY = e.clientY;
    swipeState.dx = 0;
    swipeState.lockedHorizontal = false;
  });

  card.addEventListener('pointermove', e => {
    if (!swipeState.active || e.pointerId !== swipeState.pointerId) return;
    const dx = e.clientX - swipeState.startX;
    const dy = e.clientY - swipeState.startY;

    if (!swipeState.lockedHorizontal) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        resetSwipe();
        return;
      }
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        swipeState.lockedHorizontal = true;
        card.classList.add('dragging');
        card.setPointerCapture?.(e.pointerId);
      } else {
        return;
      }
    }

    swipeState.dx = dx;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const rot = reduced ? 0 : Math.max(-9, Math.min(9, dx / 22));
    card.style.transform = reduced ? '' : `translateX(${dx}px) rotate(${rot}deg)`;

    const ratio = Math.min(1, Math.abs(dx) / threshold);
    els.swipeLeftHint.style.opacity = dx < -12 ? String(ratio) : '0';
    els.swipeRightHint.style.opacity = dx > 12 ? String(ratio) : '0';
    card.classList.toggle('swiping-left', dx < -24);
    card.classList.toggle('swiping-right', dx > 24);
  });

  const endHandler = e => {
    if (!swipeState.active || e.pointerId !== swipeState.pointerId) return;
    const dx = swipeState.dx;
    const rating = swipeState.lockedHorizontal ? ratingFromSwipe(dx, threshold) : null;
    if (rating !== null) {
      animateSwipeOutAndGrade(rating);
    } else {
      resetSwipe();
    }
  };

  card.addEventListener('pointerup', endHandler);
  card.addEventListener('pointercancel', endHandler);
}

function animateSwipeOutAndGrade(rating) {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  swipeState.active = false;
  swipeState.lockedHorizontal = false;
  els.flashcard.classList.remove('dragging', 'swiping-left', 'swiping-right');
  els.swipeLeftHint.style.opacity = '0';
  els.swipeRightHint.style.opacity = '0';

  if (reduced) {
    els.flashcard.style.transform = '';
    gradeCurrent(rating);
    return;
  }

  state.isGradingTransition = true;
  els.flashcard.style.transform = '';
  els.flashcard.classList.add(rating === RATING.AGAIN ? 'exit-left' : 'exit-right');
  window.setTimeout(() => {
    els.flashcard.classList.remove('exit-left', 'exit-right');
    state.isGradingTransition = false;
    gradeCurrent(rating);
  }, 170);
}

function resetSwipe() {
  swipeState.active = false;
  swipeState.pointerId = null;
  swipeState.dx = 0;
  swipeState.lockedHorizontal = false;
  els.flashcard.classList.remove('dragging', 'swiping-left', 'swiping-right');
  els.flashcard.style.transform = '';
  els.swipeLeftHint.style.opacity = '0';
  els.swipeRightHint.style.opacity = '0';
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    state.pwaStatus = '当前浏览器不支持 Service Worker';
    return;
  }
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !isLocal) {
    state.pwaStatus = '需 HTTPS 才可启用离线缓存';
    return;
  }
  navigator.serviceWorker.register('./sw.js', { scope: './' })
    .then(reg => {
      state.pwaStatus = reg.active ? '离线缓存已就绪（hv-shell-v3）' : '离线缓存安装中…';
      if (reg.waiting) {
        state.pwaStatus = '检测到新版本，刷新页面生效';
      }
      renderMe();
    })
    .catch(() => {
      state.pwaStatus = '离线缓存注册失败';
      renderMe();
    });
}

async function bootstrap() {
  const cachedRecords = readJson(KEYS.RECORDS, []);
  const cachedSnapshot = readJson(KEYS.SNAPSHOT, null);

  if (cachedRecords.length) {
    state.records = cachedRecords;
    state.snapshot = buildTodaySnapshot(state.records, cachedSnapshot, {
      dailyLimit: state.dailyLimit,
      timeZone: STUDY_TIMEZONE,
      rolloverHour: STUDY_ROLLOVER_HOUR,
    });
    persistState();
    state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
    render();
  }

  await refreshFromSource(cachedRecords.length > 0);
}

async function refreshFromSource(silent) {
  if (FIXTURE_MODE) {
    try {
      const resp = await fetch('./tests/fixtures/words-legacy-sanitized.json');
      const data = await resp.json();
      if (!state.records.length) {
        const migrated = migrateRecords(data.records || [], {
          dailyLimit: state.dailyLimit,
          timeZone: STUDY_TIMEZONE,
          rolloverHour: STUDY_ROLLOVER_HOUR,
        });
        state.records = migrated.records;
        state.snapshot = migrated.todaySnapshot;
      } else {
        state.snapshot = buildTodaySnapshot(state.records, state.snapshot, {
          dailyLimit: state.dailyLimit,
        });
      }
      persistState();
      setBanner('当前为脱敏演示数据（?fixture=1），进度仅存本地。', 'warn');
      if (state.tab === 'today' && state.view !== 'review') {
        state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
      }
      render();
      void enrichTodayContexts();
    } catch (err) {
      setBanner(`演示数据加载失败：${err.message}`, 'error');
      render();
    }
    return;
  }

  try {
    const serverRecords = await fetchRemoteRecords();
    if (!state.records.length) {
      const migrated = migrateRecords(serverRecords, {
        dailyLimit: state.dailyLimit,
        timeZone: STUDY_TIMEZONE,
        rolloverHour: STUDY_ROLLOVER_HOUR,
      });
      state.records = migrated.records;
      state.snapshot = migrated.todaySnapshot;
    } else {
      const reconciled = reconcileServerRecords(state.records, serverRecords, state.pendingActions, {
        dailyLimit: state.dailyLimit,
      });
      state.records = reconciled.records;
      state.snapshot = buildTodaySnapshot(state.records, state.snapshot, {
        dailyLimit: state.dailyLimit,
        timeZone: STUDY_TIMEZONE,
        rolloverHour: STUDY_ROLLOVER_HOUR,
      });
    }

    persistState();
    setBanner('');
    if (state.view === 'loading' || state.view === 'empty') {
      state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
    }
    render();
    void enrichTodayContexts();
    void probeBackendV2();
  } catch (err) {
    if (!silent || !state.records.length) {
      setBanner(
        state.records.length
          ? `离线中，已加载本地缓存继续复习（待同步 ${state.pendingActions.length} 条）。`
          : `暂时无法拉取词库：${err.message}`,
        state.records.length ? 'warn' : 'error',
      );
      if (state.records.length && state.view === 'loading') {
        state.view = state.snapshot?.wordIds?.length ? 'today' : 'empty';
      }
      render();
    }
  }
}

async function fetchRemoteRecords() {
  try {
    const resp = await fetch(API_URL, { redirect: 'follow' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data?.ok) throw new Error(data?.error || 'API error');
    return data.records || [];
  } catch {
    const data = await loadJsonp(API_URL);
    return data.records || [];
  }
}

function loadJsonp(url) {
  return new Promise((resolve, reject) => {
    const cb = `hvCb_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const script = document.createElement('script');
    const sep = url.includes('?') ? '&' : '?';
    window[cb] = payload => {
      delete window[cb];
      script.remove();
      resolve(payload);
    };
    script.onerror = () => {
      delete window[cb];
      script.remove();
      reject(new Error('JSONP load failed'));
    };
    script.src = `${url}${sep}callback=${cb}`;
    document.body.appendChild(script);
  });
}

async function probeBackendV2() {
  try {
    const res = await postGasAction(API_URL, { action: 'ping' });
    state.backendV2Ready = Boolean(res?.ok && res?.pong && Number(res?.schemaVersion) >= SCHEMA_VERSION);
  } catch {
    state.backendV2Ready = false;
  }
  renderSyncUI();
  if (state.backendV2Ready && state.pendingActions.length) {
    void flushQueue();
  }
}

async function enrichTodayContexts() {
  if (!state.snapshot?.wordIds?.length) return;
  let dirty = false;

  for (const id of state.snapshot.wordIds) {
    const rec = state.records.find(r => r.id === id);
    if (!rec) continue;
    if (rec.context_source === 'user' || rec.dataFlag === 'needs_check') continue;
    if (rec.context_sentence && rec.phonetic) continue;

    const info = await fetchDictionaryContext(rec.word, { cache: state.contextCache });
    if (info.source === 'error') continue;

    if (info.example && !rec.context_sentence) {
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
  }
}

function switchTab(tab) {
  stopAudio();
  resetSwipe();
  state.tab = tab;
  state.isFlipped = false;
  state.isEditingContext = false;

  if (tab === 'today') {
    state.view = state.snapshot?.wordIds?.length ? 'today' : 'empty';
  } else {
    state.view = tab;
  }
  render();
}

function startSession() {
  const remaining = remainingWordIds();
  if (!remaining.length) {
    state.view = 'complete';
    render();
    return;
  }
  state.tab = 'today';
  state.isFlipped = false;
  state.isEditingContext = false;
  state.view = 'review';
  resetSwipe();
  render();
}

function flipCard() {
  if (state.isFlipped) return;
  state.isFlipped = true;
  renderReviewCard();
}

function openInlineEditor(flipFirst) {
  const rec = currentWordRecord();
  if (!rec) return;
  if (flipFirst && !state.isFlipped) {
    state.isFlipped = true;
  }
  state.isEditingContext = true;
  renderReviewCard();
  els.editSentenceInput.value = rec.context_sentence || '';
  els.editNoteInput.value = rec.note || '';
  els.editContextForm.hidden = false;
  els.editSentenceInput.focus();
}

function gradeCurrent(rating) {
  const rec = currentWordRecord();
  if (!rec || !state.isFlipped) return;

  const now = new Date();
  const next = computeNextSrs(rec, rating, now, {
    timeZone: STUDY_TIMEZONE,
    rolloverHour: STUDY_ROLLOVER_HOUR,
  });
  const actionId = createActionId('rev');

  rec.srsState = next.srsState;
  rec.status = next.status;
  rec.due_at = next.due_at;
  rec.interval = next.interval;
  rec.stability = next.stability;
  rec.difficulty = next.difficulty;
  rec.reps = next.reps;
  rec.lapses = next.lapses;
  rec.review_log = next.review_log;
  rec.lastReviewedAt = now.toISOString();
  rec.reviewCount = Number(rec.reviewCount || 0) + 1;
  rec.metaRev = Number(rec.metaRev || 1) + 1;
  rec.updated_at = now.toISOString();
  rec.lastActionIds = [...(rec.lastActionIds || []), actionId].slice(-20);
  rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;

  if (!state.snapshot.completedIds.includes(rec.id)) {
    state.snapshot.completedIds.push(rec.id);
  }
  if (rating === RATING.AGAIN && !state.snapshot.lapsedIds.includes(rec.id)) {
    state.snapshot.lapsedIds.push(rec.id);
  }

  if (!FIXTURE_MODE) {
    state.pendingActions = enqueuePendingAction(state.pendingActions, {
      action_id: actionId,
      action: 'review',
      id: rec.id,
      word: rec.word,
      status: rec.status,
      lastReviewedAt: rec.lastReviewedAt,
      meta_json: rec.meta_json,
    });
    void flushQueue();
  }

  state.isFlipped = false;
  state.isEditingContext = false;
  resetSwipe();
  persistState();

  if (!remainingWordIds().length) {
    state.view = 'complete';
  }
  render();
}

function saveInlineContext() {
  const rec = currentWordRecord();
  if (!rec) return;
  const sentence = els.editSentenceInput.value.trim();
  const note = els.editNoteInput.value.trim();
  const nowIso = new Date().toISOString();
  const actionId = createActionId('ctx');

  rec.context_sentence = sentence;
  rec.context_source = sentence ? 'user' : 'placeholder';
  rec.note = note;
  rec.metaRev = Number(rec.metaRev || 1) + 1;
  rec.updated_at = nowIso;
  rec.lastActionIds = [...(rec.lastActionIds || []), actionId].slice(-20);
  rec.meta_json = serializeMetaWithCap(extractMetaSlice(rec)).json;

  if (!FIXTURE_MODE) {
    state.pendingActions = enqueuePendingAction(state.pendingActions, {
      action_id: actionId,
      action: 'patch_meta',
      id: rec.id,
      word: rec.word,
      meta_json: rec.meta_json,
    });
    void flushQueue();
  }

  state.isEditingContext = false;
  els.editContextForm.hidden = true;
  persistState();
  renderReviewCard();
  renderSyncUI();
}

function addExtraBacklogWords(count) {
  if (!state.snapshot) return;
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
  const batch = state.pendingActions.slice(0, 10);

  try {
    const res = await postGasAction(API_URL, { action: 'batch', items: batch });
    if (res?.ok && Array.isArray(res.results)) {
      const ackIds = res.results
        .filter(item => item?.ok || item?.duplicate)
        .map(item => item.action_id)
        .filter(Boolean);
      state.pendingActions = ackPendingActions(state.pendingActions, ackIds);
      persistState();
    }
  } catch {
    // Keep offline queue untouched for retry on reconnect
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
  const nextId = remainingWordIds()[0];
  if (!nextId) return null;
  return state.records.find(r => r.id === nextId) || null;
}

function availableBacklogCount() {
  if (!state.snapshot) return 0;
  const dayKey = getStudyDayKey(new Date(), { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR });
  const inSnapshot = new Set(state.snapshot.wordIds);
  return state.records.filter(r => (
    !inSnapshot.has(r.id)
    && isDueOnDay(r, dayKey, { timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR })
  )).length;
}

function render() {
  const inReview = state.view === 'review';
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
    if (active) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  renderSyncUI();
  els.statusBanner.hidden = !state.bannerMessage;
  els.statusBanner.textContent = state.bannerMessage;
  els.statusBanner.dataset.tone = state.bannerTone;

  if (state.view === 'today') renderToday();
  if (state.view === 'review') renderReviewCard();
  if (state.view === 'complete') renderComplete();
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

  els.studyDayLabel.textContent = `${snap.dayKey} · 伦敦学习日`;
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
  if (!rec) {
    state.view = 'complete';
    render();
    return;
  }

  const total = state.snapshot.wordIds.length;
  const currentNum = Math.min(total, state.snapshot.completedIds.length + 1);
  const pct = total ? Math.round(((currentNum - 1) / total) * 100) : 0;
  const hasSentence = Boolean(rec.context_sentence && rec.context_sentence.trim());

  els.reviewCounter.textContent = `${currentNum} / ${total}`;
  els.reviewProgressFill.style.width = `${pct}%`;
  els.reviewProgressBar.setAttribute('aria-valuemax', String(total));
  els.reviewProgressBar.setAttribute('aria-valuenow', String(currentNum));

  // Quiet empty-context behavior: show badge only when sentence exists; otherwise subtle "+ 补原句"
  if (hasSentence) {
    els.contextBadge.hidden = false;
    els.contextBadge.textContent = rec.context_source === 'user' ? '原句' : '词典例句';
    els.contextBadge.className = `ctx-badge ${rec.context_source || 'dictionary'}`;
    els.quickAddContextBtn.hidden = true;
  } else {
    els.contextBadge.hidden = true;
    els.quickAddContextBtn.hidden = state.isFlipped;
  }
  els.flagBadge.hidden = rec.dataFlag !== 'needs_check';

  els.cardFront.hidden = state.isFlipped;
  els.cardBack.hidden = !state.isFlipped;
  els.flipBtn.hidden = state.isFlipped;
  els.gradeRow.hidden = !state.isFlipped;
  els.swipeTip.hidden = !state.isFlipped;

  if (!state.isFlipped) {
    els.frontWord.textContent = rec.word;
    if (hasSentence) {
      els.frontContextWrap.hidden = false;
      renderHighlightedText(els.frontContext, rec.context_sentence, rec.word);
    } else {
      els.frontContextWrap.hidden = true;
      els.frontContext.textContent = '';
    }
    return;
  }

  // Back
  els.backWord.textContent = rec.word;
  els.backPhoneticPos.textContent = [rec.phonetic, rec.pos].filter(Boolean).join(' · ');
  els.backShortMeaning.textContent = rec.short_meaning || '展开下方查看详细释义';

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

  if (rec.note) {
    els.backNoteText.hidden = false;
    els.backNoteText.textContent = `备注：${rec.note}`;
  } else {
    els.backNoteText.hidden = true;
  }

  els.editContextForm.hidden = !state.isEditingContext;
  els.fullDetailBox.open = false;
  els.fullTranslation.textContent = rec.translation || '无详细释义记录。';

  const previews = previewIntervals(rec, new Date(), {
    timeZone: STUDY_TIMEZONE,
    rolloverHour: STUDY_ROLLOVER_HOUR,
  });
  els.intAgain.textContent = previews[RATING.AGAIN];
  els.intHard.textContent = previews[RATING.HARD];
  els.intGood.textContent = previews[RATING.GOOD];
  els.swipeLeftHint.textContent = `忘了 · ${previews[RATING.AGAIN]}`;
  els.swipeRightHint.textContent = `记得 · ${previews[RATING.GOOD]}`;
}

function renderComplete() {
  const done = state.snapshot?.completedIds?.length || 0;
  const lapsed = state.snapshot?.lapsedIds?.length || 0;
  const next = findNextUpcomingReview(state.records);
  const extraAvail = availableBacklogCount();

  els.doneCount.textContent = String(done);
  els.lapsedCount.textContent = String(lapsed);
  els.nextMeetingLabel.textContent = next ? next.label : '待定';
  els.completeSub.textContent = next
    ? `下次见面：${next.label} ${next.count} 词（每日上限 ${state.dailyLimit} 词分摊）`
    : '今日队列已清空。';

  els.completeExtraBtn.hidden = extraAvail === 0;
  els.completeExtraBtn.textContent = `再加 ${Math.min(5, extraAvail)} 个积压词`;
}

function renderLibrary() {
  const filtered = state.records.filter(rec => {
    const matchFilter = (
      state.libFilter === 'all'
      || (state.libFilter === 'learning' && rec.srsState !== 'mastered_check')
      || (state.libFilter === 'mastered_check' && rec.srsState === 'mastered_check')
      || (state.libFilter === 'needs_check' && rec.dataFlag === 'needs_check')
    );
    if (!matchFilter) return false;
    if (!state.libQuery) return true;
    const hay = `${rec.word} ${rec.short_meaning} ${rec.context_sentence}`.toLowerCase();
    return hay.includes(state.libQuery);
  });

  els.libraryTotalCount.textContent = String(filtered.length);
  if (!filtered.length) {
    els.libraryList.innerHTML = '<div class="lib-empty">没有匹配的词条。</div>';
    return;
  }

  els.libraryList.innerHTML = filtered.map(rec => {
    const tagClass = rec.dataFlag === 'needs_check' ? 'needs_check' : rec.srsState;
    const tagText = rec.dataFlag === 'needs_check'
      ? '待核对'
      : rec.srsState === 'mastered_check'
        ? '长间隔'
        : rec.srsState === 'new'
          ? '新词'
          : '复习中';
    return `
      <div class="lib-item">
        <div class="lib-main">
          <strong>${escapeHtml(rec.word)}</strong>
          <small>${escapeHtml(rec.short_meaning || rec.translation || '')}</small>
        </div>
        <span class="lib-tag ${tagClass}">${tagText}</span>
      </div>
    `;
  }).join('');
}

function renderMe() {
  els.dailyLimitSelect.value = String(state.dailyLimit);
  els.pwaStatusText.textContent = state.pwaStatus;

  const plan = computeFuture7DaysPlan(state.records, new Date(), {
    dailyLimit: state.dailyLimit,
    timeZone: STUDY_TIMEZONE,
    rolloverHour: STUDY_ROLLOVER_HOUR,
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
    badge = '演示数据';
    tone = 'warn';
    detail = '演示模式（?fixture=1），不写入真实词库';
  } else if (!state.isOnline) {
    badge = `离线可用 · 队列 ${state.pendingActions.length}`;
    tone = 'warn';
    detail = `离线中：可继续复习已缓存队列，恢复网络后自动补传（${state.pendingActions.length} 条）`;
  } else if (state.isSyncing) {
    badge = '同步中…';
    detail = '正在提交待同步队列…';
  } else if (state.backendV2Ready) {
    badge = state.pendingActions.length ? `待同步 ${state.pendingActions.length}` : 'V2 已连接';
    tone = state.pendingActions.length ? 'warn' : 'ok';
    detail = `V2 后端已连通 · 待同步 ${state.pendingActions.length} 条`;
  }

  els.syncBadge.textContent = badge;
  els.syncBadge.dataset.tone = tone;
  if (els.meSyncDetail) els.meSyncDetail.textContent = detail;
}

function renderHighlightedText(el, sentence, targetWord) {
  el.textContent = '';
  const segs = highlightTargetInSentence(sentence, targetWord);
  for (const seg of segs) {
    if (seg.highlight) {
      const mark = document.createElement('mark');
      mark.textContent = seg.text;
      el.appendChild(mark);
    } else {
      el.appendChild(document.createTextNode(seg.text));
    }
  }
}

async function speakWord(word) {
  if (!state.soundEnabled || !word) return;
  stopAudio();

  const key = word.toLowerCase();
  const cached = state.contextCache[key];
  let audioUrl = cached?.audioUrl || '';

  if (!audioUrl && state.isOnline) {
    const fetched = await fetchDictionaryContext(word, { cache: state.contextCache });
    audioUrl = fetched.audioUrl || '';
    writeContextCache(state.contextCache);
  }

  if (audioUrl) {
    try {
      const audio = new Audio(audioUrl);
      state.activeAudio = audio;
      await audio.play();
      return;
    } catch {
      // Fallback to speechSynthesis
    }
  }

  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
    const utt = new SpeechSynthesisUtterance(word);
    utt.lang = 'en-US';
    utt.rate = 0.94;
    window.speechSynthesis.speak(utt);
  }
}

function stopAudio() {
  if (state.activeAudio) {
    state.activeAudio.pause();
    state.activeAudio = null;
  }
  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

function toggleSound(enabled) {
  state.soundEnabled = Boolean(enabled);
  localStorage.setItem(KEYS.SOUND, String(state.soundEnabled));
  updateSoundUI();
  if (!state.soundEnabled) stopAudio();
}

function updateSoundUI() {
  els.soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
  els.soundCheckbox.checked = state.soundEnabled;
}

function applyTheme(theme) {
  if (theme === 'system') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = theme;
  }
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
    context_source: rec.context_source,
    note: rec.note,
    dataFlag: rec.dataFlag,
    legacy_created_at: rec.legacy_created_at || '',
    review_log: rec.review_log || [],
    lastActionIds: rec.lastActionIds || [],
  };
}

function setBanner(msg, tone = 'warn') {
  state.bannerMessage = msg;
  state.bannerTone = tone;
}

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
  try {
    const val = JSON.parse(localStorage.getItem(key) || 'null');
    return val ?? fallback;
  } catch {
    return fallback;
  }
}

function readSound() {
  try {
    return localStorage.getItem(KEYS.SOUND) !== 'false';
  } catch {
    return true;
  }
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}
