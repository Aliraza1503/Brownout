import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adaptiveRampRpsAt } from '../src/engineRunner';
import { HdrHistogramAccumulator, mergeWorkerHistograms } from '../src/metrics/hdrMerge';

describe('Adaptive RPS Ramp Schedule', () => {
  it('steps RPS upward per interval and clamps cleanly at maxRps', () => {
    const cfg = {
      enabled: true,
      startRps: 10,
      stepRps: 15,
      stepSeconds: 3,
      maxRps: 50
    };
    assert.equal(adaptiveRampRpsAt(cfg, 0), 10);
    assert.equal(adaptiveRampRpsAt(cfg, 2.9), 10);
    assert.equal(adaptiveRampRpsAt(cfg, 3.0), 25);
    assert.equal(adaptiveRampRpsAt(cfg, 6.0), 40);
    assert.equal(adaptiveRampRpsAt(cfg, 9.0), 50);
    assert.equal(adaptiveRampRpsAt(cfg, 20.0), 50);
  });
});

describe('Multi-Worker HDR Histogram Merging', () => {
  it('merges compressed HDR buckets from multiple workers accurately', () => {
    const w1 = new HdrHistogramAccumulator();
    for (let i = 0; i < 500; i += 1) {
      w1.recordMs(10 + (i % 10)); // 10..19ms
    }
    const w2 = new HdrHistogramAccumulator();
    for (let i = 0; i < 450; i += 1) {
      w2.recordMs(12 + (i % 8)); // 12..19ms
    }
    for (let i = 0; i < 50; i += 1) {
      w2.recordMs(200 + i); // 5% tail spike 200..249ms
    }

    const e1 = w1.exportMerged(1);
    const e2 = w2.exportMerged(1);

    const merged = mergeWorkerHistograms([
      { workerId: 'cpp-1', buckets: e1.mergedBuckets, minMs: e1.minMs, maxMs: e1.maxMs, totalCount: e1.totalCount },
      { workerId: 'cpp-2', buckets: e2.mergedBuckets, minMs: e2.minMs, maxMs: e2.maxMs, totalCount: e2.totalCount }
    ]);

    assert.equal(merged.workerCount, 2);
    assert.equal(merged.totalCount, 1000);
    assert.ok(merged.p50 >= 12 && merged.p50 <= 18, `unexpected p50=${merged.p50}`);
    assert.ok(merged.p95 >= 17 && merged.p95 <= 24, `unexpected p95=${merged.p95}`);
    assert.ok(merged.p99 >= 200 && merged.p99 <= 255, `unexpected p99=${merged.p99}`);
    assert.ok(merged.p999 >= merged.p99);
    assert.ok(merged.bucketCount > 0);
  });

  it('merges raw sample arrays from node-fallback workers', () => {
    const merged = mergeWorkerHistograms([
      { workerId: 'node-a', samplesMs: [5, 6, 7, 8, 9] },
      { workerId: 'node-b', samplesMs: [10, 11, 12, 13, 120] }
    ]);
    assert.equal(merged.workerCount, 2);
    assert.equal(merged.totalCount, 10);
    assert.ok(merged.minMs <= 5.5);
    assert.ok(merged.maxMs >= 119);
    assert.ok(merged.p99 >= 100);
  });
});
