/**
 * Hongxiang Vocabulary V2 — Backward-compatible Google Apps Script backend patch.
 *
 * Deployment instructions (manual, do NOT commit real secrets):
 * 1. Back up your Google Sheet (File -> Make a copy) before pasting.
 * 2. Paste this file into your Apps Script project and save.
 * 3. Deploy -> Manage deployments -> Edit -> New version -> Deploy (keep Web App access as before).
 * 4. Optional token auth (pending Decision 4 confirmation for Easydict):
 *    Project Settings -> Script Properties -> Add `SYNC_TOKEN`.
 *    When `SYNC_TOKEN` is unset/empty, auth check is disabled so existing Easydict keeps working.
 *    Note: GAS Web Apps cannot read custom HTTP headers in doGet/doPost; tokens must be passed
 *    via `?token=...` query param or JSON POST body `{ token: "..." }`.
 * 5. Optional Gemini AI example generation (Item ⑤ — never commit real API keys):
 *    Project Settings -> Script Properties:
 *    - Add `GEMINI_API_KEY` (required to enable `ai_example` / `ai_example_batch`).
 *    - Optional `GEMINI_MODEL` (defaults to `gemini-3.5-flash-lite`).
 *    - Optional `GEMINI_DAILY_CAP` (defaults to `150` successful generations per UTC day).
 *    When `GEMINI_API_KEY` is unset/empty, `ping` returns `aiEnabled: false` and frontend
 *    falls back cleanly to the 3-source dictionary cascade.
 */

var LEGACY_HEADERS = [
  'id',
  'word',
  'translation',
  'service',
  'source',
  'fromLanguage',
  'toLanguage',
  'createdAt',
  'lastReviewedAt',
  'reviewCount',
  'status',
];
var META_HEADER = 'meta_json';
var ALL_HEADERS = LEGACY_HEADERS.concat([META_HEADER]);
var SCHEMA_VERSION = 2;
var META_SOFT_LIMIT_CHARS = 12000;
var META_HARD_LIMIT_CHARS = 45000; // Google Sheets cell hard limit is 50,000 chars
var MAX_REVIEW_LOG_ITEMS = 30;
var MAX_LAST_ACTION_IDS = 20;
var GLOBAL_ACTION_CACHE_TTL_SEC = 60 * 60 * 6; // 6 hours
var DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
var DEFAULT_GEMINI_DAILY_CAP = 150;
var MAX_AI_BATCH_ITEMS = 5;
var AI_BATCH_TIME_BUDGET_MS = 22000; // Leave headroom under GAS Web App execution limits

function doGet(e) {
  var params = (e && e.parameter) || {};
  var callback = params.callback || '';
  try {
    if (params.action && params.action !== 'list') {
      if (isProtectedWrite_(params)) {
        assertAuthorized_(params.token || '');
      }
      var result = dispatchAction_(params);
      return buildOutput_(result, callback);
    }
    var records = readAllRecords_();
    return buildOutput_({ ok: true, records: records }, callback);
  } catch (err) {
    return buildOutput_({ ok: false, error: String(err && err.message ? err.message : err) }, callback);
  }
}

/**
 * Supports CORS-simple POST requests (`Content-Type: text/plain;charset=utf-8`)
 * to avoid preflight OPTIONS failures on Google Apps Script Web Apps.
 */
function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid JSON payload');
    }
    var queryToken = (e && e.parameter && e.parameter.token) || '';
    if (isProtectedWrite_(payload)) {
      assertAuthorized_(payload.token || queryToken);
    }
    var result = dispatchAction_(payload);
    return buildOutput_(result, '');
  } catch (err) {
    return buildOutput_({ ok: false, error: String(err && err.message ? err.message : err) }, '');
  }
}

/**
 * Decision 4 scope: when SYNC_TOKEN is eventually enabled, protect only V2 meta/delete
 * writes. Legacy field-only Easydict upserts (no meta_json/meta) remain compatible until
 * Easydict token passing (`?token=...`) is confirmed.
 */
function isProtectedWrite_(payload) {
  var action = String((payload && payload.action) || '');
  if (action === 'ping' || action === 'list' || action === 'lookup' || !action) {
    return false;
  }
  if (
    action === 'delete'
    || action === 'patch_meta'
    || action === 'batch'
    || action === 'ai_example'
    || action === 'ai_example_batch'
  ) {
    return true;
  }
  if (payload && (payload.meta_json || payload.meta)) {
    return true;
  }
  return false;
}

