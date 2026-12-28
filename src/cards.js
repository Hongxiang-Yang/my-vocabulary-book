import { MAX_SHORT_MEANING_CHARS, parseMetaJson } from './schema.js';
import { parseLegacyTranslation } from './parser.js';

function brief(value) {
  const line = String(value || '').trim().split(/\r?\n/)[0]
    .replace(/^(?:Chinese|中文释义|中文|释义|翻译)\s*[:：]\s*/i, '').trim();
  if (/^(?:待补释义|暂无释义|暂无中文释义|展开下方查看详细释义|查词中…)$/.test(line)) return '';
  if (line.length <= MAX_SHORT_MEANING_CHARS) return line;
  return line.slice(0, MAX_SHORT_MEANING_CHARS - 1).trimEnd() + '…';
}

// Resolve on display so previously synced records also benefit without a rewrite.
export function cardMeaning(record) {
  const chinese = /\p{Script=Han}/u;
  const saved = brief(record.short_meaning);
  if (chinese.test(saved)) return saved;
  const meta = brief(parseMetaJson(record.meta_json).short_meaning);
  if (chinese.test(meta)) return meta;

  const lines = String(record.translation || '').replace(/<br\s*\/?>/gi, '\n')
    .split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !/^(?:Example|Pronunciation|例句|音标)\s*[:：]/i.test(line));
  const translated = lines.filter(line => chinese.test(line));
  const parsed = parseLegacyTranslation((translated.length ? translated : lines).join('\n'), record.service, record.word);
  const gloss = brief(parsed.short_meaning);
  if (chinese.test(gloss)) return gloss;
  // A dictionary may put the only Chinese gloss inside parentheses.
  const parenthetical = translated[0]?.match(/[（(]([^()（）]*\p{Script=Han}[^()（）]*)[)）]/u);
  return brief(parenthetical?.[1]) || saved || meta || gloss || '暂无中文释义';
}

const alphabet = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

export function sortLibrary(records, order = 'alphabet') {
  const byName = (a, b) => alphabet.compare(a.word, b.word);
  if (order !== 'recent' && order !== 'due') return [...records].sort(byName);
  const recent = order === 'recent';
  // Sort only the displayed list. Missing or invalid dates always go last.
  return records.map(record => {
    const time = Date.parse(recent ? record.createdAt : record.due_at);
    const key = Number.isFinite(time) ? (recent ? -time : time) : Infinity;
    return { record, key };
  }).sort((a, b) => a.key - b.key || byName(a.record, b.record))
    .map(item => item.record);
}

export function todayRecap(snapshot, records) {
  const completed = new Set(snapshot?.completedIds);
  const byId = new Map(records.map(record => [record.id, record]));
  return (snapshot?.wordIds || []).filter(id => completed.has(id) && byId.has(id))
    .map(id => byId.get(id));
}
