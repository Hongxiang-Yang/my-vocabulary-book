import {
  DAILY_LIMIT_DEFAULT,
  MASTERED_INTERVAL_DAYS,
  REVIEW_LOG_MAX_ITEMS,
  STUDY_ROLLOVER_HOUR,
  STUDY_TIMEZONE,
} from './schema.js';

export const RATING = Object.freeze({
  AGAIN: 1, // 忘了
  HARD: 2,  // 模糊
  GOOD: 3,  // 记得
});

export const RATING_LABELS = Object.freeze({
  [RATING.AGAIN]: '忘了',
  [RATING.HARD]: '模糊',
  [RATING.GOOD]: '记得',
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const FSRS_FACTOR = 19 / 81;
const FSRS_DECAY = -0.5;
const DESIRED_RETENTION = 0.9;

/**
 * Returns local calendar date "YYYY-MM-DD" adjusted by rolloverHour in target timezone.
 * Correctly handles Europe/London GMT <-> BST transitions without external libs.
 */
export function getStudyDayKey(inputDate = new Date(), options = {}) {
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const date = inputDate instanceof Date ? inputDate : new Date(inputDate);
  const parts = getZonedParts(date, timeZone);

  const calendarDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (parts.hour < rolloverHour) {
    calendarDate.setUTCDate(calendarDate.getUTCDate() - 1);
  }
  return formatUtcDateKey(calendarDate);
}

/**
 * Converts a study day key ("YYYY-MM-DD") plus offset days into a stable UTC noon timestamp.
 * Using midday avoids DST edge jumps when storing due dates.
 */
export function dayKeyToDueIso(dayKey, offsetDays = 0) {
  const [y, m, d] = String(dayKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + offsetDays, 12, 0, 0, 0));
  return dt.toISOString();
}

export function addDaysToDayKey(dayKey, offsetDays = 0) {
  const [y, m, d] = String(dayKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + offsetDays));
  return formatUtcDateKey(dt);
}

export function diffDaysBetweenKeys(fromKey, toKey) {
  const [y1, m1, d1] = fromKey.split('-').map(Number);
  const [y2, m2, d2] = toKey.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t2 - t1) / MS_PER_DAY);
}

// A refresh can inspect every review log. Reuse the formatter for the
// entire study timezone rather than constructing one per timestamp.
const zonedFormatters = new Map();
function getZonedParts(date, timeZone) {
  const formatter = zonedFormatters.get(timeZone) || new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  zonedFormatters.set(timeZone, formatter);
  const map = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
  };
}

