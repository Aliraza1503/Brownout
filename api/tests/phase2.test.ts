import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeBql, parseBql } from '../src/bql/engine';
import { BrownoutDb, TelemetryPointRecord } from '../src/db';
import { verifyLedgerChain } from '../src/ledger';
import { analyzeRun } from '../src/metrics/analytics';
import { diagnoseRun } from '../src/metrics/diagnostics';

function makeTick(overrides: Partial<TelemetryPointRecord> = {}): TelemetryPointRecord {
  return {
    id: 1,
    runId: 'run_test1',
    seq: 1,
    tsMs: 1735450000000,
    elapsedSec: 1,
    scheduledRps: 20,
    sent: 20,
    droppedSaturation: 0,
    ok: 20,
    err4xx: 0,
    err429: 0,
    err5xx: 0,
    timeouts: 0,
    connResets: 0,
    badJson: 0,
    inFlight: 1,
    queueLagMsP95: 4,
    p50: 4.5,
    p95: 8.2,
    p99: 12.1,
    p999: 15.0,
    maxMs: 18.0,
    meanMs: 5.5,
    proxyRequests: 20,
    injectedFaults: 0,
    cacheHits: 0,
    cacheMisses: 20,
    cacheStaleFallback: 0,
    retryAttempts: 0,
    retryAmplification: 1.0,
    breakerState: 'CLOSED',
    upstreamBytesIn: 1000,
    upstreamBytesOut: 2000,
    ...overrides
  };
}

describe('BQL Parser & Evaluator', () => {
  it('parses FIND spikes with target, latency unit, and LIMIT', () => {
    const ast = parseBql('FIND spikes WHERE target=4001 AND p99 > 50ms LIMIT 10');
    assert.equal(ast.mode, 'query');
    if (ast.mode === 'query') {
      assert.equal(ast.subject, 'spikes');
      assert.equal(ast.limit, 10);
      assert.ok(ast.where);
    }
  });

  it('rejects invalid syntax with clear position error', () => {
    assert.throws(() => parseBql('SELECT * FROM runs'), /FIND or ASSERT/);
    assert.throws(() => parseBql('ASSERT p95 >'), /Expected value/);
  });

  it('evaluates FIND spikes and ASSERT PASS/FAIL against live DB records', () => {
    const db = new BrownoutDb(':memory:');
    db.createTarget({
      id: 'tgt_local_4001',
      name: 'Local Orders 4001',
      baseUrl: 'http://127.0.0.1:4001/orders',
      method: 'GET',
      defaultHeaders: {},
      defaultBody: null,
      expectJson: true
    });
    const run = db.createRun({
      id: 'run_bql_1',
      targetId: 'tgt_local_4001',
      label: 'Spike Test',
      mode: 'baseline',
      status: 'completed',
      engineMode: 'node-fallback',
      seed: 42,
      scheduleConfig: { profile: 'spike', durationSec: 3, slo: { availabilityTargetPct: 99, p95TargetMs: 10 } },
      chaosConfig: { error5xxRate: 0.2, upstreamTimeoutMs: 2500 },
      resilienceConfig: {}
    });
    db.insertTelemetryPoint(makeTick({ runId: run.id, elapsedSec: 1, tsMs: 1735450001000, p95: 8.0, p99: 14.0 }));
    db.insertTelemetryPoint(makeTick({ runId: run.id, elapsedSec: 2, tsMs: 1735450002000, p95: 62.0, p99: 112.0, err5xx: 4, ok: 16, injectedFaults: 4 }));

    const ctx = {
      targets: db.listTargets(),
      runs: db.listRuns(),
      getTelemetry: (id: string) => db.getTelemetry(id),
      getCircuitEvents: (id: string) => db.getCircuitEvents(id),
      analyze: (r: typeof run, tel: TelemetryPointRecord[]) => analyzeRun(tel, r.scheduleConfig as { profile?: string })
    };

    const findRes = executeBql('FIND spikes WHERE target=4001 AND p99 > 50ms', ctx);
    assert.equal(findRes.ok, true);
    assert.equal(findRes.mode, 'query');
    assert.equal(findRes.matches.length, 1);
    assert.equal(findRes.offendingTimestamps.length, 1);

    const failAssert = executeBql('ASSERT p95 < 10ms AND error_rate < 0.01', ctx);
    assert.equal(failAssert.ok, true);
    assert.equal(failAssert.mode, 'assert');
    assert.equal(failAssert.passed, false);
    assert.equal(failAssert.offendingTimestamps.length, 1);

    const burnAssert = executeBql('ASSERT burn_rate < 1.5', ctx);
    assert.equal(burnAssert.ok, true);
    assert.equal(burnAssert.passed, false);

    db.close();
  });
});

