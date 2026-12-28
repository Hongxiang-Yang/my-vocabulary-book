import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fetchAiExampleBatch, formatContextSourceBadge, resolveBestExample } from '../src/context.js';
import { mergeRecordConflict } from '../src/schema.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

/**
 * Loads gas/Code.gs into an isolated Node vm with lightweight GAS service fakes so
 * batch alignment, daily cap switching, RPM spacing, 429 cooldown/fallback, and
 * user-context protection are executed directly rather than regex-checked alone.
 */
function loadGasSandbox({ props = {}, sheetRows = [], fetchHandler } = {}) {
  const propStore = new Map(Object.entries(props));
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
      getValues: () => {
        const out = [];
        for (let r = 0; r < numRows; r++) {
          const src = grid[row - 1 + r] || [];
          out.push(Array.from({ length: numCols }, (_, c) => src[col - 1 + c] ?? ''));
        }
        return out;
      },
      setValues: vals => {
        for (let r = 0; r < vals.length; r++) {
          while (grid.length <= row - 1 + r) grid.push(new Array(grid[0].length).fill(''));
          for (let c = 0; c < vals[r].length; c++) {
            grid[row - 1 + r][col - 1 + c] = vals[r][c];
          }
        }
      },
      setValue: val => {
        grid[row - 1][col - 1] = val;
      },
    }),
    appendRow: vals => grid.push(vals.slice()),
    deleteRow: row => grid.splice(row - 1, 1),
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    encodeURIComponent,
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (propStore.has(k) ? propStore.get(k) : null),
        setProperty: (k, v) => propStore.set(k, String(v)),
      }),
    },
    CacheService: {
      getScriptCache: () => ({
        get: k => (cacheStore.has(k) ? cacheStore.get(k) : null),
        put: (k, v) => cacheStore.set(k, String(v)),
      }),
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {},
        releaseLock: () => {},
      }),
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheets: () => [fakeSheet],
      }),
    },
    Utilities: {
      sleep: () => {},
    },
    ContentService: {
      MimeType: { JSON: 'application/json', JAVASCRIPT: 'application/javascript' },
      createTextOutput: text => ({
        _text: text,
        setMimeType() { return this; },
      }),
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        if (!fetchHandler) throw new Error(`Unexpected UrlFetchApp.fetch: ${url}`);
        return fetchHandler(url, opts);
      },
    },
  };

  const code = readFileSync(resolve(ROOT, 'gas/Code.gs'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'gas/Code.gs' });
  return { sandbox, propStore, cacheStore, grid, headers };
}

function makeWords(count, prefix = 'term') {
  return Array.from({ length: count }, (_, i) => ({
    id: `w-${i + 1}`,
    word: `${prefix}${i + 1}`,
    meaning: `释义${i + 1}`,
    pos: 'v.',
  }));
}

function makeGeminiResponse(obj, code = 200) {
  return {
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(
      code >= 200 && code < 300
        ? { candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } }] }
        : obj,
    ),
  };
}

test('gas/Code.gs configures verified gemini-helium primary + gemini-3.5-flash-lite fallback with key hygiene', () => {
  const code = readFileSync(resolve(ROOT, 'gas/Code.gs'), 'utf8');
  assert.doesNotThrow(() => new Function(code));

  assert.ok(code.includes("var DEFAULT_GEMINI_PRIMARY_MODEL = 'gemini-helium';"));
  assert.ok(code.includes("var DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';"));
  assert.ok(code.includes('var DEFAULT_PRIMARY_DAILY_CAP = 12;'));
  assert.ok(code.includes('var DEFAULT_FALLBACK_DAILY_CAP = 400;'));
  assert.ok(code.includes('var DEFAULT_AI_BATCH_SIZE = 35;'));
  assert.ok(code.includes('var MAX_AI_BATCH_ITEMS = 50;'));
  assert.ok(code.includes('var MIN_PRIMARY_INTERVAL_MS = 12500;'));
  assert.ok(code.includes("thinkingLevel: 'low'"));
  assert.ok(!code.includes('temperature'));
  assert.ok(!code.includes('top_p'));
  assert.ok(!code.includes('topP'));
  assert.ok(!code.includes('?key='), 'API key must be sent in x-goog-api-key header, never in URL query');
  assert.ok(code.includes("'x-goog-api-key': apiKey"));
  assert.ok(code.includes('University of Glasgow'));
  assert.ok(code.includes('social VR'));
  assert.ok(code.includes('avatar identity'));
});

