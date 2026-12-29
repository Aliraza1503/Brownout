import crypto from 'node:crypto';

export const GENESIS_HASH = '0'.repeat(64);

export interface LedgerEntryRecord {
  id: number;
  ts: string;
  eventType: string;
  payloadJson: string;
  payload: Record<string, unknown>;
  prevHash: string;
  currHash: string;
}

export interface LedgerVerificationResult {
  valid: boolean;
  chainLength: number;
  headHash: string;
  brokenAtId?: number;
  reason?: string;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableSortValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(payload: Record<string, unknown>): string {
  return JSON.stringify(stableSortValue(payload));
}

export function computeLedgerHash(
  prevHash: string,
  ts: string,
  eventType: string,
  payloadJson: string
): string {
  return crypto
    .createHash('sha256')
    .update(`${prevHash}|${ts}|${eventType}|${payloadJson}`, 'utf8')
    .digest('hex');
}

/**
 * Pure chain verifier: recomputes every SHA-256 link from genesis forward.
 * Detects payload edits, timestamp/type tampering, deleted middle rows, or broken prev_hash links.
 */
export function verifyLedgerChain(
  rows: Array<{
    id: number;
    ts: string;
    eventType: string;
    payloadJson: string;
    prevHash: string;
    currHash: string;
  }>
): LedgerVerificationResult {
  if (rows.length === 0) {
    return {
      valid: true,
      chainLength: 0,
      headHash: GENESIS_HASH
    };
  }

  let expectedPrev = GENESIS_HASH;
  for (const row of rows) {
    if (row.prevHash !== expectedPrev) {
      return {
        valid: false,
        chainLength: rows.length,
        headHash: rows[rows.length - 1].currHash,
        brokenAtId: row.id,
        reason: `prev_hash mismatch at entry #${row.id}`
      };
    }

    const recomputed = computeLedgerHash(row.prevHash, row.ts, row.eventType, row.payloadJson);
    if (row.currHash !== recomputed) {
      return {
        valid: false,
        chainLength: rows.length,
        headHash: rows[rows.length - 1].currHash,
        brokenAtId: row.id,
        reason: `curr_hash mismatch at entry #${row.id} (content tampered)`
      };
    }

    expectedPrev = row.currHash;
  }

  return {
    valid: true,
    chainLength: rows.length,
    headHash: expectedPrev
  };
}
