import {
  DAILY_LIMIT_DEFAULT,
  MASTERED_INTERVAL_DAYS,
  SCHEMA_VERSION,
  STUDY_ROLLOVER_HOUR,
  STUDY_TIMEZONE,
  extractMetaFromRecord,
  normalizeReviewCount,
  normalizeTimestamp,
  serializeMetaWithCap,
} from './schema.js';
import { detectDataFlag, parseLegacyTranslation } from './parser.js';
import {
  buildTodaySnapshot,
  computeFuture7DaysDue,
  computeFuture7DaysPlan,
  dayKeyToDueIso,
  getStudyDayKey,
} from './srs.js';

/**
 * Idempotently migrates an array of legacy V1 (and/or already-V2) records into V2 format.
 * Preserves all 11 legacy fields, never mutates original translation text, and guarantees
 * that mastered words land in long-interval check slots (>= 14 days out).
 */
export function migrateRecords(inputRecords, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const dailyLimit = Number(options.dailyLimit || DAILY_LIMIT_DEFAULT);
  const todayKey = getStudyDayKey(now, { timeZone, rolloverHour });
  const nowIso = now.toISOString();

  const valid = (inputRecords || []).filter(r => r && String(r.word || '').trim());

  // Partition already-migrated V2 records vs legacy records needing migration
  const alreadyV2 = [];
  const legacyNew = [];
  const legacyLearning = [];
  const legacyMastered = [];

  for (const raw of valid) {
    const meta = extractMetaFromRecord(raw);
    if (meta.schemaVersion === SCHEMA_VERSION && meta.due_at) {
      alreadyV2.push(normalizeExistingV2(raw, meta));
      continue;
    }
    const status = raw.status === 'mastered' ? 'mastered' : 'learning';
    const rc = normalizeReviewCount(raw.reviewCount);
    if (status === 'mastered') {
      legacyMastered.push(raw);
    } else if (rc === 0) {
      legacyNew.push(raw);
    } else {
      legacyLearning.push(raw);
    }
  }

  // Deterministic sorting so repeated runs produce identical schedules
  const byCreatedAsc = (a, b) => {
    const ta = Date.parse(normalizeTimestamp(a.createdAt).iso || '') || 0;
    const tb = Date.parse(normalizeTimestamp(b.createdAt).iso || '') || 0;
    return ta - tb || String(a.id || a.word).localeCompare(String(b.id || b.word));
  };

  const byLastReviewAsc = (a, b) => {
    const ta = Date.parse(normalizeTimestamp(a.lastReviewedAt).iso || '') || 0;
    const tb = Date.parse(normalizeTimestamp(b.lastReviewedAt).iso || '') || 0;
    const rcDiff = normalizeReviewCount(a.reviewCount) - normalizeReviewCount(b.reviewCount);
    return ta - tb || rcDiff || byCreatedAsc(a, b);
  };

  legacyNew.sort(byCreatedAsc);
  legacyLearning.sort(byLastReviewAsc);
  legacyMastered.sort(byLastReviewAsc);

  const migrated = [...alreadyV2];

  // Spread new words across Days 0..3
  legacyNew.forEach((raw, idx) => {
    const dayOffset = options.lateArrival ? 0 : Math.floor((idx * 4) / Math.max(1, legacyNew.length));
    migrated.push(buildV2FromLegacy(raw, {
      srsState: 'new',
      status: 'learning',
      interval: 0,
      stability: 0,
      difficulty: 5.0,
      reps: 0,
      lapses: 0,
      dueOffsetDays: dayOffset,
      todayKey,
      nowIso,
    }));
  });

  // Spread previously-reviewed learning words across Days 0..6
  legacyLearning.forEach((raw, idx) => {
    const rc = normalizeReviewCount(raw.reviewCount);
    const dayOffset = Math.floor((idx * 7) / Math.max(1, legacyLearning.length));
    const stability = Math.max(1.5, Math.min(8, 1.5 + rc * 1.4));
    migrated.push(buildV2FromLegacy(raw, {
      srsState: 'review',
      status: 'learning',
      interval: Math.max(1, Math.round(stability)),
      stability,
      difficulty: Math.max(3.5, 5.4 - rc * 0.2),
      reps: rc,
      lapses: 0,
      dueOffsetDays: dayOffset,
      todayKey,
      nowIso,
    }));
  });

  // Spread mastered words into long-interval check slots (14..60 days out; 0 flood Today)
  legacyMastered.forEach((raw, idx) => {
    const rc = Math.max(1, normalizeReviewCount(raw.reviewCount));
    const spreadSpan = 46; // 14..60 inclusive range width
    const dueOffset = 14 + Math.floor((idx * spreadSpan) / Math.max(1, legacyMastered.length));
    const interval = Math.max(MASTERED_INTERVAL_DAYS, Math.min(60, 18 + rc * 8 + Math.floor(dueOffset / 4)));
    const stability = Number((interval * 1.05).toFixed(2));
    migrated.push(buildV2FromLegacy(raw, {
      srsState: 'mastered_check',
      status: 'mastered',
      interval,
      stability,
      difficulty: Math.max(2.5, 4.6 - rc * 0.35),
      reps: rc,
      lapses: 0,
      dueOffsetDays: dueOffset,
      todayKey,
      nowIso,
    }));
  });

  // Stable final ordering by id so JSON serialization is strictly deterministic
  migrated.sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const todaySnapshot = buildTodaySnapshot(migrated, null, {
    now,
    timeZone,
    rolloverHour,
    dailyLimit,
  });

  return {
    records: migrated,
    todaySnapshot,
    report: buildMigrationReport(valid, migrated, todaySnapshot, now, { timeZone, rolloverHour, dailyLimit }),
  };
}