function dispatchAction_(payload) {
  var action = String(payload.action || 'list');

  if (action === 'ping') {
    return {
      ok: true,
      pong: true,
      schemaVersion: SCHEMA_VERSION,
      authEnabled: Boolean(getSyncToken_()),
      aiEnabled: Boolean(getGeminiApiKey_()),
      geminiModel: getGeminiModel_(),
      aiQuotaRemaining: getAiQuotaRemaining_(),
      serverTime: new Date().toISOString(),
    };
  }

  if (action === 'lookup') {
    // Delegate to existing project lookup helper if present.
    if (typeof lookupYoudao_ === 'function') {
      return { ok: true, result: lookupYoudao_(payload.lookupWord || payload.word || '') };
    }
    return { ok: false, error: 'lookupYoudao_ not defined in this GAS project' };
  }

  // Handle Gemini calls outside the global lock so UrlFetch latency does not block Sheet writes.
  if (action === 'ai_example') {
    return handleAiExample_(payload);
  }
  if (action === 'ai_example_batch') {
    return handleAiExampleBatch_(payload);
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (action === 'batch') {
      var items = typeof payload.items === 'string' ? JSON.parse(payload.items) : (payload.items || []);
      if (!Array.isArray(items)) {
        throw new Error('batch items must be an array');
      }
      var results = [];
      for (var i = 0; i < items.length; i++) {
        results.push(applySingleActionLocked_(items[i] || {}));
      }
      return { ok: true, results: results };
    }
    return applySingleActionLocked_(payload);
  } finally {
    lock.releaseLock();
  }
}

