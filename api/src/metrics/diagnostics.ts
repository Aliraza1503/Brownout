import { RunAnalyticsResult, TelemetrySample, computeErrorRate } from './analytics';

export type FailureModeCode = 'RETRY_STORM' | 'TIMEOUT_CASCADE' | 'SLO_BURN_BREACH';

export interface DiagnosticFinding {
  code: FailureModeCode;
  severity: 'WARN' | 'CRITICAL';
  confidence: number; // 0.00 - 1.00
  title: string;
  summary: string;
  evidence: Record<string, string | number | boolean>;
  remediation: string;
  detectedAtSecs: number[];
}

export interface DiagnoseRunInput {
  telemetry: Array<
    TelemetrySample & {
      proxyRequests?: number;
      injectedFaults?: number;
      maxMs?: number;
    }
  >;
  analytics: RunAnalyticsResult;
  scheduleConfig?: {
    timeoutMs?: number;
    concurrency?: number;
    slo?: {
      availabilityTargetPct?: number;
      p95TargetMs?: number;
    };
  };
  chaosConfig?: {
    upstreamTimeoutMs?: number;
    error5xxRate?: number;
    latencyMs?: number;
  };
  resilienceConfig?: {
    requestTimeoutBudgetMs?: number;
    retryPolicy?: {
      enabled?: boolean;
      maxRetries?: number;
    };
    circuitBreaker?: {
      enabled?: boolean;
    };
    cacheLayer?: {
      enabled?: boolean;
      allowStaleOnOpen?: boolean;
    };
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

/**
 * Automated failure-mode diagnostics over telemetry, proxy counts, latency deltas, and fault rules.
 * Emits calibrated confidence scores and concrete remediation steps for:
 *   - RETRY_STORM
 *   - TIMEOUT_CASCADE
 *   - SLO_BURN_BREACH
 */
export function diagnoseRun(input: DiagnoseRunInput): DiagnosticFinding[] {
  const findings: DiagnosticFinding[] = [];
  const { telemetry, analytics } = input;
  if (telemetry.length === 0) {
    return findings;
  }

  // 1. RETRY_STORM
  const stormSecs = telemetry
    .filter((pt) => {
      const amp = pt.retryAmplification ?? 1;
      const upstreamRatio = pt.sent > 0 ? (pt.proxyRequests ?? pt.sent) / pt.sent : 1;
      const errRate = computeErrorRate(pt);
      const faultActivity = (pt.injectedFaults ?? 0) > 0 || pt.err5xx > 0 || errRate >= 0.02;
      return faultActivity && (amp > 1.6 || upstreamRatio > 1.6 || (pt.retryAttempts ?? 0) / Math.max(1, pt.sent) > 0.6);
    })
    .map((pt) => pt.elapsedSec);

  const peakAmp = Math.max(
    analytics.peakRetryAmplification,
    analytics.retryStorm.peakAmplification,
    ...telemetry.map((pt) => pt.retryAmplification ?? 1)
  );
  const totalFaults =
    analytics.errorBreakdown.err5xx +
    analytics.errorBreakdown.timeouts +
    analytics.errorBreakdown.connResets +
    telemetry.reduce((acc, pt) => acc + (pt.injectedFaults ?? 0), 0);

  if (analytics.retryStorm.flagged || (stormSecs.length > 0 && peakAmp > 1.6) || (peakAmp > 1.8 && totalFaults > 0)) {
    const severity: DiagnosticFinding['severity'] = peakAmp >= 2.4 || stormSecs.length >= 3 ? 'CRITICAL' : 'WARN';
    const confidence = round2(clamp(0.55 + (peakAmp - 1.6) * 0.22 + stormSecs.length * 0.05, 0.55, 0.98));
    const retryEnabled = Boolean(input.resilienceConfig?.retryPolicy?.enabled);
    findings.push({
      code: 'RETRY_STORM',
      severity,
      confidence,
      title: 'Retry amplification storm detected',
      summary: `Requests amplified to ${peakAmp.toFixed(2)}x baseline while upstream faults were active across ${stormSecs.length || analytics.retryStorm.affectedSeconds.length || 1} window(s).`,
      evidence: {
        peakAmplification: round2(peakAmp),
        affectedWindows: stormSecs.length || analytics.retryStorm.affectedSeconds.length,
        err5xx: analytics.errorBreakdown.err5xx,
        retryPolicyEnabled: retryEnabled
      },
      remediation:
        'Cap maxRetries to 1 with full-jitter exponential backoff, enforce an idempotency gate, and enable circuit-breaker fast-fail with stale-on-open cache fallback.',
      detectedAtSecs: stormSecs.length > 0 ? stormSecs : analytics.retryStorm.affectedSeconds
    });
  }

  // 2. TIMEOUT_CASCADE
  const effectiveTimeoutMs = Math.min(
    input.chaosConfig?.upstreamTimeoutMs ?? 5000,
    input.scheduleConfig?.timeoutMs ?? 5000,
    input.resilienceConfig?.requestTimeoutBudgetMs ?? 6000
  );
  const timeoutPinThresholdMs = Math.max(200, effectiveTimeoutMs * 0.8);
  const timeoutSecs = telemetry
    .filter((pt) => {
      const tailMs = Math.max(pt.p99 ?? 0, pt.maxMs ?? 0);
      const pinned = tailMs >= timeoutPinThresholdMs && effectiveTimeoutMs >= 250;
      const queueSaturated = (pt.queueLagMsP95 ?? 0) >= Math.max(150, effectiveTimeoutMs * 0.4);
      return pt.timeouts > 0 || pinned || queueSaturated;
    })
    .map((pt) => pt.elapsedSec);

  const totalTimeouts = analytics.errorBreakdown.timeouts;
  const maxTailMs = Math.max(...telemetry.map((pt) => Math.max(pt.p99 ?? 0, pt.maxMs ?? 0)), 0);
  const pinnedTail = maxTailMs >= timeoutPinThresholdMs && timeoutSecs.length >= 2;
  const timeoutRatio = analytics.totalSent > 0 ? totalTimeouts / analytics.totalSent : 0;

  if (totalTimeouts > 0 && (timeoutRatio >= 0.01 || timeoutSecs.length >= 1) || pinnedTail) {
    const severity: DiagnosticFinding['severity'] =
      timeoutRatio >= 0.05 || timeoutSecs.length >= 3 ? 'CRITICAL' : 'WARN';
    const confidence = round2(
      clamp(
        0.52 +
          Math.min(0.28, timeoutRatio * 3.0) +
          (pinnedTail ? 0.14 : 0) +
          Math.min(0.08, timeoutSecs.length * 0.02),
        0.52,
        0.97
      )
    );
    findings.push({
      code: 'TIMEOUT_CASCADE',
      severity,
      confidence,
      title: 'Tail latency pinning at timeout boundary',
      summary: `Observed ${totalTimeouts} timeout(s) (${(timeoutRatio * 100).toFixed(2)}%) with peak tail ${maxTailMs.toFixed(1)}ms against ~${effectiveTimeoutMs}ms timeout budget.`,
      evidence: {
        timeouts: totalTimeouts,
        timeoutRatePct: round2(timeoutRatio * 100),
        peakTailMs: round2(maxTailMs),
        effectiveTimeoutMs,
        maxQueueLagMsP95: round2(analytics.maxQueueLagMsP95)
      },
      remediation:
        'Tighten per-hop read/request timeout budgets below the caller deadline, bound worker concurrency, and shed queued load before sockets pile up.',
      detectedAtSecs: timeoutSecs
    });
  }

  // 3. SLO_BURN_BREACH
  const slo = analytics.slo;
  const burnRate = slo.burnRate;
  const p95Target = slo.p95TargetMs;
  const breachSecs = telemetry
    .filter((pt) => {
      const errRate = computeErrorRate(pt);
      const availTargetRatio = (100 - slo.availabilityTargetPct) / 100;
      const tickBurn = availTargetRatio > 0 ? errRate / availTargetRatio : 0;
      return tickBurn > 1.5 || pt.p95 > p95Target;
    })
    .map((pt) => pt.elapsedSec);

  if (burnRate > 1.5 || !slo.passed) {
    const severity: DiagnosticFinding['severity'] =
      burnRate >= 14.4 || (!slo.availabilityMet && !slo.latencyMet) ? 'CRITICAL' : 'WARN';
    const confidence = round2(
      clamp(
        0.6 +
          (burnRate > 1.5 ? Math.min(0.24, Math.log10(burnRate + 1) * 0.2) : 0) +
          (!slo.latencyMet ? 0.09 : 0) +
          (!slo.availabilityMet ? 0.07 : 0),
        0.6,
        0.99
      )
    );
    const reasons: string[] = [];
    if (burnRate > 1.5) reasons.push(`error budget burn ${burnRate.toFixed(2)}x`);
    if (!slo.availabilityMet) reasons.push(`availability ${slo.observedAvailabilityPct.toFixed(2)}% < ${slo.availabilityTargetPct}%`);
    if (!slo.latencyMet) reasons.push(`p95 ${slo.observedP95Ms.toFixed(1)}ms > ${p95Target}ms`);

    findings.push({
      code: 'SLO_BURN_BREACH',
      severity,
      confidence,
      title: severity === 'CRITICAL' ? 'Fast SLO error-budget burn breach' : 'SLO threshold breached',
      summary: `Drill breached target guardrails: ${reasons.join(' · ')}.`,
      evidence: {
        burnRate: round2(burnRate),
        observedAvailabilityPct: round2(slo.observedAvailabilityPct),
        availabilityTargetPct: slo.availabilityTargetPct,
        observedP95Ms: round2(slo.observedP95Ms),
        p95TargetMs: p95Target,
        errorBudgetRemainingPct: round2(slo.errorBudgetRemainingPct)
      },
      remediation:
        'Enable the rolling SLO burn-rate abort guardrail (14.4x fast burn), activate caching on read-heavy paths, and tune circuit breaker failureThreshold down to 0.35.',
      detectedAtSecs: breachSecs
    });
  }

  return findings;
}