test('alignAndValidateBatchOutput_ enforces 1-to-1 idx/word matching and isolates missing/misaligned items', () => {
  const { sandbox } = loadGasSandbox();
  const req = [
    { id: '1', word: 'salient', meaning: '显著的', pos: 'adj.' },
    { id: '2', word: 'mitigate', meaning: '缓解', pos: 'v.' },
    { id: '3', word: 'infer', meaning: '推断', pos: 'v.' },
    { id: '4', word: 'embodiment', meaning: '具身', pos: 'n.' },
    { id: '5', word: 'nuance', meaning: '细微差别', pos: 'n.' },
  ];

  const raw = '```json\n' + JSON.stringify({
    items: [
      { idx: 0, word: 'salient', context_translation: '显著的线索塑造了身份。', sentence: 'The most salient cue in our social VR study shaped avatar identity.' },
      // Duplicate idx 0 should be ignored safely
      { idx: 0, word: 'salient', context_translation: '显著的线索塑造了身份。', sentence: 'A second duplicate salient sentence that must be ignored.' },
      // Swapped/misaligned word at idx 1
      { idx: 1, word: 'infer', sentence: 'We can infer the participant preference from gaze logs.' },
      // idx 2 omitted completely -> missing
      // idx 3 fails sentence validation (too short)
      { idx: 3, word: 'embodiment', sentence: 'Too short.' },
      { idx: 4, word: 'nuance', context_translation: '访谈揭示了微妙的差异。', sentence: 'Interviews revealed subtle nuance in how students felt in Glasgow labs.' },
    ],
  }) + '\n```';

  const aligned = sandbox.alignAndValidateBatchOutput_(req, raw);
  assert.equal(aligned.parseError, false);
  assert.equal(aligned.matched.length, 2);
  assert.equal(aligned.matched[0].word, 'salient');
  assert.equal(aligned.matched[1].word, 'nuance');

  assert.equal(aligned.missing.length, 3);
  const byWord = Object.fromEntries(aligned.missing.map(m => [m.word, m.reason]));
  assert.equal(byWord.mitigate, 'word_mismatch');
  assert.equal(byWord.infer, 'missing');
  assert.equal(byWord.embodiment, 'invalid_sentence');
});

