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
    if (hit && (hit.example || hit.v === 3)) {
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

export function formatContextSourceBadge(source) {
  if (source === 'user') return '原句';
  if (source === 'dictionary') return '词典例句';
  return '';
}