function formatUtcDateKey(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function initSrsState(overrides = {}) {
  return {
    srsState: overrides.srsState || 'new',
    due_at: overrides.due_at || '',
    interval: Number(overrides.interval || 0),
    stability: Number(overrides.stability || 0),
    difficulty: clamp(Number(overrides.difficulty || 5.0), 1, 10),
    reps: Number(overrides.reps || 0),
    lapses: Number(overrides.lapses || 0),
    review_log: Array.isArray(overrides.review_log) ? overrides.review_log : [],
  };
}

/**
 * Simplified FSRS-4.5 inspired power-law retrievability: R(t, S) = (1 + (19/81) * t/S)^-0.5.
 * Equals 0.90 exactly when elapsedDays === stability.
 */
export function computeRetrievability(elapsedDays, stability) {
  if (stability <= 0) return 0;
  const t = Math.max(0, elapsedDays);
  return Math.pow(1 + FSRS_FACTOR * (t / stability), FSRS_DECAY);
}

/**
 * Computes next simplified FSRS scheduling state for a 3-tier rating.
 * Ratings: 1 = 忘了 (Again), 2 = 模糊 (Hard), 3 = 记得 (Good).
 */
export function computeNextSrs(current, rating, now = new Date(), options = {}) {
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();
  const todayKey = getStudyDayKey(nowDate, { timeZone, rolloverHour });

  const srs = initSrsState(current);
  const isFirstReview = srs.reps === 0 || srs.stability <= 0;

  let elapsedDays = srs.interval;
  if (srs.review_log.length > 0) {
    const lastLogAt = Date.parse(srs.review_log[srs.review_log.length - 1].at || '');
    if (!Number.isNaN(lastLogAt)) {
      elapsedDays = Math.max(0, (nowDate.getTime() - lastLogAt) / MS_PER_DAY);
    }
  }

  let nextS = srs.stability;
  let nextD = srs.difficulty;
  let nextInterval = 1;
  let nextReps = srs.reps + 1;
  let nextLapses = srs.lapses;
  let nextState = 'learning';

  if (isFirstReview) {
    if (rating === RATING.AGAIN) {
      nextS = 1.0;
      nextD = clamp(srs.difficulty + 1.2, 1, 10);
      nextInterval = 1;
      nextLapses += 1;
      nextState = 'learning';
    } else if (rating === RATING.HARD) {
      nextS = 2.0;
      nextD = clamp(srs.difficulty + 0.3, 1, 10);
      nextInterval = 2;
      nextState = 'learning';
    } else {
      nextS = 4.0;
      nextD = clamp(srs.difficulty - 0.25, 1, 10);
      nextInterval = 4;
      nextState = 'review';
    }
  } else {
    const r = computeRetrievability(elapsedDays, srs.stability);
    const retrievabilityBonus = 1 + 0.35 * (1 - r);

    if (rating === RATING.AGAIN) {
      nextD = clamp(srs.difficulty + 1.15, 1, 10);
      nextS = round2(Math.max(1.0, Math.min(srs.stability * 0.28, 3.0)));
      nextInterval = 1;
      nextLapses += 1;
      nextState = 'learning'; // Demotes mastered_check back into learning
    } else if (rating === RATING.HARD) {
      nextD = clamp(srs.difficulty + 0.35, 1, 10);
      const growth = Math.max(1.2, 1.48 - 0.03 * nextD);
      nextS = round2(Math.max(srs.stability + 1, srs.stability * growth));
      nextInterval = Math.max(srs.interval + 1, Math.round(nextS));
      nextState = nextInterval >= MASTERED_INTERVAL_DAYS ? 'mastered_check' : 'review';
    } else {
      nextD = clamp(srs.difficulty - 0.25, 1, 10);
      const baseFactor = Math.max(1.65, 2.75 - 0.1 * nextD);
      nextS = round2(Math.max(srs.stability + 2, srs.stability * baseFactor * retrievabilityBonus));
      nextInterval = Math.max(srs.interval + 2, Math.round(nextS));
      // Soft cap at 365 days so long-interval checks stay grounded within a year
      nextInterval = Math.min(365, nextInterval);
      nextState = nextInterval >= MASTERED_INTERVAL_DAYS ? 'mastered_check' : 'review';
    }
  }

  // Desired retention scaling if caller overrides default (kept deterministic at 0.9)
  if (options.desiredRetention && options.desiredRetention !== DESIRED_RETENTION) {
    const factor = (Math.pow(options.desiredRetention, 1 / FSRS_DECAY) - 1) / FSRS_FACTOR;
    nextInterval = Math.max(1, Math.min(365, Math.round(nextS * factor)));
  }

  const due_at = dayKeyToDueIso(todayKey, nextInterval);
  const logEntry = {
    at: nowIso,
    rating,
    interval: nextInterval,
    due_at,
    source: options.source || 'review',
  };

  return {
    srsState: nextState,
    status: nextState === 'mastered_check' ? 'mastered' : 'learning',
    due_at,
    interval: nextInterval,
    stability: round2(nextS),
    difficulty: round2(nextD),
    reps: nextReps,
    lapses: nextLapses,
    review_log: [...srs.review_log, logEntry].slice(-REVIEW_LOG_MAX_ITEMS),
  };
}

export function previewIntervals(current, now = new Date(), options = {}) {
  return {
    [RATING.AGAIN]: formatIntervalLabel(computeNextSrs(current, RATING.AGAIN, now, options).interval),
    [RATING.HARD]: formatIntervalLabel(computeNextSrs(current, RATING.HARD, now, options).interval),
    [RATING.GOOD]: formatIntervalLabel(computeNextSrs(current, RATING.GOOD, now, options).interval),
  };
}

export function formatIntervalLabel(days) {
  const d = Math.max(1, Math.round(Number(days || 1)));
  if (d === 1) return '明天';
  if (d < 30) return `${d}天后`;
  if (d < 365) {
    const months = Math.round(d / 30);
    return months <= 1 ? '1个月后' : `${months}个月后`;
  }
  return '1年后';
}

export function isDueOnDay(record, todayKey, options = {}) {
  if (!record?.due_at) return true;
  const dueKey = getStudyDayKey(record.due_at, options);
  return dueKey <= todayKey;
}

/**
 * Builds or reuses today's immutable snapshot in Europe/London time (04:00 rollover).
 * Backlog words beyond dailyLimit stay queued for future days without flooding Today.
 */
export function buildTodaySnapshot(records, existingSnapshot = null, options = {}) {
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const dailyLimit = Number(options.dailyLimit || DAILY_LIMIT_DEFAULT);
  const now = options.now ? new Date(options.now) : new Date();
  const dayKey = getStudyDayKey(now, { timeZone, rolloverHour });

  if (
    existingSnapshot
    && existingSnapshot.dayKey === dayKey
    && existingSnapshot.timeZone === timeZone
    && existingSnapshot.rolloverHour === rolloverHour
    && Array.isArray(existingSnapshot.wordIds)
  ) {
    // Keep same-day snapshot stable; only drop deleted IDs
    const validIds = new Set(records.map(r => r.id));
    return {
      ...existingSnapshot,
      wordIds: existingSnapshot.wordIds.filter(id => validIds.has(id)),
      completedIds: (existingSnapshot.completedIds || []).filter(id => validIds.has(id)),
      lapsedIds: (existingSnapshot.lapsedIds || []).filter(id => validIds.has(id)),
    };
  }

  const dueCandidates = records
    .filter(record => isDueOnDay(record, dayKey, { timeZone, rolloverHour }))
    .sort((a, b) => compareDuePriority(a, b, dayKey, { timeZone, rolloverHour }));

  return {
    dayKey,
    timeZone,
    rolloverHour,
    dailyLimit,
    wordIds: dueCandidates.slice(0, dailyLimit).map(r => r.id),
    backlogRemaining: Math.max(0, dueCandidates.length - dailyLimit),
    generatedAt: now.toISOString(),
    completedIds: [],
    lapsedIds: [],
    extraAddedCount: 0,
  };
}

export function compareDuePriority(a, b, todayKey, options = {}) {
  const aDue = a.due_at ? getStudyDayKey(a.due_at, options) : todayKey;
  const bDue = b.due_at ? getStudyDayKey(b.due_at, options) : todayKey;
  if (aDue !== bDue) return aDue.localeCompare(bDue);

  const aStateRank = statePriorityRank(a.srsState);
  const bStateRank = statePriorityRank(b.srsState);
  if (aStateRank !== bStateRank) return aStateRank - bStateRank;

  const stabDiff = Number(a.stability || 0) - Number(b.stability || 0);
  if (stabDiff !== 0) return stabDiff;

  return (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0);
}

function statePriorityRank(srsState) {
  if (srsState === 'learning') return 0;
  if (srsState === 'review') return 1;
  if (srsState === 'new') return 2;
  return 3; // mastered_check last
}

export function computeFuture7DaysDue(records, now = new Date(), options = {}) {
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const todayKey = getStudyDayKey(now, { timeZone, rolloverHour });
  const buckets = Array.from({ length: 7 }, (_, i) => ({
    dayKey: addDaysToDayKey(todayKey, i),
    offset: i,
    count: 0,
  }));
  const indexByKey = new Map(buckets.map((b, i) => [b.dayKey, i]));

  for (const record of records) {
    if (!record.due_at) continue;
    const dueKey = getStudyDayKey(record.due_at, { timeZone, rolloverHour });
    if (dueKey <= todayKey) {
      buckets[0].count += 1;
    } else if (indexByKey.has(dueKey)) {
      buckets[indexByKey.get(dueKey)].count += 1;
    }
  }
  return buckets;
}

/**
 * Projects daily cap truncation and rollover spillover across the next 7 study days.
 * Each bucket exposes rawDue, carriedIn, scheduled (<= dailyLimit), and deferred.
 */
export function computeFuture7DaysPlan(records, now = new Date(), options = {}) {
  const dailyLimit = Math.max(1, Number(options.dailyLimit || DAILY_LIMIT_DEFAULT));
  const rawBuckets = computeFuture7DaysDue(records, now, options);
  let carryOver = 0;

  return rawBuckets.map(bucket => {
    const carriedIn = carryOver;
    const pool = bucket.count + carriedIn;
    const scheduled = Math.min(dailyLimit, pool);
    const deferred = Math.max(0, pool - dailyLimit);
    carryOver = deferred;
    return {
      ...bucket,
      rawDue: bucket.count,
      carriedIn,
      pool,
      scheduled,
      deferred,
      dailyLimit,
    };
  });
}

export function findNextUpcomingReview(records, now = new Date(), options = {}) {
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const todayKey = getStudyDayKey(now, { timeZone, rolloverHour });
  const futureCounts = new Map();

  for (const record of records) {
    if (!record?.due_at) continue;
    const dueKey = getStudyDayKey(record.due_at, { timeZone, rolloverHour });
    if (dueKey > todayKey) {
      futureCounts.set(dueKey, (futureCounts.get(dueKey) || 0) + 1);
    }
  }

  if (!futureCounts.size) {
    return null;
  }

  const nextDayKey = [...futureCounts.keys()].sort()[0];
  const offsetDays = diffDaysBetweenKeys(todayKey, nextDayKey);
  const count = futureCounts.get(nextDayKey);
  return {
    dayKey: nextDayKey,
    offsetDays,
    count,
    label: offsetDays === 1 ? '明天' : `${offsetDays}天后（${nextDayKey.slice(5)}）`,
  };
}

export function computeStreakDays(records, now = new Date(), options = {}) {
  const timeZone = options.timeZone || STUDY_TIMEZONE;
  const rolloverHour = options.rolloverHour ?? STUDY_ROLLOVER_HOUR;
  const todayKey = getStudyDayKey(now, { timeZone, rolloverHour });
  const activeDays = new Set();

  for (const record of records) {
    for (const log of record.review_log || []) {
      if (log?.at) {
        activeDays.add(getStudyDayKey(log.at, { timeZone, rolloverHour }));
      }
    }
  }

  let cursor = activeDays.has(todayKey) ? todayKey : addDaysToDayKey(todayKey, -1);
  let streak = 0;
  while (activeDays.has(cursor)) {
    streak += 1;
    cursor = addDaysToDayKey(cursor, -1);
  }
  return streak;
}

export function ratingFromSwipe(deltaX, thresholdPx = 88, deltaY = 0) {
  if (deltaY >= thresholdPx && deltaY > Math.abs(deltaX) * 1.25) return RATING.HARD;
  if (Math.abs(deltaY) * 1.25 >= Math.abs(deltaX)) return null;
  if (deltaX <= -thresholdPx) return RATING.AGAIN;
  if (deltaX >= thresholdPx) return RATING.GOOD;
  return null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}
