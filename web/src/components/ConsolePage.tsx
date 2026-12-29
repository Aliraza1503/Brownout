import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { api } from '../lib/api';
import { SCENARIO_PRESETS, ScenarioPreset } from '../lib/presets';
import {
  AbComparisonRecord,
  BqlExecuteResponse,
  ChaosConfig,
  CircuitEvent,
  DiagnosticFinding,
  HealthResponse,
  LedgerEntryRecord,
  LedgerVerificationResult,
  OverviewResponse,
  ResilienceConfig,
  RunAnalytics,
  RunRecord,
  ScheduleConfig,
  TargetPingResult,
  TargetRecord,
  TelemetryPoint
} from '../types';
import { GaugeMark } from './GaugeMark';

export type ConsoleTab = 'timeline' | 'swimlanes' | 'diff' | 'ledger' | 'control';

const BQL_PRESETS = [
  'ASSERT burn_rate < 1.5',
  'FIND spikes WHERE target=4001 AND p99 > 50ms',
  'ASSERT p95 < 10ms',
  'FIND drills WHERE status=completed LIMIT 5'
];

const LEDGER_EVENT_TYPES = [
  '',
  'LEDGER_INITIALIZED',
  'BASELINE_PINNED',
  'FAULT_INJECTED',
  'CIRCUIT_TRANSITION',
  'AUTO_ABORT',
  'DRILL_COMPLETED',
  'DRILL_STOPPED',
  'ABORT_ALL'
];

