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
  formatContextSourceBadge,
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
  THEME: 'hv-v2-theme',
  SOUND: 'hv-v2-sound',
};

const THEME_CYCLE = ['system', 'light', 'dark', 'paper'];
const THEME_LABELS = { system: '系统', light: '浅色', dark: '深色', paper: '纸感' };

const state = {
  records: [],
  snapshot: null,
  pendingActions: readJson(KEYS.PENDING, []),
  contextCache: readContextCache(),
  view: 'loading', // loading | today | review | complete | empty
  isFlipped: false,
  isEditingContext: false,
  selectedForecastIdx: 0,
  soundEnabled: readSound(),
  theme: localStorage.getItem(KEYS.THEME) || 'system',
  backendV2Ready: false,
  isOnline: navigator.onLine,
  isSyncing: false,
  activeAudio: null,
  lastEnrichKey: '',
  bannerMessage: '',
  bannerTone: 'warn',
};

const $ = id => document.getElementById(id);

const els = {
  syncBadge: $('syncBadge'),
  soundBtn: $('soundBtn'),
  themeBtn: $('themeBtn'),
  statusBanner: $('statusBanner'),
  viewLoading: $('viewLoading'),
  viewToday: $('viewToday'),
  viewReview: $('viewReview'),
  viewComplete: $('viewComplete'),
  viewEmpty: $('viewEmpty'),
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
  capLine: $('capLine'),
  forecastBars: $('forecastBars'),
  forecastCaption: $('forecastCaption'),
  libraryFootnote: $('libraryFootnote'),
  refreshBtn: $('refreshBtn'),
  backTodayBtn: $('backTodayBtn'),
  reviewCounter: $('reviewCounter'),
  reviewProgressBar: $('reviewProgressBar'),
  reviewProgressFill: $('reviewProgressFill'),
  contextBadge: $('contextBadge'),
  flagBadge: $('flagBadge'),
  cardSpeakBtn: $('cardSpeakBtn'),
  cardFront: $('cardFront'),
  cardBack: $('cardBack'),
  frontWord: $('frontWord'),
  frontContext: $('frontContext'),
  frontContextHint: $('frontContextHint'),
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
  brandHome: $('brandHome'),
};

applyTheme(state.theme);
updateSoundBtn();
bindEvents();
bootstrap();

