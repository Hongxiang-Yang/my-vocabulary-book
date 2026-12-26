import { MAX_COLLOCATIONS, MAX_SHORT_MEANING_CHARS } from './schema.js';

const POS_LINE_RE = /^(n|v|vt|vi|adj|adv|prep|conj|pron|num|art|int|aux|pl|abbr|det)\.\s*(.+)$/i;
const PHONETIC_RE = /(?:Pronunciation:\s*)?(\/[^/\n]{1,40}\/|\[[^[\]\n]{1,40}\])/;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while', 'as', 'at', 'by',
  'for', 'from', 'in', 'into', 'of', 'on', 'onto', 'to', 'up', 'with', 'about', 'over', 'after',
  'before', 'under', 'between', 'through', 'during', 'without', 'within', 'is', 'am', 'are',
  'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must', 'this', 'that', 'these',
  'those', 'it', 'its', 'he', 'him', 'his', 'she', 'her', 'we', 'us', 'our', 'they', 'them',
  'their', 'you', 'your', 'i', 'me', 'my', 'not', 'no', 'nor', 'so', 'such', 'than', 'too',
  'very', 'also', 'just', 'only', 'both', 'each', 'more', 'most', 'some', 'any', 'all', 'other',
  'which', 'who', 'whom', 'whose', 'what', 'where', 'why', 'how', 'there', 'here',
]);

const IRREGULAR_LEMMAS = new Map([
  ['analyses', 'analysis'],
  ['hypotheses', 'hypothesis'],
  ['criteria', 'criterion'],
  ['phenomena', 'phenomenon'],
  ['indices', 'index'],
  ['matrices', 'matrix'],
  ['vertices', 'vertex'],
  ['appendices', 'appendix'],
  ['theses', 'thesis'],
  ['bases', 'basis'],
  ['axes', 'axis'],
  ['data', 'datum'],
  ['media', 'medium'],
  ['studied', 'study'],
  ['studies', 'study'],
  ['studying', 'study'],
  ['applied', 'apply'],
  ['applies', 'apply'],
  ['applying', 'apply'],
  ['implied', 'imply'],
  ['implies', 'imply'],
  ['implying', 'imply'],
  ['verified', 'verify'],
  ['verifies', 'verify'],
  ['better', 'good'],
  ['best', 'good'],
  ['worse', 'bad'],
  ['worst', 'bad'],
  ['further', 'far'],
  ['written', 'write'],
  ['wrote', 'write'],
  ['driven', 'drive'],
  ['drove', 'drive'],
  ['shown', 'show'],
  ['showed', 'show'],
  ['found', 'find'],
  ['held', 'hold'],
  ['led', 'lead'],
  ['built', 'build'],
  ['taken', 'take'],
  ['took', 'take'],
  ['given', 'give'],
  ['gave', 'give'],
]);

/**
 * Parses legacy Youdao / Web dictionary / DeepL translation dumps into structured preview fields.
 * Never mutates or discards the original full translation string.
 */
