import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { migrateRecords } from '../src/migrate.js';

const args = parseArgs(process.argv.slice(2));
const inputPath = resolve(args.input || 'tests/fixtures/words-legacy-sanitized.json');
const nowIso = args.now || '2026-12-25T20:00:00.000Z';
const dailyLimit = Number(args.limit || 10);

const rawJson = JSON.parse(readFileSync(inputPath, 'utf8'));
const inputRecords = Array.isArray(rawJson) ? rawJson : (rawJson.records || []);

const pass1 = migrateRecords(inputRecords, { now: nowIso, dailyLimit });
const pass1Serialized = JSON.stringify({ records: pass1.records, todaySnapshot: pass1.todaySnapshot }, null, 2);
const pass1Hash = sha256(pass1Serialized);

if (args['verify-idempotent']) {
  const pass2 = migrateRecords(pass1.records, { now: nowIso, dailyLimit });
  const pass2Serialized = JSON.stringify({ records: pass2.records, todaySnapshot: pass2.todaySnapshot }, null, 2);
  const pass2Hash = sha256(pass2Serialized);
  if (pass1Hash !== pass2Hash) {
    console.error('IDEMPOTENCY CHECK FAILED:', pass1Hash, '!==', pass2Hash);
    process.exit(1);
  }
  console.log(JSON.stringify({
    idempotent: true,
    pass1Hash,
    pass2Hash,
    report: pass1.report,
  }, null, 2));
} else {
  console.log(JSON.stringify(pass1.report, null, 2));
}

if (args.output) {
  writeFileSync(resolve(args.output), pass1Serialized, 'utf8');
}
if (args.report) {
  writeFileSync(resolve(args.report), JSON.stringify({ pass1Hash, report: pass1.report }, null, 2), 'utf8');
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}
