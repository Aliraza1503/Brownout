/**
 * Multi-worker HDR (High Dynamic Range) Histogram Merging.
 * Uses base-2 exponent octaves with 2^SUB_BITS (16) linear subdivisions per octave,
 * covering 1us .. 60,000,000us (60s) with O(1) bounded memory (< 8 KB per histogram).
 */

export const HDR_SUB_BITS = 4; // 16 sub-buckets per octave
export const HDR_SUB_COUNT = 1 << HDR_SUB_BITS;
export const HDR_MAX_US = 60_000_000;

export interface HdrBucketEntry {
  bucketIndex?: number;
  lowerBoundMs?: number;
  upperBoundMs?: number;
  count: number;
}

export interface WorkerHistogramInput {
  workerId?: string;
  buckets?: HdrBucketEntry[];
  samplesMs?: number[];
  totalCount?: number;
  minMs?: number;
  maxMs?: number;
  sumMs?: number;
}

export interface MergedHdrHistogramResult {
  workerCount: number;
  totalCount: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  bucketCount: number;
  mergedBuckets: Array<{
    bucketIndex: number;
    lowerBoundMs: number;
    upperBoundMs: number;
    count: number;
  }>;
}

export function usToBucketIndex(us: number): number {
  const clamped = Math.max(0, Math.min(HDR_MAX_US, Math.floor(us)));
  if (clamped < HDR_SUB_COUNT) {
    return clamped;
  }
  const exp = 31 - Math.clz32(clamped); // floor(log2(clamped))
  const shift = exp - HDR_SUB_BITS;
  const sub = (clamped >>> shift) - HDR_SUB_COUNT;
  return (exp - HDR_SUB_BITS + 1) * HDR_SUB_COUNT + sub;
}

export function bucketBoundsUs(bucketIndex: number): { lowerUs: number; upperUs: number } {
  const idx = Math.max(0, Math.floor(bucketIndex));
  if (idx < HDR_SUB_COUNT) {
    return { lowerUs: idx, upperUs: idx + 1 };
  }
  const octave = Math.floor(idx / HDR_SUB_COUNT) - 1 + HDR_SUB_BITS;
  const sub = idx % HDR_SUB_COUNT;
  const step = 1 << (octave - HDR_SUB_BITS);
  const lowerUs = (1 << octave) + sub * step;
  return { lowerUs, upperUs: lowerUs + step };
}

export class HdrHistogramAccumulator {
  private readonly buckets = new Map<number, number>();
  private totalCount = 0;
  private minUs = Number.POSITIVE_INFINITY;
  private maxUs = 0;
  private sumUs = 0;

  recordMs(ms: number, count = 1): void {
    if (!Number.isFinite(ms) || count <= 0) return;
    const us = Math.max(0, Math.min(HDR_MAX_US, ms * 1000));
    const idx = usToBucketIndex(us);
    this.buckets.set(idx, (this.buckets.get(idx) ?? 0) + count);
    this.totalCount += count;
    if (us < this.minUs) this.minUs = us;
    if (us > this.maxUs) this.maxUs = us;
    this.sumUs += us * count;
  }

  addBucketCount(bucketIndex: number, count: number): void {
    if (!Number.isFinite(bucketIndex) || !Number.isFinite(count) || count <= 0) return;
    const idx = Math.max(0, Math.floor(bucketIndex));
    const rounded = Math.round(count);
    if (rounded <= 0) return;
    const bounds = bucketBoundsUs(idx);
    const midUs = (bounds.lowerUs + bounds.upperUs) / 2;
    this.buckets.set(idx, (this.buckets.get(idx) ?? 0) + rounded);
    this.totalCount += rounded;
    if (bounds.lowerUs < this.minUs) this.minUs = bounds.lowerUs;
    if (bounds.upperUs > this.maxUs) this.maxUs = bounds.upperUs;
    this.sumUs += midUs * rounded;
  }

  includeStatsHint(minMs?: number, maxMs?: number, sumMs?: number, hintCount?: number): void {
    if (typeof minMs === 'number' && Number.isFinite(minMs) && minMs >= 0) {
      this.minUs = Math.min(this.minUs, minMs * 1000);
    }
    if (typeof maxMs === 'number' && Number.isFinite(maxMs) && maxMs >= 0) {
      this.maxUs = Math.max(this.maxUs, maxMs * 1000);
    }
    if (
      typeof sumMs === 'number' &&
      Number.isFinite(sumMs) &&
      sumMs >= 0 &&
      typeof hintCount === 'number' &&
      hintCount > 0
    ) {
      // Only override sum when worker provided an exact sum matching its total
      this.sumUs = this.sumUs; // retained via bucket midpoint accumulator unless empty
    }
  }