function applySingleActionLocked_(payload) {
  var actionId = String(payload.action_id || '').trim();
  if (actionId && hasGlobalActionId_(actionId)) {
    return { ok: true, duplicate: true, action_id: actionId };
  }

  var sheet = ensureSheetAndHeaders_();
  var headers = readHeaders_(sheet);
  var rows = readDataRows_(sheet, headers.length);
  var action = String(payload.action || '');
  var matchIndex = findRowIndex_(rows, headers, payload.id, payload.word);

  if (action === 'delete') {
    if (matchIndex >= 0) {
      sheet.deleteRow(matchIndex + 2);
    }
    recordGlobalActionId_(actionId);
    return { ok: true, deleted: matchIndex >= 0, action_id: actionId };
  }

  if (action === 'review' || action === 'status' || action === 'patch_meta') {
    if (matchIndex < 0) {
      return { ok: false, error: 'Word not found', action_id: actionId };
    }
    var existingRecord = rowToRecord_(rows[matchIndex], headers);
    var existingMeta = parseMetaSafe_(existingRecord.meta_json);
    if (actionId && existingMeta.lastActionIds && existingMeta.lastActionIds.indexOf(actionId) >= 0) {
      return { ok: true, duplicate: true, action_id: actionId, record: existingRecord };
    }

    var incomingMeta = parseMetaSafe_(payload.meta_json || payload.meta);
    var conflictResult = checkMetaConflict_(existingMeta, incomingMeta);
    if (conflictResult.conflict) {
      return { ok: false, conflict: true, action_id: actionId, record: existingRecord };
    }

    var nowIso = new Date().toISOString();
    var updated = cloneObj_(existingRecord);

    if (action === 'review') {
      updated.reviewCount = Number(existingRecord.reviewCount || 0) + 1;
      updated.lastReviewedAt = payload.lastReviewedAt || nowIso;
      if (payload.status) updated.status = payload.status === 'mastered' ? 'mastered' : 'learning';
    } else if (action === 'status') {
      updated.status = payload.status === 'mastered' ? 'mastered' : 'learning';
    }

    if (payload.translation !== undefined && payload.translation !== null && String(payload.translation) !== '') {
      updated.translation = String(payload.translation);
    }

    var mergedMeta = mergeMeta_(existingMeta, incomingMeta, actionId, nowIso);
    if (mergedMeta.srsState === 'mastered_check') {
      updated.status = 'mastered';
    } else if (mergedMeta.srsState) {
      updated.status = payload.status === 'mastered' ? 'mastered' : 'learning';
    }

    updated.meta_json = serializeMetaWithCap_(mergedMeta);
    writeRow_(sheet, matchIndex + 2, headers, updated);
    recordGlobalActionId_(actionId);
    return { ok: true, action_id: actionId, record: updated };
  }

  if (action === 'upsert') {
    var now = new Date().toISOString();
    var prev = matchIndex >= 0 ? rowToRecord_(rows[matchIndex], headers) : {};
    var prevMeta = parseMetaSafe_(prev.meta_json);
    if (actionId && prevMeta.lastActionIds && prevMeta.lastActionIds.indexOf(actionId) >= 0) {
      return { ok: true, duplicate: true, action_id: actionId, record: prev };
    }
    var incMeta = parseMetaSafe_(payload.meta_json || payload.meta);
    if (matchIndex >= 0 && checkMetaConflict_(prevMeta, incMeta).conflict) {
      return { ok: false, conflict: true, action_id: actionId, record: prev };
    }

    var next = {
      id: payload.id || prev.id || ('w-' + Date.now()),
      word: String(payload.word || prev.word || '').trim(),
      translation: payload.translation !== undefined ? String(payload.translation) : String(prev.translation || ''),
      service: payload.service || prev.service || 'Manual entry',
      source: payload.source || prev.source || 'Vocabulary web',
      fromLanguage: payload.fromLanguage || prev.fromLanguage || 'auto',
      toLanguage: payload.toLanguage || prev.toLanguage || 'zh-CN',
      createdAt: payload.createdAt || prev.createdAt || now,
      lastReviewedAt: payload.lastReviewedAt !== undefined ? String(payload.lastReviewedAt) : String(prev.lastReviewedAt || ''),
      reviewCount: payload.reviewCount !== undefined ? Number(payload.reviewCount || 0) : Number(prev.reviewCount || 0),
      status: payload.status === 'mastered' ? 'mastered' : (prev.status === 'mastered' && !payload.status ? 'mastered' : 'learning'),
    };
    if (!next.word) {
      throw new Error('word is required');
    }

    var hasIncomingMeta = Object.keys(incMeta).length > 0;
    if (hasIncomingMeta || Object.keys(prevMeta).length > 0) {
      next.meta_json = serializeMetaWithCap_(mergeMeta_(prevMeta, incMeta, actionId, now));
    } else {
      next.meta_json = '';
    }

    if (matchIndex >= 0) {
      writeRow_(sheet, matchIndex + 2, headers, next);
    } else {
      appendRow_(sheet, headers, next);
    }
    recordGlobalActionId_(actionId);
    return { ok: true, action_id: actionId, record: next };
  }

  throw new Error('Unsupported action: ' + action);
}

function checkMetaConflict_(existingMeta, incomingMeta) {
  var existRev = Number(existingMeta.metaRev || 0);
  var incRev = Number(incomingMeta.metaRev || 0);
  if (!existRev || !incRev) {
    return { conflict: false };
  }
  if (incRev < existRev) {
    return { conflict: true };
  }
  if (incRev === existRev) {
    var existTime = Date.parse(existingMeta.updated_at || '') || 0;
    var incTime = Date.parse(incomingMeta.updated_at || '') || 0;
    if (incTime && existTime && incTime < existTime) {
      return { conflict: true };
    }
  }
  return { conflict: false };
}

function mergeMeta_(existingMeta, incomingMeta, actionId, nowIso) {
  var merged = cloneObj_(existingMeta);
  var existingHasUserCtx = existingMeta.context_source === 'user' && Boolean(String(existingMeta.context_sentence || '').trim());
  var incomingCtxSource = String(incomingMeta.context_source || '');
  var blockLowerPriorityCtx = existingHasUserCtx && (incomingCtxSource === 'ai' || incomingCtxSource === 'dictionary');

  Object.keys(incomingMeta).forEach(function (key) {
    if (key === 'review_log' || key === 'lastActionIds') return;
    if (blockLowerPriorityCtx && (key === 'context_sentence' || key === 'context_source')) return;
    if (incomingMeta[key] !== undefined) {
      merged[key] = incomingMeta[key];
    }
  });
  if (existingMeta.source_ref && !merged.source_ref) {
    merged.source_ref = existingMeta.source_ref;
  }

  merged.schemaVersion = SCHEMA_VERSION;
  merged.metaRev = Math.max(Number(existingMeta.metaRev || 0), Number(incomingMeta.metaRev || 0)) + 1;
  merged.updated_at = nowIso;
  merged.review_log = mergeReviewLog_(existingMeta.review_log || [], incomingMeta.review_log || []);

  var actionIds = (existingMeta.lastActionIds || []).concat(incomingMeta.lastActionIds || []);
  if (actionId) actionIds.push(actionId);
  merged.lastActionIds = dedupeStrings_(actionIds).slice(-MAX_LAST_ACTION_IDS);

  return merged;
}

