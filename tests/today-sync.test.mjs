import test from 'node:test';
import assert from 'node:assert/strict';
import { todayRecap } from '../src/cards.js';
import { buildTodaySnapshot, getStudyDayKey } from '../src/srs.js';
import { planFor, rebaseTodayAction, syncToday } from '../src/today.js';

const now = '2026-12-28T13:00:00Z';
const options = { now, dailyLimit: 10 };
const at = i => new Date(Date.parse(now) - 60000 + 1000 * i).toISOString();
const rows = (n = 22) => Array.from({ length: n }, (_, i) => ({
  id: 'w' + (100 + i), word: 'test' + i, review_log: [], srsState: 'review',
  due_at: '2026-12-27T12:00:00Z', createdAt: at(i), stability: 3,
}));
function review(r, i, rating = 3) {
  return { ...r, due_at: '2027-01-03T12:00:00Z', review_log: [{ at: at(i), rating }] };
}
function backend(plan) { return [{ meta_json: JSON.stringify({ todayPlan: plan }) }]; }

test('pre-upgrade 10 reviews plus 22 still due: cold, stale and larger-limit devices all finish with the same recap', () => {
  const data = rows(32).map((r, i) => i < 10 ? review(r, i, i % 3 + 1) : r);
  const stale = buildTodaySnapshot(data, null, options);
  assert.equal(stale.wordIds.length, 10);
  for (const cached of [null, stale]) {
    for (const dailyLimit of [10, 20]) {
      const snap = syncToday([...data].reverse(), cached, [], { now, dailyLimit });
      assert.deepEqual(snap.wordIds, data.slice(0, 10).map(r => r.id));
      assert.deepEqual(snap.completedIds, snap.wordIds);
      assert.equal(snap.backlogRemaining, 22);
      assert.deepEqual(snap.lapsedIds, ['w100', 'w103', 'w106', 'w109']);
      assert.deepEqual(todayRecap(snap, data), data.slice(0, 10));
    }
  }
});

test('four partial legacy reviews occupy four slots and offline devices preserve their selection', () => {
  const data = rows().map((r, i) => i < 4 ? review(r, i) : r);
  const snap = syncToday(data, null, [], options);
  assert.equal(snap.completedIds.length, 4);
  assert.equal(snap.wordIds.length, 10);
  const offline = syncToday([...data].reverse(), snap, null, options);
  assert.deepEqual(offline.wordIds, snap.wordIds);
});

test('shared selection and order survive differing preferences, repeated fetches, extra words and deletions', () => {
  const data = rows();
  const first = buildTodaySnapshot(data, null, options);
  const plan = planFor({ ...first, wordIds: first.wordIds.slice().reverse() }, 1);
  const extra = planFor({ ...first, plan, wordIds: [...plan.wordIds, 'w114', 'w117'], extraAddedCount: 2 }, 2);
  const shared = [...backend(extra), ...backend(plan)];
  const snap = syncToday(data, null, shared, { now, dailyLimit: 30 });
  assert.equal(snap.dailyLimit, 10);
  assert.deepEqual(snap.wordIds, extra.wordIds);
  assert.deepEqual(syncToday(data, snap, shared.reverse(), options), snap);
  const fewer = syncToday(data.filter(r => r.id !== 'w114'), snap, shared, options);
  assert.equal(fewer.wordIds.length, 11);
  assert.ok(!fewer.wordIds.includes('w114'));
});

test('concurrent disjoint and overlapping progress is unioned without assigning a second quota', () => {
  const data = rows();
  const first = buildTodaySnapshot(data, null, options);
  const plan = planFor(first, 1);
  const offline = { ...first, plan, completedIds: ['w100', 'w118'], lapsedIds: ['w118'] };
  const remote = data.map((r, i) => i < 5 ? review(r, i, 1) : r);
  remote[0].review_log.push({ at: at(10), rating: 3 });
  const snap = syncToday(remote, offline, backend(plan), options);
  assert.equal(snap.wordIds.length, 10);
  assert.equal(new Set(snap.completedIds).size, 6);
  assert.equal(snap.lapsedIds.length, 6);
  assert.ok(snap.completedIds.includes('w118'));
  assert.equal(todayRecap(snap, remote).length, 6);
});

test('day rollover discards stale lists, respects summer time and ignores invalid log timestamps', () => {
  const data = rows();
  const before = '2026-07-01T02:59:59.999Z', after = '2026-07-01T03:00:00Z';
  const prev = buildTodaySnapshot(data, null, { now: before });
  const old = { ...prev, plan: planFor(prev, 1), completedIds: [data[0].id] };
  data[0].review_log = [{ at: before, rating: 1 }, { at: 'bad', rating: 1 }];
  data[1].review_log = [{ at: after, rating: 2 }];
  const snap = syncToday(data, old, backend(old.plan), { now: after });
  assert.equal(snap.dayKey, '2026-07-01');
  assert.equal(snap.plan, null);
  assert.deepEqual(snap.completedIds, [data[1].id]);
  assert.deepEqual(snap.lapsedIds, []);
  assert.equal(getStudyDayKey('2026-12-28T03:59:59Z'), '2026-12-27');
});

test('same-day conflicts keep both logs via a patch without incrementing reviewCount again', () => {
  const data = rows();
  const plan = planFor(buildTodaySnapshot(data, null, options), 1);
  const action = { action: 'review', id: 'w100', action_id: 'offline', lastReviewedAt: at(3),
    meta_json: JSON.stringify({ review_log: [{ at: at(3), rating: 1 }], interval: 1 }) };
  const remote = { lastReviewedAt: at(2), meta_json: JSON.stringify({
    review_log: [{ at: at(2), rating: 3 }], interval: 4, metaRev: 8, todayPlan: plan,
  }) };
  const retry = rebaseTodayAction(action, remote);
  assert.equal(retry.action, 'patch_meta');
  assert.equal(retry.action_id, action.action_id);
  const meta = JSON.parse(retry.meta_json);
  assert.equal(meta.metaRev, 9);
  assert.deepEqual(meta.todayPlan, plan);
  assert.equal(meta.interval, undefined);
  assert.equal(meta.review_log[0].rating, 1);
});