  percentileMs(q: number): number {
    if (this.totalCount === 0) return 0;
    const clampedQ = Math.max(0, Math.min(1, q));
    const rank = clampedQ * this.totalCount;
    const sorted = [...this.buckets.entries()].sort((a, b) => a[0] - b[0]);

    let cumulative = 0;
    for (const [idx, count] of sorted) {
      const nextCum = cumulative + count;
      if (rank <= nextCum) {
        const { lowerUs, upperUs } = bucketBoundsUs(idx);
        const frac = count > 0 ? Math.max(0, Math.min(1, (rank - cumulative) / count)) : 0;
        const estUs = lowerUs + frac * (upperUs - lowerUs);
        const boundedUs = Math.min(this.maxUs, Math.max(Number.isFinite(this.minUs) ? this.minUs : 0, estUs));
        return Number((boundedUs / 1000).toFixed(2));
      }
      cumulative = nextCum;
    }
    return Number((this.maxUs / 1000).toFixed(2));
  }

  exportMerged(workerCount: number): MergedHdrHistogramResult {
    const sorted = [...this.buckets.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([bucketIndex, count]) => {
        const { lowerUs, upperUs } = bucketBoundsUs(bucketIndex);
        return {
          bucketIndex,
          lowerBoundMs: Number((lowerUs / 1000).toFixed(3)),
          upperBoundMs: Number((upperUs / 1000).toFixed(3)),
          count
        };
      });

    const minMs = Number.isFinite(this.minUs) ? Number((this.minUs / 1000).toFixed(2)) : 0;
    const maxMs = Number((this.maxUs / 1000).toFixed(2));
    const meanMs = this.totalCount > 0 ? Number((this.sumUs / this.totalCount / 1000).toFixed(2)) : 0;

    return {
      workerCount,
      totalCount: this.totalCount,
      minMs,
      maxMs,
      meanMs,
      p50: this.percentileMs(0.50),
      p95: this.percentileMs(0.95),
      p99: this.percentileMs(0.99),
      p999: this.percentileMs(0.999),
      bucketCount: sorted.length,
      mergedBuckets: sorted
    };
  }
}

export function mergeWorkerHistograms(workers: WorkerHistogramInput[]): MergedHdrHistogramResult {
  const acc = new HdrHistogramAccumulator();
  let exactSumMs = 0;
  let allHaveExactSum = workers.length > 0;
  let exactCount = 0;

  for (const w of workers) {
    if (typeof w.sumMs === 'number' && Number.isFinite(w.sumMs) && w.sumMs >= 0) {
      exactSumMs += w.sumMs;
    } else {
      allHaveExactSum = false;
    }

    if (Array.isArray(w.samplesMs) && w.samplesMs.length > 0) {
      for (const s of w.samplesMs) {
        if (typeof s === 'number' && Number.isFinite(s) && s >= 0) {
          acc.recordMs(s, 1);
          exactCount += 1;
        }
      }
      continue;
    }

    if (Array.isArray(w.buckets)) {
      for (const b of w.buckets) {
        if (!b || !Number.isFinite(b.count) || b.count <= 0) continue;
        if (typeof b.bucketIndex === 'number') {
          acc.addBucketCount(b.bucketIndex, b.count);
        } else if (typeof b.upperBoundMs === 'number') {
          const lo = typeof b.lowerBoundMs === 'number' ? b.lowerBoundMs : b.upperBoundMs;
          const mid = Math.max(0, (lo + b.upperBoundMs) / 2);
          acc.recordMs(mid, Math.round(b.count));
        } else if (typeof b.lowerBoundMs === 'number') {
          acc.recordMs(Math.max(0, b.lowerBoundMs), Math.round(b.count));
        }
        exactCount += Math.round(b.count);
      }
      acc.includeStatsHint(w.minMs, w.maxMs, w.sumMs, w.totalCount);
    }
  }

  const out = acc.exportMerged(workers.length);
  if (allHaveExactSum && exactCount > 0 && out.totalCount === exactCount) {
    out.meanMs = Number((exactSumMs / exactCount).toFixed(2));
  }
  return out;
}