/**
 * Convenience helper for migrating a single late-arriving Easydict row on load.
 */
export function migrateSingleRecord(raw, options = {}) {
  return migrateRecords([raw], { ...options, lateArrival: true }).records[0];
}

function normalizeExistingV2(raw, meta) {
  const { json } = serializeMetaWithCap(meta);
  return {
    id: String(raw.id || raw.word),
    word: String(raw.word).trim(),
    translation: String(raw.translation || ''),
    service: String(raw.service || ''),
    source: String(raw.source || ''),
    fromLanguage: String(raw.fromLanguage || 'auto'),
    toLanguage: String(raw.toLanguage || 'zh-CN'),
    createdAt: normalizeTimestamp(raw.createdAt).iso || String(raw.createdAt || ''),
    lastReviewedAt: normalizeTimestamp(raw.lastReviewedAt).iso || String(raw.lastReviewedAt || ''),
    reviewCount: normalizeReviewCount(raw.reviewCount),
    status: meta.srsState === 'mastered_check' ? 'mastered' : 'learning',
    ...meta,
    schemaVersion: SCHEMA_VERSION,
    meta_json: json,
  };
}

function buildV2FromLegacy(raw, schedule) {
  const created = normalizeTimestamp(raw.createdAt);
  const lastRev = normalizeTimestamp(raw.lastReviewedAt);
  const reviewCount = normalizeReviewCount(raw.reviewCount);
  const word = String(raw.word || '').trim();
  const translation = String(raw.translation || '');
  const service = String(raw.service || '');

  const parsed = parseLegacyTranslation(translation, service, word);
  const dataFlag = detectDataFlag({ word, translation, service }, parsed);

  // GAS may have generated a bilingual example before the first review
  // supplied a V2 schedule. Keep that pair when migrating the legacy row.
  const saved = extractMetaFromRecord(raw);
  const contextSentence = saved.context_sentence || (!dataFlag && parsed.embeddedExample) || '';
  const contextSource = saved.context_sentence ? saved.context_source : contextSentence ? 'dictionary' : 'placeholder';

  const meta = {
    schemaVersion: SCHEMA_VERSION,
    metaRev: saved.metaRev,
    updated_at: saved.updated_at || schedule.nowIso,
    srsState: schedule.srsState,
    due_at: dayKeyToDueIso(schedule.todayKey, schedule.dueOffsetDays),
    interval: schedule.interval,
    stability: schedule.stability,
    difficulty: Number(schedule.difficulty.toFixed(2)),
    reps: schedule.reps,
    lapses: schedule.lapses,
    short_meaning: parsed.short_meaning,
    pos: parsed.pos,
    phonetic: parsed.phonetic,
    collocations: parsed.collocations,
    context_translation: saved.context_sentence ? saved.context_translation : '',
    context_sentence: contextSentence,
    context_source: contextSource,
    source_ref: '',
    note: '',
    dataFlag,
    legacy_created_at: created.normalized ? created.raw : '',
    review_log: [],
    lastActionIds: [],
  };

  const { json } = serializeMetaWithCap(meta);
  return {
    id: String(raw.id || word),
    word,
    translation,
    service,
    source: String(raw.source || ''),
    fromLanguage: String(raw.fromLanguage || 'auto'),
    toLanguage: String(raw.toLanguage || 'zh-CN'),
    createdAt: created.iso || created.raw,
    lastReviewedAt: lastRev.iso || lastRev.raw,
    reviewCount,
    status: schedule.status,
    ...meta,
    meta_json: json,
  };
}