export function parseLegacyTranslation(translation = '', service = '', word = '') {
  const raw = String(translation || '').replace(/\r\n/g, '\n').trim();
  const lines = raw.split('\n').map(line => line.trim()).filter(Boolean);

  if (!lines.length) {
    return { short_meaning: '', pos: '', phonetic: '', collocations: [], embeddedExample: '' };
  }

  let phonetic = '';
  let embeddedExample = '';
  const posList = [];
  const primaryChunks = [];
  const abbrChunks = [];
  const chineseLineChunks = [];
  const webPosChunks = [];
  const collocations = [];
  const lowerWord = String(word || '').trim().toLowerCase();

  for (const line of lines) {
    if (line.startsWith('【名】')) {
      continue;
    }

    if (/^Pronunciation:\s*/i.test(line)) {
      const m = line.match(PHONETIC_RE);
      if (m && !phonetic) phonetic = m[1];
      continue;
    }

    if (/^Chinese:\s*/i.test(line)) {
      const zh = cleanGloss(line.replace(/^Chinese:\s*/i, ''));
      if (zh) chineseLineChunks.push(zh);
      continue;
    }

    if (/^Example:\s*/i.test(line)) {
      embeddedExample = line.replace(/^Example:\s*/i, '').trim();
      continue;
    }

    const posMatch = line.match(POS_LINE_RE);
    if (posMatch) {
      const rawPos = posMatch[1].toLowerCase();
      const pos = `${rawPos}.`;
      if (!posList.includes(pos)) posList.push(pos);
      const cleaned = cleanGloss(posMatch[2]);
      if (cleaned) {
        if (rawPos === 'abbr') {
          abbrChunks.push(cleaned);
        } else if (primaryChunks.length < 2) {
          primaryChunks.push(cleaned);
        }
      }
      continue;
    }

    // Web dictionary plain line format ("noun: Advertisement.")
    const webPosMatch = line.match(/^(noun|verb|adjective|adverb|preposition|conjunction):\s*(.+)$/i);
    if (webPosMatch) {
      const shortPos = abbreviatePos(webPosMatch[1]);
      if (shortPos && !posList.includes(shortPos)) posList.push(shortPos);
      if (webPosChunks.length < 2) {
        webPosChunks.push(cleanGloss(webPosMatch[2].replace(/\.$/, '')));
      }
      continue;
    }

    if (!phonetic) {
      const pm = line.match(PHONETIC_RE);
      if (pm && !/https?:\/\//i.test(line)) {
        phonetic = pm[1];
      }
    }

    // Collect concise collocation lines from Youdao trailing web phrases
    const collocation = extractCollocation(line, lowerWord);
    if (collocation && collocations.length < MAX_COLLOCATIONS) {
      if (!collocations.some(item => item.toLowerCase() === collocation.toLowerCase())) {
        collocations.push(collocation);
      }
    }
  }

  // Priority: Chinese: line (avoids mixing Chinese + English) -> lexical POS -> abbr. -> web POS -> first line
  const meaningChunks = chineseLineChunks.length
    ? chineseLineChunks
    : primaryChunks.length
      ? primaryChunks
      : abbrChunks.length
        ? abbrChunks
        : webPosChunks.length
          ? webPosChunks
          : [cleanGloss(lines[0])];

  // If abbr. was bypassed in favor of a lexical POS, order lexical POS first in label
  const orderedPos = [...posList].sort((a, b) => (a === 'abbr.' ? 1 : 0) - (b === 'abbr.' ? 1 : 0));

  const shortMeaning = buildShortMeaning(meaningChunks);
  return {
    short_meaning: shortMeaning,
    pos: orderedPos.slice(0, 3).join(' / '),
    phonetic,
    collocations,
    embeddedExample,
  };
}

/**
 * Generic data quality detector (no hardcoded private words).
 * Flags entries where a Web dictionary example does not contain the headword/stem,
 * indicating a likely lookup race condition from legacy V1.
 */
export function detectDataFlag(record, parsed = null) {
  const word = String(record?.word || '').trim().toLowerCase();
  const translation = String(record?.translation || '');
  const info = parsed || parseLegacyTranslation(translation, record?.service, word);

  if (!translation.trim()) {
    return 'needs_check';
  }

  if (info.embeddedExample && /^[a-z][a-z'-]*$/.test(word)) {
    const stem = lemmatizeWord(word).slice(0, Math.max(3, Math.min(word.length, 4)));
    const exLower = info.embeddedExample.toLowerCase();
    if (!exLower.includes(word) && !exLower.includes(stem)) {
      return 'needs_check';
    }
  }

  return '';
}

function cleanGloss(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, '') // Strip Youdao tags like <英>, <美>, <旧>
    .replace(/（[^）]{1,45}）/g, '')
    .replace(/\([^)]{1,45}\)/g, '')
    .replace(/\.{3,}|…{2,}/g, '…') // Collapse Youdao repeated dot noise (".......")
    .replace(/\s*…\s*/g, '…')
    .replace(/[，,]{2,}/g, '，')
    .replace(/[；;]{2,}/g, '；')
    .replace(/\s+/g, ' ')
    .replace(/^[，；、\s]+|[，；、\s]+$/g, '')
    .trim();
}

function buildShortMeaning(chunks) {
  const pieces = [];
  for (const chunk of chunks) {
    const split = String(chunk || '').split(/[；;]/).map(s => s.trim()).filter(Boolean);
    for (const part of split) {
      if (pieces.length >= 2) break;
      if (!pieces.includes(part)) pieces.push(part);
    }
    if (pieces.length >= 2) break;
  }

  const joined = pieces.join('；');
  if (joined.length <= MAX_SHORT_MEANING_CHARS) {
    return joined;
  }
  const firstOnly = pieces[0] || joined;
  if (firstOnly.length <= MAX_SHORT_MEANING_CHARS) {
    return firstOnly;
  }
  return `${firstOnly.slice(0, MAX_SHORT_MEANING_CHARS - 1).trim()}…`;
}

