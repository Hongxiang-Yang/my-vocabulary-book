import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  DAILY_LIMIT_DEFAULT,
  MASTERED_INTERVAL_DAYS,
  META_JSON_HARD_LIMIT_CHARS,
  META_JSON_SOFT_LIMIT_CHARS,
  mergeRecordConflict,
  normalizeReviewCount,
  normalizeTimestamp,
  serializeMetaWithCap,
} from '../src/schema.js';
import {
  RATING,
  buildTodaySnapshot,
  computeFuture7DaysDue,
  computeNextSrs,
  computeRetrievability,
  computeStreakDays,
  formatIntervalLabel,
  getStudyDayKey,
  previewIntervals,
  ratingFromSwipe,
} from '../src/srs.js';
import {
  detectDataFlag,
  lemmatizeWord,
  parseLegacyTranslation,
  tokenizeContextSentence,
} from '../src/parser.js';
import { migrateRecords, migrateSingleRecord } from '../src/migrate.js';
import {
  ackPendingActions,
  enqueuePendingAction,
  postGasAction,
  reconcileServerRecords,
} from '../src/sync.js';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/words-legacy-sanitized.json', import.meta.url), 'utf8'),
).records;

const REF_NOW = '2026-12-25T20:00:00.000Z';

test('normalizeTimestamp fixes double-space +0000 and preserves raw', () => {
  const fixed = normalizeTimestamp('2026-05-07 03:33:35  0000');
  assert.equal(fixed.iso, '2026-05-07T03:33:35.000Z');
  assert.equal(fixed.normalized, true);
  assert.equal(fixed.raw, '2026-05-07 03:33:35  0000');

  assert.equal(normalizeReviewCount(''), 0);
  assert.equal(normalizeReviewCount('3'), 3);
  assert.equal(normalizeReviewCount(null), 0);
});

test('Europe/London rollover (04:00) handles GMT and BST DST transitions', () => {
  // Winter GMT: 03:59 GMT belongs to previous day; 04:00 GMT starts new day
  assert.equal(getStudyDayKey('2026-12-25T03:59:00Z'), '2026-12-24');
  assert.equal(getStudyDayKey('2026-12-25T04:00:00Z'), '2026-12-25');

  // Spring forward 2026-03-29: 01:00 UTC becomes 02:00 BST
  // 02:59 UTC == 03:59 BST (< 04:00 rollover -> still 2026-03-28)
  // 03:00 UTC == 04:00 BST (>= 04:00 rollover -> 2026-03-29)
  assert.equal(getStudyDayKey('2026-03-29T02:59:00Z'), '2026-03-28');
  assert.equal(getStudyDayKey('2026-03-29T03:00:00Z'), '2026-03-29');

  // Fall back 2026-10-25: 01:00 UTC becomes 01:00 GMT
  // 03:59 UTC == 03:59 GMT (< 04:00 -> still 2026-10-24)
  // 04:00 UTC == 04:00 GMT (>= 04:00 -> 2026-10-25)
  assert.equal(getStudyDayKey('2026-10-25T03:59:00Z'), '2026-10-24');
  assert.equal(getStudyDayKey('2026-10-25T04:00:00Z'), '2026-10-25');
});

test('Simplified FSRS matches R(S,S)=0.9 and schedules 3 ratings monotonically', () => {
  assert.ok(Math.abs(computeRetrievability(10, 10) - 0.9) < 1e-6);

  const previews = previewIntervals({}, REF_NOW);
  assert.equal(previews[RATING.AGAIN], '明天');
  assert.equal(previews[RATING.HARD], '2天后');
  assert.equal(previews[RATING.GOOD], '4天后');
  assert.equal(formatIntervalLabel(30), '1个月后');

  // Progression on repeated GOOD ratings promotes to mastered_check at >= 21d
  let srs = {};
  let now = new Date(REF_NOW);
  const intervals = [];
  for (let i = 0; i < 4; i++) {
    srs = computeNextSrs(srs, RATING.GOOD, now);
    intervals.push(srs.interval);
    now = new Date(srs.due_at);
  }
  assert.ok(intervals[0] < intervals[1] && intervals[1] < intervals[2] && intervals[2] < intervals[3]);
  assert.ok(srs.interval >= MASTERED_INTERVAL_DAYS);
  assert.equal(srs.srsState, 'mastered_check');
  assert.equal(srs.status, 'mastered');

  // Lapse demotes mastered_check back into learning
  const lapsed = computeNextSrs(srs, RATING.AGAIN, now);
  assert.equal(lapsed.srsState, 'learning');
  assert.equal(lapsed.status, 'learning');
  assert.equal(lapsed.interval, 1);
  assert.equal(lapsed.lapses, 1);

  assert.equal(ratingFromSwipe(-100), RATING.AGAIN);
  assert.equal(ratingFromSwipe(100), RATING.GOOD);
  assert.equal(ratingFromSwipe(20), null);
});