function mergeReviewLog_(a, b) {
  var seen = {};
  var out = [];
  var combined = (Array.isArray(a) ? a : []).concat(Array.isArray(b) ? b : []);
  for (var i = 0; i < combined.length; i++) {
    var entry = combined[i];
    if (!entry || !entry.at) continue;
    var key = entry.at + '|' + entry.rating;
    if (!seen[key]) {
      seen[key] = true;
      out.push(entry);
    }
  }
  out.sort(function (x, y) {
    return (Date.parse(x.at) || 0) - (Date.parse(y.at) || 0);
  });
  return out.slice(-MAX_REVIEW_LOG_ITEMS);
}

function serializeMetaWithCap_(meta) {
  var copy = cloneObj_(meta);
  var json = JSON.stringify(copy);
  if (json.length <= META_SOFT_LIMIT_CHARS) {
    return json;
  }
  // Progressively trim oldest review_log entries first.
  var logs = Array.isArray(copy.review_log) ? copy.review_log.slice() : [];
  while (json.length > META_SOFT_LIMIT_CHARS && logs.length > 0) {
    logs.shift();
    copy.review_log = logs;
    json = JSON.stringify(copy);
  }
  if (json.length > META_HARD_LIMIT_CHARS) {
    throw new Error('meta_json exceeds safe Sheets cell limit (' + json.length + ' chars)');
  }
  return json;
}

function ensureSheetAndHeaders_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheets()[0];
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getLastRow() >= 1 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String) : [];

  if (!headers.length || !headers[0]) {
    sheet.getRange(1, 1, 1, ALL_HEADERS.length).setValues([ALL_HEADERS]);
    return sheet;
  }

  if (headers.indexOf(META_HEADER) < 0) {
    sheet.getRange(1, headers.length + 1).setValue(META_HEADER);
  }
  return sheet;
}

function readHeaders_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), ALL_HEADERS.length);
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h || '').trim();
  }).filter(function (h, idx, arr) {
    return h !== '' || idx < LEGACY_HEADERS.length;
  });
}

function readAllRecords_() {
  var sheet = ensureSheetAndHeaders_();
  var headers = readHeaders_(sheet);
  var rows = readDataRows_(sheet, headers.length);
  return rows
    .map(function (row) { return rowToRecord_(row, headers); })
    .filter(function (record) { return Boolean(record.word); });
}

function readDataRows_(sheet, width) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, width).getValues();
}

function rowToRecord_(row, headers) {
  var obj = {};
  for (var i = 0; i < headers.length; i++) {
    var key = headers[i];
    if (!key) continue;
    var val = row[i];
    obj[key] = val instanceof Date ? val.toISOString() : (val === undefined || val === null ? '' : val);
  }
  return obj;
}

function recordToRow_(record, headers) {
  return headers.map(function (key) {
    return record[key] !== undefined && record[key] !== null ? record[key] : '';
  });
}

function writeRow_(sheet, rowNumber, headers, record) {
  sheet.getRange(rowNumber, 1, 1, headers.length).setValues([recordToRow_(record, headers)]);
}

function appendRow_(sheet, headers, record) {
  sheet.appendRow(recordToRow_(record, headers));
}

function findRowIndex_(rows, headers, id, word) {
  var idCol = headers.indexOf('id');
  var wordCol = headers.indexOf('word');
  var normWord = String(word || '').trim().toLowerCase();
  for (var i = 0; i < rows.length; i++) {
    if (id && idCol >= 0 && String(rows[i][idCol] || '') === String(id)) {
      return i;
    }
    if (normWord && wordCol >= 0 && String(rows[i][wordCol] || '').trim().toLowerCase() === normWord) {
      return i;
    }
  }
  return -1;
}

