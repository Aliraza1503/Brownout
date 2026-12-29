import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  GENESIS_HASH,
  LedgerEntryRecord,
  LedgerVerificationResult,
  canonicalJson,
  computeLedgerHash,
  verifyLedgerChain
} from './ledger';
import { DiagnosticFinding } from './metrics/diagnostics';

export interface TargetRecord {
  id: string;
  name: string;
  baseUrl: string;
  method: string;
  defaultHeaders: Record<string, string>;
  defaultBody: string | null;
  expectJson: boolean;
  createdAt: string;
}

export interface RunRecord {
  id: string;
  targetId: string;
  label: string;
  mode: 'baseline' | 'hardened' | 'custom';
  status: 'queued' | 'running' | 'completed' | 'stopped' | 'error';
  engineMode: 'cpp' | 'node-fallback';
  seed: number | null;
  scheduleConfig: Record<string, unknown>;
  chaosConfig: Record<string, unknown>;
  resilienceConfig: Record<string, unknown>;
  summary: Record<string, unknown> | null;
  report: Record<string, unknown> | null;
  diagnoses: DiagnosticFinding[];
  exitReason: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface TelemetryPointInput {
  runId: string;
  seq: number;
  tsMs: number;
  elapsedSec: number;
  scheduledRps: number;
  sent: number;
  droppedSaturation: number;
  ok: number;
  err4xx: number;
  err429: number;
  err5xx: number;
  timeouts: number;
  connResets: number;
  badJson: number;
  inFlight: number;
  queueLagMsP95: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  maxMs: number;
  meanMs: number;
  proxyRequests: number;
  injectedFaults: number;
  cacheHits: number;
  cacheMisses: number;
  cacheStaleFallback: number;
  retryAttempts: number;
  retryAmplification: number;
  breakerState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  upstreamBytesIn: number;
  upstreamBytesOut: number;
}

export interface TelemetryPointRecord extends TelemetryPointInput {
  id: number;
}

export interface CircuitEventInput {
  runId: string;
  tsMs: number;
  elapsedSec: number;
  fromState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  toState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  reason: string;
  failureRate: number;
  sampleCount: number;
  consecutiveFailures: number;
  probeSuccesses: number;
}

export interface CircuitEventRecord extends CircuitEventInput {
  id: number;
}

export interface AbComparisonRecord {
  id: string;
  baselineRunId: string;
  hardenedRunId: string;
  targetId: string;
  seed: number;
  deltas: Record<string, unknown>;
  report: Record<string, unknown>;
  reportMarkdown: string;
  createdAt: string;
}

export interface DbMigrationResult {
  migrated: boolean;
  sourcePath: string | null;
  targetPath: string;
}

/**
 * Safely migrates a legacy chaospulse.db (including SQLite WAL/SHM sidecars)
 * to brownout.db by COPYING rather than deleting, preserving the original backup.
 */
export function migrateLegacyDatabase(dbPath: string): DbMigrationResult {
  if (dbPath === ':memory:') {
    return { migrated: false, sourcePath: null, targetPath: dbPath };
  }
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });

  const legacyPath = path.join(dir, 'chaospulse.db');
  const targetExists = fs.existsSync(dbPath);
  const legacyExists = fs.existsSync(legacyPath);

  if (!targetExists && legacyExists && path.resolve(legacyPath) !== path.resolve(dbPath)) {
    // Copy WAL/SHM sidecars first so uncommitted frames are preserved before the main DB appears.
    for (const suffix of ['-wal', '-shm']) {
      const legacySidecar = `${legacyPath}${suffix}`;
      const targetSidecar = `${dbPath}${suffix}`;
      if (fs.existsSync(legacySidecar) && !fs.existsSync(targetSidecar)) {
        fs.copyFileSync(legacySidecar, targetSidecar);
      }
    }
    fs.copyFileSync(legacyPath, dbPath);
    console.log(`[brownout] migrated chaospulse.db -> ${path.basename(dbPath)}`);
    return { migrated: true, sourcePath: legacyPath, targetPath: dbPath };
  }

  console.log(`[brownout] loaded database ${dbPath}`);
  return { migrated: false, sourcePath: null, targetPath: dbPath };
}

