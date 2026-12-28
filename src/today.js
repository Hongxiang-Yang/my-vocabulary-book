import { DAILY_LIMIT_DEFAULT, STUDY_ROLLOVER_HOUR, STUDY_TIMEZONE, parseMetaJson } from './schema.js';
import { buildTodaySnapshot, compareDuePriority, getStudyDayKey, isDueOnDay, RATING } from './srs.js';

// The existing GAS mergeMeta_ keeps named fields. Only the roster is shared
// here: progress is the union of individual reviews, never a last-writer count.
export function planFor(snapshot, now = Date.now()) {
  return {
    dayKey: snapshot.dayKey,
    wordIds: [...snapshot.wordIds],
    dailyLimit: snapshot.dailyLimit,
    extraAddedCount: snapshot.extraAddedCount || 0,
    startedAt: snapshot.plan?.startedAt || now,
    updatedAt: now,
  };
}

export function newerPlan(a, b) {
  if (!a || !b) return a || b;
  if (a.dayKey !== b.dayKey) return a.dayKey > b.dayKey ? a : b;
  // Prefer an explicit extension over a stale device's smaller selection.
  const diff = (a.extraAddedCount || 0) - (b.extraAddedCount || 0)
    || (b.startedAt || b.updatedAt) - (a.startedAt || a.updatedAt)
    || a.updatedAt - b.updatedAt;
  return diff ? (diff > 0 ? a : b) : JSON.stringify(a) > JSON.stringify(b) ? a : b;
}

function validPlan(plan, dayKey) {
  return plan?.dayKey === dayKey && Array.isArray(plan.wordIds)
    && plan.wordIds.every(id => typeof id === 'string')
    && [10, 15, 20, 30].includes(plan.dailyLimit) && Number.isFinite(plan.updatedAt);
}

export function todaysLogs(record, dayKey) {
  const logs = record.review_log || parseMetaJson(record.meta_json).review_log;
  return (Array.isArray(logs) ? logs : []).filter(log => {
    const ms = Date.parse(log?.at || '');
    return Number.isFinite(ms) && getStudyDayKey(ms) === dayKey;
  });
}

export function syncToday(records, cached, serverRows, options = {}) {
  const now = new Date(options.now ?? Date.now());
  const dayKey = getStudyDayKey(now);
  const local = cached?.dayKey === dayKey && cached.timeZone === STUDY_TIMEZONE
    && cached.rolloverHour === STUDY_ROLLOVER_HOUR ? cached : null;
  const byId = new Map(records.map(r => [r.id, r]));
  const valid = ids => [...new Set(ids || [])].filter(id => byId.has(id));
  const done = new Set(valid(local?.completedIds));
  const missed = new Set(valid(local?.lapsedIds));
  const times = new Map();
  function collect(id, logs) {
    for (const log of logs) {
      done.add(id);
      times.set(id, Math.min(times.get(id) ?? Infinity, Date.parse(log.at)));
      if (Number(log.rating) === RATING.AGAIN) missed.add(id);
    }
  }
  let plan = validPlan(local?.plan, dayKey) ? local.plan : null;
  for (const row of serverRows || []) {
    const meta = parseMetaJson(row.meta_json);
    const other = meta.todayPlan;
    if (validPlan(other, dayKey)) plan = newerPlan(plan, other);
    // Older rows can have a real log but no V2 due_at. Migration would
    // otherwise treat these as new and discard the completed review.
    const id = String(row.id || row.word);
    if (byId.has(id) && !meta.due_at) collect(id, todaysLogs(meta, dayKey));
  }
  for (const rec of records) collect(rec.id, todaysLogs(rec, dayKey));

  // Pre-upgrade clients only wrote review_log. Count those reviews against
  // today's quota *before* filling any slots from the still-due backlog.
  // Older review logs have no stored limit. Use the legacy default across
  // devices instead of refilling a finished set on a larger-limit device.
  const dailyLimit = plan?.dailyLimit ?? (times.size ? DAILY_LIMIT_DEFAULT : options.dailyLimit || DAILY_LIMIT_DEFAULT);
  const due = records.filter(r => !done.has(r.id) && isDueOnDay(r, dayKey));
  const completed = [...done].sort((a, b) =>
    (times.get(a) ?? Infinity) - (times.get(b) ?? Infinity) || a.localeCompare(b));
  let wordIds;
  if (plan || (!serverRows && local?.wordIds?.length)) {
    const roster = valid(plan?.wordIds || local.wordIds);
    const remaining = roster.filter(id => !done.has(id)).slice(0, Math.max(0, roster.length - done.size));
    const keep = new Set([...completed, ...remaining]);
    const inPlan = new Set(roster);
    wordIds = [...roster.filter(id => keep.has(id)), ...completed.filter(id => !inPlan.has(id))];
  } else if (completed.length) {
    const count = Math.max(0, dailyLimit - completed.length);
    const rest = due.sort((a, b) => compareDuePriority(a, b, dayKey) || a.id.localeCompare(b.id));
    wordIds = [...completed, ...rest.slice(0, count).map(r => r.id)];
  } else {
    // A cache is authoritative offline only. Online, even an old unstarted
    // selection must give way to today's shared server data.
    wordIds = buildTodaySnapshot(records, serverRows ? null : local, { now, dailyLimit }).wordIds;
  }
  const selected = new Set(wordIds);
  return {
    dayKey, timeZone: STUDY_TIMEZONE, rolloverHour: STUDY_ROLLOVER_HOUR, dailyLimit,
    wordIds, completedIds: wordIds.filter(id => done.has(id)),
    lapsedIds: wordIds.filter(id => done.has(id) && missed.has(id)),
    backlogRemaining: due.filter(r => !selected.has(r.id)).length,
    generatedAt: local?.generatedAt || now.toISOString(),
    extraAddedCount: plan?.extraAddedCount ?? (serverRows ? 0 : local?.extraAddedCount || 0),
    plan,
  };
}

// A stale offline review can collide with a newer edit, or with the same
// card graded on another device. Never replay the latter as a second review.
export function rebaseTodayAction(action, serverRecord) {
  const incoming = parseMetaJson(action.meta_json);
  const remote = parseMetaJson(serverRecord?.meta_json);
  const plan = newerPlan(remote.todayPlan, incoming.todayPlan);
  const revision = Number(remote.metaRev || 0) + 1;
  if (action.action === 'patch_meta' && incoming.todayPlan && !incoming.srsState) {
    return { ...action, meta_json: JSON.stringify({ todayPlan: plan, metaRev: revision }) };
  }
  if (action.action !== 'review' || !Number.isFinite(Date.parse(action.lastReviewedAt))) return null;
  const day = getStudyDayKey(action.lastReviewedAt);
  const duplicateDay = todaysLogs(remote, day).length > 0;
  const newerReview = Date.parse(serverRecord.lastReviewedAt) >= Date.parse(action.lastReviewedAt);
  const meta = { metaRev: revision, review_log: incoming.review_log, todayPlan: plan };
  if (duplicateDay || newerReview) {
    return { action: 'patch_meta', action_id: action.action_id, id: action.id, word: action.word,
      meta_json: JSON.stringify(meta) };
  }
  for (const key of ['srsState', 'due_at', 'interval', 'stability', 'difficulty', 'reps', 'lapses']) {
    meta[key] = incoming[key];
  }
  return { ...action, meta_json: JSON.stringify({ ...incoming, ...remote, ...meta }) };
}