function parseMetaSafe_(value) {
  if (!value) return {};
  if (typeof value === 'object') return cloneObj_(value);
  try {
    var parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

function hasGlobalActionId_(actionId) {
  if (!actionId) return false;
  return Boolean(CacheService.getScriptCache().get('act:' + actionId));
}

function recordGlobalActionId_(actionId) {
  if (!actionId) return;
  CacheService.getScriptCache().put('act:' + actionId, '1', GLOBAL_ACTION_CACHE_TTL_SEC);
}

function handleAiExampleBatch_(payload) {
  var items = typeof payload.items === 'string' ? JSON.parse(payload.items) : (payload.items || []);
  if (!Array.isArray(items)) {
    return { ok: false, error: 'items must be an array' };
  }
  var limit = Math.min(items.length, MAX_AI_BATCH_ITEMS);
  var results = [];
  var stoppedReason = '';
  var startMs = Date.now();

  for (var i = 0; i < limit; i++) {
    if (i > 0 && (Date.now() - startMs) >= AI_BATCH_TIME_BUDGET_MS) {
      stoppedReason = 'time_budget';
      break;
    }
    var res = handleAiExample_(items[i] || {});
    results.push(res);
    if (!res.ok && (res.status === 429 || res.reason === 'quota_exceeded' || res.reason === 'missing_api_key')) {
      stoppedReason = res.reason || 'rate_limited';
      break;
    }
    if (i < limit - 1) {
      Utilities.sleep(250);
    }
  }
  return {
    ok: true,
    results: results,
    processed: results.length,
    stoppedReason: stoppedReason,
    aiQuotaRemaining: getAiQuotaRemaining_(),
  };
}

function handleAiExample_(payload) {
  var actionId = String(payload.action_id || '').trim();
  var word = String(payload.word || '').trim();
  var meaning = String(payload.meaning || payload.short_meaning || '').trim();
  var pos = String(payload.pos || '').trim();
  var shouldSave = payload.save !== false;
  var force = Boolean(payload.force);
  var hasTargetRow = Boolean(payload.id || word);

  if (!word) {
    return { ok: false, error: 'word is required', action_id: actionId };
  }

  var apiKey = getGeminiApiKey_();
  if (!apiKey) {
    return { ok: false, reason: 'missing_api_key', retryable: false, error: 'GEMINI_API_KEY not configured in Script Properties', action_id: actionId };
  }

  if (actionId && hasGlobalActionId_(actionId)) {
    return { ok: true, duplicate: true, action_id: actionId, word: word };
  }

  // Never overwrite a user's original reading sentence (user context always wins).
  if (shouldSave && hasTargetRow) {
    var preCheck = findRecordReadOnly_(payload.id, word);
    if (preCheck) {
      var preMeta = parseMetaSafe_(preCheck.meta_json);
      if (preMeta.context_source === 'user' && preMeta.context_sentence) {
        return {
          ok: true,
          skipped: true,
          reason: 'user_context_exists',
          word: word,
          sentence: preMeta.context_sentence,
          record: preCheck,
          action_id: actionId,
        };
      }
      if (!force && preMeta.context_source === 'ai' && preMeta.context_sentence) {
        return {
          ok: true,
          skipped: true,
          reason: 'context_exists',
          word: word,
          sentence: preMeta.context_sentence,
          record: preCheck,
          action_id: actionId,
          aiQuotaRemaining: getAiQuotaRemaining_(),
        };
      }
      if (!meaning && preMeta.short_meaning) meaning = String(preMeta.short_meaning);
      if (!pos && preMeta.pos) pos = String(preMeta.pos);
    }
  }

  if (getAiQuotaRemaining_() <= 0) {
    return { ok: false, reason: 'quota_exceeded', retryable: false, status: 429, error: 'Daily Gemini quota cap reached', action_id: actionId };
  }

  var gen = callGeminiForExample_(apiKey, word, meaning, pos);
  if (!gen.ok) {
    return {
      ok: false,
      word: word,
      status: gen.status || 0,
      retryable: Boolean(gen.retryable),
      reason: gen.reason || 'gemini_error',
      error: gen.error || 'Gemini generation failed',
      action_id: actionId,
    };
  }

  incrementAiUsage_();

  if (!shouldSave) {
    return {
      ok: true,
      saved: false,
      word: word,
      sentence: gen.sentence,
      action_id: actionId,
      aiQuotaRemaining: getAiQuotaRemaining_(),
    };
  }

  // Acquire script lock only for the brief Sheet write-back.
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = ensureSheetAndHeaders_();
    var headers = readHeaders_(sheet);
    var rows = readDataRows_(sheet, headers.length);
    var matchIndex = findRowIndex_(rows, headers, payload.id, word);
    if (matchIndex < 0) {
      return {
        ok: true,
        saved: false,
        word: word,
        sentence: gen.sentence,
        action_id: actionId,
        aiQuotaRemaining: getAiQuotaRemaining_(),
      };
    }

    var existingRecord = rowToRecord_(rows[matchIndex], headers);
    var existingMeta = parseMetaSafe_(existingRecord.meta_json);
    // Double-check under lock in case user saved an original sentence concurrently.
    if (existingMeta.context_source === 'user' && existingMeta.context_sentence) {
      return {
        ok: true,
        skipped: true,
        reason: 'user_context_exists',
        word: word,
        sentence: existingMeta.context_sentence,
        record: existingRecord,
        action_id: actionId,
      };
    }

    var nowIso = new Date().toISOString();
    var mergedMeta = cloneObj_(existingMeta);
    mergedMeta.schemaVersion = SCHEMA_VERSION;
    mergedMeta.metaRev = Number(existingMeta.metaRev || 0) + 1;
    mergedMeta.updated_at = nowIso;
    mergedMeta.context_sentence = gen.sentence;
    mergedMeta.context_source = 'ai';

    var actionIds = (existingMeta.lastActionIds || []).slice();
    if (actionId) actionIds.push(actionId);
    mergedMeta.lastActionIds = dedupeStrings_(actionIds).slice(-MAX_LAST_ACTION_IDS);

    existingRecord.meta_json = serializeMetaWithCap_(mergedMeta);
    writeRow_(sheet, matchIndex + 2, headers, existingRecord);
    recordGlobalActionId_(actionId);

    return {
      ok: true,
      saved: true,
      word: word,
      sentence: gen.sentence,
      record: existingRecord,
      action_id: actionId,
      aiQuotaRemaining: getAiQuotaRemaining_(),
    };
  } finally {
    lock.releaseLock();
  }
}

function callGeminiForExample_(apiKey, word, meaning, pos) {
  var model = getGeminiModel_();
  var endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';

  var promptLines = [
    'You are writing ONE natural English example sentence for a personal vocabulary notebook.',
    'Reader profile: a PhD researcher at the University of Glasgow working on social VR, avatar identity, human-computer interaction, and academic reading/writing.',
    'Goal: craft a vivid, idiomatic, memorable sentence (12-26 words) that fits either academic writing/social VR research OR everyday doctoral life in Glasgow/UK.',
    'Target word/phrase: "' + word + '"',
  ];
  if (pos) promptLines.push('Part of speech: ' + pos);
  if (meaning) promptLines.push('Intended meaning (Chinese gloss): ' + meaning);
  promptLines.push('Rules:');
  promptLines.push('- Must use the exact target word (or a natural inflection) accurately with the intended meaning.');
  promptLines.push('- Sound natural and specific, never generic filler or textbook clichés.');
  promptLines.push('- Return JSON only: {"sentence": "..."} with no extra commentary or markdown.');

  var body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: promptLines.join('\n') }],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          sentence: { type: 'STRING' },
        },
        required: ['sentence'],
      },
      maxOutputTokens: 256,
    },
  };

  var response;
  try {
    response = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-goog-api-key': apiKey,
      },
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
    });
  } catch (err) {
    var msg = String(err && err.message ? err.message : err);
    var isQuota = /too many times|quota|limit/i.test(msg);
    return {
      ok: false,
      status: isQuota ? 429 : 0,
      retryable: !isQuota,
      reason: isQuota ? 'quota_exceeded' : 'fetch_error',
      error: isQuota ? 'GAS UrlFetch quota exceeded' : ('UrlFetch failed: ' + msg),
    };
  }

  var code = response.getResponseCode();
  var rawText = response.getContentText() || '';
  if (code === 429) {
    return { ok: false, status: 429, retryable: true, reason: 'rate_limited', error: 'Gemini HTTP 429 rate limit' };
  }
  if (code >= 500) {
    return { ok: false, status: code, retryable: true, reason: 'upstream_error', error: 'Gemini HTTP ' + code };
  }
  if (code < 200 || code >= 300) {
    return { ok: false, status: code, retryable: false, reason: 'bad_request', error: 'Gemini HTTP ' + code };
  }

  var parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, status: code, retryable: true, reason: 'parse_error', error: 'Invalid Gemini response JSON' };
  }

  var textPart = (
    parsed
    && parsed.candidates
    && parsed.candidates[0]
    && parsed.candidates[0].content
    && parsed.candidates[0].content.parts
    && parsed.candidates[0].content.parts[0]
    && parsed.candidates[0].content.parts[0].text
  ) || '';

  var sentence = extractSentenceFromModelText_(textPart);
  if (!isValidGeneratedSentence_(sentence, word)) {
    return { ok: false, status: code, retryable: true, reason: 'invalid_sentence', error: 'Generated sentence failed validation' };
  }

  return { ok: true, sentence: sentence };
}

