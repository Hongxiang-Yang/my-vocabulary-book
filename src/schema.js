export const SCHEMA_VERSION = 2;
export const DAILY_LIMIT_DEFAULT = 10;
export const STUDY_TIMEZONE = 'Europe/London';
export const STUDY_ROLLOVER_HOUR = 4;
export const MASTERED_INTERVAL_DAYS = 21;

export const META_JSON_SOFT_LIMIT_CHARS = 12000;
export const META_JSON_HARD_LIMIT_CHARS = 45000; // Google Sheets single cell limit is 50,000 chars
export const REVIEW_LOG_MAX_ITEMS = 30;
export const LAST_ACTION_IDS_MAX_ITEMS = 20;
export const MAX_COLLOCATIONS = 6;
export const MAX_SHORT_MEANING_CHARS = 42;

export const LEGACY_FIELDS = [
  'id',
  'word',
  'translation',
  'service',
  'source',
  'fromLanguage',
  'toLanguage',
  'createdAt',
  'lastReviewedAt',
  'reviewCount',
  'status',
];

/**
 * Normalizes legacy timestamps including GAS-decoded "+0000" -> "  0000".
 * Returns { iso, normalized, raw } so nothing is silently lost.
 */
export function normalizeTimestamp(value) {
  const raw = value === undefined || value === null ? '' : String(value).trim();
  if (!raw) {
    return { iso: '', normalized: false, raw: '' };
  }

  // Matches "2026-05-07 03:33:35  0000" or "2026-05-07 03:33:35 +0000"
  const spaceOffsetMatch = raw.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?\s+(?:([+-])|\s)(\d{2}):?(\d{2})$/,
  );
  if (spaceOffsetMatch) {
    const [, datePart, timePart, signRaw, tzH, tzM] = spaceOffsetMatch;
    const sign = signRaw || '+';
    const candidate = `${datePart}T${timePart}${sign}${tzH}:${tzM}`;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) {
      const iso = new Date(parsed).toISOString();
      return { iso, normalized: iso !== raw, raw };
    }
  }

  const direct = Date.parse(raw);
  if (!Number.isNaN(direct)) {
    const iso = new Date(direct).toISOString();
    const isAlreadyIso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw);
    return { iso, normalized: !isAlreadyIso, raw };
  }

  return { iso: '', normalized: false, raw };
}