export function buildMigrationReport(rawRecords, migratedRecords, todaySnapshot, now, options = {}) {
  const byState = { new: 0, learning: 0, review: 0, mastered_check: 0 };
  const contextBySource = { user: 0, dictionary: 0, placeholder: 0 };
  const metaSizes = [];
  let normalizedCreatedCount = 0;
  let flaggedCount = 0;
  let masteredUnder14Days = 0;
  let shortMeaningCount = 0;

  const todayKey = getStudyDayKey(now, options);

  for (const r of migratedRecords) {
    byState[r.srsState] = (byState[r.srsState] || 0) + 1;
    contextBySource[r.context_source] = (contextBySource[r.context_source] || 0) + 1;
    metaSizes.push((r.meta_json || '').length);
    if (r.legacy_created_at) normalizedCreatedCount += 1;
    if (r.dataFlag === 'needs_check') flaggedCount += 1;
    if (r.short_meaning) shortMeaningCount += 1;
    if (r.srsState === 'mastered_check') {
      const dueDay = getStudyDayKey(r.due_at, options);
      const diffMs = Date.parse(`${dueDay}T12:00:00Z`) - Date.parse(`${todayKey}T12:00:00Z`);
      if (diffMs / 86400000 < 14) masteredUnder14Days += 1;
    }
  }

  const todaySet = new Set(todaySnapshot.wordIds);
  const todayRecords = migratedRecords.filter(r => todaySet.has(r.id));
  const todayRealContext = todayRecords.filter(r => r.context_source === 'user' || r.context_source === 'dictionary').length;

  metaSizes.sort((a, b) => a - b);
  const sumSizes = metaSizes.reduce((acc, n) => acc + n, 0);

  return {
    inputCount: rawRecords.length,
    outputCount: migratedRecords.length,
    lostCount: Math.max(0, rawRecords.length - migratedRecords.length),
    normalizedCreatedCount,
    flaggedCount,
    shortMeaningPresentCount: shortMeaningCount,
    byState,
    contextBySource,
    masteredUnder14Days,
    today: {
      dayKey: todaySnapshot.dayKey,
      timeZone: todaySnapshot.timeZone,
      rolloverHour: todaySnapshot.rolloverHour,
      dailyLimit: todaySnapshot.dailyLimit,
      selectedCount: todaySnapshot.wordIds.length,
      backlogRemaining: todaySnapshot.backlogRemaining,
      realContextCount: todayRealContext,
      realContextCoveragePct: todayRecords.length
        ? Math.round((todayRealContext / todayRecords.length) * 100)
        : 0,
    },
    future7Days: computeFuture7DaysDue(migratedRecords, now, options),
    future7DaysPlan: computeFuture7DaysPlan(migratedRecords, now, { ...options, dailyLimit: todaySnapshot.dailyLimit }),
    metaJsonChars: {
      min: metaSizes[0] || 0,
      avg: metaSizes.length ? Math.round(sumSizes / metaSizes.length) : 0,
      max: metaSizes[metaSizes.length - 1] || 0,
      sheetsCellLimit: 50000,
    },
  };
}