function extractSentenceFromModelText_(text) {
  var cleaned = String(text || '').replace(/```json|```/gi, '').trim();
  if (!cleaned) return '';
  try {
    var obj = JSON.parse(cleaned);
    if (obj && obj.sentence) return String(obj.sentence).replace(/\s+/g, ' ').trim();
  } catch (err) {
    // Fallback to raw trimmed sentence
  }
  return cleaned.replace(/^["“]+|["”]+$/g, '').replace(/\s+/g, ' ').trim();
}

function isValidGeneratedSentence_(sentence, word) {
  if (!sentence || sentence.length < 18 || sentence.length > 260) return false;
  var words = sentence.split(' ').filter(Boolean);
  if (words.length < 4) return false;
  var lowerWord = String(word || '').trim().toLowerCase();
  var stem = lowerWord.slice(0, Math.max(3, Math.min(lowerWord.length, 4)));
  var lowerSentence = sentence.toLowerCase();
  return lowerSentence.indexOf(lowerWord) >= 0 || lowerSentence.indexOf(stem) >= 0;
}

function findRecordReadOnly_(id, word) {
  var sheet = ensureSheetAndHeaders_();
  var headers = readHeaders_(sheet);
  var rows = readDataRows_(sheet, headers.length);
  var idx = findRowIndex_(rows, headers, id, word);
  return idx >= 0 ? rowToRecord_(rows[idx], headers) : null;
}