test('bulk batch packs 25 words into 1 Helium call, skips user sentences, and repairs only missing items on 3.5 Flash-Lite', () => {
  const words = makeWords(25, 'vocab');
  const sheetRows = words.map((w, i) => ({
    id: w.id,
    word: w.word,
    meta_json: i === 0
      ? JSON.stringify({ context_source: 'user', context_sentence: 'My real paper sentence using vocab1 in Glasgow.' })
      : JSON.stringify({ context_source: 'placeholder', context_sentence: '', short_meaning: w.meaning, pos: w.pos }),
  }));

  const calls = [];
  const { sandbox, grid, headers } = loadGasSandbox({
    props: { GEMINI_API_KEY: 'test-key-never-real' },
    sheetRows,
    fetchHandler: (url, opts) => {
      const body = JSON.parse(opts.payload);
      calls.push({ url, body });
      const prompt = body.contents[0].parts[0].text;
      const inputJson = JSON.parse(prompt.slice(prompt.indexOf('Input items (JSON):\n') + 'Input items (JSON):\n'.length));

      if (url.includes('gemini-helium')) {
        // Verify thinkingConfig.thinkingLevel === 'low' on Helium
        assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'low');
        assert.equal(inputJson.length, 24); // vocab1 skipped (user original sentence!)
        // Intentionally omit item 23 and mismatch word on item 22
        const out = inputJson.slice(0, 22).map(it => ({
          idx: it.idx,
          word: it.word,
          context_translation: '这是例句的完整中文翻译。',
          sentence: `In our Glasgow social VR study, researchers carefully applied ${it.word} during analysis.`,
        }));
        out.push({ idx: 22, word: 'wrongword', sentence: 'A completely misaligned sentence about wrongword.' });
        return makeGeminiResponse({ items: out });
      }

      if (url.includes('gemini-3.5-flash-lite')) {
        // Missing-only repair must ONLY send the 2 unfulfilled items (not the 22 valid ones!)
        assert.equal(inputJson.length, 2);
        const out = inputJson.map(it => ({
          idx: it.idx,
          word: it.word,
          context_translation: '这是例句的完整中文翻译。',
          sentence: `Participants discussed ${it.word} while reviewing avatar identity transcripts.`,
        }));
        return makeGeminiResponse({ items: out });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = sandbox.handleAiExampleBatch_({ items: words, save: true, modelTier: 'auto' });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('gemini-helium'));
  assert.ok(calls[1].url.includes('gemini-3.5-flash-lite'));
  assert.equal(res.modelUsed, 'gemini-helium');
  assert.equal(res.fallbackModelUsed, 'gemini-3.5-flash-lite');
  assert.equal(res.repairedMissingCount, 2);
  assert.equal(res.matchedCount, 24);
  assert.equal(res.missingCount, 0);
  assert.equal(res.primaryQuotaRemaining, 11);
  assert.equal(res.fallbackQuotaRemaining, 399);

  // Confirm user original sentence for vocab1 was NEVER overwritten
  const metaCol = headers.indexOf('meta_json');
  const vocab1Meta = JSON.parse(grid[1][metaCol]);
  assert.equal(vocab1Meta.context_source, 'user');
  assert.equal(vocab1Meta.context_sentence, 'My real paper sentence using vocab1 in Glasgow.');

  // Confirm vocab25 (repaired by fallback) was saved with context_source: 'ai'
  const vocab25Meta = JSON.parse(grid[25][metaCol]);
  assert.equal(vocab25Meta.context_source, 'ai');
  assert.equal(vocab25Meta.context_translation, '这是例句的完整中文翻译。');
  assert.ok(vocab25Meta.context_sentence.includes('vocab25'));
});

test('daily safety cap (12/20) and 5 RPM spacing guard switch automatically to 3.5 Flash-Lite without calling Helium', () => {
  const today = new Date().toISOString().slice(0, 10);
  const words = makeWords(15, 'capw');

  // Case 1: daily cap reached (12/12)
  const capCalls = [];
  const capEnv = loadGasSandbox({
    props: {
      GEMINI_API_KEY: 'test-key',
      [`ai_pri_cnt_${today}`]: '12',
    },
    fetchHandler: (url, opts) => {
      capCalls.push(url);
      const body = JSON.parse(opts.payload);
      const prompt = body.contents[0].parts[0].text;
      const inputJson = JSON.parse(prompt.slice(prompt.indexOf('Input items (JSON):\n') + 'Input items (JSON):\n'.length));
      return makeGeminiResponse({
        items: inputJson.map(it => ({
          idx: it.idx,
          word: it.word,
          context_translation: '这是例句的完整中文翻译。',
          sentence: `The researcher noted ${it.word} during the Glasgow avatar identity seminar.`,
        })),
      });
    },
  });
  const capRes = capEnv.sandbox.handleAiExampleBatch_({ items: words, save: false, modelTier: 'auto' });
  assert.equal(capRes.ok, true);
  assert.equal(capCalls.length, 1);
  assert.ok(capCalls[0].includes('gemini-3.5-flash-lite'), 'Must never call Helium once daily safety cap is hit');
  assert.equal(capRes.switchedFromPrimary, true);
  assert.equal(capRes.switchedReason, 'primary_daily_cap');
  assert.equal(capRes.primaryQuotaRemaining, 0);
  assert.equal(capRes.matchedCount, 15);

  // Case 2: 5 RPM spacing guard (< 12.5s since last primary call)
  const rpmCalls = [];
  const rpmEnv = loadGasSandbox({
    props: {
      GEMINI_API_KEY: 'test-key',
      ai_pri_last_ms: String(Date.now() - 2000),
    },
    fetchHandler: (url, opts) => {
      rpmCalls.push(url);
      const body = JSON.parse(opts.payload);
      const prompt = body.contents[0].parts[0].text;
      const inputJson = JSON.parse(prompt.slice(prompt.indexOf('Input items (JSON):\n') + 'Input items (JSON):\n'.length));
      return makeGeminiResponse({
        items: inputJson.map(it => ({
          idx: it.idx,
          word: it.word,
          context_translation: '这是例句的完整中文翻译。',
          sentence: `We documented ${it.word} carefully in the social VR evaluation report.`,
        })),
      });
    },
  });
  const rpmRes = rpmEnv.sandbox.handleAiExampleBatch_({ items: words, save: false, modelTier: 'auto' });
  assert.equal(rpmRes.ok, true);
  assert.equal(rpmCalls.length, 1);
  assert.ok(rpmCalls[0].includes('gemini-3.5-flash-lite'));
  assert.equal(rpmRes.switchedReason, 'primary_rpm_guard');
});

test('Helium HTTP 429 switches immediately to 3.5 Flash-Lite and sets cooldown so next batch skips Helium', () => {
  const words = makeWords(12, 'ratelim');
  const calls = [];
  const { sandbox, propStore, cacheStore } = loadGasSandbox({
    props: { GEMINI_API_KEY: 'test-key' },
    fetchHandler: (url, opts) => {
      calls.push(url);
      if (url.includes('gemini-helium')) {
        return makeGeminiResponse({ error: { message: 'Resource exhausted' } }, 429);
      }
      const body = JSON.parse(opts.payload);
      const prompt = body.contents[0].parts[0].text;
      const inputJson = JSON.parse(prompt.slice(prompt.indexOf('Input items (JSON):\n') + 'Input items (JSON):\n'.length));
      return makeGeminiResponse({
        items: inputJson.map(it => ({
          idx: it.idx,
          word: it.word,
          context_translation: '这是例句的完整中文翻译。',
          sentence: `We observed ${it.word} across two social VR sessions in Glasgow.`,
        })),
      });
    },
  });

  const first = sandbox.handleAiExampleBatch_({ items: words, save: false, modelTier: 'auto' });
  assert.equal(first.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('gemini-helium'));
  assert.ok(calls[1].includes('gemini-3.5-flash-lite'));
  assert.equal(first.switchedFromPrimary, true);
  assert.equal(first.switchedReason, 'primary_rate_limited');
  assert.equal(cacheStore.get('ai_pri_cd'), '1');

  // Even after spacing interval expires, cooldown cache must keep next batch off Helium.
  propStore.set('ai_pri_last_ms', String(Date.now() - 60000));
  calls.length = 0;
  const second = sandbox.handleAiExampleBatch_({ items: words, save: false, modelTier: 'auto' });
  assert.equal(second.ok, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('gemini-3.5-flash-lite'));
  assert.equal(second.switchedReason, 'primary_cooldown');
});

test('single new word routes directly to 3.5 Flash-Lite (preserving Helium quota), and exhausted caps return quota_exceeded', () => {
  const calls = [];
  const { sandbox } = loadGasSandbox({
    props: { GEMINI_API_KEY: 'test-key' },
    fetchHandler: url => {
      calls.push(url);
      return makeGeminiResponse({ context_translation: '我们可以从细微的目光变化推断化身偏好。', sentence: 'We can infer avatar preference from subtle gaze patterns in social VR.' });
    },
  });
  const single = sandbox.handleAiExample_({ word: 'infer', meaning: '推断', pos: 'v.', save: false });
  assert.equal(single.ok, true);
  assert.equal(single.context_translation, '我们可以从细微的目光变化推断化身偏好。');
  assert.equal(single.modelUsed, 'gemini-3.5-flash-lite');
  assert.equal(single.modelTier, 'fallback');
  assert.equal(single.primaryQuotaRemaining, 12);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('gemini-3.5-flash-lite'));

  const today = new Date().toISOString().slice(0, 10);
  const exhausted = loadGasSandbox({
    props: {
      GEMINI_API_KEY: 'test-key',
      [`ai_pri_cnt_${today}`]: '12',
      [`ai_fb_cnt_${today}`]: '400',
    },
  });
  const exRes = exhausted.sandbox.handleAiExampleBatch_({ items: makeWords(12), save: false, modelTier: 'auto' });
  assert.equal(exRes.ok, false);
  assert.equal(exRes.status, 429);
  assert.equal(exRes.reason, 'quota_exceeded');
});

test('no hardcoded API keys exist in tracked files or frontend source', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(f => f && !f.endsWith('.png') && !f.endsWith('.jpg') && !f.endsWith('.svg'));

  const secretRe = /AIza[0-9A-Za-z_-]{20,}/;
  for (const rel of tracked) {
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.ok(!secretRe.test(text), `Potential API key found in ${rel}`);
    if (rel.startsWith('src/') || rel === 'index.html' || rel === 'sw.js') {
      assert.ok(!text.includes('GEMINI_API_KEY'), `Backend secret name GEMINI_API_KEY must not appear in ${rel}`);
      assert.ok(!text.includes('generativelanguage.googleapis.com'), `Frontend must not call Gemini directly (${rel})`);
    }
  }
});

