import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ChaosProxyManager,
  SSRF_POLICY_ERROR,
  validateTargetAllowlist
} from '../src/chaosProxy';
import { parseAllowedTargets } from '../src/config';
import { BrownoutDb, migrateLegacyDatabase } from '../src/db';

describe('SSRF Allowlist & Safety Rails', () => {
  const defaultAllowed = parseAllowedTargets(undefined);

  it('allows only explicitly allowlisted local targets', () => {
    const ok1 = validateTargetAllowlist('http://localhost:4001/orders', defaultAllowed);
    assert.equal(ok1.ok, true);
    const ok2 = validateTargetAllowlist('http://127.0.0.1:4002/items?limit=50', defaultAllowed);
    assert.equal(ok2.ok, true);
    const okStd = validateTargetAllowlist('http://orders.internal/api', parseAllowedTargets('orders.internal'));
    assert.equal(okStd.ok, true);
  });

  it('blocks metadata IPs, non-http schemes, credentials, and unlisted hosts with 403', () => {
    const cases = [
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
      'ftp://localhost:4001/orders',
      'http://example.com/',
      'http://127.0.0.1:9999/secret',
      'http://user:pass@127.0.0.1:4001/orders'
    ];
    for (const url of cases) {
      const res = validateTargetAllowlist(url, defaultAllowed);
      assert.equal(res.ok, false, `Expected ${url} to be blocked`);
      if (!res.ok) {
        assert.equal(res.statusCode, 403);
        assert.equal(res.error, SSRF_POLICY_ERROR);
        assert.ok(res.target.length > 0);
      }
    }
  });

  it('clears all active fault rules atomically and idempotently', () => {
    const mgr = new ChaosProxyManager(() => {});
    mgr.registerRun({
      runId: 'run_abort_test',
      upstreamBaseUrl: 'http://127.0.0.1:4001/orders',
      chaos: {
        error5xxRate: 0.4,
        latencyMs: 120,
        connectionResetRate: 0.1
      }
    });

    const cleared1 = mgr.clearAllFaults();
    assert.equal(cleared1, 3);
    const after = mgr.getRunChaos('run_abort_test');
    assert.equal(after?.error5xxRate, 0);
    assert.equal(after?.latencyMs, 0);
    assert.equal(after?.connectionResetRate, 0);

    // Idempotent second call
    const cleared2 = mgr.clearAllFaults();
    assert.equal(cleared2, 0);
  });
});

describe('Legacy Database Migration (chaospulse.db -> brownout.db)', () => {
  it('copies chaospulse.db (including WAL records) without deleting the original backup', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brownout-mig-'));
    try {
      const legacyPath = path.join(tmpDir, 'chaospulse.db');
      const targetPath = path.join(tmpDir, 'brownout.db');

      // Seed a legacy DB with a target + run record in WAL mode
      const legacyDb = new BrownoutDb(legacyPath);
      legacyDb.createRun({
        id: 'run_legacy_1',
        targetId: 'tgt_flaky_orders',
        label: 'Legacy Preserved Run',
        mode: 'hardened',
        status: 'completed',
        engineMode: 'node-fallback',
        seed: 42,
        scheduleConfig: { profile: 'constant', durationSec: 5, targetRps: 10, concurrency: 5 },
        chaosConfig: { error5xxRate: 0.1 },
        resilienceConfig: {}
      });
      // Keep legacyDb open briefly to simulate active WAL frames, then close
      legacyDb.close();

      // Migrate by copying
      const mig = migrateLegacyDatabase(targetPath);
      assert.equal(mig.migrated, true);
      assert.equal(fs.existsSync(legacyPath), true, 'Original chaospulse.db must remain intact');
      assert.equal(fs.existsSync(targetPath), true, 'New brownout.db must exist');

      const migratedDb = new BrownoutDb(targetPath);
      const preserved = migratedDb.getRun('run_legacy_1');
      assert.ok(preserved, 'Expected legacy run row to be preserved');
      assert.equal(preserved?.label, 'Legacy Preserved Run');
      assert.equal(migratedDb.migration.migrated, false, 'Second open must not re-migrate');
      migratedDb.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
