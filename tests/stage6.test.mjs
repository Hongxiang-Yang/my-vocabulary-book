import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tokenizeSentenceForLookup } from '../src/context.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

function loadGasForPromptTest({ sheetRows = [], fetchHandler }) {
  const propStore = new Map([['GEMINI_API_KEY', 'test-key-never-real']]);
  const cacheStore = new Map();
  const headers = ['id', 'word', 'translation', 'service', 'source', 'fromLanguage', 'toLanguage', 'createdAt', 'lastReviewedAt', 'reviewCount', 'status', 'meta_json'];
  const grid = [
    headers.slice(),
    ...sheetRows.map(r => headers.map(h => r[h] ?? '')),
  ];
  const fakeSheet = {
    getLastColumn: () => grid[0].length,
    getLastRow: () => grid.length,
    getRange: (row, col, numRows = 1, numCols = 1) => ({
      getValues: () => Array.from({ length: numRows }, (_, r) => Array.from({ length: numCols }, (_, c) => (grid[row - 1 + r] || [])[col - 1 + c] ?? '')),
      setValues: vals => {
        for (let r = 0; r < vals.length; r++) {
          for (let c = 0; c < vals[r].length; c++) grid[row - 1 + r][col - 1 + c] = vals[r][c];
        }
      },
      setValue: val => { grid[row - 1][col - 1] = val; },
    }),
    appendRow: vals => grid.push(vals.slice()),
  };
  const sandbox = {
    console, Date, Math, JSON, Number, String, Boolean, Array, Object, RegExp, Error, encodeURIComponent,
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => propStore.get(k) ?? null, setProperty: (k, v) => propStore.set(k, String(v)) }) },
    CacheService: { getScriptCache: () => ({ get: k => cacheStore.get(k) ?? null, put: (k, v) => cacheStore.set(k, String(v)) }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheets: () => [fakeSheet] }) },
    Utilities: { sleep: () => {} },
    UrlFetchApp: { fetch: fetchHandler },
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(resolve(ROOT, 'gas/Code.gs'), 'utf8'), sandbox, { filename: 'gas/Code.gs' });
  return { sandbox, grid, headers };
}

test('gas/Code.gs includes all real profile anchors, natural-fit-only rule, and anti-monotony scene rotation', () => {
  const code = readFileSync(resolve(ROOT, 'gas/Code.gs'), 'utf8');
  for (const anchor of [
    '3rd-year Computing Science PhD',
    'University of Glasgow',
    'social VR',
    'avatar identity',
    '233 entries',
    'VRChat',
    'autoethnographic diary',
    'CHI',
    'supervisor meeting',
    'High Street',
    'rain/overcast',
    'train and coach',
    'Wenzhou',
    'Chinese New Year',
    'Christmas trip to London',
    'IGNORE the anchor',
    'at most ~20%',
  ]) {
    assert.ok(code.includes(anchor), `Missing prompt anchor/rule: ${anchor}`);
  }
});

