import { createActionId, mergeRecordConflict } from './schema.js';
import { migrateSingleRecord } from './migrate.js';

/**
 * Adds an action to pendingActions with guaranteed unique action_id deduplication.
 * Offline actions are never discarded until server confirms ok or duplicate.
 */
export function enqueuePendingAction(queue, payload) {
  const existingQueue = Array.isArray(queue) ? [...queue] : [];
  const actionId = String(payload?.action_id || createActionId());
  if (existingQueue.some(item => item.action_id === actionId)) {
    return existingQueue;
  }

  existingQueue.push({
    ...payload,
    action_id: actionId,
    queuedAt: payload?.queuedAt || Date.now(),
    attempts: Number(payload?.attempts || 0),
  });
  return existingQueue;
}

/**
 * Removes acknowledged action_ids from queue without touching unacknowledged offline items.
 */
export function ackPendingActions(queue, acknowledgedIds) {
  const ackSet = new Set(acknowledgedIds || []);
  return (Array.isArray(queue) ? queue : []).filter(item => !ackSet.has(item.action_id));
}

/**
 * Reconciles server records (including late-arriving Easydict legacy rows) with local V2 state.
 * Protects local unsynced pending mutations from being overwritten by stale server fetches.
 */
export function reconcileServerRecords(localRecords, serverRecords, pendingActions = [], options = {}) {
  const localById = new Map((localRecords || []).map(r => [r.id, r]));
  const dirtyIds = new Set(
    (pendingActions || []).map(a => a?.id || '').filter(Boolean),
  );
  const dirtyWords = new Set(
    (pendingActions || []).map(a => String(a?.word || '').trim().toLowerCase()).filter(Boolean),
  );

  const mergedById = new Map();
  let upgradedEasydictCount = 0;

  for (const rawServer of serverRecords || []) {
    if (!rawServer?.word) continue;
    const wasLegacy = Number(rawServer.schemaVersion || 0) !== 2 && !rawServer.meta_json;
    const serverV2 = wasLegacy ? migrateSingleRecord(rawServer, options) : rawServer;
    if (wasLegacy) upgradedEasydictCount += 1;

    const local = localById.get(serverV2.id);
    if (!local) {
      mergedById.set(serverV2.id, serverV2);
      continue;
    }

    const isDirty = dirtyIds.has(local.id) || dirtyWords.has(String(local.word).toLowerCase());
    if (isDirty) {
      mergedById.set(local.id, mergeRecordConflict(local, serverV2));
    } else {
      mergedById.set(serverV2.id, mergeRecordConflict(serverV2, local));
    }
  }

  // Keep purely local words not yet synced to server
  for (const local of localRecords || []) {
    if (!mergedById.has(local.id)) {
      const isDirty = dirtyIds.has(local.id) || dirtyWords.has(String(local.word).toLowerCase());
      if (isDirty) {
        mergedById.set(local.id, local);
      }
    }
  }

  const records = [...mergedById.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { records, upgradedEasydictCount };
}

/**
 * Sends a CORS-simple POST (`Content-Type: text/plain;charset=utf-8`) to Google Apps Script
 * so browsers skip the failing OPTIONS preflight (verified via Stage 1 CORS spike).
 */
export async function postGasAction(apiUrl, payload, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const token = options.token || '';
  const body = token ? { ...payload, token } : payload;

  const json = JSON.stringify(body);
  const response = await fetchImpl(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: json,
    // Keep small review batches alive when the PWA goes into the background.
    ...(options.keepalive && new TextEncoder().encode(json).length < 60000 ? { keepalive: true } : {}),
  });

  if (!response.ok) {
    throw new Error(`GAS POST failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  return data;
}
