import { postGasAction } from './sync.js';

const DICTIONARY_API_BASE = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const WIKTIONARY_API_BASE = 'https://en.wiktionary.org/api/rest_v1/page/definition/';
const TATOEBA_API_URL = 'https://api.tatoeba.org/unstable/sentences';
const CONTEXT_CACHE_KEY = 'hongxiang-vocabulary-context-cache-v3';
const TRANSLATION_API_URL = 'https://api.mymemory.translated.net/get';

export function readContextCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(CONTEXT_CACHE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function writeContextCache(cache) {
  try {
    localStorage.setItem(CONTEXT_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Storage full — keep app usable without blocking review
  }
}

export function isSingleLookupWord(word) {
  return /^[a-z][a-z'-]*$/i.test(String(word || '').trim());
}

/**
 * Checks whether a candidate string is an actual usable sentence (not a 2-word collocation fragment).
 */
export function isUsableSentence(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 18 || clean.length > 220) return false;
  const words = clean.split(' ').filter(Boolean);
  if (words.length < 4) return false;
  return true;
}

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickBestExample(candidates, lowerWord) {
  const usable = candidates.map(c => stripHtmlTags(c)).filter(isUsableSentence);
  if (!usable.length) return '';
  const stem = lowerWord.slice(0, Math.max(3, Math.min(lowerWord.length, 4)));
  const exactRe = new RegExp(`\\b${lowerWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:s|es|ed|d|ing|ly)?\\b`, 'i');
  return usable.find(s => exactRe.test(s) && /[.!?]$/.test(s))
    || usable.find(s => exactRe.test(s))
    || usable.find(s => s.toLowerCase().includes(stem))
    || usable[0]
    || '';
}

function fetchWithTimeout(fetchImpl, url, signal, timeoutMs = 5000) {
  if (signal || typeof AbortController === 'undefined') {
    return fetchImpl(url, signal ? { signal } : undefined);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetchImpl(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

let tatoebaCooldownUntil = 0;
let myMemoryCooldownUntil = 0;

/**
 * Multi-source CORS-verified real sentence + phonetic + audio fetcher:
 *  1. dictionaryapi.dev (phonetic + audio + example)
 *  2. Wiktionary REST API (?origin=*, CORS *)
 *  3. Tatoeba API v1 (api.tatoeba.org/unstable/sentences, CORS *, cooled down on 429)
 * Never fabricates fake sentences. Caches resolved entries permanently in localStorage.
 */
export async function fetchDictionaryContext(word, options = {}) {
  const clean = String(word || '').trim().toLowerCase();
  if (!clean) {
    return { example: '', phonetic: '', audioUrl: '', provider: '', source: 'none' };
  }

  const cache = options.cache || null;
  if (cache && Object.prototype.hasOwnProperty.call(cache, clean)) {
    const hit = cache[clean];
    if (hit && (options.pronunciationOnly ? hit.audioUrl : hit.example || hit.v === 3)) {
      return hit;
    }
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const signal = options.signal;
  const timeoutMs = options.timeoutMs || 5000;
  let phonetic = '';
  let audioUrl = '';
  let example = '';
  let provider = '';
  let hadNetworkError = false;

  // Source 1: dictionaryapi.dev (single words)
  if (isSingleLookupWord(clean)) {
    try {
      const res = await fetchWithTimeout(fetchImpl, `${DICTIONARY_API_BASE}${encodeURIComponent(clean)}`, signal, timeoutMs);
      if (res.ok) {
        const data = await res.json();
        const entries = Array.isArray(data) ? data : [];
        phonetic = entries
          .flatMap(entry => [entry.phonetic, ...(entry.phonetics || []).map(p => p?.text)])
          .map(v => String(v || '').trim())
          .find(Boolean) || '';
        const audioRaw = entries
          .flatMap(entry => entry.phonetics || [])
          .map(p => String(p?.audio || '').trim())
          .find(Boolean) || '';
        audioUrl = audioRaw.startsWith('//') ? `https:${audioRaw}` : (/^https?:\/\//i.test(audioRaw) ? audioRaw : '');

        const dictCands = [];
        for (const entry of entries) {
          for (const meaning of entry.meanings || []) {
            for (const def of meaning.definitions || []) {
              if (def?.example) dictCands.push(def.example);
            }
          }
        }
        const best = pickBestExample(dictCands, clean);
        if (best) {
          example = best;
          provider = 'dictionaryapi';
        }
      }
    } catch {
      hadNetworkError = true;
    }
  }

  // Pronunciation never needs the slower example providers. A partial
  // result must not replace a complete entry in the example cache.
  if (options.pronunciationOnly) return { audioUrl };

  // Source 2: Wiktionary REST API (CORS *)
  if (!example && isSingleLookupWord(clean)) {
    try {
      const wRes = await fetchWithTimeout(fetchImpl, `${WIKTIONARY_API_BASE}${encodeURIComponent(clean)}?origin=*`, signal, timeoutMs);
      if (wRes.ok) {
        const wData = await wRes.json();
        const wikiCands = [];
        for (const group of wData?.en || []) {
          for (const def of group.definitions || []) {
            for (const pe of def.parsedExamples || []) {
              if (pe?.example) wikiCands.push(pe.example);
            }
            for (const exRaw of def.examples || []) {
              wikiCands.push(exRaw);
            }
          }
        }
        const best = pickBestExample(wikiCands, clean);
        if (best) {
          example = best;
          provider = 'wiktionary';
        }
      }
    } catch {
      hadNetworkError = true;
    }
  }

  // Source 3: Tatoeba official CORS API (works for single words and phrases!)
  if (!example && Date.now() >= tatoebaCooldownUntil) {
    try {
      const url = new URL(TATOEBA_API_URL);
      url.searchParams.set('lang', 'eng');
      url.searchParams.set('q', clean);
      url.searchParams.set('limit', '6');
      url.searchParams.set('sort', 'relevance');
      url.searchParams.set('word_count', '5-24');

      const tRes = await fetchWithTimeout(fetchImpl, url.toString(), signal, timeoutMs);
      if (tRes.status === 429) {
        tatoebaCooldownUntil = Date.now() + 30_000;
      } else if (tRes.ok) {
        const tData = await tRes.json();
        const tCands = (tData?.data || [])
          .filter(item => !item?.is_unapproved && item?.text)
          .map(item => String(item.text));
        const best = pickBestExample(tCands, clean);
        if (best) {
          example = best;
          provider = 'tatoeba';
        }
      }
    } catch {
      hadNetworkError = true;
    }
  }

  if (!example && hadNetworkError) {
    return { example: '', phonetic, audioUrl, provider: '', source: 'error' };
  }

  const result = {
    v: 3,
    example,
    phonetic,
    audioUrl,
    provider,
    source: example ? 'dictionary' : 'miss',
    fetchedAt: Date.now(),
  };
  if (cache) cache[clean] = result;
  return result;
}

/**
 * Looks up concise Chinese meaning + English POS/definitions + real example sentence.
 * Used by Stage 4 Capture (paste sentence & manual add) and Library re-check.
 */
export async function lookupWordDetails(word, options = {}) {
  const clean = String(word || '').trim();
  const lower = clean.toLowerCase();
  if (!clean) {
    return { short_meaning: '', pos: '', phonetic: '', example: '', translation: '', provider: '', service: 'Manual entry' };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const signal = options.signal;

  const ctxPromise = fetchDictionaryContext(clean, { cache: options.cache, fetchImpl, signal });
  const zhPromise = fetchChineseGloss(clean, { fetchImpl, signal });
  const dictDefPromise = isSingleLookupWord(lower)
    ? fetchEnglishDefs(lower, { fetchImpl, signal })
    : Promise.resolve({ pos: '', lines: [] });

  const [ctx, zh, defs] = await Promise.all([ctxPromise, zhPromise, dictDefPromise]);

  const fallbackEn = defs.lines[0] ? defs.lines[0].replace(/^[a-z]+:\s*/i, '').trim() : '';
  const detailLines = [];
  if (zh) detailLines.push(`Chinese: ${zh}`);
  if (ctx.phonetic) detailLines.push(`Pronunciation: ${ctx.phonetic}`);
  for (const line of defs.lines) detailLines.push(line);
  if (ctx.example) detailLines.push(`Example: ${ctx.example}`);

  return {
    short_meaning: zh || (fallbackEn.length > 60 ? `${fallbackEn.slice(0, 59)}…` : fallbackEn),
    pos: defs.pos || '',
    phonetic: ctx.phonetic || '',
    audioUrl: ctx.audioUrl || '',
    example: ctx.example || '',
    provider: ctx.provider || '',
    translation: detailLines.join('\n'),
    service: ctx.provider ? `Web lookup (${ctx.provider})` : 'Web lookup',
  };
}

async function fetchChineseGloss(word, { fetchImpl, signal }) {
  if (Date.now() < myMemoryCooldownUntil) return '';
  try {
    const url = new URL(TRANSLATION_API_URL);
    url.searchParams.set('q', word);
    url.searchParams.set('langpair', 'en|zh-CN');
    const res = await fetchWithTimeout(fetchImpl, url.toString(), signal, 4500);
    if (res.status === 429) {
      myMemoryCooldownUntil = Date.now() + 60_000;
      return '';
    }
    if (!res.ok) return '';
    const data = await res.json();
    const text = String(data?.responseData?.translatedText || '').trim();
    if (!text || text.toLowerCase() === word.toLowerCase()) return '';
    return text;
  } catch {
    return '';
  }
}

async function fetchEnglishDefs(lowerWord, { fetchImpl, signal }) {
  try {
    const res = await fetchImpl(`${DICTIONARY_API_BASE}${encodeURIComponent(lowerWord)}`, { signal });
    if (!res.ok) return { pos: '', lines: [] };
    const data = await res.json();
    const entries = Array.isArray(data) ? data : [];
    const posSet = [];
    const lines = [];
    for (const entry of entries) {
      for (const m of entry.meanings || []) {
        const shortPos = abbreviatePos(m.partOfSpeech || '');
        if (shortPos && !posSet.includes(shortPos)) posSet.push(shortPos);
        for (const d of m.definitions || []) {
          if (lines.length < 4 && d?.definition) {
            lines.push(`${m.partOfSpeech ? `${m.partOfSpeech}: ` : ''}${d.definition}`);
          }
        }
      }
    }
    return { pos: posSet.slice(0, 3).join(' / '), lines };
  } catch {
    return { pos: '', lines: [] };
  }
}

function abbreviatePos(full) {
  return {
    noun: 'n.',
    verb: 'v.',
    adjective: 'adj.',
    adverb: 'adv.',
    preposition: 'prep.',
    conjunction: 'conj.',
  }[String(full || '').toLowerCase()] || '';
}

/**
 * Splits a pasted paragraph into sentences and returns the sentence containing target span.
 */
export function extractContainingSentence(paragraph, charStart, charEnd) {
  const text = String(paragraph || '').trim();
  if (!text) return '';
  if (charStart === undefined || charStart < 0) return text;

  const boundaryRe = /[.!?。！？]+(?:\s+|$)|\n+/g;
  let segStart = 0;
  let match;
  while ((match = boundaryRe.exec(text)) !== null) {
    const segEnd = match.index + match[0].length;
    if (charStart < segEnd && charEnd <= segEnd + 1) {
      return text.slice(segStart, match.index + match[0].trimEnd().length).trim();
    }
    segStart = segEnd;
  }
  return text.slice(segStart).trim() || text;
}

/**
 * Safely splits a context sentence around the target word/stem for <mark> highlighting.
 */
export function highlightTargetInSentence(sentence, targetWord) {
  const text = String(sentence || '');
  const word = String(targetWord || '').trim();
  if (!text || !word) return [{ text, highlight: false }];

  const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRe = new RegExp(`(\\b${escapedWord}(?:s|es|ed|d|ing|ly)?\\b)`, 'gi');
  const matches = [...text.matchAll(exactRe)];

  if (!matches.length) {
    return [{ text, highlight: false }];
  }

  const segments = [];
  let cursor = 0;
  for (const m of matches) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlight: false });
    }
    segments.push({ text: text.slice(start, end), highlight: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlight: false });
  }
  return segments;
}

/**
 * Splits a sentence into alternating plain-text and interactive word segments so
 * every word inside an example sentence supports long-press/click/hover lookup.
 */
export function tokenizeSentenceForLookup(sentence, targetWord = '') {
  const text = String(sentence || '');
  if (!text) return [];
  const targetClean = String(targetWord || '').trim().toLowerCase();
  const targetEsc = targetClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetRe = targetClean
    ? new RegExp(`^${targetEsc}(?:s|es|ed|d|ing|ly)?$`, 'i')
    : null;
  const wordRe = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
  const segments = [];
  let cursor = 0;
  let match;

  while ((match = wordRe.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), isWord: false, lookupWord: '', isTarget: false });
    }
    const normalized = raw.replace(/’/g, "'").replace(/^['-]+|['-]+$/g, '').toLowerCase();
    const isTarget = Boolean(targetRe && targetRe.test(raw));
    segments.push({
      text: raw,
      isWord: normalized.length >= 2,
      lookupWord: normalized,
      isTarget,
    });
    cursor = start + raw.length;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), isWord: false, lookupWord: '', isTarget: false });
  }
  return segments;
}