test('Today snapshot defaults to 10 words and stays immutable within same London study day', () => {
  const migrated = migrateRecords(FIXTURE, { now: REF_NOW, dailyLimit: DAILY_LIMIT_DEFAULT });
  assert.equal(DAILY_LIMIT_DEFAULT, 10);
  assert.equal(migrated.todaySnapshot.wordIds.length, 10);
  assert.equal(migrated.todaySnapshot.timeZone, 'Europe/London');
  assert.equal(migrated.todaySnapshot.rolloverHour, 4);

  // Adding a new Easydict word at 01:30 GMT (still same study day) does NOT alter snapshot
  const lateWord = migrateSingleRecord({
    id: 'late-1',
    word: 'verisimilitude',
    translation: 'n. 逼真；真实感',
    service: 'Youdao Dictionary',
    source: 'Easydict',
    createdAt: '2026-12-26T01:30:00Z',
    status: 'learning',
  }, { now: '2026-12-26T01:30:00Z' });

  const sameDaySnapshot = buildTodaySnapshot(
    [...migrated.records, lateWord],
    migrated.todaySnapshot,
    { now: '2026-12-26T01:30:00Z', dailyLimit: 10 },
  );
  assert.deepEqual(sameDaySnapshot.wordIds, migrated.todaySnapshot.wordIds);

  // After 04:00 GMT rollover, snapshot refreshes for the new study day
  const nextDaySnapshot = buildTodaySnapshot(
    [...migrated.records, lateWord],
    migrated.todaySnapshot,
    { now: '2026-12-26T04:05:00Z', dailyLimit: 10 },
  );
  assert.equal(nextDaySnapshot.dayKey, '2026-12-26');
  assert.notEqual(nextDaySnapshot.generatedAt, migrated.todaySnapshot.generatedAt);
});

test('111-word migration is lossless, strictly idempotent, and prevents mastered flood', () => {
  const pass1 = migrateRecords(FIXTURE, { now: REF_NOW, dailyLimit: 10 });
  const pass2 = migrateRecords(pass1.records, { now: REF_NOW, dailyLimit: 10 });

  assert.equal(pass1.report.inputCount, 111);
  assert.equal(pass1.report.outputCount, 111);
  assert.equal(pass1.report.lostCount, 0);
  assert.equal(pass1.report.normalizedCreatedCount, 59);
  assert.equal(pass1.report.flaggedCount, 1);
  assert.equal(pass1.report.masteredUnder14Days, 0);
  assert.equal(pass1.report.byState.mastered_check, 37);
  assert.equal(pass1.report.byState.new, 30);
  assert.equal(pass1.report.byState.review, 44);
  assert.ok(pass1.report.today.selectedCount <= 10);
  assert.ok(pass1.report.metaJsonChars.max < META_JSON_SOFT_LIMIT_CHARS);

  // Strict byte-for-byte idempotency proof
  const h1 = createHash('sha256').update(JSON.stringify(pass1.records)).digest('hex');
  const h2 = createHash('sha256').update(JSON.stringify(pass2.records)).digest('hex');
  assert.equal(h1, h2);
  assert.deepEqual(pass2.records, pass1.records);
});