export class BrownoutDb {
  public readonly db: Database.Database;
  public readonly migration: DbMigrationResult;

  constructor(dbPath: string) {
    this.migration = migrateLegacyDatabase(dbPath);
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
    this.seedDefaultTargets();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS targets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        method TEXT NOT NULL DEFAULT 'GET',
        default_headers_json TEXT NOT NULL DEFAULT '{}',
        default_body TEXT,
        expect_json INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL,
        label TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'custom',
        status TEXT NOT NULL DEFAULT 'queued',
        engine_mode TEXT NOT NULL DEFAULT 'cpp',
        seed INTEGER,
        schedule_json TEXT NOT NULL,
        chaos_json TEXT NOT NULL,
        resilience_json TEXT NOT NULL,
        summary_json TEXT,
        report_json TEXT,
        exit_reason TEXT,
        error_message TEXT,
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (target_id) REFERENCES targets(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS telemetry_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL,
        elapsed_sec REAL NOT NULL,
        scheduled_rps REAL NOT NULL,
        sent INTEGER NOT NULL,
        dropped_saturation INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        err4xx INTEGER NOT NULL,
        err429 INTEGER NOT NULL,
        err5xx INTEGER NOT NULL,
        timeouts INTEGER NOT NULL,
        conn_resets INTEGER NOT NULL,
        bad_json INTEGER NOT NULL,
        in_flight INTEGER NOT NULL,
        queue_lag_ms_p95 REAL NOT NULL,
        p50 REAL NOT NULL,
        p95 REAL NOT NULL,
        p99 REAL NOT NULL,
        p999 REAL NOT NULL,
        max_ms REAL NOT NULL,
        mean_ms REAL NOT NULL,
        proxy_requests INTEGER NOT NULL DEFAULT 0,
        injected_faults INTEGER NOT NULL DEFAULT 0,
        cache_hits INTEGER NOT NULL DEFAULT 0,
        cache_misses INTEGER NOT NULL DEFAULT 0,
        cache_stale_fallback INTEGER NOT NULL DEFAULT 0,
        retry_attempts INTEGER NOT NULL DEFAULT 0,
        retry_amplification REAL NOT NULL DEFAULT 1.0,
        breaker_state TEXT NOT NULL DEFAULT 'CLOSED',
        upstream_bytes_in INTEGER NOT NULL DEFAULT 0,
        upstream_bytes_out INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_telemetry_run_elapsed
        ON telemetry_points (run_id, elapsed_sec);

      CREATE TABLE IF NOT EXISTS circuit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        elapsed_sec REAL NOT NULL,
        from_state TEXT NOT NULL,
        to_state TEXT NOT NULL,
        reason TEXT NOT NULL,
        failure_rate REAL NOT NULL,
        sample_count INTEGER NOT NULL,
        consecutive_failures INTEGER NOT NULL,
        probe_successes INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_circuit_run_ts
        ON circuit_events (run_id, ts_ms);

      CREATE TABLE IF NOT EXISTS ab_comparisons (
        id TEXT PRIMARY KEY,
        baseline_run_id TEXT NOT NULL,
        hardened_run_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        seed INTEGER NOT NULL,
        deltas_json TEXT NOT NULL,
        report_json TEXT NOT NULL,
        report_markdown TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (baseline_run_id) REFERENCES runs(id) ON DELETE CASCADE,
        FOREIGN KEY (hardened_run_id) REFERENCES runs(id) ON DELETE CASCADE,
        FOREIGN KEY (target_id) REFERENCES targets(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS drill_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        curr_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_ts
        ON drill_ledger (ts);

      CREATE TRIGGER IF NOT EXISTS trg_drill_ledger_no_update
      BEFORE UPDATE ON drill_ledger
      BEGIN
        SELECT RAISE(ABORT, 'drill_ledger is append-only');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_drill_ledger_no_delete
      BEFORE DELETE ON drill_ledger
      BEGIN
        SELECT RAISE(ABORT, 'drill_ledger is append-only');
      END;
    `);

    // Safe idempotent migration for pre-Phase-2 runs table
    const runCols = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    if (!runCols.some((c) => c.name === 'diagnoses_json')) {
      this.db.exec("ALTER TABLE runs ADD COLUMN diagnoses_json TEXT NOT NULL DEFAULT '[]'");
    }

    // Seed genesis ledger entry if empty so the hash chain starts cleanly
    const ledgerCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM drill_ledger').get() as { cnt: number }
    ).cnt;
    if (ledgerCount === 0) {
      const existingRuns = (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }
      ).cnt;
      this.appendLedgerEvent('LEDGER_INITIALIZED', {
        existingRuns,
        note: 'SHA-256 append-only drill ledger armed'
      });
    }
  }

  private seedDefaultTargets(): void {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO targets (id, name, base_url, method, default_headers_json, default_body, expect_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    const ordersUrl = process.env.ORDERS_API_URL || 'http://flaky-orders-api:4001/orders';
    const catalogUrl = process.env.CATALOG_API_URL || 'http://uncached-catalog-api:4002/items?limit=50';
    stmt.run(
      'tgt_flaky_orders',
      'Flaky Orders API (GET /orders)',
      ordersUrl,
      'GET',
      '{}',
      null,
      1,
      now
    );
    stmt.run(
      'tgt_uncached_catalog',
      'Uncached Catalog API (GET /items?limit=50)',
      catalogUrl,
      'GET',
      '{}',
      null,
      1,
      now
    );
  }

  private mapTarget(row: Record<string, unknown>): TargetRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      baseUrl: String(row.base_url),
      method: String(row.method),
      defaultHeaders: JSON.parse(String(row.default_headers_json || '{}')),
      defaultBody: row.default_body === null ? null : String(row.default_body),
      expectJson: Number(row.expect_json) === 1,
      createdAt: String(row.created_at)
    };
  }

  private mapRun(row: Record<string, unknown>): RunRecord {
    return {
      id: String(row.id),
      targetId: String(row.target_id),
      label: String(row.label),
      mode: String(row.mode) as RunRecord['mode'],
      status: String(row.status) as RunRecord['status'],
      engineMode: String(row.engine_mode) as RunRecord['engineMode'],
      seed: row.seed === null ? null : Number(row.seed),
      scheduleConfig: JSON.parse(String(row.schedule_json)),
      chaosConfig: JSON.parse(String(row.chaos_json)),
      resilienceConfig: JSON.parse(String(row.resilience_json)),
      summary: row.summary_json ? JSON.parse(String(row.summary_json)) : null,
      report: row.report_json ? JSON.parse(String(row.report_json)) : null,
      diagnoses: row.diagnoses_json ? (JSON.parse(String(row.diagnoses_json)) as DiagnosticFinding[]) : [],
      exitReason: row.exit_reason === null ? null : String(row.exit_reason),
      errorMessage: row.error_message === null ? null : String(row.error_message),
      startedAt: row.started_at === null ? null : String(row.started_at),
      endedAt: row.ended_at === null ? null : String(row.ended_at),
      createdAt: String(row.created_at)
    };
  }

  listTargets(): TargetRecord[] {
    const rows = this.db.prepare('SELECT * FROM targets ORDER BY created_at ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapTarget(r));
  }

  getTarget(id: string): TargetRecord | null {
    const row = this.db.prepare('SELECT * FROM targets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTarget(row) : null;
  }

  createTarget(input: Omit<TargetRecord, 'createdAt'>): TargetRecord {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO targets (id, name, base_url, method, default_headers_json, default_body, expect_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.id,
        input.name,
        input.baseUrl,
        input.method,
        JSON.stringify(input.defaultHeaders ?? {}),
        input.defaultBody ?? null,
        input.expectJson ? 1 : 0,
        createdAt
      );
    return { ...input, createdAt };
  }

  updateTarget(
    id: string,
    patch: Partial<Omit<TargetRecord, 'id' | 'createdAt'>>
  ): TargetRecord | null {
    const existing = this.getTarget(id);
    if (!existing) return null;
    const next: TargetRecord = {
      ...existing,
      ...patch
    };
    this.db
      .prepare(`
        UPDATE targets
        SET name = ?, base_url = ?, method = ?, default_headers_json = ?, default_body = ?, expect_json = ?
        WHERE id = ?
      `)
      .run(
        next.name,
        next.baseUrl,
        next.method,
        JSON.stringify(next.defaultHeaders ?? {}),
        next.defaultBody ?? null,
        next.expectJson ? 1 : 0,
        id
      );
    return next;
  }

  deleteTarget(id: string): boolean {
    const info = this.db.prepare('DELETE FROM targets WHERE id = ?').run(id);
    return info.changes > 0;
  }

  createRun(
    input: Omit<
      RunRecord,
      'summary' | 'report' | 'diagnoses' | 'exitReason' | 'errorMessage' | 'startedAt' | 'endedAt' | 'createdAt'
    >
  ): RunRecord {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO runs (
          id, target_id, label, mode, status, engine_mode, seed,
          schedule_json, chaos_json, resilience_json, diagnoses_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)
      `)
      .run(
        input.id,
        input.targetId,
        input.label,
        input.mode,
        input.status,
        input.engineMode,
        input.seed,
        JSON.stringify(input.scheduleConfig),
        JSON.stringify(input.chaosConfig),
        JSON.stringify(input.resilienceConfig),
        createdAt
      );
    return {
      ...input,
      summary: null,
      report: null,
      diagnoses: [],
      exitReason: null,
      errorMessage: null,
      startedAt: null,
      endedAt: null,
      createdAt
    };
  }

  updateRunStarted(id: string, engineMode: 'cpp' | 'node-fallback'): void {
    this.db
      .prepare("UPDATE runs SET status = 'running', engine_mode = ?, started_at = ? WHERE id = ?")
      .run(engineMode, new Date().toISOString(), id);
  }

  updateRunCompleted(
    id: string,
    status: RunRecord['status'],
    exitReason: string,
    summary: Record<string, unknown> | null,
    report: Record<string, unknown> | null,
    errorMessage: string | null = null,
    diagnoses: DiagnosticFinding[] = []
  ): void {
    this.db
      .prepare(`
        UPDATE runs
        SET status = ?, exit_reason = ?, summary_json = ?, report_json = ?, diagnoses_json = ?, error_message = ?, ended_at = ?
        WHERE id = ?
      `)
      .run(
        status,
        exitReason,
        summary ? JSON.stringify(summary) : null,
        report ? JSON.stringify(report) : null,
        JSON.stringify(diagnoses),
        errorMessage,
        new Date().toISOString(),
        id
      );
  }

  updateRunDiagnoses(id: string, diagnoses: DiagnosticFinding[]): void {
    this.db
      .prepare('UPDATE runs SET diagnoses_json = ? WHERE id = ?')
      .run(JSON.stringify(diagnoses), id);
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRuns(filters?: { targetId?: string; status?: string; search?: string; limit?: number }): RunRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filters?.targetId) {
      clauses.push('target_id = ?');
      params.push(filters.targetId);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.search) {
      clauses.push('(label LIKE ? OR id LIKE ?)');
      const like = `%${filters.search}%`;
      params.push(like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filters?.limit ?? 50));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM runs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  deleteRun(id: string): boolean {
    const info = this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
    return info.changes > 0;
  }

  insertTelemetryPoint(pt: TelemetryPointInput): TelemetryPointRecord {
    const info = this.db
      .prepare(`
        INSERT INTO telemetry_points (
          run_id, seq, ts_ms, elapsed_sec, scheduled_rps, sent, dropped_saturation,
          ok, err4xx, err429, err5xx, timeouts, conn_resets, bad_json, in_flight,
          queue_lag_ms_p95, p50, p95, p99, p999, max_ms, mean_ms,
          proxy_requests, injected_faults, cache_hits, cache_misses, cache_stale_fallback,
          retry_attempts, retry_amplification, breaker_state, upstream_bytes_in, upstream_bytes_out
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
      `)
      .run(
        pt.runId,
        pt.seq,
        pt.tsMs,
        pt.elapsedSec,
        pt.scheduledRps,
        pt.sent,
        pt.droppedSaturation,
        pt.ok,
        pt.err4xx,
        pt.err429,
        pt.err5xx,
        pt.timeouts,
        pt.connResets,
        pt.badJson,
        pt.inFlight,
        pt.queueLagMsP95,
        pt.p50,
        pt.p95,
        pt.p99,
        pt.p999,
        pt.maxMs,
        pt.meanMs,
        pt.proxyRequests,
        pt.injectedFaults,
        pt.cacheHits,
        pt.cacheMisses,
        pt.cacheStaleFallback,
        pt.retryAttempts,
        pt.retryAmplification,
        pt.breakerState,
        pt.upstreamBytesIn,
        pt.upstreamBytesOut
      );
    return { ...pt, id: Number(info.lastInsertRowid) };
  }

  getTelemetry(runId: string): TelemetryPointRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM telemetry_points WHERE run_id = ? ORDER BY elapsed_sec ASC, seq ASC')
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      runId: String(r.run_id),
      seq: Number(r.seq),
      tsMs: Number(r.ts_ms),
      elapsedSec: Number(r.elapsed_sec),
      scheduledRps: Number(r.scheduled_rps),
      sent: Number(r.sent),
      droppedSaturation: Number(r.dropped_saturation),
      ok: Number(r.ok),
      err4xx: Number(r.err4xx),
      err429: Number(r.err429),
      err5xx: Number(r.err5xx),
      timeouts: Number(r.timeouts),
      connResets: Number(r.conn_resets),
      badJson: Number(r.bad_json),
      inFlight: Number(r.in_flight),
      queueLagMsP95: Number(r.queue_lag_ms_p95),
      p50: Number(r.p50),
      p95: Number(r.p95),
      p99: Number(r.p99),
      p999: Number(r.p999),
      maxMs: Number(r.max_ms),
      meanMs: Number(r.mean_ms),
      proxyRequests: Number(r.proxy_requests),
      injectedFaults: Number(r.injected_faults),
      cacheHits: Number(r.cache_hits),
      cacheMisses: Number(r.cache_misses),
      cacheStaleFallback: Number(r.cache_stale_fallback),
      retryAttempts: Number(r.retry_attempts),
      retryAmplification: Number(r.retry_amplification),
      breakerState: String(r.breaker_state) as TelemetryPointRecord['breakerState'],
      upstreamBytesIn: Number(r.upstream_bytes_in),
      upstreamBytesOut: Number(r.upstream_bytes_out)
    }));
  }

  insertCircuitEvent(ev: CircuitEventInput): CircuitEventRecord {
    const info = this.db
      .prepare(`
        INSERT INTO circuit_events (
          run_id, ts_ms, elapsed_sec, from_state, to_state, reason,
          failure_rate, sample_count, consecutive_failures, probe_successes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        ev.runId,
        ev.tsMs,
        ev.elapsedSec,
        ev.fromState,
        ev.toState,
        ev.reason,
        ev.failureRate,
        ev.sampleCount,
        ev.consecutiveFailures,
        ev.probeSuccesses
      );
    return { ...ev, id: Number(info.lastInsertRowid) };
  }

  getCircuitEvents(runId: string): CircuitEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM circuit_events WHERE run_id = ? ORDER BY ts_ms ASC, id ASC')
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      runId: String(r.run_id),
      tsMs: Number(r.ts_ms),
      elapsedSec: Number(r.elapsed_sec),
      fromState: String(r.from_state) as CircuitEventRecord['fromState'],
      toState: String(r.to_state) as CircuitEventRecord['toState'],
      reason: String(r.reason),
      failureRate: Number(r.failure_rate),
      sampleCount: Number(r.sample_count),
      consecutiveFailures: Number(r.consecutive_failures),
      probeSuccesses: Number(r.probe_successes)
    }));
  }

  createAbComparison(input: Omit<AbComparisonRecord, 'createdAt'>): AbComparisonRecord {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO ab_comparisons (
          id, baseline_run_id, hardened_run_id, target_id, seed,
          deltas_json, report_json, report_markdown, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.id,
        input.baselineRunId,
        input.hardenedRunId,
        input.targetId,
        input.seed,
        JSON.stringify(input.deltas),
        JSON.stringify(input.report),
        input.reportMarkdown,
        createdAt
      );
    return { ...input, createdAt };
  }

  private mapComparison(row: Record<string, unknown>): AbComparisonRecord {
    return {
      id: String(row.id),
      baselineRunId: String(row.baseline_run_id),
      hardenedRunId: String(row.hardened_run_id),
      targetId: String(row.target_id),
      seed: Number(row.seed),
      deltas: JSON.parse(String(row.deltas_json)),
      report: JSON.parse(String(row.report_json)),
      reportMarkdown: String(row.report_markdown),
      createdAt: String(row.created_at)
    };
  }

  listAbComparisons(limit = 50): AbComparisonRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM ab_comparisons ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.mapComparison(r));
  }

  getAbComparison(id: string): AbComparisonRecord | null {
    const row = this.db
      .prepare('SELECT * FROM ab_comparisons WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapComparison(row) : null;
  }

  deleteAbComparison(id: string): boolean {
    const info = this.db.prepare('DELETE FROM ab_comparisons WHERE id = ?').run(id);
    return info.changes > 0;
  }

  appendLedgerEvent(
    eventType: string,
    payload: Record<string, unknown>,
    ts: string = new Date().toISOString()
  ): LedgerEntryRecord {
    const appendTx = this.db.transaction((): LedgerEntryRecord => {
      const prevRow = this.db
        .prepare('SELECT curr_hash FROM drill_ledger ORDER BY id DESC LIMIT 1')
        .get() as { curr_hash: string } | undefined;
      const prevHash = prevRow ? String(prevRow.curr_hash) : GENESIS_HASH;
      const payloadJson = canonicalJson(payload);
      const currHash = computeLedgerHash(prevHash, ts, eventType, payloadJson);
      const info = this.db
        .prepare(
          'INSERT INTO drill_ledger (ts, event_type, payload_json, prev_hash, curr_hash) VALUES (?, ?, ?, ?, ?)'
        )
        .run(ts, eventType, payloadJson, prevHash, currHash);
      return {
        id: Number(info.lastInsertRowid),
        ts,
        eventType,
        payloadJson,
        payload,
        prevHash,
        currHash
      };
    });
    return appendTx();
  }

  listLedgerEntries(opts?: {
    limit?: number;
    offset?: number;
    eventType?: string;
  }): { entries: LedgerEntryRecord[]; total: number; limit: number; offset: number } {
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 25)));
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const whereClause = opts?.eventType ? 'WHERE event_type = ?' : '';
    const params: unknown[] = opts?.eventType ? [opts.eventType] : [];

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM drill_ledger ${whereClause}`)
      .get(...params) as { cnt: number };

    const rows = this.db
      .prepare(
        `SELECT id, ts, event_type, payload_json, prev_hash, curr_hash
         FROM drill_ledger ${whereClause}
         ORDER BY id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    const entries: LedgerEntryRecord[] = rows.map((r) => ({
      id: Number(r.id),
      ts: String(r.ts),
      eventType: String(r.event_type),
      payloadJson: String(r.payload_json),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      prevHash: String(r.prev_hash),
      currHash: String(r.curr_hash)
    }));

    return { entries, total: totalRow.cnt, limit, offset };
  }

  verifyLedger(): LedgerVerificationResult {
    const rows = this.db
      .prepare(
        'SELECT id, ts, event_type, payload_json, prev_hash, curr_hash FROM drill_ledger ORDER BY id ASC'
      )
      .all() as Record<string, unknown>[];
    return verifyLedgerChain(
      rows.map((r) => ({
        id: Number(r.id),
        ts: String(r.ts),
        eventType: String(r.event_type),
        payloadJson: String(r.payload_json),
        prevHash: String(r.prev_hash),
        currHash: String(r.curr_hash)
      }))
    );
  }

  getLedgerLength(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM drill_ledger').get() as { cnt: number };
    return row.cnt;
  }

  close(): void {
    this.db.close();
  }
}

export { BrownoutDb as ChaosPulseDb };