test('formatContextSourceBadge hides AI label and mergeRecordConflict keeps user > ai > dictionary > placeholder', () => {
  assert.equal(formatContextSourceBadge('user'), '原句');
  assert.equal(formatContextSourceBadge('dictionary'), '词典例句');
  assert.equal(formatContextSourceBadge('ai'), '');
  assert.equal(formatContextSourceBadge('placeholder'), '');

  const base = { id: 'w1', word: 'salient', srsState: 'learning', due_at: '2026-12-26T00:00:00Z' };
  const userWins = mergeRecordConflict(
    { ...base, metaRev: 2, updated_at: '2026-12-26T01:00:00Z', context_sentence: 'User paper quote.', context_source: 'user', source_ref: 'CHI 2026' },
    { ...base, metaRev: 5, updated_at: '2026-12-26T05:00:00Z', context_sentence: 'Generated sentence.', context_source: 'ai' },
  );
  assert.equal(userWins.context_source, 'user');
  assert.equal(userWins.context_sentence, 'User paper quote.');
  assert.equal(userWins.source_ref, 'CHI 2026');

  const aiWins = mergeRecordConflict(
    { ...base, metaRev: 1, updated_at: '2026-12-26T01:00:00Z', context_sentence: 'In our Glasgow VR study, salient cues mattered.', context_source: 'ai' },
    { ...base, metaRev: 4, updated_at: '2026-12-26T04:00:00Z', context_sentence: 'Dictionary example about salient points.', context_source: 'dictionary' },
  );
  assert.equal(aiWins.context_source, 'ai');
});