export function normalizeReviewCount(value) {
  if (value === '' || value === null || value === undefined) {
    return 0;
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

export function createActionId(prefix = 'act') {
  const random = (typeof globalThis.crypto?.randomUUID === 'function')
    ? globalThis.crypto.randomUUID().slice(0, 12)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function parseMetaJson(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) {
    return { ...value };
  }
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function extractMetaFromRecord(record) {
  const existing = parseMetaJson(record?.meta_json);
  const reviewLog = Array.isArray(record?.review_log)
    ? record.review_log
    : (Array.isArray(existing.review_log) ? existing.review_log : []);
  const lastActionIds = Array.isArray(record?.lastActionIds)
    ? record.lastActionIds
    : (Array.isArray(existing.lastActionIds) ? existing.lastActionIds : []);

  return {
    schemaVersion: Number(record?.schemaVersion || existing.schemaVersion || 0),
    metaRev: Number(record?.metaRev || existing.metaRev || 1),
    updated_at: record?.updated_at || existing.updated_at || '',
    srsState: record?.srsState || existing.srsState || 'new',
    due_at: record?.due_at || existing.due_at || '',
    interval: Number(record?.interval ?? existing.interval ?? 0),
    stability: Number(record?.stability ?? existing.stability ?? 0),
    difficulty: Number(record?.difficulty ?? existing.difficulty ?? 5.0),
    reps: Number(record?.reps ?? existing.reps ?? 0),
    lapses: Number(record?.lapses ?? existing.lapses ?? 0),
    short_meaning: record?.short_meaning ?? existing.short_meaning ?? '',
    pos: record?.pos ?? existing.pos ?? '',
    phonetic: record?.phonetic ?? existing.phonetic ?? '',
    collocations: Array.isArray(record?.collocations)
      ? record.collocations.slice(0, MAX_COLLOCATIONS)
      : (Array.isArray(existing.collocations) ? existing.collocations.slice(0, MAX_COLLOCATIONS) : []),
    context_translation: record?.context_translation ?? existing.context_translation ?? '',
    context_sentence: record?.context_sentence ?? existing.context_sentence ?? '',
    context_source: record?.context_source ?? existing.context_source ?? 'placeholder',
    source_ref: record?.source_ref ?? existing.source_ref ?? '',
    note: record?.note ?? existing.note ?? '',
    dataFlag: record?.dataFlag ?? existing.dataFlag ?? '',
    legacy_created_at: record?.legacy_created_at ?? existing.legacy_created_at ?? '',
    review_log: reviewLog.slice(-REVIEW_LOG_MAX_ITEMS),
    lastActionIds: dedupeStrings(lastActionIds).slice(-LAST_ACTION_IDS_MAX_ITEMS),
  };
}

/**
 * Serializes meta_json safely within Google Sheets' 50,000-character cell limit.
 * Trims oldest review_log entries first if payload exceeds soft limit.
 */
export function serializeMetaWithCap(meta, options = {}) {
  const softLimit = options.softLimitChars || META_JSON_SOFT_LIMIT_CHARS;
  const hardLimit = options.hardLimitChars || META_JSON_HARD_LIMIT_CHARS;
  const copy = {
    ...meta,
    schemaVersion: SCHEMA_VERSION,
    collocations: Array.isArray(meta.collocations) ? meta.collocations.slice(0, MAX_COLLOCATIONS) : [],
    review_log: Array.isArray(meta.review_log) ? meta.review_log.slice(-REVIEW_LOG_MAX_ITEMS) : [],
    lastActionIds: dedupeStrings(meta.lastActionIds || []).slice(-LAST_ACTION_IDS_MAX_ITEMS),
  };

  let json = JSON.stringify(copy);
  while (json.length > softLimit && copy.review_log.length > 0) {
    copy.review_log = copy.review_log.slice(1);
    json = JSON.stringify(copy);
  }
  while (json.length > softLimit && copy.lastActionIds.length > 0) {
    copy.lastActionIds = copy.lastActionIds.slice(1);
    json = JSON.stringify(copy);
  }

  if (json.length > hardLimit) {
    throw new Error(`meta_json exceeds safe Sheets cell limit (${json.length} > ${hardLimit} chars)`);
  }

  return { json, chars: json.length, trimmedLogs: (meta.review_log?.length || 0) - copy.review_log.length };
}

export function mergeReviewLogs(listA = [], listB = [], maxItems = REVIEW_LOG_MAX_ITEMS) {
  const seen = new Set();
  const merged = [];
  for (const entry of [...listA, ...listB]) {
    if (!entry || !entry.at) continue;
    const key = `${entry.at}|${entry.rating}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(entry);
    }
  }
  merged.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  return merged.slice(-maxItems);
}

/**
 * Resolves concurrency between local and remote V2 records.
 * Strategy: higher metaRev wins SRS snapshot (tie-break: later updated_at);
 * review_log and lastActionIds are always union-merged deterministically.
 */
export function mergeRecordConflict(localRecord, remoteRecord) {
  if (!localRecord) return remoteRecord;
  if (!remoteRecord) return localRecord;

  const localMeta = extractMetaFromRecord(localRecord);
  const remoteMeta = extractMetaFromRecord(remoteRecord);

  const localTime = Date.parse(localMeta.updated_at) || 0;
  const remoteTime = Date.parse(remoteMeta.updated_at) || 0;

  const localWins = localMeta.metaRev > remoteMeta.metaRev
    || (localMeta.metaRev === remoteMeta.metaRev && localTime >= remoteTime);

  const winner = localWins ? localRecord : remoteRecord;
  const winnerMeta = localWins ? localMeta : remoteMeta;
  const loserMeta = localWins ? remoteMeta : localMeta;

  const contextRank = src => ({ user: 3, ai: 2, dictionary: 1, placeholder: 0 }[src] ?? 0);
  const winnerHasCtx = Boolean(winnerMeta.context_sentence && String(winnerMeta.context_sentence).trim());
  const loserHasCtx = Boolean(loserMeta.context_sentence && String(loserMeta.context_sentence).trim());
  const pickLoserCtx = loserHasCtx && (!winnerHasCtx || contextRank(loserMeta.context_source) > contextRank(winnerMeta.context_source));

  const mergedMeta = {
    ...winnerMeta,
    schemaVersion: SCHEMA_VERSION,
    metaRev: Math.max(localMeta.metaRev, remoteMeta.metaRev),
    updated_at: winnerMeta.updated_at || loserMeta.updated_at,
    // Always respect context priority: user > ai > dictionary > placeholder
    context_translation: (pickLoserCtx ? loserMeta : winnerMeta).context_translation || '',
    context_sentence: pickLoserCtx ? loserMeta.context_sentence : (winnerMeta.context_sentence || loserMeta.context_sentence),
    context_source: pickLoserCtx ? loserMeta.context_source : (winnerHasCtx ? winnerMeta.context_source : loserMeta.context_source),
    source_ref: winnerMeta.source_ref || loserMeta.source_ref || '',
    note: winnerMeta.note || loserMeta.note,
    review_log: mergeReviewLogs(localMeta.review_log, remoteMeta.review_log),
    lastActionIds: dedupeStrings([...localMeta.lastActionIds, ...remoteMeta.lastActionIds]).slice(-LAST_ACTION_IDS_MAX_ITEMS),
  };

  const { json } = serializeMetaWithCap(mergedMeta);
  return {
    ...winner,
    ...mergedMeta,
    status: mergedMeta.srsState === 'mastered_check' ? 'mastered' : 'learning',
    meta_json: json,
  };
}

export function dedupeStrings(values) {
  const seen = new Set();
  const out = [];
  for (const raw of values || []) {
    const val = String(raw || '').trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}