function fetchWithTimeoutInit(fetchImpl, url, init = {}, timeoutMs = 15000) {
  if (init.signal || typeof AbortController === 'undefined') {
    return fetchImpl(url, init);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetchImpl(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

/**
 * Calls the GAS backend `ai_example` action (Gemini API key lives solely in GAS Script Properties).
 * Never throws: network/timeout/quota failures return `{ ok: false, retryable, reason, error }`.
 */
export async function fetchAiExample(apiUrl, payload = {}, options = {}) {
  const word = String(payload.word || '').trim();
  if (!apiUrl || !word) {
    return { ok: false, word, skipped: false, retryable: false, status: 0, reason: 'missing_args', error: 'Missing apiUrl or word', record: null, aiQuotaRemaining: null };
  }
  const baseFetch = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 15000;
  const signal = options.signal;
  const wrappedFetch = (url, init) => fetchWithTimeoutInit(
    baseFetch,
    url,
    signal ? { ...init, signal } : init,
    timeoutMs,
  );
  try {
    const res = await postGasAction(
      apiUrl,
      { action: 'ai_example', ...payload, word },
      { fetchImpl: wrappedFetch, token: options.token || '' },
    );
    if (!res || typeof res !== 'object') {
      return { ok: false, word, skipped: false, retryable: true, status: 0, reason: 'invalid_response', error: 'Invalid response from backend', record: null, aiQuotaRemaining: null };
    }
    return {
      ok: Boolean(res.ok),
      word: res.word || word,
      sentence: String(res.sentence || '').trim(),
      context_translation: String(res.context_translation || '').trim(),
      skipped: Boolean(res.skipped),
      duplicate: Boolean(res.duplicate),
      saved: Boolean(res.saved),
      retryable: Boolean(res.retryable),
      status: Number(res.status || 0),
      reason: String(res.reason || ''),
      error: String(res.error || ''),
      record: res.record || null,
      aiQuotaRemaining: res.aiQuotaRemaining !== undefined && res.aiQuotaRemaining !== null ? Number(res.aiQuotaRemaining) : null,
    };
  } catch (err) {
    return {
      ok: false,
      word,
      skipped: false,
      retryable: true,
      status: 0,
      reason: err?.name === 'AbortError' ? 'timeout' : 'network_error',
      error: String(err?.message || err || 'Network error'),
      record: null,
      aiQuotaRemaining: null,
    };
  }
}

/**
 * Calls the GAS backend `ai_example_batch` action (packs 25-50 words per Gemini Helium call,
 * automatically falling back to gemini-3.5-flash-lite on cap/RPM/429/error).
 * Never throws on network/timeout/HTTP failure.
 */
export async function fetchAiExampleBatch(apiUrl, items = [], options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!apiUrl || !list.length) {
    return {
      ok: false,
      status: 0,
      retryable: false,
      reason: 'missing_args',
      error: 'Missing apiUrl or items',
      modelUsed: '',
      modelTier: '',
      fallbackModelUsed: '',
      switchedFromPrimary: false,
      switchedReason: '',
      results: [],
      missing: list,
      matchedCount: 0,
      missingCount: list.length,
      repairedMissingCount: 0,
      primaryQuotaRemaining: null,
      primaryDailyCap: null,
      fallbackQuotaRemaining: null,
      fallbackDailyCap: null,
    };
  }
  const baseFetch = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 45000;
  const signal = options.signal;
  const wrappedFetch = (url, init) => fetchWithTimeoutInit(
    baseFetch,
    url,
    signal ? { ...init, signal } : init,
    timeoutMs,
  );
  try {
    const res = await postGasAction(
      apiUrl,
      {
        action: 'ai_example_batch',
        translateOnly: options.translateOnly === true,
        items: list,
        save: options.save !== false,
        force: Boolean(options.force),
        modelTier: options.modelTier || 'auto',
      },
      { fetchImpl: wrappedFetch, token: options.token || '' },
    );
    if (!res || typeof res !== 'object') {
      return {
        ok: false,
        status: 0,
        retryable: true,
        reason: 'invalid_response',
        error: 'Invalid batch response from backend',
        modelUsed: '',
        modelTier: '',
        fallbackModelUsed: '',
        switchedFromPrimary: false,
        switchedReason: '',
        results: [],
        missing: list,
        matchedCount: 0,
        missingCount: list.length,
        repairedMissingCount: 0,
        primaryQuotaRemaining: null,
        primaryDailyCap: null,
        fallbackQuotaRemaining: null,
        fallbackDailyCap: null,
      };
    }
    return {
      ok: Boolean(res.ok),
      status: Number(res.status || 0),
      retryable: Boolean(res.retryable),
      reason: String(res.reason || ''),
      error: String(res.error || ''),
      modelUsed: String(res.modelUsed || ''),
      modelTier: String(res.modelTier || ''),
      fallbackModelUsed: String(res.fallbackModelUsed || ''),
      switchedFromPrimary: Boolean(res.switchedFromPrimary),
      switchedReason: String(res.switchedReason || ''),
      results: Array.isArray(res.results) ? res.results : [],
      missing: Array.isArray(res.missing) ? res.missing : [],
      matchedCount: Number(res.matchedCount || 0),
      missingCount: Number(res.missingCount || 0),
      repairedMissingCount: Number(res.repairedMissingCount || 0),
      primaryQuotaRemaining: res.primaryQuotaRemaining !== undefined && res.primaryQuotaRemaining !== null ? Number(res.primaryQuotaRemaining) : null,
      primaryDailyCap: res.primaryDailyCap !== undefined && res.primaryDailyCap !== null ? Number(res.primaryDailyCap) : null,
      fallbackQuotaRemaining: res.fallbackQuotaRemaining !== undefined && res.fallbackQuotaRemaining !== null ? Number(res.fallbackQuotaRemaining) : null,
      fallbackDailyCap: res.fallbackDailyCap !== undefined && res.fallbackDailyCap !== null ? Number(res.fallbackDailyCap) : null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      retryable: true,
      reason: err?.name === 'AbortError' ? 'timeout' : 'network_error',
      error: String(err?.message || err || 'Network error'),
      modelUsed: '',
      modelTier: '',
      fallbackModelUsed: '',
      switchedFromPrimary: false,
      switchedReason: '',
      results: [],
      missing: list,
      matchedCount: 0,
      missingCount: list.length,
      repairedMissingCount: 0,
      primaryQuotaRemaining: null,
      primaryDailyCap: null,
      fallbackQuotaRemaining: null,
      fallbackDailyCap: null,
    };
  }
}

/**
 * Resolves the best example sentence for a single word:
 *  1. Existing user original sentence (`context_source === 'user'`) always wins and never calls AI.
 *  2. Backend Gemini `ai_example` (defaults to `fallback` tier = gemini-3.5-flash-lite so Helium
 *     stays reserved for bulk 25-50 word batches) when enabled.
 *  3. 3-source CORS-verified dictionary cascade (`dictionaryapi.dev` → `Wiktionary` → `Tatoeba`).
 */
export async function resolveBestExample(word, options = {}) {
  const clean = String(word || '').trim();
  const existingSentence = String(options.existingSentence || '').trim();
  const existingSource = String(options.existingContextSource || '').trim();

  if (existingSource === 'user' && existingSentence) {
    return {
      example: existingSentence,
      context_source: 'user',
      provider: 'user',
      skipped: true,
      reason: 'user_context_exists',
      phonetic: '',
      audioUrl: '',
      aiAttempted: false,
      aiError: '',
      aiRetryable: false,
      aiReason: 'user_context_exists',
      aiStatus: 0,
      aiQuotaRemaining: null,
      record: null,
    };
  }

  const allowAi = options.allowAi !== false;
  const shouldTryAi = Boolean(allowAi && options.aiEnabled && options.apiUrl && clean);
  let aiFailure = null;

  if (shouldTryAi) {
    const payload = {
      id: options.id || '',
      word: clean,
      meaning: options.meaning || '',
      pos: options.pos || '',
      save: options.save !== false,
      force: Boolean(options.force),
      modelTier: options.modelTier || 'fallback',
    };
    if (options.actionId) payload.action_id = options.actionId;

    const aiRes = await fetchAiExample(options.apiUrl, payload, {
      fetchImpl: options.fetchImpl,
      token: options.token,
      timeoutMs: options.aiTimeoutMs || 15000,
      signal: options.signal,
    });

    if (aiRes.ok && aiRes.sentence) {
      return {
        example: aiRes.sentence,
        context_translation: aiRes.context_translation,
        context_source: aiRes.reason === 'user_context_exists' ? 'user' : 'ai',
        provider: '',
        skipped: aiRes.skipped,
        reason: aiRes.reason || (aiRes.skipped ? 'skipped' : 'ok'),
        phonetic: '',
        audioUrl: '',
        aiAttempted: true,
        aiError: '',
        aiRetryable: false,
        aiReason: '',
        aiStatus: 200,
        aiQuotaRemaining: aiRes.aiQuotaRemaining,
        record: aiRes.record || null,
      };
    }

    aiFailure = {
      aiError: aiRes.error || '',
      aiRetryable: aiRes.retryable,
      aiReason: aiRes.reason || 'ai_failed',
      aiStatus: aiRes.status || 0,
      aiQuotaRemaining: aiRes.aiQuotaRemaining,
    };
  }

  const dictRes = await fetchDictionaryContext(clean, {
    cache: options.cache || null,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });

  return {
    example: dictRes.example || '',
    context_source: dictRes.example ? 'dictionary' : 'placeholder',
    provider: dictRes.provider || '',
    skipped: false,
    reason: dictRes.source || 'miss',
    phonetic: dictRes.phonetic || '',
    audioUrl: dictRes.audioUrl || '',
    aiAttempted: shouldTryAi,
    aiError: aiFailure?.aiError || '',
    aiRetryable: Boolean(aiFailure?.aiRetryable),
    aiReason: aiFailure?.aiReason || '',
    aiStatus: aiFailure?.aiStatus || 0,
    aiQuotaRemaining: aiFailure?.aiQuotaRemaining ?? null,
    record: null,
  };
}

export function formatContextSourceBadge(source) {
  if (source === 'user') return '原句';
  if (source === 'dictionary') return '词典例句';
  return '';
}