describe('Hash-Chained Drill Ledger', () => {
  it('chains SHA-256 hashes, verifies cleanly, and blocks UPDATE/DELETE mutations', () => {
    const db = new BrownoutDb(':memory:');
    db.appendLedgerEvent('FAULT_INJECTED', { runId: 'run_1', error5xxRate: 0.25 });
    db.appendLedgerEvent('ABORT_ALL', { clearedRules: 1, stoppedDrill: true });

    const verification = db.verifyLedger();
    assert.equal(verification.valid, true);
    assert.equal(verification.chainLength, 3); // genesis + 2 events

    const page = db.listLedgerEntries({ limit: 2, offset: 0 });
    assert.equal(page.entries.length, 2);
    assert.equal(page.total, 3);
    assert.equal(page.entries[0].currHash, verification.headHash);

    // Append-only triggers refuse mutation
    assert.throws(() => {
      db.db.prepare("UPDATE drill_ledger SET event_type = 'TAMPERED' WHERE id = 2").run();
    }, /append-only/);
    assert.throws(() => {
      db.db.prepare('DELETE FROM drill_ledger WHERE id = 2').run();
    }, /append-only/);

    // Pure verifier detects tampering when raw row contents are modified
    const rawRows = db.listLedgerEntries({ limit: 10 }).entries.reverse();
    const tampered = rawRows.map((r, idx) =>
      idx === 1 ? { ...r, payloadJson: '{"tampered":true}' } : r
    );
    const badCheck = verifyLedgerChain(tampered);
    assert.equal(badCheck.valid, false);
    assert.equal(badCheck.brokenAtId, rawRows[1].id);

    db.close();
  });
});

describe('Automated Failure-Mode Diagnostics', () => {
  it('detects RETRY_STORM, TIMEOUT_CASCADE, and SLO_BURN_BREACH with confidence scores', () => {
    const badTel = [
      makeTick({
        elapsedSec: 1,
        sent: 20,
        ok: 10,
        err5xx: 6,
        timeouts: 4,
        injectedFaults: 6,
        proxyRequests: 48,
        retryAttempts: 24,
        retryAmplification: 2.4,
        p95: 420,
        p99: 1950,
        maxMs: 2000,
        queueLagMsP95: 900
      }),
      makeTick({
        elapsedSec: 2,
        sent: 20,
        ok: 11,
        err5xx: 5,
        timeouts: 4,
        injectedFaults: 5,
        proxyRequests: 46,
        retryAttempts: 22,
        retryAmplification: 2.3,
        p95: 390,
        p99: 1980,
        maxMs: 2000,
        queueLagMsP95: 850
      })
    ];
    const analytics = analyzeRun(badTel, {
      profile: 'constant',
      slo: { availabilityTargetPct: 99, p95TargetMs: 150 }
    });
    const findings = diagnoseRun({
      telemetry: badTel,
      analytics,
      scheduleConfig: { timeoutMs: 2000 },
      chaosConfig: { upstreamTimeoutMs: 2000 },
      resilienceConfig: { retryPolicy: { enabled: true, maxRetries: 2 } }
    });
    const codes = findings.map((f) => f.code);
    assert.ok(codes.includes('RETRY_STORM'));
    assert.ok(codes.includes('TIMEOUT_CASCADE'));
    assert.ok(codes.includes('SLO_BURN_BREACH'));
    for (const f of findings) {
      assert.ok(f.confidence >= 0.5 && f.confidence <= 1);
      assert.ok(f.remediation.length > 10);
    }
  });

  it('emits zero findings for healthy nominal drills', () => {
    const cleanTel = [makeTick({ elapsedSec: 1 }), makeTick({ elapsedSec: 2, p95: 9.1, p99: 14.0 })];
    const analytics = analyzeRun(cleanTel, {
      profile: 'constant',
      slo: { availabilityTargetPct: 99, p95TargetMs: 150 }
    });
    const findings = diagnoseRun({
      telemetry: cleanTel,
      analytics,
      scheduleConfig: { timeoutMs: 3000 },
      chaosConfig: { upstreamTimeoutMs: 3000 }
    });
    assert.equal(findings.length, 0);
  });
});
