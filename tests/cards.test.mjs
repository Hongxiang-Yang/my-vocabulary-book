import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cardMeaning, sortLibrary, todayRecap } from '../src/cards.js';
import { MAX_SHORT_MEANING_CHARS } from '../src/schema.js';

test('the card shows the saved Chinese gloss before dictionary text, including synced metadata', () => {
  const record = { short_meaning: '明亮', translation: 'adj. 光明的', meta_json: '{"short_meaning":"聪明"}' };
  assert.equal(cardMeaning(record), '明亮');
  assert.equal(cardMeaning({ ...record, short_meaning: '' }), '聪明');
});

test('missing, placeholder and English-only summaries use existing Chinese dictionary lines', () => {
  for (const short_meaning of ['', '   ', '待补释义', 'a small specimen']) {
    const record = Object.freeze({
      short_meaning, translation: 'Pronunciation: /s/\nnoun: A small specimen.\nChinese: 样本\nExample: 例句',
    });
    assert.equal(cardMeaning(record), '样本');
  }
  assert.equal(cardMeaning({ translation: 'v. 聚合；汇总\nn. 总计' }), '聚合；汇总');
  assert.equal(cardMeaning({ translation: 'noun: flight<br>中文释义：飞行' }), '飞行');
  assert.equal(cardMeaning({ translation: 'adj. kind (友好的)' }), '友好的');
  assert.equal(cardMeaning({ translation: 'Example: 只有例句' }), '暂无中文释义');
  assert.ok(cardMeaning({ short_meaning: '简明释义'.repeat(40) }).length <= MAX_SHORT_MEANING_CHARS);
});

test('all sanitized legacy translations yield short Chinese text without metadata', () => {
  const { records } = JSON.parse(readFileSync(new URL('./fixtures/words-legacy-sanitized.json', import.meta.url)));
  for (const { translation, word, service } of records) {
    const gloss = cardMeaning({ translation, word, service });
    assert.match(gloss, /\p{Script=Han}/u);
    assert.notEqual(gloss, '暂无中文释义');
    assert.ok(gloss.length <= MAX_SHORT_MEANING_CHARS);
  }
});

const records = Object.freeze([
  { id: 'b', word: 'Bird', createdAt: '2026-05-02', due_at: '2026-05-04' },
  { id: 'z', word: 'Zebra', createdAt: '2026-05-03', due_at: '2026-05-01' },
  { id: 'a', word: 'apple', createdAt: '2026-05-02', due_at: '2026-05-04' },
  { id: 'c', word: 'Cat', createdAt: '', due_at: 'invalid' },
].map(Object.freeze));
const ids = list => list.map(r => r.id).join('');

test('library defaults to alphabetical and sorts dates with alphabetical ties and missing dates last', () => {
  assert.equal(ids(sortLibrary(records)), 'abcz');
  assert.equal(ids(sortLibrary(records, 'recent')), 'zabc');
  assert.equal(ids(sortLibrary(records, 'due')), 'zabc');
  assert.equal(ids(records), 'bzac');
});

test('recent and due use opposite chronological directions and compare actual instants', () => {
  const dates = ['2026-05-03T00:00:00+02:00', '2026-05-02T23:00:00Z'];
  const items = dates.map((time, i) => ({ ...records[i], createdAt: time, due_at: time }));
  assert.equal(ids(sortLibrary(items, 'recent')), 'zb');
  assert.equal(ids(sortLibrary(items, 'due')), 'bz');
});

test('recap follows the completed snapshot including extras, excluding deleted and unfinished cards', () => {
  const snapshot = Object.freeze({
    wordIds: Object.freeze(['z', 'deleted', 'c', 'a', 'b']),
    completedIds: Object.freeze(['a', 'deleted', 'z', 'b']),
    lapsedIds: Object.freeze(['a']),
  });
  assert.equal(ids(todayRecap(snapshot, records)), 'zab');
  assert.equal(ids(todayRecap(snapshot, sortLibrary(records))), 'zab');
  assert.deepEqual(todayRecap(null, records), []);
  assert.deepEqual(todayRecap({ wordIds: ['z'], completedIds: [] }, records), []);
});

test('card back pairs the sentence with its translation before collocations and details', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const ids = ['backWord', 'backShortMeaning', 'backContextText', 'backContextTranslation', 'collocationsWrap', 'fullDetailBox'];
  let previous = html.indexOf('id="cardBack"');
  for (const id of ids) {
    const index = html.indexOf(`id="${id}"`);
    assert.ok(index > previous, id);
    previous = index;
  }
  assert.match(html, /id="backContextText"[^>]*><\/p>\s*<p id="backContextTranslation"/);
});