test('frontend single-word resolveBestExample routes to fallback tier and fetchAiExampleBatch posts packed payload', async () => {
  let sentBody = null;
  const aiRes = await resolveBestExample('infer', {
    apiUrl: 'https://example.invalid/gas',
    aiEnabled: true,
    meaning: '推断',
    pos: 'v.',
    save: false,
    fetchImpl: async (url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        ok: true,
        saved: false,
        sentence: 'From the avatar gaze logs, we can infer how social VR users negotiate identity.',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(aiRes.context_source, 'ai');
  assert.equal(sentBody.action, 'ai_example');
  assert.equal(sentBody.modelTier, 'fallback');

  let batchBody = null;
  const batchRes = await fetchAiExampleBatch('https://example.invalid/gas', makeWords(30), {
    save: true,
    modelTier: 'auto',
    fetchImpl: async (url, init) => {
      batchBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        ok: true,
        modelUsed: 'gemini-helium',
        modelTier: 'primary',
        results: [],
        missing: [],
        matchedCount: 30,
        missingCount: 0,
        primaryQuotaRemaining: 11,
        fallbackQuotaRemaining: 400,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(batchBody.action, 'ai_example_batch');
  assert.equal(batchBody.items.length, 30);
  assert.equal(batchRes.modelUsed, 'gemini-helium');
  assert.equal(batchRes.primaryQuotaRemaining, 11);

  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('获取例句'));
  assert.ok(!/AI\s*例句|AI\s*生成|Helium/i.test(html));

  const sw = readFileSync(resolve(ROOT, 'sw.js'), 'utf8');
  assert.ok(sw.includes("SHELL_CACHE = 'hv-shell-v15'"));

  const appJs = readFileSync(resolve(ROOT, 'src/app.js'), 'utf8');
  assert.ok(appJs.includes('hv-shell-v15'));
  assert.ok(appJs.includes('AI_BULK_BATCH_SIZE = 35'));
  assert.ok(appJs.includes('fetchAiExampleBatch'));
});

test('current GAS round-trips a shared roster without adding rows or changing the anchor schedule', () => {
  const row = { id: 'term-1', word: 'sample', reviewCount: 0, status: 'learning',
    meta_json: JSON.stringify({ schemaVersion: 2, metaRev: 2, interval: 3, due_at: '2026-12-27T12:00:00Z', review_log: [] }) };
  const { sandbox } = loadGasSandbox({ sheetRows: [row] });
  const todayPlan = { dayKey: '2026-12-28', wordIds: [row.id], dailyLimit: 10, extraAddedCount: 0, updatedAt: 1 };
  const send = item => JSON.parse(sandbox.doPost({
    postData: { contents: JSON.stringify({ action: 'batch', items: [item] }) },
  })._text).results[0];
  const anchor = send({ action: 'patch_meta', action_id: 'plan-a', id: row.id,
    meta_json: JSON.stringify({ metaRev: 2, todayPlan }) });
  assert.ok(anchor.ok);
  assert.equal(anchor.record.reviewCount, 0);
  assert.equal(JSON.parse(anchor.record.meta_json).interval, 3);
  const log = { at: '2026-12-28T13:00:00Z', rating: 1 };
  const grade = { action: 'review', action_id: 'grade-a', id: row.id, lastReviewedAt: log.at,
    meta_json: JSON.stringify({ metaRev: 4, review_log: [log] }) };
  assert.ok(send(grade).ok);
  assert.ok(send(grade).duplicate);
  const { records } = JSON.parse(sandbox.doGet({ parameter: {} })._text);
  assert.equal(records.length, 1);
  assert.equal(records[0].reviewCount, 1);
  const saved = JSON.parse(records[0].meta_json);
  assert.deepEqual(saved.todayPlan, todayPlan);
  assert.deepEqual(saved.review_log, [log]);
});

test('translate-only batch shares quota, preserves originals and skips concurrent or existing edits', async () => {
  const items = ['keep', 'edit', 'skip', 'late'].map((word, i) => ({
    id: `id-${i}`, word, context_sentence: `Please ${word} it.`,
  }));
  const rows = items.map(({ id, word, context_sentence }) => ({
    id, word, reviewCount: 3, meta_json: JSON.stringify({
      context_sentence, context_source: 'user', note: 'private', todayPlan: { dayKey: 'sample' },
      context_translation: word === 'skip' ? '已翻译' : '',
    }),
  }));
  let calls = 0;
  const { sandbox, grid, headers } = loadGasSandbox({
    props: { GEMINI_API_KEY: 'test-key' }, sheetRows: rows,
    fetchHandler: (_, opts) => {
      calls++;
      const body = JSON.parse(opts.payload);
      const prompt = body.contents[0].parts[0].text;
      const input = JSON.parse(prompt.split('Input items (JSON):\n')[1]);
      assert.deepEqual(input.map(i => i.word), ['keep', 'edit', 'late']);
      assert.equal(input[0].sentence, 'Please keep it.');
      assert.ok(!prompt.includes('private'));
      assert.deepEqual(body.generationConfig.responseSchema.properties.items.items.required,
        ['idx', 'word', 'context_translation']);
      const col = headers.indexOf('meta_json');
      grid[2][col] = JSON.stringify({ ...JSON.parse(grid[2][col]), context_sentence: 'New sentence.' });
      grid[4][col] = JSON.stringify({ ...JSON.parse(grid[4][col]), context_translation: '手动修改' });
      return makeGeminiResponse({ items: input.reverse().map(({ idx, word }) => ({
        idx, word, sentence: 'Never replace the original.', context_translation: '请保留它。',
      })) });
    },
  });
  assert.equal(sandbox.dispatchAction_({ action: 'ping' }).contextTranslation, true);
  const result = await fetchAiExampleBatch('test', items, {
    translateOnly: true, fetchImpl: async (_, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.translateOnly, true);
      return { ok: true, json: async () => sandbox.dispatchAction_(body) };
    },
  });
  assert.equal(result.matchedCount, 1);
  assert.equal(result.fallbackQuotaRemaining, 399);
  const meta = sandbox.readAllRecords_().map(r => JSON.parse(r.meta_json));
  assert.equal(meta[0].context_translation, '请保留它。');
  assert.equal(meta[0].context_sentence, items[0].context_sentence);
  assert.equal(meta[0].context_source, 'user');
  assert.equal(meta[0].todayPlan.dayKey, 'sample');
  assert.equal(meta[1].context_sentence, 'New sentence.');
  assert.equal(meta[1].context_translation, '');
  assert.equal(meta[2].context_translation, '已翻译');
  assert.equal(meta[3].context_translation, '手动修改');
  assert.equal(grid[1][headers.indexOf('reviewCount')], 3);
  sandbox.handleAiExampleBatch_({ items, translateOnly: true });
  assert.equal(calls, 1);
});

test('translation-only requests respect caps and retain the same original on missing-only repair', () => {
  const items = makeWords(10).map(r => ({ ...r, context_sentence: `My sentence with ${r.word}.` }));
  const payload = { translateOnly: true, items, save: false };
  const today = new Date().toISOString().slice(0, 10);
  const blocked = loadGasSandbox({ props: {
    GEMINI_API_KEY: 'test-key', [`ai_pri_cnt_${today}`]: '12', [`ai_fb_cnt_${today}`]: '400',
  } });
  assert.equal(blocked.sandbox.handleAiExampleBatch_(payload).reason, 'quota_exceeded');
  const requests = [];
  const { sandbox } = loadGasSandbox({
    props: { GEMINI_API_KEY: 'test-key' },
    fetchHandler: (_, opts) => {
      const input = JSON.parse(JSON.parse(opts.payload).contents[0].parts[0].text.split('Input items (JSON):\n')[1]);
      requests.push(input);
      return makeGeminiResponse({ items: input.map(({ idx, word }) => ({
        idx, word, context_translation: requests.length === 1 && idx === 2 ? 'invalid' : '整句译文。',
      })) });
    },
  });
  const result = sandbox.handleAiExampleBatch_(payload);
  assert.equal(result.matchedCount, 10);
  assert.equal(result.repairedMissingCount, 1);
  assert.deepEqual(requests[1], [{ idx: 0, word: items[2].word, sentence: items[2].context_sentence }]);
});

test('single AI pair survives frontend resolution and server save, and conflict priority keeps the pair together', async () => {
  const { sandbox } = loadGasSandbox({
    props: { GEMINI_API_KEY: 'test-key' }, sheetRows: [{ id: '1', word: 'keep' }],
    fetchHandler: () => makeGeminiResponse({
      sentence: 'I keep the spare key in my bag.', context_translation: '我把备用钥匙放在包里。',
    }),
  });
  const result = await resolveBestExample('keep', {
    id: '1', apiUrl: 'test', aiEnabled: true,
    fetchImpl: async (_, init) => ({ ok: true, json: async () => sandbox.dispatchAction_(JSON.parse(init.body)) }),
  });
  assert.equal(result.context_translation, '我把备用钥匙放在包里。');
  const meta = JSON.parse(result.record.meta_json);
  assert.equal(meta.context_translation, result.context_translation);
  const user = { metaRev: 1, context_source: 'user', context_sentence: 'Please keep it.', context_translation: '请保留它。' };
  const generated = { ...meta, metaRev: 10 };
  const merged = mergeRecordConflict(user, generated);
  assert.equal(merged.context_translation, user.context_translation);
  assert.equal(JSON.parse(merged.meta_json).context_translation, user.context_translation);
  assert.equal(sandbox.mergeMeta_(user, generated, '', '').context_translation, user.context_translation);
  assert.equal(sandbox.mergeMeta_(user, { context_sentence: 'Changed.' }, '', '').context_translation, '');
});

test('a bilingual example added before a legacy row has a schedule survives migration and reload', async () => {
  const { migrateRecords } = await import('../src/migrate.js');
  const pair = { schemaVersion: 2, metaRev: 5, context_sentence: 'Please keep it.',
    context_translation: '请留着它。', context_source: 'ai' };
  const row = { id: '1', word: 'keep', translation: '保留', meta_json: JSON.stringify(pair) };
  const first = migrateRecords([row]).records;
  const [again] = migrateRecords(first).records;
  assert.equal(again.context_sentence, pair.context_sentence);
  assert.equal(again.context_translation, pair.context_translation);
  assert.equal(again.metaRev, 5);
});