const DiagnosticsCallout: React.FC<{
  findings: DiagnosticFinding[];
  compact?: boolean;
  emptyLabel?: string;
}> = ({ findings, compact = false, emptyLabel = 'Nominal — no failure modes detected.' }) => {
  if (findings.length === 0) {
    return (
      <div className="diag-empty">
        <span className="spec-health-dot" style={{ background: 'var(--console-green)' }} aria-hidden="true" />
        <span>{emptyLabel}</span>
      </div>
    );
  }
  return (
    <div className={`diag-list ${compact ? 'compact' : ''}`}>
      {findings.map((f) => (
        <div key={f.code} className={`diag-card ${f.severity === 'CRITICAL' ? 'critical' : 'warn'}`}>
          <div className="diag-card-head">
            <span className="diag-code">{f.code}</span>
            <span className="diag-meta">
              <span className={f.severity === 'CRITICAL' ? 'status-err' : 'status-warn'}>
                {f.severity}
              </span>
              {' · '}
              {Math.round(f.confidence * 100)}% conf
            </span>
          </div>
          <div className="diag-title">{f.title}</div>
          <div className="diag-summary">{f.summary}</div>
          {!compact && (
            <div className="diag-remediation">
              <span className="diag-rem-label">REMEDIATION</span>
              <span>{f.remediation}</span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

interface Props {
  tab: ConsoleTab;
  onChangeTab: (tab: ConsoleTab) => void;
  onGoHome: () => void;
  wsConnected: boolean;
  health: HealthResponse | null;
  overview: OverviewResponse | null;
  runs: RunRecord[];
  selectedRun: RunRecord | null;
  activeRunId: string | null;
  activeAbStatus: string | null;
  telemetry: TelemetryPoint[];
  circuitEvents: CircuitEvent[];
  analytics: RunAnalytics | null;
  diagnoses: DiagnosticFinding[];
  comparisons: AbComparisonRecord[];
  selectedComparison: AbComparisonRecord | null;
  baselineTel: TelemetryPoint[];
  hardenedTel: TelemetryPoint[];
  baselineDiagnoses: DiagnosticFinding[];
  hardenedDiagnoses: DiagnosticFinding[];
  targets: TargetRecord[];
  pingResults: Record<string, TargetPingResult>;
  selectedTargetId: string;
  onSelectTarget: (id: string) => void;
  schedule: ScheduleConfig;
  onChangeSchedule: (s: ScheduleConfig) => void;
  chaos: ChaosConfig;
  onChangeChaos: (c: ChaosConfig) => void;
  resilience: ResilienceConfig;
  onChangeResilience: (r: ResilienceConfig) => void;
  seed: number;
  onChangeSeed: (seed: number) => void;
  runLabel: string;
  onChangeLabel: (label: string) => void;
  onSelectRun: (id: string) => void;
  onSelectComparison: (id: string) => void;
  onComparePair: (baselineId: string, hardenedId: string) => void;
  onApplyPreset: (preset: ScenarioPreset, autoRunAb: boolean) => void;
  onLaunchRun: (mode: 'baseline' | 'hardened' | 'custom') => void;
  onLaunchAbSpike: () => void;
  onStopRun: () => void;
  onAbortAll: () => void;
  abortingAll: boolean;
  justAborted: boolean;
  onLiveChaosPatch: (patch: Partial<ChaosConfig>) => void;
  onPingTarget: (id: string) => Promise<void>;
  onPingAll: () => Promise<void>;
  onCreateTarget: (payload: { name: string; baseUrl: string; method: string; expectJson: boolean }) => Promise<void>;
  onRegisterLocals: () => Promise<void>;
}

interface TimelineEntry {
  id: string;
  elapsedSec: number;
  clock: string;
  description: string;
  subline: string;
  statusText: string;
  statusTone: 'ok' | 'warn' | 'err' | 'muted';
  rawDetails: Record<string, unknown>;
}

const CHART_TOOLTIP_STYLE = {
  backgroundColor: '#171716',
  border: '1px solid rgba(255,255,255,0.14)',
  borderRadius: '6px',
  fontSize: '11px',
  fontFamily: "'JetBrains Mono', monospace",
  color: '#EFEEEA'
};

function formatClock(tsMs: number): string {
  const d = new Date(tsMs);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function formatTodayHeading(): string {
  const d = new Date();
  return `Today — ${d.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long'
  })}`;
}

export const ConsolePage: React.FC<Props> = ({
  tab,
  onChangeTab,
  onGoHome,
  wsConnected,
  health,
  overview,
  runs,
  selectedRun,
  activeRunId,
  activeAbStatus,
  telemetry,
  circuitEvents,
  analytics,
  diagnoses,
  comparisons,
  selectedComparison,
  baselineTel,
  hardenedTel,
  baselineDiagnoses,
  hardenedDiagnoses,
  targets,
  pingResults,
  selectedTargetId,
  onSelectTarget,
  schedule,
  onChangeSchedule,
  chaos,
  onChangeChaos,
  resilience,
  onChangeResilience,
  seed,
  onChangeSeed,
  runLabel,
  onChangeLabel,
  onSelectRun,
  onSelectComparison,
  onComparePair,
  onApplyPreset,
  onLaunchRun,
  onLaunchAbSpike,
  onStopRun,
  onAbortAll,
  abortingAll,
  justAborted,
  onLiveChaosPatch,
  onPingTarget,
  onPingAll,
  onCreateTarget,
  onRegisterLocals
}) => {
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [scrubDate, setScrubDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [scrubTime, setScrubTime] = useState<string>('');
  const [pairA, setPairA] = useState<string>('');
  const [pairB, setPairB] = useState<string>('');
  const [newTargetName, setNewTargetName] = useState('');
  const [newTargetUrl, setNewTargetUrl] = useState('http://127.0.0.1:4001/orders');
  const [targetErr, setTargetErr] = useState<string | null>(null);

  // Phase 2 & 4: BQL state + keyboard focus ref (/ or Ctrl+K)
  const bqlInputRef = useRef<HTMLInputElement | null>(null);
  const [bqlInput, setBqlInput] = useState<string>(BQL_PRESETS[0]);
  const [bqlResult, setBqlResult] = useState<BqlExecuteResponse | null>(null);
  const [bqlBusy, setBqlBusy] = useState(false);

  // Phase 4: Side-drawer inspection + baseline run override
  const [inspectEntry, setInspectEntry] = useState<TimelineEntry | null>(null);
  const [baselineRunIdOverride, setBaselineRunIdOverride] = useState<string>('');
  const [copiedInspectHash, setCopiedInspectHash] = useState(false);

  // Phase 2: Ledger state
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntryRecord[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerOffset, setLedgerOffset] = useState(0);
  const [ledgerFilter, setLedgerFilter] = useState('');
  const [ledgerVerification, setLedgerVerification] = useState<LedgerVerificationResult | null>(null);
  const [ledgerBusy, setLedgerBusy] = useState(false);
  const [copiedHash, setCopiedHash] = useState(false);
  const ledgerLimit = 15;

  const refreshLedger = useCallback(async (offsetVal: number, eventTypeVal: string) => {
    setLedgerBusy(true);
    try {
      const res = await api.listLedger({
        limit: ledgerLimit,
        offset: offsetVal,
        eventType: eventTypeVal || undefined
      });
      setLedgerEntries(res.entries);
      setLedgerTotal(res.total);
      setLedgerVerification(res.verification);
    } catch {
      setLedgerVerification(null);
    } finally {
      setLedgerBusy(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'ledger' || tab === 'diff' || tab === 'timeline' || tab === 'swimlanes' || inspectEntry) {
      void refreshLedger(ledgerOffset, ledgerFilter);
    }
  }, [tab, ledgerOffset, ledgerFilter, inspectEntry, refreshLedger]);

  // Global keyboard shortcuts: / or Ctrl+K focuses Ask / BQL bar; Esc closes Inspect drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && inspectEntry) {
        setInspectEntry(null);
        return;
      }
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (tab !== 'timeline') onChangeTab('timeline');
        window.setTimeout(() => bqlInputRef.current?.focus(), 30);
      } else if (e.key === '/' && !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (tab !== 'timeline') onChangeTab('timeline');
        window.setTimeout(() => bqlInputRef.current?.focus(), 30);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tab, onChangeTab, inspectEntry]);

  const runBqlQuery = useCallback(
    async (queryText?: string) => {
      const q = (queryText ?? bqlInput).trim();
      if (!q) return;
      if (queryText) setBqlInput(queryText);
      setBqlBusy(true);
      try {
        const res = await api.executeBql(q, selectedRun?.id);
        setBqlResult(res);
      } catch (err) {
        setBqlResult({
          ok: false,
          mode: /^assert\b/i.test(q) ? 'assert' : 'query',
          matches: [],
          offendingTimestamps: [],
          error: err instanceof Error ? err.message : String(err)
        });
      } finally {
        setBqlBusy(false);
      }
    },
    [bqlInput, selectedRun?.id]
  );

  const isBusy = Boolean(activeRunId || activeAbStatus);

  const effectiveIdx =
    telemetry.length === 0
      ? -1
      : scrubIdx === null
        ? telemetry.length - 1
        : Math.max(0, Math.min(telemetry.length - 1, scrubIdx));
  const scrubbedPoint = effectiveIdx >= 0 ? telemetry[effectiveIdx] : null;

  const timelineEntries = useMemo<TimelineEntry[]>(() => {
    const items: TimelineEntry[] = [];

    for (const ev of circuitEvents) {
      items.push({
        id: `cb-${ev.id}`,
        elapsedSec: ev.elapsedSec,
        clock: formatClock(ev.tsMs),
        description: `Circuit breaker shifted ${ev.fromState} → ${ev.toState}: ${ev.reason}`,
        subline: `window=${ev.sampleCount} reqs · fail=${(ev.failureRate * 100).toFixed(1)}% · probes=${ev.probeSuccesses}`,
        statusText: ev.toState === 'OPEN' ? 'open' : ev.toState === 'HALF_OPEN' ? 'probing' : 'closed',
        statusTone: ev.toState === 'OPEN' ? 'err' : ev.toState === 'HALF_OPEN' ? 'warn' : 'ok',
        rawDetails: ev as unknown as Record<string, unknown>
      });
    }

    for (const pt of telemetry) {
      const errs = pt.err5xx + pt.timeouts + pt.connResets + pt.badJson + pt.err429;
      const errRate = pt.sent > 0 ? errs / pt.sent : 0;
      const p95Limit = selectedRun?.scheduleConfig?.slo?.p95TargetMs ?? 150;
      const tone: TimelineEntry['statusTone'] =
        errRate >= 0.05 || pt.p95 > p95Limit
          ? 'err'
          : errRate > 0 || pt.retryAmplification > 1.6
            ? 'warn'
            : 'ok';
      const statusText =
        errRate >= 0.05 ? 'slo breach' : pt.p95 > p95Limit ? 'high p95' : errs > 0 ? 'faults seen' : 'nominal';

      const parts = [`Dispatched ${pt.sent} reqs (p50 ${pt.p50.toFixed(1)}ms, p95 ${pt.p95.toFixed(1)}ms)`];
      if (pt.err5xx > 0) parts.push(`${pt.err5xx} HTTP 5xx`);
      if (pt.badJson > 0) parts.push(`${pt.badJson} malformed JSON`);
      if (pt.connResets > 0) parts.push(`${pt.connResets} TCP resets`);
      if (pt.cacheStaleFallback > 0) parts.push(`${pt.cacheStaleFallback} stale fallbacks served`);

      items.push({
        id: `tk-${pt.id}`,
        elapsedSec: pt.elapsedSec,
        clock: formatClock(pt.tsMs),
        description: parts.join(' · '),
        subline: `t=${pt.elapsedSec}s · cacheHits=${pt.cacheHits} · retryAmp=${pt.retryAmplification.toFixed(2)}x · queueLagP95=${pt.queueLagMsP95.toFixed(1)}ms`,
        statusText,
        statusTone: tone,
        rawDetails: pt as unknown as Record<string, unknown>
      });
    }

    return items.sort((a, b) => b.elapsedSec - a.elapsedSec);
  }, [telemetry, circuitEvents, selectedRun]);

  const diffOverlay = useMemo(() => {
    const map = new Map<number, { elapsedSec: number; baselineP95?: number; hardenedP95?: number }>();
    for (const pt of baselineTel) {
      map.set(pt.elapsedSec, { ...(map.get(pt.elapsedSec) ?? { elapsedSec: pt.elapsedSec }), baselineP95: pt.p95 });
    }
    for (const pt of hardenedTel) {
      map.set(pt.elapsedSec, { ...(map.get(pt.elapsedSec) ?? { elapsedSec: pt.elapsedSec }), hardenedP95: pt.p95 });
    }
    return [...map.values()].sort((a, b) => a.elapsedSec - b.elapsedSec);
  }, [baselineTel, hardenedTel]);

  const slo = analytics?.slo;
  const p95Target = schedule.slo?.p95TargetMs ?? slo?.p95TargetMs ?? 150;
  const runSummary = (selectedRun?.summary ?? null) as {
    autoAborted?: boolean;
    breakingPointRps?: number | null;
    autoAbortReason?: string | null;
    workerCount?: number;
    mergedHistogram?: {
      workerCount: number;
      totalCount: number;
      p50: number;
      p95: number;
      p99: number;
      p999: number;
    };
  } | null;
  const isAutoAborted =
    Boolean(runSummary?.autoAborted) || selectedRun?.exitReason === 'auto_aborted';
  const adaptiveCfg = schedule.adaptiveRamp ?? {
    enabled: false,
    startRps: 10,
    stepRps: 15,
    stepSeconds: 3,
    maxRps: 120,
    maxBurnRate: 14.4,
    maxP99Ms: 250,
    availabilityTargetPct: 99.0
  };

  // Determine Pinned Golden Baseline run + aligned telemetry
  const baselineCandidateRun = useMemo(() => {
    if (baselineRunIdOverride) {
      return runs.find((r) => r.id === baselineRunIdOverride) ?? null;
    }
    if (selectedComparison) {
      return runs.find((r) => r.id === selectedComparison.baselineRunId) ?? null;
    }
    return runs.find((r) => r.mode === 'baseline') ?? null;
  }, [baselineRunIdOverride, selectedComparison, runs]);

  const activeTargetUrl = useMemo(() => {
    const t = targets.find((x) => x.id === selectedRun?.targetId);
    return t?.baseUrl ?? '';
  }, [targets, selectedRun?.targetId]);
  const targetIs4001 = activeTargetUrl.includes('4001') || !activeTargetUrl.includes('4002');
  const targetIs4002 = activeTargetUrl.includes('4002');

  const swimlaneVerdict = useMemo<'PASS' | 'REGRESSION'>(() => {
    if (isAutoAborted) return 'REGRESSION';
    const bP95 = baselineTel.length > 0 ? baselineTel.reduce((a, p) => a + p.p95, 0) / baselineTel.length : null;
    const dP95 = telemetry.length > 0 ? telemetry.reduce((a, p) => a + p.p95, 0) / telemetry.length : null;
    const dErr = analytics?.overallErrorRate ?? 0;
    const bErr = selectedComparison?.deltas.baselineErrorRate ?? 0;
    if (dErr > Math.max(0.02, bErr + 0.01)) return 'REGRESSION';
    if (bP95 !== null && dP95 !== null && bP95 > 0 && dP95 > bP95 * 1.25 && dP95 > p95Target) return 'REGRESSION';
    if ((analytics?.slo?.burnRate ?? 0) > 1.5) return 'REGRESSION';
    return 'PASS';
  }, [isAutoAborted, baselineTel, telemetry, analytics, selectedComparison, p95Target]);

  const scrubSnapshot = useMemo(() => {
    if (!scrubbedPoint) return null;
    const errs =
      scrubbedPoint.err5xx +
      scrubbedPoint.timeouts +
      scrubbedPoint.connResets +
      scrubbedPoint.badJson +
      scrubbedPoint.err429;
    const errRate = scrubbedPoint.sent > 0 ? errs / scrubbedPoint.sent : 0;
    const availTarget = selectedRun?.scheduleConfig?.slo?.availabilityTargetPct ?? schedule.slo?.availabilityTargetPct ?? 99.0;
    const budget = Math.max(0.0001, (100 - availTarget) / 100);
    const burnRate = errRate / budget;

    const rChaos = selectedRun?.chaosConfig;
    const rSched = selectedRun?.scheduleConfig;
    const inSpikeWindow =
      !rChaos?.spikeOnlyFaults ||
      rSched?.profile !== 'spike' ||
      (scrubbedPoint.elapsedSec >= (rSched.spikeStartSec ?? 0) &&
        scrubbedPoint.elapsedSec < (rSched.spikeStartSec ?? 0) + (rSched.spikeDurationSec ?? 5));
    const abortedAlready =
      isAutoAborted &&
      telemetry.length > 0 &&
      scrubbedPoint.elapsedSec >= telemetry[telemetry.length - 1].elapsedSec;

    const activeFaultSummary: string[] = [];
    if (rChaos && inSpikeWindow && !abortedAlready) {
      if (rChaos.error5xxRate > 0) activeFaultSummary.push(`${Math.round(rChaos.error5xxRate * 100)}% 5xx`);
      if (rChaos.jitterRange && rChaos.jitterRange.maxMs > 0) {
        activeFaultSummary.push(`jitter ${rChaos.jitterRange.minMs}–${rChaos.jitterRange.maxMs}ms`);
      } else if (rChaos.latencyMs > 0 || rChaos.jitterMs > 0) {
        activeFaultSummary.push(`${rChaos.latencyMs}ms ±${rChaos.jitterMs}ms`);
      }
      if (rChaos.malformedJsonRate > 0) activeFaultSummary.push(`${Math.round(rChaos.malformedJsonRate * 100)}% badJSON`);
      if (rChaos.connectionResetRate > 0) activeFaultSummary.push(`${Math.round(rChaos.connectionResetRate * 100)}% drop`);
    }

    return {
      errRate,
      burnRate,
      errs,
      workerCount: runSummary?.mergedHistogram?.workerCount ?? runSummary?.workerCount ?? 1,
      activeFaultSummary: abortedAlready
        ? ['CLEARED (AUTO_ABORT)']
        : activeFaultSummary.length > 0
          ? activeFaultSummary
          : ['none'],
      placement: rChaos?.faultPlacement ?? 'upstream'
    };
  }, [scrubbedPoint, selectedRun, schedule.slo, isAutoAborted, telemetry, runSummary]);

  const linkedLedgerEntry = useMemo(() => {
    if (selectedRun) {
      const match = ledgerEntries.find((e) => String(e.payload.runId ?? '') === selectedRun.id);
      if (match) return match;
    }
    return ledgerEntries[0] ?? null;
  }, [ledgerEntries, selectedRun]);

  const baselineAtElapsed = useCallback(
    (elapsedSec: number) => {
      if (baselineTel.length === 0) return null;
      return baselineTel.reduce((best, pt) =>
        Math.abs(pt.elapsedSec - elapsedSec) < Math.abs(best.elapsedSec - elapsedSec) ? pt : best
      );
    },
    [baselineTel]
  );

  const handleAddTargetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTargetErr(null);
    try {
      await onCreateTarget({
        name: newTargetName.trim() || 'Local Target',
        baseUrl: newTargetUrl.trim(),
        method: 'GET',
        expectJson: true
      });
      setNewTargetName('');
    } catch (err) {
      setTargetErr(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="console-shell">
      {/* 1. Slim Top Bar */}
      <header className="console-topbar">
        <button type="button" className="console-brand" onClick={onGoHome} title="Back to Brownout home">
          <GaugeMark size={18} needleColor="#CF5555" />
          <span>Brownout</span>
        </button>

        <nav className="console-tabs" aria-label="Console views">
          {(['timeline', 'swimlanes', 'diff', 'ledger', 'control'] as ConsoleTab[]).map((t) => (
            <button
              key={t}
              type="button"
              className={`console-tab ${tab === t ? 'active' : ''}`}
              onClick={() => onChangeTab(t)}
            >
              {t === 'timeline'
                ? 'Timeline'
                : t === 'swimlanes'
                  ? 'Swimlanes'
                  : t === 'diff'
                    ? 'Diff'
                    : t === 'ledger'
                      ? 'Ledger'
                      : 'Control'}
            </button>
          ))}
        </nav>

        <div className="console-topbar-right">
          <span className={`console-live-pill ${wsConnected ? '' : 'offline'}`}>
            <span className="console-live-dot" aria-hidden="true" />
            {wsConnected ? 'Live' : 'Offline'}
          </span>
          <button
            type="button"
            className="console-abort-btn"
            disabled={abortingAll}
            onClick={onAbortAll}
            aria-label="Abort all active faults and running drills"
            title="Emergency kill switch: POST /api/faults/abort-all"
          >
            {abortingAll ? 'Aborting…' : justAborted ? 'Aborted' : 'Abort All'}
          </button>
        </div>
      </header>

      <main className="console-body">
        {/* Editorial Console Header */}
        <div className="console-eyebrow">
          <span>
            DRILL JOURNAL · {health?.engineMode === 'cpp' ? 'C++20 ENGINE' : 'NODE FALLBACK'}
            {activeAbStatus ? ` · A/B ${activeAbStatus.toUpperCase()}` : ''}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select
              className="console-select"
              value={selectedRun?.id ?? ''}
              onChange={(e) => {
                setScrubIdx(null);
                onSelectRun(e.target.value);
              }}
              aria-label="Select drill run"
            >
              {runs.length === 0 && <option value="">No drills yet</option>}
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label} ({r.mode} · {r.status})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="console-btn console-btn-primary"
              disabled={isBusy || !selectedTargetId}
              onClick={onLaunchAbSpike}
            >
              {isBusy ? 'Running…' : 'Run A/B Spike'}
            </button>
          </div>
        </div>

        <h1 className="console-title">{formatTodayHeading()}</h1>
        <p className="console-summary">
          <strong>{overview?.stats.totalRequestsTested.toLocaleString() ?? 0}</strong> requests tested ·{' '}
          <strong>{runs.length}</strong> recorded drills ·{' '}
          <strong>{targets.length}</strong> targets
          {selectedRun && (
            <>
              {' '}· inspecting <strong>{selectedRun.id}</strong> (seed{' '}
              <strong>{selectedRun.seed ?? 'random'}</strong>)
            </>
          )}
        </p>

        {/* 2. Time Scrubber Bar */}
        <section className="scrubber-box" aria-label="Drill time scrubber">
          <div className="scrubber-top">
            <div className="scrubber-field">
              <label htmlFor="scrub-date">Date</label>
              <input
                id="scrub-date"
                type="date"
                className="console-input"
                value={scrubDate}
                onChange={(e) => setScrubDate(e.target.value)}
              />
            </div>
            <div className="scrubber-field">
              <label htmlFor="scrub-time">Time</label>
              <input
                id="scrub-time"
                type="time"
                className="console-input"
                value={scrubTime || (scrubbedPoint ? formatClock(scrubbedPoint.tsMs).slice(0, 5) : '')}
                onChange={(e) => setScrubTime(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="console-btn"
              onClick={() => {
                setScrubIdx(null);
                setScrubTime('');
              }}
            >
              Now
            </button>
            <span className="mono status-muted" style={{ fontSize: 11, marginLeft: 'auto' }}>
              {scrubbedPoint ? `t=${scrubbedPoint.elapsedSec}s` : 'No telemetry'}
            </span>
          </div>

          <div className="console-slider-row">
            <span className="mono status-muted" style={{ fontSize: 11 }}>Scrub</span>
            <input
              type="range"
              className="console-range"
              aria-label="Scrub drill elapsed second"
              min={0}
              max={Math.max(0, telemetry.length - 1)}
              value={effectiveIdx >= 0 ? effectiveIdx : 0}
              disabled={telemetry.length === 0}
              onChange={(e) => setScrubIdx(Number(e.target.value))}
            />
            <span className="mono status-muted" style={{ fontSize: 11 }}>
              {scrubIdx === null ? 'Now' : `${scrubbedPoint?.elapsedSec ?? 0}s`}
            </span>
          </div>

          {scrubbedPoint && scrubSnapshot && (
            <>
              <div className="scrubber-readout">
                <div>
                  <div className="readout-label">p50 / p95 / p99 / p99.9</div>
                  <div className="readout-val">
                    {scrubbedPoint.p50.toFixed(1)} /{' '}
                    <span className={scrubbedPoint.p95 > p95Target ? 'status-err' : 'status-warn'}>
                      {scrubbedPoint.p95.toFixed(1)}
                    </span>{' '}
                    / {scrubbedPoint.p99.toFixed(1)} / {scrubbedPoint.p999.toFixed(1)}ms
                  </div>
                </div>
                <div>
                  <div className="readout-label">Error Rate / Burn</div>
                  <div className="readout-val">
                    <span className={scrubSnapshot.errRate >= 0.05 ? 'status-err' : scrubSnapshot.errRate > 0 ? 'status-warn' : 'status-ok'}>
                      {(scrubSnapshot.errRate * 100).toFixed(2)}%
                    </span>{' '}
                    /{' '}
                    <span className={scrubSnapshot.burnRate > 1.5 ? 'status-err' : 'status-ok'}>
                      {scrubSnapshot.burnRate.toFixed(2)}x
                    </span>
                  </div>
                </div>
                <div>
                  <div className="readout-label">Breaker / Workers</div>
                  <div className="readout-val">
                    <span
                      className={
                        scrubbedPoint.breakerState === 'OPEN'
                          ? 'status-err'
                          : scrubbedPoint.breakerState === 'HALF_OPEN'
                            ? 'status-warn'
                            : 'status-ok'
                      }
                    >
                      {scrubbedPoint.breakerState}
                    </span>{' '}
                    · w={scrubSnapshot.workerCount}
                  </div>
                </div>
                <div>
                  <div className="readout-label">Cache / Queue Lag</div>
                  <div className="readout-val">
                    {scrubbedPoint.cacheHits} hits · {scrubbedPoint.queueLagMsP95.toFixed(1)}ms
                  </div>
                </div>
              </div>
              <div className="scrubber-fault-bar">
                <span className="mono status-muted" style={{ fontSize: 10 }}>
                  ACTIVE FAULTS @ t={scrubbedPoint.elapsedSec}s ({scrubSnapshot.placement}):
                </span>
                {scrubSnapshot.activeFaultSummary.map((f) => (
                  <span
                    key={f}
                    className={`scrubber-fault-chip ${f === 'none' ? 'idle' : f.includes('ABORT') ? 'ok' : 'hot'}`}
                  >
                    {f}
                  </span>
                ))}
              </div>
            </>
          )}
        </section>

        {/* Breaking Point / AUTO_ABORT & Merged HDR Strip */}
        {(isAutoAborted || runSummary?.mergedHistogram) && (
          <div className="phase3-strip">
            {isAutoAborted && (
              <div className="breaking-point-banner" role="status">
                <span className="bql-badge fail">AUTO_ABORT</span>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--console-ink)' }}>
                  Breaking Point:{' '}
                  <strong>{runSummary?.breakingPointRps ?? '—'} RPS</strong>
                  {runSummary?.autoAbortReason ? ` · ${runSummary.autoAbortReason}` : ''}
                </span>
              </div>
            )}
            {runSummary?.mergedHistogram && (
              <div className="hdr-receipt-chip">
                <span className="mono status-muted">HDR MERGED</span>
                <span className="mono">
                  workers={runSummary.mergedHistogram.workerCount} · n={runSummary.mergedHistogram.totalCount}
                </span>
                <span className="mono" style={{ color: 'var(--console-ink)' }}>
                  p50 {runSummary.mergedHistogram.p50.toFixed(1)} · p95{' '}
                  {runSummary.mergedHistogram.p95.toFixed(1)} · p99{' '}
                  {runSummary.mergedHistogram.p99.toFixed(1)} · p99.9{' '}
                  {runSummary.mergedHistogram.p999.toFixed(1)}ms
                </span>
              </div>
            )}
          </div>
        )}

        {/* Live mid-run fault bar */}
        {activeRunId && (
          <div className="console-panel" style={{ padding: '12px 18px', borderColor: 'rgba(207, 85, 85, 0.35)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <span className="mono" style={{ fontSize: 11, color: '#E38484' }}>
                ACTIVE DRILL · {activeRunId}
              </span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="console-btn console-btn-red" onClick={() => onLiveChaosPatch({ error5xxRate: 0.65, spikeOnlyFaults: false })}>
                  Inject 65% 5xx
                </button>
                <button type="button" className="console-btn" onClick={() => onLiveChaosPatch({ latencyMs: 250, jitterMs: 80, spikeOnlyFaults: false })}>
                  +250ms Latency
                </button>
                <button type="button" className="console-btn console-btn-green" onClick={() => onLiveChaosPatch({ error5xxRate: 0, latencyMs: 0, jitterMs: 0, connectionResetRate: 0, malformedJsonRate: 0 })}>
                  Heal Upstream
                </button>
                <button type="button" className="console-btn" onClick={onStopRun}>
                  Stop Drill
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── TAB 1: TIMELINE ───────────────────────────────────────────────── */}
        {tab === 'timeline' && (
          <>
            <div className="journal-list">
              {timelineEntries.length === 0 ? (
                <div style={{ padding: '40px 0', color: 'var(--console-muted)', fontSize: 13 }}>
                  No drill events yet. Switch to <button type="button" className="journal-inspect" onClick={() => onChangeTab('control')}>Control</button> or click <strong>Run A/B Spike</strong> to record telemetry.
                </div>
              ) : (
                timelineEntries.map((entry) => {
                  const isScrubMatch =
                    scrubbedPoint && Math.abs(entry.elapsedSec - scrubbedPoint.elapsedSec) < 0.6;
                  const expanded = expandedId === entry.id;
                  return (
                    <div
                      key={entry.id}
                      className={`journal-row ${isScrubMatch ? 'scrub-active' : ''}`}
                    >
                      <div>
                        <div className="journal-time">{entry.clock}</div>
                        <button
                          type="button"
                          className="journal-inspect"
                          onClick={() => {
                            setInspectEntry(entry);
                            setExpandedId(expanded ? null : entry.id);
                          }}
                        >
                          Inspect
                        </button>
                      </div>

                      <div style={{ minWidth: 0 }}>
                        <div className="journal-desc">{entry.description}</div>
                        <div className="journal-sub">{entry.subline}</div>
                        {expanded && (
                          <div style={{ marginTop: 10 }}>
                            {(() => {
                              const matchingFindings = diagnoses.filter(
                                (d) =>
                                  d.detectedAtSecs.length === 0 ||
                                  d.detectedAtSecs.some((s) => Math.abs(s - entry.elapsedSec) < 0.6)
                              );
                              return matchingFindings.length > 0 ? (
                                <div style={{ marginBottom: 10 }}>
                                  <DiagnosticsCallout findings={matchingFindings} compact />
                                </div>
                              ) : null;
                            })()}
                            <pre className="journal-detail-drawer" style={{ margin: 0, overflowX: 'auto' }}>
                              {JSON.stringify(entry.rawDetails, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>

                      <span className={`journal-tag status-${entry.statusTone}`}>
                        {entry.statusText}
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            {/* Phase 2 Live: Ask / BQL Query & Assertion Bar */}
            <section className="console-panel bql-panel" style={{ marginTop: 22 }} aria-label="Ask BQL query bar">
              <div className="console-panel-head" style={{ marginBottom: 10 }}>
                <h2 className="console-panel-title">Ask / BQL</h2>
                <span className="mono status-muted" style={{ fontSize: 10.5 }}>
                  FIND / ASSERT · press <kbd className="kbd-key">/</kbd> or{' '}
                  <kbd className="kbd-key">Ctrl+K</kbd> to focus
                </span>
              </div>

              <form
                className="bql-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runBqlQuery();
                }}
              >
                <input
                  ref={bqlInputRef}
                  type="text"
                  className="console-input bql-input"
                  value={bqlInput}
                  onChange={(e) => setBqlInput(e.target.value)}
                  placeholder="ASSERT burn_rate < 1.5"
                  aria-label="BQL query or assertion"
                />
                <button
                  type="submit"
                  className="console-btn console-btn-primary"
                  disabled={bqlBusy || !bqlInput.trim()}
                >
                  {bqlBusy ? 'Running…' : 'Run BQL'}
                </button>
              </form>

              <div className="bql-presets">
                {BQL_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="bql-chip"
                    onClick={() => void runBqlQuery(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>

              {bqlResult && (
                <div
                  className={`bql-receipt ${
                    !bqlResult.ok
                      ? 'err'
                      : bqlResult.mode === 'assert'
                        ? bqlResult.passed
                          ? 'pass'
                          : 'fail'
                        : 'info'
                  }`}
                >
                  <div className="bql-receipt-head">
                    {!bqlResult.ok ? (
                      <span className="bql-badge err">SYNTAX ERROR</span>
                    ) : bqlResult.mode === 'assert' ? (
                      <span className={`bql-badge ${bqlResult.passed ? 'pass' : 'fail'}`}>
                        {bqlResult.passed ? 'PASS' : 'FAIL'}
                      </span>
                    ) : (
                      <span className="bql-badge info">QUERY · {bqlResult.matches.length}</span>
                    )}
                    <span className="bql-receipt-text">
                      {bqlResult.error ?? bqlResult.summary}
                    </span>
                  </div>

                  {bqlResult.offendingTimestamps.length > 0 && (
                    <div className="bql-offending">
                      <span className="mono status-muted" style={{ fontSize: 10 }}>
                        OFFENDING:
                      </span>
                      {bqlResult.offendingTimestamps.slice(0, 8).map((ts) => (
                        <span key={ts} className="bql-ts-chip">
                          {ts.slice(11, 19)}Z
                        </span>
                      ))}
                      {bqlResult.offendingTimestamps.length > 8 && (
                        <span className="mono status-muted" style={{ fontSize: 10 }}>
                          +{bqlResult.offendingTimestamps.length - 8} more
                        </span>
                      )}
                    </div>
                  )}

                  {bqlResult.ok && bqlResult.matches.length > 0 && (
                    <div style={{ overflowX: 'auto', marginTop: 10 }}>
                      <table className="c-table">
                        <thead>
                          <tr>
                            <th>Run</th>
                            <th>Time</th>
                            <th>p95</th>
                            <th>p99</th>
                            <th>Err Rate</th>
                            <th>Burn</th>
                            <th>Breaker</th>
                          </tr>
                        </thead>
                        <tbody className="mono">
                          {bqlResult.matches.slice(0, 8).map((row, idx) => (
                            <tr key={`${String(row.run_id ?? row.id ?? idx)}-${idx}`}>
                              <td>{String(row.run_id ?? row.id ?? '—')}</td>
                              <td>{row.ts ? String(row.ts).slice(11, 19) : '—'}</td>
                              <td>{typeof row.p95 === 'number' ? `${row.p95.toFixed(1)}ms` : '—'}</td>
                              <td>{typeof row.p99 === 'number' ? `${row.p99.toFixed(1)}ms` : '—'}</td>
                              <td>
                                {typeof row.error_rate === 'number'
                                  ? `${(row.error_rate * 100).toFixed(2)}%`
                                  : '—'}
                              </td>
                              <td>
                                {typeof row.burn_rate === 'number' ? `${row.burn_rate.toFixed(2)}x` : '—'}
                              </td>
                              <td>{String(row.breaker_state ?? row.status ?? '—')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </section>
          </>
        )}

        {/* ── TAB 2: SWIMLANES ──────────────────────────────────────────────── */}
        {tab === 'swimlanes' && (
          <>
            <section className="console-panel">
              <div className="console-panel-head">
                <div>
                  <h2 className="console-panel-title">Baseline-vs-Drill Parallel Swimlanes</h2>
                  <div className="mono status-muted" style={{ fontSize: 10.5, marginTop: 3 }}>
                    Golden Baseline: {baselineCandidateRun?.id ?? 'none'} vs Drill: {selectedRun?.id ?? '—'} ·{' '}
                    {telemetry.length} aligned windows
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <select
                    className="console-select"
                    aria-label="Select pinned golden baseline"
                    value={baselineRunIdOverride || baselineCandidateRun?.id || ''}
                    onChange={(e) => setBaselineRunIdOverride(e.target.value)}
                  >
                    <option value="">Auto Golden Baseline</option>
                    {runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.id} · {r.label}
                      </option>
                    ))}
                  </select>
                  <span className={`bql-badge ${swimlaneVerdict === 'PASS' ? 'pass' : 'fail'}`}>
                    {swimlaneVerdict}
                  </span>
                </div>
              </div>

              {telemetry.length === 0 ? (
                <div style={{ color: 'var(--console-muted)', fontSize: 13 }}>
                  No telemetry windows recorded for this drill.
                </div>
              ) : (
                <div className="swimlane-axis-wrap">
                  {isAutoAborted && (
                    <div
                      className="auto-abort-marker"
                      style={{ left: 'calc(148px + (100% - 148px) * 0.96)' }}
                      title={`AUTO_ABORT · Breaking Point ${runSummary?.breakingPointRps ?? '—'} RPS`}
                    >
                      <span className="auto-abort-flag">
                        AUTO_ABORT · {runSummary?.breakingPointRps ?? '—'} RPS
                      </span>
                    </div>
                  )}

                  {/* Lane 1: Loadgen (RPS) */}
                  <div className="c-lane-wide">
                    <span className="c-lane-label">Loadgen (RPS)</span>
                    <div className="c-lane-track">
                      {telemetry.map((pt, idx) => {
                        const basePt = baselineTel[idx];
                        const rpsTitle = `t=${pt.elapsedSec}s: drill=${pt.sent} rps${basePt ? ` · baseline=${basePt.sent} rps` : ''}`;
                        const intensity = Math.min(1, Math.max(0.2, pt.sent / 90));
                        return (
                          <div
                            key={`lg-${pt.id}`}
                            className="c-lane-seg"
                            title={rpsTitle}
                            onClick={() => setScrubIdx(idx)}
                            style={{
                              flex: 1,
                              cursor: 'pointer',
                              background: pt.sent > 0 ? `rgba(239,238,234,${(0.25 + intensity * 0.55).toFixed(2)})` : 'transparent',
                              borderBottom: basePt ? '2px solid rgba(66,163,121,0.55)' : undefined
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>

                  {/* Lane 2: Proxy 3001 (Injected Faults) */}
                  <div className="c-lane-wide">
                    <span className="c-lane-label">Proxy 3001 (Faults)</span>
                    <div className="c-lane-track">
                      {telemetry.map((pt, idx) => {
                        const hasFaults =
                          pt.injectedFaults > 0 || pt.err5xx > 0 || pt.badJson > 0 || pt.connResets > 0;
                        const faultTags: string[] = [];
                        if (pt.err5xx > 0) faultTags.push(`5xx=${pt.err5xx}`);
                        if (pt.badJson > 0) faultTags.push(`badJSON=${pt.badJson}`);
                        if (pt.connResets > 0) faultTags.push(`drop=${pt.connResets}`);
                        const jr = selectedRun?.chaosConfig?.jitterRange;
                        if (jr && jr.maxMs > 0 && hasFaults) faultTags.push(`jitter=${jr.minMs}-${jr.maxMs}ms`);
                        return (
                          <div
                            key={`px-${pt.id}`}
                            className="c-lane-seg"
                            title={`t=${pt.elapsedSec}s: ${faultTags.length > 0 ? faultTags.join(', ') : pt.cacheHits > 0 ? `cacheHits=${pt.cacheHits}` : 'passthrough'} · breaker=${pt.breakerState}`}
                            onClick={() => setScrubIdx(idx)}
                            style={{
                              flex: 1,
                              cursor: 'pointer',
                              background:
                                pt.breakerState === 'OPEN'
                                  ? 'rgba(207,85,85,0.78)'
                                  : pt.breakerState === 'HALF_OPEN'
                                    ? 'rgba(214,144,54,0.72)'
                                    : hasFaults
                                      ? 'rgba(214,144,54,0.5)'
                                      : pt.cacheHits > 0
                                        ? 'rgba(66,163,121,0.58)'
                                        : 'rgba(255,255,255,0.08)'
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>

                  {/* Lane 3: Upstream 4001 */}
                  <div className="c-lane-wide">
                    <span className="c-lane-label">Upstream 4001</span>
                    <div className="c-lane-track">
                      {telemetry.map((pt, idx) => {
                        const faults = pt.err5xx + pt.connResets + pt.badJson + pt.timeouts;
                        return (
                          <div
                            key={`u1-${pt.id}`}
                            className="c-lane-seg"
                            title={`t=${pt.elapsedSec}s (4001): ${targetIs4001 ? `p95=${pt.p95.toFixed(1)}ms, errs=${faults}` : 'idle'}`}
                            onClick={() => setScrubIdx(idx)}
                            style={{
                              flex: 1,
                              cursor: 'pointer',
                              background: !targetIs4001
                                ? 'rgba(255,255,255,0.04)'
                                : faults > 0
                                  ? 'rgba(207,85,85,0.72)'
                                  : 'rgba(66,163,121,0.28)'
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>

                  {/* Lane 4: Upstream 4002 */}
                  <div className="c-lane-wide" style={{ borderBottom: 'none' }}>
                    <span className="c-lane-label">Upstream 4002</span>
                    <div className="c-lane-track">
                      {telemetry.map((pt, idx) => {
                        const faults = pt.err5xx + pt.connResets + pt.badJson + pt.timeouts;
                        return (
                          <div
                            key={`u2-${pt.id}`}
                            className="c-lane-seg"
                            title={`t=${pt.elapsedSec}s (4002): ${targetIs4002 ? `p95=${pt.p95.toFixed(1)}ms, errs=${faults}` : 'idle'}`}
                            onClick={() => setScrubIdx(idx)}
                            style={{
                              flex: 1,
                              cursor: 'pointer',
                              background: !targetIs4002
                                ? 'rgba(255,255,255,0.04)'
                                : faults > 0
                                  ? 'rgba(207,85,85,0.72)'
                                  : 'rgba(66,163,121,0.28)'
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>

                  <div className="swimlane-axis-ticks mono">
                    <span>t=0s</span>
                    <span>t={Math.round(telemetry[Math.floor(telemetry.length / 2)]?.elapsedSec ?? 0)}s</span>
                    <span>t={telemetry[telemetry.length - 1]?.elapsedSec ?? 0}s</span>
                  </div>
                  <div className="mono status-muted" style={{ fontSize: 10.5, marginTop: 10 }}>
                    <span className="status-ok">■</span> healthy / cache ·{' '}
                    <span className="status-warn">■</span> fault window / jitter / half-open ·{' '}
                    <span className="status-err">■</span> breaker open / upstream error · click any cell to scrub Time Machine
                  </div>
                </div>
              )}
            </section>

            <section className="console-panel">
              <div className="console-panel-head">
                <h2 className="console-panel-title">Latency Percentiles vs SLO</h2>
                <span className="mono status-muted" style={{ fontSize: 11 }}>
                  SLO p95 ≤ {p95Target}ms
                </span>
              </div>
              {telemetry.length === 0 ? (
                <div style={{ color: 'var(--console-muted)', fontSize: 13 }}>Waiting for samples…</div>
              ) : (
                <div style={{ width: '100%', height: 240 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={telemetry}>
                      <CartesianGrid stroke="rgba(255,255,255,0.06)" strokeDasharray="3 3" />
                      <XAxis dataKey="elapsedSec" stroke="#6F6D66" fontSize={10.5} tickFormatter={(v) => `${v}s`} />
                      <YAxis stroke="#6F6D66" fontSize={10.5} tickFormatter={(v) => `${v}ms`} />
                      <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                      <ReferenceLine y={p95Target} stroke="#CF5555" strokeDasharray="4 4" strokeOpacity={0.65} />
                      <Line type="monotone" dataKey="p50" name="p50" stroke="#EFEEEA" strokeWidth={1.6} dot={false} isAnimationActive={false} />
                      <Line type="monotone" dataKey="p95" name="p95" stroke="#D69036" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                      <Line type="monotone" dataKey="p99" name="p99" stroke="#CF5555" strokeWidth={1.6} dot={false} isAnimationActive={false} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </section>

            {/* Phase 2 Live: Automated Failure-Mode Diagnostics */}
            <section className="console-panel" style={{ marginTop: 18 }}>
              <div className="console-panel-head">
                <h2 className="console-panel-title">Automated Failure-Mode Diagnostics</h2>
                <span className="mono status-muted" style={{ fontSize: 10.5 }}>
                  {diagnoses.length} finding(s) · persisted per drill
                </span>
              </div>
              <DiagnosticsCallout findings={diagnoses} />
            </section>
          </>
        )}

        {/* ── TAB 3: DIFF ───────────────────────────────────────────────────── */}
        {tab === 'diff' && (
          <>
            <section className="console-panel">
              <div className="console-panel-head">
                <h2 className="console-panel-title">Delta Receipts (A/B Comparisons)</h2>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  {comparisons.length > 0 && (
                    <select
                      className="console-select"
                      value={selectedComparison?.id ?? ''}
                      onChange={(e) => onSelectComparison(e.target.value)}
                    >
                      {comparisons.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.id} (seed {c.seed})
                        </option>
                      ))}
                    </select>
                  )}
                  {selectedComparison && (
                    <>
                      <a className="console-btn" href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=json`)} download={`${selectedComparison.id}.json`}>JSON</a>
                      <a className="console-btn" href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=markdown`)} download={`${selectedComparison.id}.md`}>MD</a>
                      <a className="console-btn" href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=csv`)} download={`${selectedComparison.id}.csv`}>CSV</a>
                    </>
                  )}
                </div>
              </div>

              {!selectedComparison ? (
                <div style={{ color: 'var(--console-muted)', fontSize: 13 }}>
                  No A/B comparisons saved yet. Click <strong>Run A/B Spike</strong> above to generate deterministic delta receipts.
                </div>
              ) : (
                <>
                  <table className="c-table">
                    <thead>
                      <tr>
                        <th>Metric</th>
                        <th>Baseline</th>
                        <th>Hardened</th>
                        <th>Delta</th>
                      </tr>
                    </thead>
                    <tbody className="mono">
                      <tr>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>p50 Latency</td>
                        <td>{selectedComparison.deltas.baselineP50.toFixed(1)}ms</td>
                        <td>{selectedComparison.deltas.hardenedP50.toFixed(1)}ms</td>
                        <td className={selectedComparison.deltas.deltaP50Ms <= 0 ? 'status-ok' : 'status-err'}>
                          {selectedComparison.deltas.deltaP50Ms > 0 ? '+' : ''}
                          {selectedComparison.deltas.deltaP50Ms.toFixed(1)}ms
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>p95 Latency</td>
                        <td>{selectedComparison.deltas.baselineP95.toFixed(1)}ms</td>
                        <td>{selectedComparison.deltas.hardenedP95.toFixed(1)}ms</td>
                        <td className={selectedComparison.deltas.deltaP95Ms <= 0 ? 'status-ok' : 'status-err'}>
                          {selectedComparison.deltas.deltaP95Ms > 0 ? '+' : ''}
                          {selectedComparison.deltas.deltaP95Ms.toFixed(1)}ms
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>p99 Latency</td>
                        <td>{selectedComparison.deltas.baselineP99.toFixed(1)}ms</td>
                        <td>{selectedComparison.deltas.hardenedP99.toFixed(1)}ms</td>
                        <td className={selectedComparison.deltas.deltaP99Ms <= 0 ? 'status-ok' : 'status-err'}>
                          {selectedComparison.deltas.deltaP99Ms > 0 ? '+' : ''}
                          {selectedComparison.deltas.deltaP99Ms.toFixed(1)}ms
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>Errors</td>
                        <td>{(selectedComparison.deltas.baselineErrorRate * 100).toFixed(2)}%</td>
                        <td>{(selectedComparison.deltas.hardenedErrorRate * 100).toFixed(2)}%</td>
                        <td className={selectedComparison.deltas.deltaErrorRate <= 0 ? 'status-ok' : 'status-err'}>
                          {(selectedComparison.deltas.deltaErrorRate * 100).toFixed(2)} pp
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>Cache Hit</td>
                        <td>{(selectedComparison.deltas.baselineCacheHitRate * 100).toFixed(1)}%</td>
                        <td>{(selectedComparison.deltas.hardenedCacheHitRate * 100).toFixed(1)}%</td>
                        <td className="status-ok">
                          +{((selectedComparison.deltas.hardenedCacheHitRate - selectedComparison.deltas.baselineCacheHitRate) * 100).toFixed(1)} pp
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>Retry Amp</td>
                        <td>{selectedComparison.deltas.baselineRetryAmplification.toFixed(2)}x</td>
                        <td>{selectedComparison.deltas.hardenedRetryAmplification.toFixed(2)}x</td>
                        <td className={selectedComparison.deltas.hardenedRetryAmplification <= 1.6 ? 'status-ok' : 'status-warn'}>
                          {(selectedComparison.deltas.hardenedRetryAmplification - selectedComparison.deltas.baselineRetryAmplification).toFixed(2)}x
                        </td>
                      </tr>
                    </tbody>
                  </table>

                  {diffOverlay.length > 0 && (
                    <div style={{ width: '100%', height: 210, marginTop: 20 }}>
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={diffOverlay}>
                          <CartesianGrid stroke="rgba(255,255,255,0.06)" strokeDasharray="3 3" />
                          <XAxis dataKey="elapsedSec" stroke="#6F6D66" fontSize={10.5} tickFormatter={(v) => `${v}s`} />
                          <YAxis stroke="#6F6D66" fontSize={10.5} tickFormatter={(v) => `${v}ms`} />
                          <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                          <Line type="monotone" dataKey="baselineP95" name="Baseline p95" stroke="#CF5555" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                          <Line type="monotone" dataKey="hardenedP95" name="Hardened p95" stroke="#42A379" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                        </LineChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </>
              )}
            </section>

            {/* Compare any two historical runs */}
            <section className="console-panel">
              <div className="console-panel-head">
                <h2 className="console-panel-title">Compare Any Two Runs</h2>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <select className="console-select" value={pairA} onChange={(e) => setPairA(e.target.value)}>
                  <option value="">Select baseline run…</option>
                  {runs.map((r) => <option key={r.id} value={r.id}>{r.id} · {r.label}</option>)}
                </select>
                <select className="console-select" value={pairB} onChange={(e) => setPairB(e.target.value)}>
                  <option value="">Select hardened run…</option>
                  {runs.map((r) => <option key={r.id} value={r.id}>{r.id} · {r.label}</option>)}
                </select>
                <button
                  type="button"
                  className="console-btn console-btn-primary"
                  disabled={!pairA || !pairB || pairA === pairB}
                  onClick={() => onComparePair(pairA, pairB)}
                >
                  Compute Diff
                </button>
              </div>
            </section>

            {/* Diagnostics comparison inside Drill Diffs */}
            {selectedComparison && (
              <section className="console-panel">
                <div className="console-panel-head">
                  <h2 className="console-panel-title">Failure-Mode Diagnostics (Baseline vs Hardened)</h2>
                </div>
                <div className="control-grid">
                  <div>
                    <div className="phase2-label" style={{ marginBottom: 8 }}>
                      BASELINE · {selectedComparison.baselineRunId}
                    </div>
                    <DiagnosticsCallout
                      findings={baselineDiagnoses}
                      emptyLabel="No failure modes flagged on baseline."
                    />
                  </div>
                  <div>
                    <div className="phase2-label" style={{ marginBottom: 8 }}>
                      HARDENED · {selectedComparison.hardenedRunId}
                    </div>
                    <DiagnosticsCallout
                      findings={hardenedDiagnoses}
                      emptyLabel="No failure modes flagged on hardened run."
                    />
                  </div>
                </div>
              </section>
            )}

            {/* Live Hash-Chained Drill Ledger preview link */}
            <div className="phase2-slot" style={{ borderStyle: 'solid' }}>
              <div>
                <div className="phase2-label">Drill Ledger · SHA-256 Chain</div>
                <div style={{ fontSize: 12.5, color: 'var(--console-secondary)', marginTop: 3 }}>
                  {ledgerVerification ? (
                    <>
                      <span className={ledgerVerification.valid ? 'status-ok' : 'status-err'}>
                        ● {ledgerVerification.valid ? 'verified' : `broken at #${ledgerVerification.brokenAtId}`}
                      </span>{' '}
                      · <span className="mono">{ledgerVerification.chainLength}</span> append-only entries · head{' '}
                      <span className="mono">{ledgerVerification.headHash.slice(0, 12)}…</span>
                    </>
                  ) : (
                    'Tamper-evident append-only SHA-256 receipt ledger.'
                  )}
                </div>
              </div>
              <button
                type="button"
                className="console-btn"
                onClick={() => onChangeTab('ledger')}
              >
                Open Ledger
              </button>
            </div>
          </>
        )}

        {/* ── TAB 4: LEDGER (Hash-Chained Append-Only Receipts) ─────────────── */}
        {tab === 'ledger' && (
          <section className="console-panel">
            <div className="console-panel-head">
              <div>
                <h2 className="console-panel-title">Tamper-Evident Drill Ledger</h2>
                <div className="mono status-muted" style={{ fontSize: 10.5, marginTop: 3 }}>
                  append-only SQLite table · SHA-256 prev_hash → curr_hash chain
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select
                  className="console-select"
                  value={ledgerFilter}
                  aria-label="Filter ledger by event type"
                  onChange={(e) => {
                    setLedgerOffset(0);
                    setLedgerFilter(e.target.value);
                  }}
                >
                  {LEDGER_EVENT_TYPES.map((ev) => (
                    <option key={ev || 'all'} value={ev}>
                      {ev || 'All event types'}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="console-btn"
                  disabled={ledgerBusy}
                  onClick={() => void refreshLedger(ledgerOffset, ledgerFilter)}
                >
                  {ledgerBusy ? 'Verifying…' : 'Verify Chain'}
                </button>
              </div>
            </div>

            {ledgerVerification && (
              <div
                className={`ledger-verify-bar ${ledgerVerification.valid ? 'valid' : 'broken'}`}
              >
                <span className={ledgerVerification.valid ? 'status-ok' : 'status-err'}>
                  ● {ledgerVerification.valid ? 'verified' : `broken at #${ledgerVerification.brokenAtId}`}
                </span>
                <span className="mono status-muted">
                  length={ledgerVerification.chainLength}
                </span>
                <span className="mono" style={{ color: 'var(--console-ink)' }}>
                  head={ledgerVerification.headHash.slice(0, 16)}…
                </span>
                <button
                  type="button"
                  className="console-btn"
                  style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: 11 }}
                  onClick={() => {
                    void navigator.clipboard?.writeText(ledgerVerification.headHash);
                    setCopiedHash(true);
                    window.setTimeout(() => setCopiedHash(false), 1600);
                  }}
                >
                  {copiedHash ? 'Copied' : 'Copy head hash'}
                </button>
              </div>
            )}

            <div style={{ overflowX: 'auto' }}>
              <table className="c-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Timestamp</th>
                    <th>Event</th>
                    <th>Payload</th>
                    <th>prev_hash</th>
                    <th>curr_hash</th>
                  </tr>
                </thead>
                <tbody className="mono">
                  {ledgerEntries.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ color: 'var(--console-muted)', fontFamily: 'var(--font-sans)' }}>
                        No ledger entries matching filter.
                      </td>
                    </tr>
                  ) : (
                    ledgerEntries.map((entry) => (
                      <tr key={entry.id}>
                        <td>#{entry.id}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{entry.ts.replace('T', ' ').slice(0, 19)}Z</td>
                        <td>
                          <span className="ledger-event-pill">{entry.eventType}</span>
                        </td>
                        <td
                          style={{
                            maxWidth: 320,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            color: 'var(--console-secondary)'
                          }}
                          title={entry.payloadJson}
                        >
                          {entry.payloadJson}
                        </td>
                        <td style={{ color: 'var(--console-muted)' }} title={entry.prevHash}>
                          {entry.prevHash.slice(0, 10)}…
                        </td>
                        <td style={{ color: 'var(--console-ink)' }} title={entry.currHash}>
                          {entry.currHash.slice(0, 10)}…
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="ledger-pager">
              <span className="mono status-muted" style={{ fontSize: 11 }}>
                Showing {ledgerTotal === 0 ? 0 : ledgerOffset + 1}–{Math.min(ledgerTotal, ledgerOffset + ledgerEntries.length)} of {ledgerTotal}
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="console-btn"
                  disabled={ledgerOffset === 0 || ledgerBusy}
                  onClick={() => setLedgerOffset(Math.max(0, ledgerOffset - ledgerLimit))}
                >
                  Prev
                </button>
                <button
                  type="button"
                  className="console-btn"
                  disabled={ledgerOffset + ledgerLimit >= ledgerTotal || ledgerBusy}
                  onClick={() => setLedgerOffset(ledgerOffset + ledgerLimit)}
                >
                  Next
                </button>
              </div>
            </div>
          </section>
        )}

        {/* ── TAB 5: CONTROL ────────────────────────────────────────────────── */}
        {tab === 'control' && (
          <>
            <div className="control-grid">
              <section className="console-panel">
                <div className="console-panel-head">
                  <h2 className="console-panel-title">Fault Control Drawer</h2>
                  <span className="mono status-muted" style={{ fontSize: 10.5 }}>flat · no auto-magic</span>
                </div>

                <div className="control-field">
                  <label htmlFor="ctrl-target"><span>Target (4001 / 4002)</span></label>
                  <select
                    id="ctrl-target"
                    className="console-select"
                    value={selectedTargetId}
                    onChange={(e) => onSelectTarget(e.target.value)}
                  >
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>{t.name} ({t.baseUrl})</option>
                    ))}
                  </select>
                </div>

                <div className="control-row">
                  <div className="control-field">
                    <label htmlFor="ctrl-label"><span>Drill Label</span></label>
                    <input
                      id="ctrl-label"
                      type="text"
                      className="console-input"
                      value={runLabel}
                      onChange={(e) => onChangeLabel(e.target.value)}
                    />
                  </div>
                  <div className="control-field">
                    <label htmlFor="ctrl-seed"><span>PRNG Seed</span></label>
                    <input
                      id="ctrl-seed"
                      type="number"
                      className="console-input"
                      value={seed}
                      onChange={(e) => onChangeSeed(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                    />
                  </div>
                </div>

                <div className="control-row">
                  <div className="control-field">
                    <label htmlFor="ctrl-placement"><span>Fault Placement</span></label>
                    <select
                      id="ctrl-placement"
                      className="console-select"
                      value={chaos.faultPlacement}
                      onChange={(e) => onChangeChaos({ ...chaos, faultPlacement: e.target.value as 'upstream' | 'ingress' })}
                    >
                      <option value="upstream">Upstream (healable)</option>
                      <option value="ingress">Ingress (edge loss)</option>
                    </select>
                  </div>
                  <div className="control-field">
                    <label htmlFor="ctrl-profile"><span>Load Profile</span></label>
                    <select
                      id="ctrl-profile"
                      className="console-select"
                      value={schedule.profile}
                      onChange={(e) => onChangeSchedule({ ...schedule, profile: e.target.value as ScheduleConfig['profile'] })}
                    >
                      <option value="constant">Constant</option>
                      <option value="ramp">Ramp</option>
                      <option value="spike">Spike</option>
                      <option value="step">Step</option>
                    </select>
                  </div>
                </div>

                <div className="control-field">
                  <label><span>HTTP 5xx Error %</span><span>{Math.round(chaos.error5xxRate * 100)}%</span></label>
                  <input
                    type="range"
                    className="console-range"
                    min={0}
                    max={0.9}
                    step={0.01}
                    value={chaos.error5xxRate}
                    onChange={(e) => onChangeChaos({ ...chaos, error5xxRate: Number(e.target.value) })}
                  />
                </div>

                <div className="control-field">
                  <label><span>Latency Base (ms)</span><span>{chaos.latencyMs}ms</span></label>
                  <input
                    type="range"
                    className="console-range"
                    min={0}
                    max={500}
                    step={5}
                    value={chaos.latencyMs}
                    onChange={(e) => onChangeChaos({ ...chaos, latencyMs: Number(e.target.value) })}
                  />
                </div>

                <div className="control-field">
                  <label><span>Jitter Range (±ms)</span><span>{chaos.jitterMs}ms</span></label>
                  <input
                    type="range"
                    className="console-range"
                    min={0}
                    max={250}
                    step={5}
                    value={chaos.jitterMs}
                    onChange={(e) => onChangeChaos({ ...chaos, jitterMs: Number(e.target.value) })}
                  />
                </div>

                <div className="control-row">
                  <div className="control-field">
                    <label htmlFor="ctrl-jitter-min"><span>Jitter Min (ms)</span></label>
                    <input
                      id="ctrl-jitter-min"
                      type="number"
                      className="console-input"
                      min={0}
                      max={10000}
                      value={chaos.jitterRange?.minMs ?? 0}
                      onChange={(e) => {
                        const minMs = Math.max(0, Math.min(10000, Number(e.target.value) || 0));
                        const maxMs = Math.max(minMs, chaos.jitterRange?.maxMs ?? 0);
                        onChangeChaos({
                          ...chaos,
                          jitterRange: minMs === 0 && maxMs === 0 ? null : { minMs, maxMs }
                        });
                      }}
                    />
                  </div>
                  <div className="control-field">
                    <label htmlFor="ctrl-jitter-max"><span>Jitter Max (ms)</span></label>
                    <input
                      id="ctrl-jitter-max"
                      type="number"
                      className="console-input"
                      min={0}
                      max={10000}
                      value={chaos.jitterRange?.maxMs ?? 0}
                      onChange={(e) => {
                        const maxMs = Math.max(0, Math.min(10000, Number(e.target.value) || 0));
                        const minMs = Math.min(maxMs, chaos.jitterRange?.minMs ?? 0);
                        onChangeChaos({
                          ...chaos,
                          jitterRange: minMs === 0 && maxMs === 0 ? null : { minMs, maxMs }
                        });
                      }}
                    />
                  </div>
                </div>

                <div className="control-row">
                  <div className="control-field">
                    <label htmlFor="ctrl-badjson"><span>Malformed JSON %</span></label>
                    <input
                      id="ctrl-badjson"
                      type="number"
                      className="console-input"
                      min={0}
                      max={100}
                      value={Math.round(chaos.malformedJsonRate * 100)}
                      onChange={(e) => onChangeChaos({ ...chaos, malformedJsonRate: Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 100)) })}
                    />
                  </div>
                  <div className="control-field">
                    <label htmlFor="ctrl-rst"><span>Connection Drop %</span></label>
                    <input
                      id="ctrl-rst"
                      type="number"
                      className="console-input"
                      min={0}
                      max={100}
                      value={Math.round(chaos.connectionResetRate * 100)}
                      onChange={(e) => onChangeChaos({ ...chaos, connectionResetRate: Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 100)) })}
                    />
                  </div>
                </div>

                {/* Adaptive RPS Ramp & Auto-Abort Controls */}
                <div className="adaptive-ramp-box">
                  <div className="console-toggle-row" style={{ borderTop: 'none', paddingTop: 0 }}>
                    <span style={{ fontWeight: 600, color: 'var(--console-ink)' }}>
                      Adaptive RPS Ramp &amp; Auto-Abort
                    </span>
                    <input
                      type="checkbox"
                      aria-label="Enable Adaptive RPS Ramp"
                      checked={adaptiveCfg.enabled}
                      onChange={() => {
                        const nextEnabled = !adaptiveCfg.enabled;
                        onChangeSchedule({
                          ...schedule,
                          profile: nextEnabled ? 'ramp' : schedule.profile,
                          adaptiveRamp: { ...adaptiveCfg, enabled: nextEnabled }
                        });
                      }}
                    />
                  </div>
                  {adaptiveCfg.enabled && (
                    <>
                      <div className="control-row" style={{ marginTop: 8 }}>
                        <div className="control-field">
                          <label htmlFor="ramp-start"><span>Start RPS</span></label>
                          <input
                            id="ramp-start"
                            type="number"
                            className="console-input"
                            min={1}
                            value={adaptiveCfg.startRps}
                            onChange={(e) =>
                              onChangeSchedule({
                                ...schedule,
                                profile: 'ramp',
                                adaptiveRamp: { ...adaptiveCfg, startRps: Math.max(1, Number(e.target.value) || 10) }
                              })
                            }
                          />
                        </div>
                        <div className="control-field">
                          <label htmlFor="ramp-step"><span>Step RPS</span></label>
                          <input
                            id="ramp-step"
                            type="number"
                            className="console-input"
                            min={1}
                            value={adaptiveCfg.stepRps}
                            onChange={(e) =>
                              onChangeSchedule({
                                ...schedule,
                                profile: 'ramp',
                                adaptiveRamp: { ...adaptiveCfg, stepRps: Math.max(1, Number(e.target.value) || 10) }
                              })
                            }
                          />
                        </div>
                        <div className="control-field">
                          <label htmlFor="ramp-sec"><span>Step Sec</span></label>
                          <input
                            id="ramp-sec"
                            type="number"
                            className="console-input"
                            min={0.5}
                            step={0.5}
                            value={adaptiveCfg.stepSeconds}
                            onChange={(e) =>
                              onChangeSchedule({
                                ...schedule,
                                profile: 'ramp',
                                adaptiveRamp: { ...adaptiveCfg, stepSeconds: Math.max(0.5, Number(e.target.value) || 3) }
                              })
                            }
                          />
                        </div>
                        <div className="control-field">
                          <label htmlFor="ramp-max"><span>Max RPS</span></label>
                          <input
                            id="ramp-max"
                            type="number"
                            className="console-input"
                            min={1}
                            value={adaptiveCfg.maxRps}
                            onChange={(e) =>
                              onChangeSchedule({
                                ...schedule,
                                profile: 'ramp',
                                adaptiveRamp: { ...adaptiveCfg, maxRps: Math.max(1, Number(e.target.value) || 120) }
                              })
                            }
                          />
                        </div>
                      </div>
                      <div className="control-row">
                        <div className="control-field">
                          <label htmlFor="ramp-burn"><span>Auto-Abort Burn Rate (x)</span></label>
                          <input
                            id="ramp-burn"
                            type="number"
                            step={0.5}
                            className="console-input"
                            value={adaptiveCfg.maxBurnRate ?? 14.4}
                            onChange={(e) =>
                              onChangeSchedule({
                                ...schedule,
                                profile: 'ramp',
                                adaptiveRamp: { ...adaptiveCfg, maxBurnRate: Math.max(0.5, Number(e.target.value) || 14.4) }
                              })
                            }
                          />
                        </div>
                        <div className="control-field">
                          <label htmlFor="ramp-p99"><span>Auto-Abort p99 (ms)</span></label>
                          <input
                            id="ramp-p99"
                            type="number"
                            className="console-input"
                            value={adaptiveCfg.maxP99Ms ?? 250}
                            onChange={(e) =>
                              onChangeSchedule({
                                ...schedule,
                                profile: 'ramp',
                                adaptiveRamp: { ...adaptiveCfg, maxP99Ms: Math.max(10, Number(e.target.value) || 250) }
                              })
                            }
                          />
                        </div>
                      </div>
                    </>
                  )}
                </div>

                <div className="control-row">
                  <div className="control-field">
                    <label htmlFor="ctrl-slo-avail"><span>SLO Availability %</span></label>
                    <input
                      id="ctrl-slo-avail"
                      type="number"
                      step={0.1}
                      className="console-input"
                      value={schedule.slo?.availabilityTargetPct ?? 99.0}
                      onChange={(e) =>
                        onChangeSchedule({
                          ...schedule,
                          slo: {
                            availabilityTargetPct: Math.max(50, Math.min(99.999, Number(e.target.value) || 99)),
                            p95TargetMs: schedule.slo?.p95TargetMs ?? 150
                          }
                        })
                      }
                    />
                  </div>
                  <div className="control-field">
                    <label htmlFor="ctrl-slo-p95"><span>Auto-Abort p95 (ms)</span></label>
                    <input
                      id="ctrl-slo-p95"
                      type="number"
                      className="console-input"
                      value={schedule.slo?.p95TargetMs ?? 150}
                      onChange={(e) =>
                        onChangeSchedule({
                          ...schedule,
                          slo: {
                            availabilityTargetPct: schedule.slo?.availabilityTargetPct ?? 99,
                            p95TargetMs: Math.max(10, Math.min(60000, Number(e.target.value) || 150))
                          }
                        })
                      }
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                  <button
                    type="button"
                    className="console-btn console-btn-primary"
                    disabled={isBusy || !selectedTargetId}
                    onClick={() => onLaunchRun('custom')}
                  >
                    {isBusy ? 'Running…' : 'Launch Drill'}
                  </button>
                  <button
                    type="button"
                    className="console-btn console-btn-green"
                    disabled={isBusy || !selectedTargetId}
                    onClick={onLaunchAbSpike}
                  >
                    Run A/B Spike
                  </button>
                  <button type="button" className="console-btn console-btn-red" onClick={onAbortAll}>
                    Abort All
                  </button>
                </div>
              </section>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                <section className="console-panel" style={{ marginBottom: 0 }}>
                  <div className="console-panel-head">
                    <h2 className="console-panel-title">Resilience Middleware &amp; Presets</h2>
                  </div>

                  <div className="console-toggle-row">
                    <span>Circuit Breaker (sliding window)</span>
                    <input
                      type="checkbox"
                      checked={resilience.circuitBreaker.enabled}
                      onChange={() =>
                        onChangeResilience({
                          ...resilience,
                          circuitBreaker: { ...resilience.circuitBreaker, enabled: !resilience.circuitBreaker.enabled }
                        })
                      }
                    />
                  </div>
                  <div className="console-toggle-row">
                    <span>Idempotency-Gated Retry Policy</span>
                    <input
                      type="checkbox"
                      checked={resilience.retryPolicy.enabled}
                      onChange={() =>
                        onChangeResilience({
                          ...resilience,
                          retryPolicy: { ...resilience.retryPolicy, enabled: !resilience.retryPolicy.enabled }
                        })
                      }
                    />
                  </div>
                  <div className="console-toggle-row">
                    <span>LRU Cache + Stale-on-Open</span>
                    <input
                      type="checkbox"
                      checked={resilience.cacheLayer.enabled}
                      onChange={() =>
                        onChangeResilience({
                          ...resilience,
                          cacheLayer: { ...resilience.cacheLayer, enabled: !resilience.cacheLayer.enabled }
                        })
                      }
                    />
                  </div>
                  <div className="console-toggle-row">
                    <span>Spike-Only Fault Surge</span>
                    <input
                      type="checkbox"
                      checked={chaos.spikeOnlyFaults}
                      onChange={() => onChangeChaos({ ...chaos, spikeOnlyFaults: !chaos.spikeOnlyFaults })}
                    />
                  </div>

                  <div className="mono status-muted" style={{ fontSize: 10, letterSpacing: '0.08em', margin: '14px 0 8px' }}>
                    PRESETS
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {SCENARIO_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="console-btn"
                        onClick={() => onApplyPreset(p, false)}
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                </section>

                <section className="console-panel" style={{ marginBottom: 0 }}>
                  <div className="console-panel-head">
                    <h2 className="console-panel-title">Allowlisted Targets</h2>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="console-btn" onClick={() => void onRegisterLocals()}>Add 4001/4002</button>
                      <button type="button" className="console-btn" onClick={() => void onPingAll()}>Ping All</button>
                    </div>
                  </div>
                  <table className="c-table">
                    <tbody>
                      {targets.map((t) => {
                        const ping = pingResults[t.id];
                        return (
                          <tr key={t.id}>
                            <td className="mono" style={{ fontSize: 11.5 }}>{t.baseUrl}</td>
                            <td className={`mono ${!ping ? 'status-muted' : ping.reachable ? 'status-ok' : 'status-err'}`} style={{ fontSize: 11 }}>
                              {!ping ? 'unchecked' : ping.reachable ? `${ping.statusCode} · ${ping.rttMs}ms` : 'down'}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <button type="button" className="console-btn" style={{ padding: '3px 8px', fontSize: 11 }} onClick={() => void onPingTarget(t.id)}>
                                Ping
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>

                  <form onSubmit={handleAddTargetSubmit} style={{ marginTop: 12, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      className="console-input"
                      style={{ flex: 1, minWidth: 120 }}
                      placeholder="Name"
                      value={newTargetName}
                      onChange={(e) => setNewTargetName(e.target.value)}
                    />
                    <input
                      type="url"
                      className="console-input"
                      style={{ flex: 2, minWidth: 170 }}
                      placeholder="http://127.0.0.1:4001/orders"
                      value={newTargetUrl}
                      onChange={(e) => setNewTargetUrl(e.target.value)}
                    />
                    <button type="submit" className="console-btn">Add</button>
                  </form>
                  {targetErr && (
                    <div className="mono status-err" style={{ fontSize: 11, marginTop: 8 }}>
                      403 SSRF: {targetErr}
                    </div>
                  )}
                </section>
              </div>
            </div>
          </>
        )}
      </main>

      {/* Phase 4: Flat Inspect Side-Drawer (Delta Receipts + Diagnostics + Ledger Receipt) */}
      {inspectEntry && (() => {
        const raw = inspectEntry.rawDetails as Partial<TelemetryPoint>;
        const basePt = baselineAtElapsed(inspectEntry.elapsedSec);
        const sent = typeof raw.sent === 'number' ? raw.sent : 0;
        const errs =
          (raw.err5xx ?? 0) + (raw.timeouts ?? 0) + (raw.connResets ?? 0) + (raw.badJson ?? 0) + (raw.err429 ?? 0);
        const errRate = sent > 0 ? errs / sent : 0;
        const baseSent = basePt?.sent ?? 0;
        const baseErrs = basePt
          ? basePt.err5xx + basePt.timeouts + basePt.connResets + basePt.badJson + basePt.err429
          : 0;
        const baseErrRate = baseSent > 0 ? baseErrs / baseSent : 0;
        const availTarget = selectedRun?.scheduleConfig?.slo?.availabilityTargetPct ?? 99.0;
        const budget = Math.max(0.0001, (100 - availTarget) / 100);
        const burnRate = errRate / budget;
        const baseBurn = baseErrRate / budget;
        const retryRatio = typeof raw.retryAmplification === 'number' ? raw.retryAmplification : 1.0;
        const baseRetry = basePt?.retryAmplification ?? 1.0;

        const deltaRows: Array<{ label: string; drill: string; base: string; delta: string; good: boolean }> = [
          {
            label: 'p50',
            drill: `${(raw.p50 ?? 0).toFixed(1)}ms`,
            base: basePt ? `${basePt.p50.toFixed(1)}ms` : '—',
            delta: basePt ? `${(raw.p50 ?? 0) - basePt.p50 > 0 ? '+' : ''}${((raw.p50 ?? 0) - basePt.p50).toFixed(1)}ms` : '—',
            good: !basePt || (raw.p50 ?? 0) <= basePt.p50
          },
          {
            label: 'p95',
            drill: `${(raw.p95 ?? 0).toFixed(1)}ms`,
            base: basePt ? `${basePt.p95.toFixed(1)}ms` : '—',
            delta: basePt ? `${(raw.p95 ?? 0) - basePt.p95 > 0 ? '+' : ''}${((raw.p95 ?? 0) - basePt.p95).toFixed(1)}ms` : '—',
            good: !basePt || (raw.p95 ?? 0) <= basePt.p95
          },
          {
            label: 'p99',
            drill: `${(raw.p99 ?? 0).toFixed(1)}ms`,
            base: basePt ? `${basePt.p99.toFixed(1)}ms` : '—',
            delta: basePt ? `${(raw.p99 ?? 0) - basePt.p99 > 0 ? '+' : ''}${((raw.p99 ?? 0) - basePt.p99).toFixed(1)}ms` : '—',
            good: !basePt || (raw.p99 ?? 0) <= basePt.p99
          },
          {
            label: 'p99.9',
            drill: `${(raw.p999 ?? 0).toFixed(1)}ms`,
            base: basePt ? `${basePt.p999.toFixed(1)}ms` : '—',
            delta: basePt ? `${(raw.p999 ?? 0) - basePt.p999 > 0 ? '+' : ''}${((raw.p999 ?? 0) - basePt.p999).toFixed(1)}ms` : '—',
            good: !basePt || (raw.p999 ?? 0) <= basePt.p999
          },
          {
            label: 'error_rate',
            drill: `${(errRate * 100).toFixed(2)}%`,
            base: basePt ? `${(baseErrRate * 100).toFixed(2)}%` : '—',
            delta: basePt ? `${((errRate - baseErrRate) * 100).toFixed(2)} pp` : '—',
            good: !basePt || errRate <= baseErrRate
          },
          {
            label: 'retry_ratio',
            drill: `${retryRatio.toFixed(2)}x`,
            base: basePt ? `${baseRetry.toFixed(2)}x` : '—',
            delta: basePt ? `${(retryRatio - baseRetry).toFixed(2)}x` : '—',
            good: retryRatio <= 1.6
          },
          {
            label: 'burn_rate',
            drill: `${burnRate.toFixed(2)}x`,
            base: basePt ? `${baseBurn.toFixed(2)}x` : '—',
            delta: basePt ? `${(burnRate - baseBurn).toFixed(2)}x` : '—',
            good: burnRate <= 1.5
          }
        ];

        const matchedFindings = diagnoses.filter(
          (d) =>
            d.detectedAtSecs.length === 0 ||
            d.detectedAtSecs.some((s) => Math.abs(s - inspectEntry.elapsedSec) < 0.6)
        );

        return (
          <div className="inspect-overlay" onClick={() => setInspectEntry(null)}>
            <aside
              className="inspect-drawer"
              role="dialog"
              aria-label="Inspect causal receipt"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="inspect-drawer-head">
                <div>
                  <div className="phase2-label">CAUSAL RECEIPT · t={inspectEntry.elapsedSec}s</div>
                  <div className="serif-italic" style={{ fontSize: 28, color: 'var(--console-ink)', lineHeight: 1.05, marginTop: 2 }}>
                    {inspectEntry.clock}
                  </div>
                </div>
                <button
                  type="button"
                  className="console-btn"
                  onClick={() => setInspectEntry(null)}
                  aria-label="Close inspect drawer"
                >
                  Close (Esc)
                </button>
              </div>

              <div className="inspect-section">
                <div className="phase2-label" style={{ marginBottom: 8 }}>
                  DELTA RECEIPTS VS GOLDEN BASELINE
                </div>
                <table className="c-table">
                  <thead>
                    <tr>
                      <th>Metric</th>
                      <th>Drill</th>
                      <th>Baseline</th>
                      <th>Delta</th>
                    </tr>
                  </thead>
                  <tbody className="mono">
                    {deltaRows.map((row) => (
                      <tr key={row.label}>
                        <td style={{ color: 'var(--console-secondary)' }}>{row.label}</td>
                        <td>{row.drill}</td>
                        <td style={{ color: 'var(--console-muted)' }}>{row.base}</td>
                        <td className={row.good ? 'status-ok' : 'status-err'}>{row.delta}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="inspect-section">
                <div className="phase2-label" style={{ marginBottom: 8 }}>
                  AUTOMATED FAILURE-MODE DIAGNOSTICS
                </div>
                <DiagnosticsCallout
                  findings={matchedFindings.length > 0 ? matchedFindings : diagnoses}
                  emptyLabel="Nominal at this timestamp — no failure modes flagged."
                />
              </div>

              <div className="inspect-section">
                <div className="phase2-label" style={{ marginBottom: 8 }}>
                  LEDGER RECEIPT
                </div>
                <div className="inspect-ledger-box">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span className={ledgerVerification?.valid ? 'status-ok mono' : 'status-err mono'} style={{ fontSize: 11 }}>
                      ● {ledgerVerification?.valid ? 'verified' : 'broken'}
                    </span>
                    <button
                      type="button"
                      className="console-btn"
                      style={{ padding: '3px 8px', fontSize: 10.5 }}
                      disabled={!linkedLedgerEntry}
                      onClick={() => {
                        if (!linkedLedgerEntry) return;
                        void navigator.clipboard?.writeText(linkedLedgerEntry.currHash);
                        setCopiedInspectHash(true);
                        window.setTimeout(() => setCopiedInspectHash(false), 1600);
                      }}
                    >
                      {copiedInspectHash ? 'Copied' : 'Copy hash'}
                    </button>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--console-ink)', marginTop: 6 }}>
                    {linkedLedgerEntry
                      ? `#${linkedLedgerEntry.id} ${linkedLedgerEntry.eventType} · ${linkedLedgerEntry.currHash.slice(0, 16)}…`
                      : 'No linked ledger entry yet.'}
                  </div>
                </div>
              </div>

              <div className="inspect-section" style={{ borderBottom: 'none' }}>
                <div className="phase2-label" style={{ marginBottom: 8 }}>
                  RAW TELEMETRY FRAME
                </div>
                <pre className="journal-detail-drawer" style={{ margin: 0, overflowX: 'auto' }}>
                  {JSON.stringify(inspectEntry.rawDetails, null, 2)}
                </pre>
              </div>
            </aside>
          </div>
        );
      })()}

      <footer className="console-footer">
        <span>Brownout — matte charcoal drill console</span>
        <span>UI :5173 · API :3001 · Upstreams :4001 / :4002 · DB: brownout.db</span>
      </footer>
    </div>
  );
};