function extractCollocation(line, lowerWord) {
  const match = line.match(/^([A-Za-z][A-Za-z0-9\s'-]{2,42})\s+([\u4e00-\u9fff].{1,42})$/);
  if (!match) return '';

  const phrase = match[1].trim().replace(/\s+/g, ' ');
  const gloss = match[2].split(/[;；]/)[0].trim();
  if (!phrase || !gloss) return '';

  // Skip exact headword repeat line
  if (phrase.toLowerCase() === lowerWord) return '';
  // Skip obvious title-cased brand/movie/game entries (2+ capitalized words and not starting with lowercase)
  const words = phrase.split(' ');
  const capCount = words.filter(w => /^[A-Z][a-z]+$/.test(w)).length;
  if (words.length >= 2 && capCount === words.length) return '';
  if (/^[A-Z0-9\s]{4,}$/.test(phrase)) return ''; // ALL-CAPS brand noise
  if (words.length > 4) return '';

  return `${phrase} · ${gloss}`;
}

function abbreviatePos(full) {
  return {
    noun: 'n.',
    verb: 'v.',
    adjective: 'adj.',
    adverb: 'adv.',
    preposition: 'prep.',
    conjunction: 'conj.',
  }[full.toLowerCase()] || '';
}

/**
 * Lightweight English lemmatizer for Stage 4 capture deduplication.
 * Preserves hyphenated compounds as-is.
 */
export function lemmatizeWord(rawWord) {
  const word = String(rawWord || '').toLowerCase().trim().replace(/^['-]+|['-]+$/g, '');
  if (!word) return '';
  if (word.includes('-')) return word;
  if (IRREGULAR_LEMMAS.has(word)) return IRREGULAR_LEMMAS.get(word);

  if (word.length > 5 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 5 && word.endsWith('ing')) {
    const base = word.slice(0, -3);
    if (/(.)\1$/.test(base) && base.length > 3) return base.slice(0, -1);
    return base;
  }
  if (word.length > 4 && word.endsWith('ied')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 4 && word.endsWith('ed')) {
    const base = word.slice(0, -2);
    if (/(.)\1$/.test(base) && base.length > 3) return base.slice(0, -1);
    return base;
  }
  if (word.length > 4 && /(ches|shes|xes|zes|ses)$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('is') && !word.endsWith('us')) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Extracts candidate vocabulary tokens from a pasted reading sentence.
 * Handles:
 *  - multi-word academic terms (matched first from knownPhrases)
 *  - hyphenated compounds (e.g. "cutting-edge", "self-supervised")
 *  - lightweight lemmatization to deduplicate inflected forms against existingWords
 */
export function tokenizeContextSentence(sentence, existingWords = [], knownPhrases = []) {
  const text = String(sentence || '');
  const existingLemmas = new Set(existingWords.map(w => lemmatizeWord(w)));
  const occupied = [];
  const tokens = [];

  const isOverlapping = (start, end) => occupied.some(([s, e]) => start < e && end > s);

  // 1. Multi-word terms first (longest first)
  const phrases = [...new Set(knownPhrases.map(p => String(p || '').trim()).filter(p => /\s/.test(p)))]
    .sort((a, b) => b.length - a.length);

  for (const phrase of phrases) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const regex = new RegExp(`\\b${escaped}\\b`, 'gi');
    let match;
    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (isOverlapping(start, end)) continue;
      occupied.push([start, end]);
      const normalized = match[0].toLowerCase().replace(/\s+/g, ' ');
      tokens.push({
        text: match[0],
        lemma: normalized,
        start,
        end,
        isPhrase: true,
        isHyphenated: normalized.includes('-'),
        alreadySaved: existingLemmas.has(normalized),
      });
    }
  }

  // 2. Single words and hyphenated compounds
  const wordRegex = /[A-Za-z][A-Za-z'-]*[A-Za-z]|[A-Za-z]/g;
  let match;
  while ((match = wordRegex.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isOverlapping(start, end)) continue;

    const surface = match[0].replace(/^'+|'+$/g, '');
    const lower = surface.toLowerCase();
    if (surface.length < 3 || STOP_WORDS.has(lower)) continue;

    const lemma = lemmatizeWord(surface);
    if (STOP_WORDS.has(lemma)) continue;

    tokens.push({
      text: surface,
      lemma,
      start,
      end,
      isPhrase: false,
      isHyphenated: surface.includes('-'),
      alreadySaved: existingLemmas.has(lemma) || existingLemmas.has(lower),
    });
  }

  return tokens.sort((a, b) => a.start - b.start);
}