test('batch generation rotates distinct sceneHints with zero adjacent duplicates and upgrades dictionary -> ai without touching user', () => {
  const words = Array.from({ length: 14 }, (_, i) => ({
    id: `id-${i + 1}`,
    word: `word${i + 1}`,
    meaning: `义${i + 1}`,
    pos: 'v.',
  }));
  const sheetRows = words.map((w, i) => ({
    id: w.id,
    word: w.word,
    meta_json: i === 0
      ? JSON.stringify({ context_source: 'user', context_sentence: 'Original paper quote containing word1 in full.' })
      : i === 1
        ? JSON.stringify({ context_source: 'dictionary', context_sentence: 'Generic old dictionary sentence for word2.' })
        : JSON.stringify({ context_source: 'ai', context_sentence: 'Existing personalized sentence containing word3.' }),
  }));
  // Make rows 2..13 dictionary so 13 items get upgraded cleanly while row 0 (user) stays untouched.
  for (let i = 2; i < sheetRows.length; i++) {
    sheetRows[i].meta_json = JSON.stringify({ context_source: 'dictionary', context_sentence: `Old dictionary sentence for word${i + 1}.` });
  }

  let capturedPrompt = '';
  let capturedInput = [];
  const { sandbox, grid, headers } = loadGasForPromptTest({
    sheetRows,
    fetchHandler: (url, opts) => {
      const body = JSON.parse(opts.payload);
      capturedPrompt = body.contents[0].parts[0].text;
      capturedInput = JSON.parse(capturedPrompt.slice(capturedPrompt.indexOf('Input items (JSON):\n') + 'Input items (JSON):\n'.length));
      return {
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  items: capturedInput.map(it => ({
                    idx: it.idx,
                    word: it.word,
                    context_translation: '这是例句的完整中文翻译。',
                    sentence: `We remembered ${it.word} clearly during a quiet evening walk home.`,
                  })),
                }),
              }],
            },
          }],
        }),
      };
    },
  });

  const res = sandbox.handleAiExampleBatch_({ items: words, save: true, modelTier: 'auto' });
  assert.equal(res.ok, true);
  assert.equal(capturedInput.length, 13, 'user row must be skipped; all 13 dictionary rows must be upgraded');
  for (let i = 1; i < capturedInput.length; i++) {
    assert.notEqual(capturedInput[i].sceneHint, capturedInput[i - 1].sceneHint, 'Adjacent items must never share sceneHint');
  }

  const metaCol = headers.indexOf('meta_json');
  const row0 = JSON.parse(grid[1][metaCol]);
  const row1 = JSON.parse(grid[2][metaCol]);
  assert.equal(row0.context_source, 'user');
  assert.equal(row0.context_sentence, 'Original paper quote containing word1 in full.');
  assert.equal(row1.context_source, 'ai');
  assert.ok(row1.context_sentence.includes('word2'));
});

test('tokenizeSentenceForLookup preserves punctuation, contractions, hyphens, and target highlighting', () => {
  const segs = tokenizeSentenceForLookup("We don't underestimate cross-modal effects; they mitigated drift.", 'mitigate');
  assert.equal(segs.map(s => s.text).join(''), "We don't underestimate cross-modal effects; they mitigated drift.");

  const byText = Object.fromEntries(segs.filter(s => s.isWord).map(s => [s.text, s]));
  assert.equal(byText["don't"].lookupWord, "don't");
  assert.equal(byText['cross-modal'].lookupWord, 'cross-modal');
  assert.equal(byText.mitigated.isTarget, true);
  assert.equal(byText.drift.isTarget, false);
});

test('popover UI exists with dictionary-only lookup and zero gesture/AI-label violations', () => {
  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="wordPopover"'));
  assert.ok(html.includes('id="popAddBtn"'));
  assert.ok(!/AI\s*例句|AI\s*生成|Helium/i.test(html));

  const css = readFileSync(resolve(ROOT, 'style.css'), 'utf8');
  assert.ok(css.includes('.ctx-word'));
  assert.ok(css.includes('.word-popover'));
  assert.ok(css.includes('-webkit-touch-callout: none'));

  const appJs = readFileSync(resolve(ROOT, 'src/app.js'), 'utf8');
  assert.ok(appJs.includes('bindSentenceWordLookup'));
  assert.ok(appJs.includes('openWordPopover'));
  assert.ok(appJs.includes('suppressNextFlip'));
  assert.ok(appJs.includes('hv-shell-v16'));
  const openPopFn = appJs.slice(appJs.indexOf('async function openWordPopover'));
  const body = openPopFn.slice(0, openPopFn.indexOf('function positionWordPopover'));
  assert.ok(body.includes('lookupWordDetails'), 'Popover must use existing dictionary lookup');
  assert.ok(!body.includes('fetchAiExample'), 'Popover must NOT consume AI quota');
});