test('meta_json cap prunes oldest review_log entries and rejects >45k hard limit', () => {
  const bloatedLogs = Array.from({ length: 30 }, (_, i) => ({
    at: `2026-11-${String(i + 1).padStart(2, '0')}T12:00:00.000Z`,
    rating: 3,
    interval: i + 1,
    due_at: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T12:00:00.000Z`,
    source: 'review',
    extra: 'x'.repeat(450),
  }));

  const capped = serializeMetaWithCap({
    review_log: bloatedLogs,
    short_meaning: '测试词',
    lastActionIds: ['a1', 'a2'],
  });
  assert.ok(capped.chars <= META_JSON_SOFT_LIMIT_CHARS);
  assert.ok(capped.trimmedLogs > 0);

  assert.throws(() => {
    serializeMetaWithCap({ note: 'z'.repeat(META_JSON_HARD_LIMIT_CHARS + 500) });
  }, /safe Sheets cell limit/);
});

test('action_id dedupe, conflict merge, and Easydict late arrival reconciliation', () => {
  let queue = [];
  queue = enqueuePendingAction(queue, { action_id: 'act_1', action: 'review', id: 'syn-001' });
  queue = enqueuePendingAction(queue, { action_id: 'act_1', action: 'review', id: 'syn-001' });
  queue = enqueuePendingAction(queue, { action_id: 'act_2', action: 'review', id: 'syn-002' });
  assert.equal(queue.length, 2);

  queue = ackPendingActions(queue, ['act_1']);
  assert.deepEqual(queue.map(i => i.action_id), ['act_2']);

  const localRec = {
    id: 'syn-002',
    word: 'ablate',
    schemaVersion: 2,
    metaRev: 3,
    updated_at: '2026-12-25T20:10:00.000Z',
    srsState: 'review',
    context_sentence: 'We ablate the auxiliary branch.',
    context_source: 'user',
    review_log: [{ at: '2026-12-25T20:10:00.000Z', rating: 3, interval: 4 }],
  };
  const remoteRec = {
    id: 'syn-002',
    word: 'ablate',
    schemaVersion: 2,
    metaRev: 2,
    updated_at: '2026-12-25T20:05:00.000Z',
    srsState: 'learning',
    context_sentence: '',
    context_source: 'placeholder',
    review_log: [{ at: '2026-12-24T20:05:00.000Z', rating: 1, interval: 1 }],
  };
  const merged = mergeRecordConflict(localRec, remoteRec);
  assert.equal(merged.metaRev, 3);
  assert.equal(merged.srsState, 'review');
  assert.equal(merged.context_source, 'user');
  assert.equal(merged.review_log.length, 2);

  const easydictRow = {
    id: 'easy-99',
    word: 'ephemeral',
    translation: 'adj. 短暂的',
    service: 'Youdao Dictionary',
    source: 'Easydict',
    createdAt: '2026-12-25 18:00:00  0000',
    status: 'learning',
  };
  const reconciled = reconcileServerRecords([localRec], [remoteRec, easydictRow], queue, { now: REF_NOW });
  assert.equal(reconciled.upgradedEasydictCount, 1);
  assert.equal(reconciled.records.find(r => r.id === 'syn-002').srsState, 'review');
  assert.equal(reconciled.records.find(r => r.id === 'easy-99').schemaVersion, 2);
});

test('Parser extracts clean Youdao fields, flags mismatched examples, and tokenizes academic text', () => {
  const youdao = `adj. 领先的；<英>尖端的（very new）\ncutting-edge 前沿; 优势\ncutting-edge technology 尖端技术; 前沿技术\nThe Cutting Edge 冰上浪漫曲`;
  const parsed = parseLegacyTranslation(youdao, 'Youdao Dictionary', 'cutting-edge');
  assert.equal(parsed.pos, 'adj.');
  assert.equal(parsed.short_meaning, '领先的；尖端的');
  assert.ok(parsed.collocations.some(c => c.startsWith('cutting-edge technology')));
  assert.ok(!parsed.collocations.some(c => c.includes('The Cutting Edge')));

  const badEntry = {
    word: 'ablate',
    service: 'Web dictionary lookup',
    translation: 'Chinese: 样本\nPronunciation: /ˈsæmpəl/\nExample: The advertisement appeared in the Sunday paper.',
  };
  assert.equal(detectDataFlag(badEntry), 'needs_check');

  assert.equal(lemmatizeWord('analyses'), 'analysis');
  assert.equal(lemmatizeWord('studied'), 'study');
  assert.equal(lemmatizeWord('criteria'), 'criterion');
  assert.equal(lemmatizeWord('cutting-edge'), 'cutting-edge');

  const sentence = 'Our cutting-edge ablation study analyses criteria under domain shift.';
  const tokens = tokenizeContextSentence(sentence, ['analysis', 'criterion'], ['ablation study', 'domain shift']);
  const texts = tokens.map(t => t.text);
  assert.ok(texts.includes('cutting-edge'));
  assert.ok(texts.includes('ablation study'));
  assert.ok(texts.includes('domain shift'));
  assert.equal(tokens.find(t => t.text === 'analyses').alreadySaved, true);
  assert.equal(tokens.find(t => t.text === 'criteria').alreadySaved, true);
  assert.equal(tokens.find(t => t.text === 'cutting-edge').alreadySaved, false);
});

test('postGasAction uses CORS-simple text/plain POST without preflight headers', async () => {
  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, init };
    return { ok: true, status: 200, json: async () => ({ ok: true, pong: true }) };
  };
  const res = await postGasAction('https://example.invalid/exec', { action: 'ping' }, { fetchImpl: mockFetch });
  assert.equal(res.pong, true);
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.redirect, 'follow');
  assert.equal(captured.init.headers['Content-Type'], 'text/plain;charset=utf-8');
});

test('Streak and 7-day forecast compute accurately across London dates', () => {
  const records = [
    {
      due_at: '2026-12-25T12:00:00.000Z',
      review_log: [
        { at: '2026-12-23T15:00:00.000Z', rating: 3 },
        { at: '2026-12-24T15:00:00.000Z', rating: 3 },
        { at: '2026-12-25T15:00:00.000Z', rating: 2 },
      ],
    },
    { due_at: '2026-12-26T12:00:00.000Z', review_log: [] },
  ];
  assert.equal(computeStreakDays(records, REF_NOW), 3);
  const forecast = computeFuture7DaysDue(records, REF_NOW);
  assert.equal(forecast.length, 7);
  assert.equal(forecast[0].count, 1);
  assert.equal(forecast[1].count, 1);
});
