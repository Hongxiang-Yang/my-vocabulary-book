const DICTIONARY_API_BASE = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const CONTEXT_CACHE_KEY = 'hongxiang-vocabulary-context-cache-v2';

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
 * Fetches real English example sentence, phonetic, and audio URL from dictionaryapi.dev.
 * Never fabricates placeholder sentences. Results (including misses) are cached locally.
 */
export async function fetchDictionaryContext(word, options = {}) {
  const clean = String(word || '').trim().toLowerCase();
  if (!isSingleLookupWord(clean)) {
    return { example: '', phonetic: '', audioUrl: '', source: 'none' };
  }

  const cache = options.cache || null;
  if (cache && Object.prototype.hasOwnProperty.call(cache, clean)) {
    return cache[clean];
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  try {
    const res = await fetchImpl(`${DICTIONARY_API_BASE}${encodeURIComponent(clean)}`, {
      signal: options.signal,
    });
    if (!res.ok) {
      const miss = { example: '', phonetic: '', audioUrl: '', source: 'miss', fetchedAt: Date.now() };
      if (cache) cache[clean] = miss;
      return miss;
    }

    const data = await res.json();
    const entries = Array.isArray(data) ? data : [];
    const phonetic = entries
      .flatMap(entry => [entry.phonetic, ...(entry.phonetics || []).map(p => p?.text)])
      .map(v => String(v || '').trim())
      .find(Boolean) || '';
    const audioRaw = entries
      .flatMap(entry => entry.phonetics || [])
      .map(p => String(p?.audio || '').trim())
      .find(Boolean) || '';
    const audioUrl = audioRaw.startsWith('//') ? `https:${audioRaw}` : (/^https?:\/\//i.test(audioRaw) ? audioRaw : '');

    // Prefer an example sentence containing the headword/stem cleanly and of readable length (<= 180 chars)
    const candidates = [];
    for (const entry of entries) {
      for (const meaning of entry.meanings || []) {
        for (const def of meaning.definitions || []) {
          const ex = String(def?.example || '').trim();
          if (ex && ex.length >= 16 && ex.length <= 220) {
            candidates.push(ex);
          }
        }
      }
    }
    const stem = clean.slice(0, Math.max(3, Math.min(clean.length, 4)));
    const preferred = candidates.find(ex => ex.toLowerCase().includes(clean))
      || candidates.find(ex => ex.toLowerCase().includes(stem))
      || candidates[0]
      || '';

    const result = {
      example: preferred,
      phonetic,
      audioUrl,
      source: preferred ? 'dictionary' : 'miss',
      fetchedAt: Date.now(),
    };
    if (cache) cache[clean] = result;
    return result;
  } catch {
    // Transient network/offline failure — do not poison cache
    return { example: '', phonetic: '', audioUrl: '', source: 'error' };
  }
}

/**
 * Safely splits a context sentence around the target word/stem for <mark> highlighting.
 * Returns array of { text, highlight } segments (zero innerHTML injection risk).
 */
export function highlightTargetInSentence(sentence, targetWord) {
  const text = String(sentence || '');
  const word = String(targetWord || '').trim();
  if (!text || !word) return [{ text, highlight: false }];

  const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match exact word or simple inflected suffix (-s/-es/-ed/-ing/-ly/-d)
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
  if (source === 'dictionary') return '词典例句 · 可编辑';
  return '暂无原句 · 可补充';
}