function getGeminiApiKey_() {
  return PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '';
}

function getGeminiModel_() {
  return PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL;
}

function getAiDailyCap_() {
  var raw = Number(PropertiesService.getScriptProperties().getProperty('GEMINI_DAILY_CAP') || DEFAULT_GEMINI_DAILY_CAP);
  return raw > 0 ? Math.floor(raw) : DEFAULT_GEMINI_DAILY_CAP;
}

function aiUsageKey_() {
  return 'ai_cnt_' + new Date().toISOString().slice(0, 10);
}

function getAiQuotaRemaining_() {
  var used = Number(PropertiesService.getScriptProperties().getProperty(aiUsageKey_()) || 0);
  return Math.max(0, getAiDailyCap_() - used);
}

function incrementAiUsage_() {
  var props = PropertiesService.getScriptProperties();
  var key = aiUsageKey_();
  var used = Number(props.getProperty(key) || 0) + 1;
  props.setProperty(key, String(used));
}

function getSyncToken_() {
  return PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN') || '';
}

function assertAuthorized_(provided) {
  var expected = getSyncToken_();
  if (!expected) return; // Disabled until Easydict token support is confirmed (Decision 4).
  if (String(provided || '') !== expected) {
    throw new Error('Unauthorized');
  }
}

function dedupeStrings_(items) {
  var seen = {};
  var out = [];
  for (var i = 0; i < items.length; i++) {
    var s = String(items[i] || '').trim();
    if (s && !seen[s]) {
      seen[s] = true;
      out.push(s);
    }
  }
  return out;
}

function cloneObj_(obj) {
  return JSON.parse(JSON.stringify(obj || {}));
}

function buildOutput_(payload, callback) {
  var json = JSON.stringify(payload);
  if (callback && /^[a-zA-Z0-9_$.]+$/.test(callback)) {
    return ContentService.createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}
