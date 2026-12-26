import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatContextSourceBadge, resolveBestExample } from '../src/context.js';
import { mergeRecordConflict } from '../src/schema.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

test('gas/Code.gs parses cleanly and enforces Gemini key hygiene, Glasgow PhD prompt, and user-context guard', () => {
  const code = readFileSync(resolve(ROOT, 'gas/Code.gs'), 'utf8');
  assert.doesNotThrow(() => new Function(code));

  assert.ok(code.includes("var DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';"));
  assert.ok(code.includes('var DEFAULT_GEMINI_DAILY_CAP = 150;'));
  assert.ok(code.includes('var MAX_AI_BATCH_ITEMS = 5;'));
  assert.ok(code.includes('var AI_BATCH_TIME_BUDGET_MS = 22000;'));
  assert.ok(code.includes("action === 'ai_example'"));
  assert.ok(code.includes("action === 'ai_example_batch'"));
  assert.ok(code.includes("getProperty('GEMINI_API_KEY')"));
  assert.ok(code.includes("'x-goog-api-key': apiKey"));
  assert.ok(!code.includes('?key='), 'API key must be sent in x-goog-api-key header, never in URL query');
  assert.ok(code.includes('muteHttpExceptions: true'));
  assert.ok(code.includes('University of Glasgow'));
  assert.ok(code.includes('social VR'));
  assert.ok(code.includes('avatar identity'));
  assert.ok(code.includes("reason: 'user_context_exists'"));
  assert.ok(code.includes("reason: 'context_exists'"));
  assert.ok(code.includes("reason: 'quota_exceeded'"));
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

test('formatContextSourceBadge hides AI label while keeping 原句 and 词典例句', () => {
  assert.equal(formatContextSourceBadge('user'), '原句');
  assert.equal(formatContextSourceBadge('dictionary'), '词典例句');
  assert.equal(formatContextSourceBadge('ai'), '');
  assert.equal(formatContextSourceBadge('placeholder'), '');
});

test('mergeRecordConflict enforces context priority: user > ai > dictionary > placeholder', () => {
  const base = { id: 'w1', word: 'salient', srsState: 'learning', due_at: '2026-12-26T00:00:00Z' };

  const userWinsOverNewerAi = mergeRecordConflict(
    { ...base, metaRev: 2, updated_at: '2026-12-26T01:00:00Z', context_sentence: 'User paper quote.', context_source: 'user', source_ref: 'CHI 2026' },
    { ...base, metaRev: 5, updated_at: '2026-12-26T05:00:00Z', context_sentence: 'Generated example sentence here.', context_source: 'ai' },
  );
  assert.equal(userWinsOverNewerAi.context_sentence, 'User paper quote.');
  assert.equal(userWinsOverNewerAi.context_source, 'user');
  assert.equal(userWinsOverNewerAi.source_ref, 'CHI 2026');

  const aiWinsOverNewerDict = mergeRecordConflict(
    { ...base, metaRev: 2, updated_at: '2026-12-26T01:00:00Z', context_sentence: 'In our Glasgow social VR study, salient cues shaped avatar identity.', context_source: 'ai' },
    { ...base, metaRev: 4, updated_at: '2026-12-26T04:00:00Z', context_sentence: 'Generic dictionary sentence about salient points.', context_source: 'dictionary' },
  );
  assert.equal(aiWinsOverNewerDict.context_source, 'ai');
  assert.ok(aiWinsOverNewerDict.context_sentence.includes('Glasgow social VR'));

  const dictWinsOverPlaceholder = mergeRecordConflict(
    { ...base, metaRev: 3, updated_at: '2026-12-26T03:00:00Z', context_sentence: '', context_source: 'placeholder' },
    { ...base, metaRev: 1, updated_at: '2026-12-26T01:00:00Z', context_sentence: 'The most salient feature stood out clearly.', context_source: 'dictionary' },
  );
  assert.equal(dictWinsOverPlaceholder.context_source, 'dictionary');
  assert.ok(dictWinsOverPlaceholder.context_sentence.includes('salient'));
});

test('resolveBestExample never overwrites user sentence and falls back to dictionary on AI failure', async () => {
  let calledUrls = [];

  // 1. User sentence always wins — zero network calls
  const userRes = await resolveBestExample('embodiment', {
    existingSentence: 'My reading note sentence about embodiment in social VR.',
    existingContextSource: 'user',
    apiUrl: 'https://example.invalid/gas',
    aiEnabled: true,
    fetchImpl: async url => {
      calledUrls.push(String(url));
      throw new Error('should not fetch');
    },
  });
  assert.equal(userRes.context_source, 'user');
  assert.equal(userRes.aiAttempted, false);
  assert.equal(calledUrls.length, 0);

  // 2. AI succeeds first — does not hit dictionary APIs, passes save flag
  let sentBody = null;
  const aiRes = await resolveBestExample('infer', {
    apiUrl: 'https://example.invalid/gas',
    aiEnabled: true,
    meaning: '推断',
    pos: 'v.',
    save: false,
    fetchImpl: async (url, init) => {
      calledUrls.push(String(url));
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        ok: true,
        saved: false,
        sentence: 'From the avatar gaze logs, we can infer how social VR users negotiate identity.',
        aiQuotaRemaining: 149,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(aiRes.context_source, 'ai');
  assert.equal(sentBody.action, 'ai_example');
  assert.equal(sentBody.save, false);
  assert.equal(aiRes.aiQuotaRemaining, 149);
  assert.equal(calledUrls.length, 1);

  // 3. AI returns 429 — falls back seamlessly to 3-source dictionary cascade
  calledUrls = [];
  const fbRes = await resolveBestExample('mitigate', {
    apiUrl: 'https://example.invalid/gas',
    aiEnabled: true,
    cache: {},
    fetchImpl: async url => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes('/gas')) {
        return new Response(JSON.stringify({
          ok: false,
          status: 429,
          retryable: true,
          reason: 'rate_limited',
          error: 'Gemini HTTP 429 rate limit',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('dictionaryapi.dev')) {
        return new Response(JSON.stringify([{
          phonetic: '/ˈmɪtɪɡeɪt/',
          meanings: [{
            definitions: [{ example: 'Proper framing helps mitigate user discomfort during avatar calibration.' }],
          }],
        }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(fbRes.aiAttempted, true);
  assert.equal(fbRes.aiStatus, 429);
  assert.equal(fbRes.aiReason, 'rate_limited');
  assert.equal(fbRes.context_source, 'dictionary');
  assert.equal(fbRes.provider, 'dictionaryapi');
  assert.ok(fbRes.example.includes('mitigate'));
});

test('frontend UI copy and sw.js contain no AI badge labels on cards and use hv-shell-v6', () => {
  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('获取例句'));
  assert.ok(!/AI\s*例句|AI\s*生成/i.test(html));

  const sw = readFileSync(resolve(ROOT, 'sw.js'), 'utf8');
  assert.ok(sw.includes("SHELL_CACHE = 'hv-shell-v6'"));

  const appJs = readFileSync(resolve(ROOT, 'src/app.js'), 'utf8');
  assert.ok(appJs.includes('hv-shell-v6'));
  assert.ok(appJs.includes('formatContextSourceBadge'));
  assert.ok(!/AI\s*例句|AI\s*生成|已填入\s*AI/i.test(appJs));
});
