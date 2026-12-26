import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLegacyTranslation } from '../src/parser.js';
import { computeFuture7DaysPlan, findNextUpcomingReview } from '../src/srs.js';
import { highlightTargetInSentence } from '../src/context.js';
import { migrateRecords } from '../src/migrate.js';
import { readFileSync } from 'node:fs';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/words-legacy-sanitized.json', import.meta.url), 'utf8'),
).records;

const REF_NOW = '2026-12-25T20:00:00.000Z';

test('parser prefers lexical POS over leading abbr. and strips dot/parenthetical noise', () => {
  const abbrDump = `abbr. 某种冷僻医学缩写（示例）\nvt. 公开检索并披露（未经允许在网上收集并发布个人信息，同例）`;
  const parsed = parseLegacyTranslation(abbrDump, 'Youdao Dictionary', 'sampleterm');
  assert.equal(parsed.short_meaning, '公开检索并披露');
  assert.ok(parsed.pos.startsWith('vt.'));

  const noisyDots = `v. 使位于；把.......放在，把......跟联系`;
  const parsedDots = parseLegacyTranslation(noisyDots, 'Youdao Dictionary', 'locate');
  assert.equal(parsedDots.short_meaning, '使位于；把…放在，把…跟联系');
  assert.ok(!parsedDots.short_meaning.includes('...'));

  const mixedWeb = `Chinese: 样本\nPronunciation: /ˈsæmpəl/\nnoun: A small specimen.\nExample: Wrong sentence.`;
  const parsedMixed = parseLegacyTranslation(mixedWeb, 'Web dictionary lookup', 'ablate');
  assert.equal(parsedMixed.short_meaning, '样本');
});

test('computeFuture7DaysPlan enforces dailyLimit=10 and tracks spillover deferral', () => {
  const migrated = migrateRecords(FIXTURE, { now: REF_NOW, dailyLimit: 10 });
  const plan = computeFuture7DaysPlan(migrated.records, REF_NOW, { dailyLimit: 10 });

  assert.equal(plan.length, 7);
  assert.equal(plan[0].rawDue, 15);
  assert.equal(plan[0].carriedIn, 0);
  assert.equal(plan[0].scheduled, 10);
  assert.equal(plan[0].deferred, 5);

  assert.equal(plan[1].rawDue, 13);
  assert.equal(plan[1].carriedIn, 5);
  assert.equal(plan[1].scheduled, 10);
  assert.equal(plan[1].deferred, 8);

  plan.forEach(day => {
    assert.ok(day.scheduled <= 10);
    assert.equal(day.scheduled + day.deferred, day.rawDue + day.carriedIn);
  });

  const next = findNextUpcomingReview(migrated.records, REF_NOW);
  assert.equal(next.label, '明天');
  assert.equal(next.count, 13);
});

test('highlightTargetInSentence safely highlights exact and inflected forms', () => {
  const segs = highlightTargetInSentence('We aggregated and aggregate the signal.', 'aggregate');
  const highlighted = segs.filter(s => s.highlight).map(s => s.text);
  assert.deepEqual(highlighted, ['aggregated', 'aggregate']);

  const missed = highlightTargetInSentence('No matching token here.', 'orthogonal');
  assert.equal(missed.length, 1);
  assert.equal(missed[0].highlight, false);
});