function bindEvents() {
  els.brandHome.addEventListener('click', e => {
    e.preventDefault();
    goHome();
  });

  els.themeBtn.addEventListener('click', () => {
    const next = THEME_CYCLE[(THEME_CYCLE.indexOf(state.theme) + 1) % THEME_CYCLE.length];
    state.theme = next;
    localStorage.setItem(KEYS.THEME, next);
    applyTheme(next);
  });

  els.soundBtn.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    localStorage.setItem(KEYS.SOUND, String(state.soundEnabled));
    updateSoundBtn();
    if (!state.soundEnabled) stopAudio();
  });

  els.startBtn.addEventListener('click', () => startSession());
  els.extraFromHomeBtn.addEventListener('click', () => addExtraBacklogWords(5));
  els.completeExtraBtn.addEventListener('click', () => addExtraBacklogWords(5));
  els.completeHomeBtn.addEventListener('click', () => goHome());
  els.backTodayBtn.addEventListener('click', () => goHome());
  els.refreshBtn.addEventListener('click', () => refreshFromSource(false));
  els.emptyRefreshBtn.addEventListener('click', () => refreshFromSource(false));

  els.cardFront.addEventListener('click', () => flipCard());
  els.cardFront.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      flipCard();
    }
  });
  els.flipBtn.addEventListener('click', () => flipCard());

  els.gradeRow.querySelectorAll('[data-rating]').forEach(btn => {
    btn.addEventListener('click', () => gradeCurrent(Number(btn.dataset.rating)));
  });

  els.cardSpeakBtn.addEventListener('click', e => {
    e.stopPropagation();
    const rec = currentWordRecord();
    if (rec) speakWord(rec.word);
  });

  els.editContextToggle.addEventListener('click', () => {
    const rec = currentWordRecord();
    if (!rec) return;
    state.isEditingContext = !state.isEditingContext;
    if (state.isEditingContext) {
      els.editSentenceInput.value = rec.context_sentence || '';
      els.editNoteInput.value = rec.note || '';
      els.editContextForm.hidden = false;
      els.editSentenceInput.focus();
    } else {
      els.editContextForm.hidden = true;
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

  document.addEventListener('keydown', e => {
    if (state.view !== 'review') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (e.key === 'Escape') {
      goHome();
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
    renderSyncBadge();
    if (!FIXTURE_MODE) flushQueue();
  });

  window.addEventListener('offline', () => {
    state.isOnline = false;
    renderSyncBadge();
  });
}

async function bootstrap() {
  // Load persistent local cache first (no 6h expiry so offline review always works)
  const cachedRecords = readJson(KEYS.RECORDS, []);
  const cachedSnapshot = readJson(KEYS.SNAPSHOT, null);

  if (cachedRecords.length) {
    state.records = cachedRecords;
    state.snapshot = buildTodaySnapshot(state.records, cachedSnapshot, {
      dailyLimit: DAILY_LIMIT_DEFAULT,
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
          dailyLimit: DAILY_LIMIT_DEFAULT,
          timeZone: STUDY_TIMEZONE,
          rolloverHour: STUDY_ROLLOVER_HOUR,
        });
        state.records = migrated.records;
        state.snapshot = migrated.todaySnapshot;
      } else {
        state.snapshot = buildTodaySnapshot(state.records, state.snapshot, {
          dailyLimit: DAILY_LIMIT_DEFAULT,
        });
      }
      persistState();
      setBanner('当前为脱敏演示数据（?fixture=1），进度仅存本地演示缓存。', 'warn');
      state.view = state.snapshot.wordIds.length ? 'today' : 'empty';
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
    const hasExistingV2 = state.records.length > 0;

    if (!hasExistingV2) {
      const migrated = migrateRecords(serverRecords, {
        dailyLimit: DAILY_LIMIT_DEFAULT,
        timeZone: STUDY_TIMEZONE,
        rolloverHour: STUDY_ROLLOVER_HOUR,
      });
      state.records = migrated.records;
      state.snapshot = migrated.todaySnapshot;
    } else {
      const reconciled = reconcileServerRecords(state.records, serverRecords, state.pendingActions, {
        dailyLimit: DAILY_LIMIT_DEFAULT,
      });
      state.records = reconciled.records;
      state.snapshot = buildTodaySnapshot(state.records, state.snapshot, {
        dailyLimit: DAILY_LIMIT_DEFAULT,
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
          ? `离线或网络异常，已使用本地缓存继续复习（待同步 ${state.pendingActions.length} 条）。`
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
  renderSyncBadge();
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

function goHome() {
  stopAudio();
  state.isFlipped = false;
  state.isEditingContext = false;
  state.view = state.snapshot?.wordIds?.length ? 'today' : 'empty';
  render();
}

function startSession() {
  const remaining = remainingWordIds();
  if (!remaining.length) {
    state.view = 'complete';
    render();
    return;
  }
  state.isFlipped = false;
  state.isEditingContext = false;
  state.view = 'review';
  render();
}

function flipCard() {
  // Never record a review on flip (fixes legacy V1 Reveal bug)
  if (state.isFlipped) return;
  state.isFlipped = true;
  renderReviewCard();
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
  renderSyncBadge();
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
    renderSyncBadge();
    return;
  }

  state.isSyncing = true;
  renderSyncBadge();
  const batch = state.pendingActions.slice(0, 10);

  try {
    const res = await postGasAction(API_URL, {
      action: 'batch',
      items: batch,
    });
    if (res?.ok && Array.isArray(res.results)) {
      const ackIds = res.results
        .filter(item => item?.ok || item?.duplicate)
        .map(item => item.action_id)
        .filter(Boolean);
      state.pendingActions = ackPendingActions(state.pendingActions, ackIds);
      persistState();
    }
  } catch {
    // Keep offline queue untouched for retry on next online event
  } finally {
    state.isSyncing = false;
    renderSyncBadge();
  }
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
  els.viewLoading.hidden = state.view !== 'loading';
  els.viewToday.hidden = state.view !== 'today';
  els.viewReview.hidden = state.view !== 'review';
  els.viewComplete.hidden = state.view !== 'complete';
  els.viewEmpty.hidden = state.view !== 'empty';

  renderSyncBadge();
  renderBanner();

  if (state.view === 'today') renderToday();
  if (state.view === 'review') renderReviewCard();
  if (state.view === 'complete') renderComplete();
  if (state.view === 'empty') {
    const next = findNextUpcomingReview(state.records);
    els.emptySub.textContent = next
      ? `下次到期：${next.label}（${next.count} 个词）`
      : '词库中暂无已排期词条。';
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
    els.todaySubtitle.textContent = `约 ${estMinutes} 分钟 · 上限 ${DAILY_LIMIT_DEFAULT} 词 / 天`;
    els.startBtn.textContent = doneToday > 0 ? '继续今日复习' : '开始今日复习';
    els.extraFromHomeBtn.hidden = true;
  }

  els.todayProgressWrap.hidden = doneToday === 0;
  const pct = totalToday ? Math.round((doneToday / totalToday) * 100) : 0;
  els.homeProgressFill.style.width = `${pct}%`;
  els.homeProgressBar.setAttribute('aria-valuemax', String(totalToday));
  els.homeProgressBar.setAttribute('aria-valuenow', String(doneToday));
  els.homeProgressText.textContent = `${doneToday} / ${totalToday}`;

  els.libraryFootnote.textContent = `个人语料库 ${state.records.length} 词`;
  renderForecast();
}

function renderForecast() {
  const plan = computeFuture7DaysPlan(state.records, new Date(), {
    dailyLimit: DAILY_LIMIT_DEFAULT,
    timeZone: STUDY_TIMEZONE,
    rolloverHour: STUDY_ROLLOVER_HOUR,
  });

  const maxPool = Math.max(DAILY_LIMIT_DEFAULT, ...plan.map(d => d.pool));
  const chartHeightPx = 98;
  const barBaseOffsetPx = 21; // .f-day height (16px) + .f-col gap (5px)
  const capBottomPx = Math.round((DAILY_LIMIT_DEFAULT / maxPool) * chartHeightPx) + barBaseOffsetPx;
  els.capLine.style.bottom = `${capBottomPx}px`;

  els.forecastBars.innerHTML = plan.map((day, idx) => {
    const schedPx = day.scheduled ? Math.max(6, Math.round((day.scheduled / maxPool) * chartHeightPx)) : 2;
    const deferPx = day.deferred ? Math.max(5, Math.round((day.deferred / maxPool) * chartHeightPx)) : 0;
    const dayLabel = idx === 0 ? '今天' : day.dayKey.slice(5);
    const sel = idx === state.selectedForecastIdx ? 'selected' : '';
    const todayCls = idx === 0 ? 'today' : '';

    return `
      <button class="f-col ${todayCls} ${sel}" type="button" role="listitem" data-idx="${idx}"
        aria-label="${dayLabel}：安排 ${day.scheduled} 词，顺延 ${day.deferred} 词">
        <span class="f-num">
          ${day.scheduled}
          ${day.deferred ? `<span class="plus">+${day.deferred}</span>` : ''}
        </span>
        <div class="f-stack">
          <div class="f-sched" style="height:${schedPx}px"></div>
          ${deferPx ? `<div class="f-defer" style="height:${deferPx}px"></div>` : ''}
        </div>
        <span class="f-day">${dayLabel}</span>
      </button>
    `;
  }).join('');

  els.forecastBars.querySelectorAll('.f-col').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedForecastIdx = Number(btn.dataset.idx);
      renderForecast();
    });
  });

  const chosen = plan[state.selectedForecastIdx] || plan[0];
  const chosenLabel = state.selectedForecastIdx === 0 ? '今天' : chosen.dayKey.slice(5);
  els.forecastCaption.textContent = chosen.deferred > 0
    ? `${chosenLabel}：到期 ${chosen.rawDue}${chosen.carriedIn ? ` + 顺延 ${chosen.carriedIn}` : ''} → 安排 ${chosen.scheduled} 词，${chosen.deferred} 词顺延至次日。`
    : `${chosenLabel}：到期 ${chosen.rawDue}${chosen.carriedIn ? ` + 顺延 ${chosen.carriedIn}` : ''} → 全部安排 ${chosen.scheduled} 词，无顺延。`;
}

function renderReviewCard() {
  const rec = currentWordRecord();
  if (!rec) {
    state.view = 'complete';
    renderComplete();
    return;
  }

  const total = state.snapshot.wordIds.length;
  const currentNum = Math.min(total, state.snapshot.completedIds.length + 1);
  const pct = total ? Math.round(((currentNum - 1) / total) * 100) : 0;

  els.reviewCounter.textContent = `${currentNum} / ${total}`;
  els.reviewProgressFill.style.width = `${pct}%`;
  els.reviewProgressBar.setAttribute('aria-valuemax', String(total));
  els.reviewProgressBar.setAttribute('aria-valuenow', String(currentNum));

  els.contextBadge.textContent = formatContextSourceBadge(rec.context_source);
  els.contextBadge.className = `ctx-badge ${rec.context_source || 'placeholder'}`;
  els.flagBadge.hidden = rec.dataFlag !== 'needs_check';

  els.cardFront.hidden = state.isFlipped;
  els.cardBack.hidden = !state.isFlipped;
  els.flipBtn.hidden = state.isFlipped;
  els.gradeRow.hidden = !state.isFlipped;

  if (!state.isFlipped) {
    els.frontWord.textContent = rec.word;
    if (rec.context_sentence) {
      els.frontContext.hidden = false;
      els.frontContextHint.hidden = true;
      renderHighlightedText(els.frontContext, rec.context_sentence, rec.word);
    } else {
      els.frontContext.hidden = true;
      els.frontContextHint.hidden = false;
    }
    return;
  }

  // Back side
  els.backWord.textContent = rec.word;
  els.backPhoneticPos.textContent = [rec.phonetic, rec.pos].filter(Boolean).join(' · ');
  els.backShortMeaning.textContent = rec.short_meaning || '暂无简短释义，请展开详细释义。';

  if (Array.isArray(rec.collocations) && rec.collocations.length) {
    els.collocationsWrap.hidden = false;
    els.collocationsList.innerHTML = rec.collocations.slice(0, 4).map(c => `<li>${escapeHtml(c)}</li>`).join('');
  } else {
    els.collocationsWrap.hidden = true;
    els.collocationsList.innerHTML = '';
  }

  if (rec.context_sentence) {
    renderHighlightedText(els.backContextText, rec.context_sentence, rec.word);
  } else {
    els.backContextText.textContent = '暂无原句，点击右上角可补一句阅读原句。';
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
    ? `下次见面：${next.label} ${next.count} 词（每日上限 10 词分摊）`
    : '今日队列已清空。';

  els.completeExtraBtn.hidden = extraAvail === 0;
  els.completeExtraBtn.textContent = `再加 ${Math.min(5, extraAvail)} 个积压词`;
}

function renderSyncBadge() {
  if (FIXTURE_MODE) {
    els.syncBadge.textContent = '演示数据';
    els.syncBadge.dataset.tone = 'warn';
    return;
  }
  if (!state.isOnline) {
    els.syncBadge.textContent = `离线 · 队列 ${state.pendingActions.length}`;
    els.syncBadge.dataset.tone = 'warn';
    return;
  }
  if (state.isSyncing) {
    els.syncBadge.textContent = '同步中…';
    els.syncBadge.dataset.tone = '';
    return;
  }
  if (state.backendV2Ready) {
    els.syncBadge.textContent = state.pendingActions.length ? `待同步 ${state.pendingActions.length}` : 'V2 已连接';
    els.syncBadge.dataset.tone = state.pendingActions.length ? 'warn' : 'ok';
    return;
  }
  els.syncBadge.textContent = '本地 V2 · 后端待部署';
  els.syncBadge.dataset.tone = '';
}

function renderBanner() {
  els.statusBanner.hidden = !state.bannerMessage;
  els.statusBanner.textContent = state.bannerMessage;
  els.statusBanner.dataset.tone = state.bannerTone;
}

function setBanner(msg, tone = 'warn') {
  state.bannerMessage = msg;
  state.bannerTone = tone;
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
      // Fall through to speech synthesis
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

function applyTheme(theme) {
  if (theme === 'system') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = theme;
  }
  els.themeBtn.textContent = THEME_LABELS[theme] || '系统';
}

function updateSoundBtn() {
  els.soundBtn.setAttribute('aria-pressed', String(state.soundEnabled));
}

function persistState() {
  try {
    localStorage.setItem(KEYS.RECORDS, JSON.stringify(state.records));
    localStorage.setItem(KEYS.SNAPSHOT, JSON.stringify(state.snapshot));
    localStorage.setItem(KEYS.PENDING, JSON.stringify(state.pendingActions));
  } catch {
    setBanner('浏览器存储空间不足，请导出备份。', 'error');
  }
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
