import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ConsolePage, ConsoleTab } from './components/ConsolePage';
import { LandingPage } from './components/LandingPage';
import { ToastMessage, ToastStack } from './components/Toasts';
import { api } from './lib/api';
import { SCENARIO_PRESETS, ScenarioPreset } from './lib/presets';
import { ChaosSocket } from './lib/socket';
import {
  AbComparisonRecord,
  ChaosConfig,
  CircuitEvent,
  DiagnosticFinding,
  HealthResponse,
  OverviewResponse,
  ResilienceConfig,
  RunAnalytics,
  RunRecord,
  ScheduleConfig,
  TargetPingResult,
  TargetRecord,
  TelemetryPoint
} from './types';

type AppRoute = 'landing' | 'console';

const VALID_TABS: ConsoleTab[] = ['timeline', 'swimlanes', 'diff', 'ledger', 'control'];

function readRouteFromLocation(): AppRoute {
  return /^\/console(\/|$)/.test(window.location.pathname) ? 'console' : 'landing';
}

function readTabFromLocation(): ConsoleTab {
  const hash = window.location.hash.replace(/^#/, '').toLowerCase() as ConsoleTab;
  return VALID_TABS.includes(hash) ? hash : 'timeline';
}

export const App: React.FC = () => {
  const [route, setRoute] = useState<AppRoute>(() => readRouteFromLocation());
  const [consoleTab, setConsoleTab] = useState<ConsoleTab>(() => readTabFromLocation());
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [abortingAll, setAbortingAll] = useState(false);
  const [justAborted, setJustAborted] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [targets, setTargets] = useState<TargetRecord[]>([]);
  const [pingResults, setPingResults] = useState<Record<string, TargetPingResult>>({});
  const [selectedTargetId, setSelectedTargetId] = useState('');

  const defaultPreset = SCENARIO_PRESETS[0];
  const [schedule, setSchedule] = useState<ScheduleConfig>(defaultPreset.schedule);
  const [chaos, setChaos] = useState<ChaosConfig>(defaultPreset.chaos);
  const [resilience, setResilience] = useState<ResilienceConfig>(defaultPreset.resilience);
  const [seed, setSeed] = useState<number>(defaultPreset.seed);
  const [runLabel, setRunLabel] = useState<string>(defaultPreset.name);

  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [selectedRun, setSelectedRun] = useState<RunRecord | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryPoint[]>([]);
  const [circuitEvents, setCircuitEvents] = useState<CircuitEvent[]>([]);
  const [analytics, setAnalytics] = useState<RunAnalytics | null>(null);
  const [diagnoses, setDiagnoses] = useState<DiagnosticFinding[]>([]);

  const [comparisons, setComparisons] = useState<AbComparisonRecord[]>([]);
  const [selectedComparison, setSelectedComparison] = useState<AbComparisonRecord | null>(null);
  const [baselineTel, setBaselineTel] = useState<TelemetryPoint[]>([]);
  const [hardenedTel, setHardenedTel] = useState<TelemetryPoint[]>([]);
  const [baselineDiagnoses, setBaselineDiagnoses] = useState<DiagnosticFinding[]>([]);
  const [hardenedDiagnoses, setHardenedDiagnoses] = useState<DiagnosticFinding[]>([]);
  const [activeAbStatus, setActiveAbStatus] = useState<string | null>(null);

  const selectedRunIdRef = useRef<string | null>(null);
  selectedRunIdRef.current = selectedRun?.id ?? null;

  const routeRef = useRef<AppRoute>(route);
  routeRef.current = route;

  const pushToast = useCallback((tone: ToastMessage['tone'], title: string, detail?: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, tone, title, detail }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const navigateTo = useCallback((nextRoute: AppRoute, nextTab?: ConsoleTab) => {
    const targetTab = nextTab ?? 'timeline';
    const nextUrl = nextRoute === 'landing' ? '/' : `/console#${targetTab}`;
    if (window.location.pathname + window.location.hash !== nextUrl) {
      window.history.pushState(null, '', nextUrl);
    }
    setRoute(nextRoute);
    if (nextRoute === 'console') {
      setConsoleTab(targetTab);
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const handleChangeTab = useCallback((nextTab: ConsoleTab) => {
    setConsoleTab(nextTab);
    const nextUrl = `/console#${nextTab}`;
    if (window.location.pathname + window.location.hash !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setRoute(readRouteFromLocation());
      setConsoleTab(readTabFromLocation());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const loadRunDetail = useCallback(async (runId: string) => {
    try {
      const detail = await api.getRun(runId);
      setSelectedRun(detail.run);
      setTelemetry(detail.telemetry);
      setCircuitEvents(detail.circuitEvents);
      setAnalytics(detail.analytics);
      setDiagnoses(detail.diagnoses ?? []);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadComparisonDetail = useCallback(async (comparisonId: string) => {
    try {
      const detail = await api.getComparison(comparisonId);
      setSelectedComparison(detail.comparison);
      setBaselineTel(detail.baselineTelemetry);
      setHardenedTel(detail.hardenedTelemetry);
      setBaselineDiagnoses(detail.baselineDiagnoses ?? []);
      setHardenedDiagnoses(detail.hardenedDiagnoses ?? []);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshAll = useCallback(async () => {
    const [hRes, ovRes, tRes, rRes, cRes] = await Promise.all([
      api.getHealth(),
      api.getOverview(),
      api.listTargets(),
      api.listRuns({ limit: 100 }),
      api.listComparisons()
    ]);
    setHealth(hRes);
    setOverview(ovRes);
    setTargets(tRes.targets);
    setSelectedTargetId((prev) => {
      if (prev && tRes.targets.some((t) => t.id === prev)) return prev;
      const local = tRes.targets.find((t) => t.baseUrl.includes('127.0.0.1'));
      return local?.id ?? tRes.targets[0]?.id ?? '';
    });
    setRuns(rRes.runs);
    setComparisons(cRes.comparisons);
    return { runs: rRes.runs, comparisons: cRes.comparisons };
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const { runs: initRuns, comparisons: initCmp } = await refreshAll();
        if (initRuns.length > 0) {
          await loadRunDetail(initRuns[0].id);
        }
        if (initCmp.length > 0) {
          await loadComparisonDetail(initCmp[0].id);
        }
      } catch (err) {
        setErrorBanner(`API connection failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }, [refreshAll, loadRunDetail, loadComparisonDetail]);

  useEffect(() => {
    const sock = new ChaosSocket();
    const unsubStatus = sock.onStatusChange(setWsConnected);
    const unsubMsg = sock.subscribe((msg) => {
      if (msg.event === 'run:started') {
        const run = msg.payload as RunRecord;
        setActiveRunId(run.id);
        setSelectedRun(run);
        setTelemetry([]);
        setCircuitEvents([]);
        setAnalytics(null);
        setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
        pushToast('info', `Drill started: ${run.label}`, `${run.mode} · seed=${run.seed ?? 'rand'}`);
      } else if (msg.event === 'run:tick') {
        const pt = msg.payload as TelemetryPoint;
        if (pt.runId === selectedRunIdRef.current) {
          setTelemetry((prev) => [...prev, pt]);
        }
      } else if (msg.event === 'run:circuit') {
        const ev = msg.payload as CircuitEvent;
        if (ev.runId === selectedRunIdRef.current) {
          setCircuitEvents((prev) => [...prev, ev]);
        }
        if (ev.toState === 'OPEN') {
          pushToast('err', 'Circuit breaker tripped OPEN', ev.reason);
        } else if (ev.toState === 'CLOSED') {
          pushToast('ok', 'Circuit breaker recovered CLOSED', ev.reason);
        }
      } else if (msg.event === 'run:chaos_updated') {
        const p = msg.payload as { runId: string; chaos: ChaosConfig };
        if (p.runId === selectedRunIdRef.current) {
          setChaos(p.chaos);
        }
      } else if (msg.event === 'run:completed') {
        const payload = msg.payload as {
          run: RunRecord;
          analytics: RunAnalytics;
          diagnoses?: DiagnosticFinding[];
        };
        setActiveRunId((prev) => (prev === payload.run.id ? null : prev));
        setRuns((prev) => [payload.run, ...prev.filter((r) => r.id !== payload.run.id)]);
        if (payload.run.id === selectedRunIdRef.current) {
          setSelectedRun(payload.run);
          setAnalytics(payload.analytics);
          setDiagnoses(payload.diagnoses ?? []);
        }
        void api.getOverview().then(setOverview);
        pushToast(
          'ok',
          `Drill ${payload.run.status}: ${payload.run.label}`,
          `p95 med ${payload.analytics.p95Median.toFixed(1)}ms`
        );
      } else if (msg.event === 'comparison:updated') {
        const payload = msg.payload as {
          comparisonId: string;
          status: string;
          phase?: string;
          comparison?: AbComparisonRecord;
          error?: string;
        };
        if (payload.status === 'running') {
          setActiveAbStatus(payload.phase ?? 'running');
        } else if (payload.status === 'completed' && payload.comparison) {
          setActiveAbStatus(null);
          setComparisons((prev) => [
            payload.comparison!,
            ...prev.filter((c) => c.id !== payload.comparison!.id)
          ]);
          void loadComparisonDetail(payload.comparison.id);
          void api.getOverview().then(setOverview);
          if (routeRef.current === 'console') {
            handleChangeTab('diff');
          }
          pushToast('ok', 'A/B diff ready', `seed=${payload.comparison.seed}`);
        } else if (payload.status === 'error') {
          setActiveAbStatus(null);
          setErrorBanner(payload.error ?? 'A/B spike runner failed');
          pushToast('err', 'A/B runner failed', payload.error);
        }
      } else if (msg.event === 'faults:aborted_all') {
        const p = msg.payload as { clearedRules: number; stoppedDrill: boolean };
        setActiveRunId(null);
        setActiveAbStatus(null);
        pushToast(
          'warn',
          'Abort All executed',
          `Cleared ${p.clearedRules} rule(s)${p.stoppedDrill ? ' and stopped active drill' : ''}.`
        );
      } else if (msg.event === 'run:auto_aborted') {
        const p = msg.payload as {
          runId: string;
          breakingPointRps: number;
          reason: string;
          clearedRules: number;
        };
        setActiveRunId(null);
        setActiveAbStatus(null);
        pushToast(
          'err',
          `AUTO_ABORT at ${p.breakingPointRps} RPS`,
          `Trigger: ${p.reason} · cleared ${p.clearedRules} fault rule(s)`
        );
      }
    });
    sock.connect();
    return () => {
      unsubStatus();
      unsubMsg();
      sock.disconnect();
    };
  }, [loadComparisonDetail, handleChangeTab, pushToast]);

  const handleLaunchRun = useCallback(
    async (
      mode: 'baseline' | 'hardened' | 'custom',
      overrideTargetId?: string,
      overrideCfg?: {
        label: string;
        seed: number;
        schedule: ScheduleConfig;
        chaos: ChaosConfig;
        resilience: ResilienceConfig;
      }
    ) => {
      setErrorBanner(null);
      const tId = overrideTargetId ?? selectedTargetId;
      if (!tId) {
        pushToast('warn', 'No target selected', 'Register an allowlisted upstream target first.');
        return;
      }
      try {
        const cfg = overrideCfg ?? {
          label: runLabel.trim() || `${mode} drill`,
          seed,
          schedule,
          chaos,
          resilience
        };
        const { run } = await api.createRun({ targetId: tId, mode, ...cfg });
        setSelectedRun(run);
        setActiveRunId(run.id);
        setTelemetry([]);
        setCircuitEvents([]);
        setAnalytics(null);
        handleChangeTab('timeline');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorBanner(msg);
        pushToast('err', 'Failed to launch drill', msg);
      }
    },
    [selectedTargetId, runLabel, seed, schedule, chaos, resilience, handleChangeTab, pushToast]
  );

  const handleLaunchAbSpike = useCallback(
    async (
      overrideTargetId?: string,
      overrideCfg?: {
        label: string;
        seed: number;
        schedule: ScheduleConfig;
        chaos: ChaosConfig;
        resilience: ResilienceConfig;
      }
    ) => {
      setErrorBanner(null);
      const tId = overrideTargetId ?? selectedTargetId;
      if (!tId) {
        pushToast('warn', 'No target selected', 'Register an allowlisted upstream target first.');
        return;
      }
      try {
        const cfg = overrideCfg ?? {
          label: runLabel.trim() || 'A/B Spike',
          seed,
          schedule,
          chaos,
          resilience
        };
        setActiveAbStatus('baseline');
        const spikeSchedule: ScheduleConfig =
          cfg.schedule.profile === 'spike' ||
          cfg.schedule.profile === 'ramp' ||
          cfg.schedule.profile === 'constant'
            ? cfg.schedule
            : {
                ...cfg.schedule,
                profile: 'spike',
                baselineRps: 20,
                spikeRps: 90,
                spikeStartSec: 5,
                spikeDurationSec: 5
              };
        const res = await api.launchAbSpike({
          targetId: tId,
          seed: cfg.seed,
          labelPrefix: cfg.label,
          schedule: spikeSchedule,
          chaos: cfg.chaos,
          hardenedResilience: cfg.resilience
        });
        setActiveRunId(res.baselineRun.id);
        setSelectedRun(res.baselineRun);
        setTelemetry([]);
        setCircuitEvents([]);
        handleChangeTab('timeline');
      } catch (err) {
        setActiveAbStatus(null);
        const msg = err instanceof Error ? err.message : String(err);
        setErrorBanner(msg);
        pushToast('err', 'Failed to start A/B runner', msg);
      }
    },
    [selectedTargetId, runLabel, seed, schedule, chaos, resilience, handleChangeTab, pushToast]
  );

  const handleApplyPreset = useCallback(
    (preset: ScenarioPreset, autoRunAb: boolean) => {
      setSchedule(preset.schedule);
      setChaos(preset.chaos);
      setResilience(preset.resilience);
      setSeed(preset.seed);
      setRunLabel(preset.name);

      let chosenTarget = selectedTargetId;
      if (preset.preferTargetSubstring) {
        const sub = preset.preferTargetSubstring.toLowerCase();
        const localMatch = targets.find(
          (t) => t.baseUrl.includes('127.0.0.1') && t.baseUrl.toLowerCase().includes(sub)
        );
        const anyMatch = targets.find((t) => t.baseUrl.toLowerCase().includes(sub));
        chosenTarget = localMatch?.id ?? anyMatch?.id ?? selectedTargetId;
        if (chosenTarget) setSelectedTargetId(chosenTarget);
      }

      if (autoRunAb) {
        void handleLaunchAbSpike(chosenTarget, {
          label: preset.name,
          seed: preset.seed,
          schedule: preset.schedule,
          chaos: preset.chaos,
          resilience: preset.resilience
        });
      } else {
        handleChangeTab('control');
        pushToast('info', `Loaded preset: ${preset.name}`, 'Adjust rules and launch when ready.');
      }
    },
    [selectedTargetId, targets, handleLaunchAbSpike, handleChangeTab, pushToast]
  );

  const handleLiveChaosPatch = async (patch: Partial<ChaosConfig>) => {
    if (!activeRunId) return;
    try {
      const res = await api.patchRunChaos(activeRunId, patch);
      setChaos(res.chaos);
      pushToast(
        'warn',
        'Live fault updated',
        `5xx=${Math.round(res.chaos.error5xxRate * 100)}% · lat=${res.chaos.latencyMs}ms · rst=${Math.round(res.chaos.connectionResetRate * 100)}%`
      );
    } catch (err) {
      pushToast('err', 'Fault patch failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopRun = async () => {
    if (!activeRunId) return;
    try {
      await api.stopRun(activeRunId);
      pushToast('warn', 'Stop requested', `Draining active sockets for ${activeRunId}`);
    } catch (err) {
      pushToast('err', 'Stop failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleAbortAll = async () => {
    setAbortingAll(true);
    try {
      const res = await api.abortAllFaults();
      setActiveRunId(null);
      setActiveAbStatus(null);
      setJustAborted(true);
      pushToast(
        'ok',
        'All faults aborted',
        `Cleared ${res.clearedRules} rule(s) · drill stopped: ${res.stoppedDrill ? 'yes' : 'no'}`
      );
      window.setTimeout(() => setJustAborted(false), 2200);
    } catch (err) {
      pushToast('err', 'Abort All failed', err instanceof Error ? err.message : String(err));
    } finally {
      setAbortingAll(false);
    }
  };

  const handlePingTarget = async (id: string) => {
    const res = await api.pingTarget(id);
    setPingResults((prev) => ({
      ...prev,
      [id]: { reachable: res.reachable, statusCode: res.statusCode, rttMs: res.rttMs, error: res.error }
    }));
    pushToast(
      res.reachable ? 'ok' : 'err',
      res.reachable ? `Target healthy (${res.statusCode})` : 'Target unreachable',
      res.reachable ? `RTT ${res.rttMs}ms` : res.error ?? undefined
    );
  };

  const handlePingAll = async () => {
    const { results } = await api.pingAllTargets();
    setPingResults(results);
    const up = Object.values(results).filter((r) => r.reachable).length;
    pushToast(up > 0 ? 'ok' : 'warn', `Pinged ${Object.keys(results).length} targets`, `${up} reachable`);
  };

  const handleCreateTarget = async (payload: {
    name: string;
    baseUrl: string;
    method: string;
    expectJson: boolean;
  }) => {
    const { target } = await api.createTarget(payload);
    setTargets((prev) => [...prev, target]);
    setSelectedTargetId(target.id);
    pushToast('ok', 'Target registered', target.baseUrl);
  };

  const handleRegisterLocals = async () => {
    const res = await api.registerLocalTargets();
    setTargets(res.targets);
    const firstLocal = res.targets.find((t) => t.baseUrl.includes('127.0.0.1:4001'));
    if (firstLocal) setSelectedTargetId(firstLocal.id);
    pushToast(
      'ok',
      res.created.length > 0 ? `Added ${res.created.length} local demo APIs` : 'Local demo APIs already registered'
    );
    void handlePingAll();
  };

  const handleComparePair = async (baselineId: string, hardenedId: string) => {
    try {
      const { comparison } = await api.pairComparison(baselineId, hardenedId);
      setComparisons((prev) => [comparison, ...prev]);
      await loadComparisonDetail(comparison.id);
      handleChangeTab('diff');
      pushToast('ok', 'A/B diff generated', `${baselineId} vs ${hardenedId}`);
    } catch (err) {
      pushToast('err', 'Comparison failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleViewDemoDrill = useCallback(() => {
    const preferredRun = runs.find((r) => r.status === 'completed') ?? runs[0];
    if (preferredRun && preferredRun.id !== selectedRun?.id) {
      void loadRunDetail(preferredRun.id);
    }
    navigateTo('console', 'timeline');
  }, [runs, selectedRun?.id, loadRunDetail, navigateTo]);

  return (
    <>
      {route === 'landing' ? (
        <LandingPage
          onOpenConsole={(tab) => navigateTo('console', tab ?? 'timeline')}
          onViewDemoDrill={handleViewDemoDrill}
        />
      ) : (
        <>
          {errorBanner && (
            <div
              role="alert"
              style={{
                background: '#1E1414',
                borderBottom: '1px solid rgba(207,85,85,0.45)',
                color: '#E6B3B3',
                padding: '9px 28px',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                fontSize: 12,
                fontFamily: 'var(--font-mono)'
              }}
            >
              <span>{errorBanner}</span>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                style={{
                  marginLeft: 'auto',
                  background: 'transparent',
                  border: '1px solid rgba(255,255,255,0.18)',
                  color: '#EFEEEA',
                  borderRadius: 6,
                  padding: '3px 9px',
                  fontSize: 11,
                  cursor: 'pointer'
                }}
              >
                Dismiss
              </button>
            </div>
          )}
          <ConsolePage
            tab={consoleTab}
            onChangeTab={handleChangeTab}
            onGoHome={() => navigateTo('landing')}
            wsConnected={wsConnected}
            health={health}
            overview={overview}
            runs={runs}
            selectedRun={selectedRun}
            activeRunId={activeRunId}
            activeAbStatus={activeAbStatus}
            telemetry={telemetry}
            circuitEvents={circuitEvents}
            analytics={analytics}
            diagnoses={diagnoses}
            comparisons={comparisons}
            selectedComparison={selectedComparison}
            baselineTel={baselineTel}
            hardenedTel={hardenedTel}
            baselineDiagnoses={baselineDiagnoses}
            hardenedDiagnoses={hardenedDiagnoses}
            targets={targets}
            pingResults={pingResults}
            selectedTargetId={selectedTargetId}
            onSelectTarget={setSelectedTargetId}
            schedule={schedule}
            onChangeSchedule={setSchedule}
            chaos={chaos}
            onChangeChaos={setChaos}
            resilience={resilience}
            onChangeResilience={setResilience}
            seed={seed}
            onChangeSeed={setSeed}
            runLabel={runLabel}
            onChangeLabel={setRunLabel}
            onSelectRun={(id) => void loadRunDetail(id)}
            onSelectComparison={(id) => void loadComparisonDetail(id)}
            onComparePair={(b, h) => void handleComparePair(b, h)}
            onApplyPreset={handleApplyPreset}
            onLaunchRun={(m) => void handleLaunchRun(m)}
            onLaunchAbSpike={() => void handleLaunchAbSpike()}
            onStopRun={() => void handleStopRun()}
            onAbortAll={() => void handleAbortAll()}
            abortingAll={abortingAll}
            justAborted={justAborted}
            onLiveChaosPatch={(p) => void handleLiveChaosPatch(p)}
            onPingTarget={handlePingTarget}
            onPingAll={handlePingAll}
            onCreateTarget={handleCreateTarget}
            onRegisterLocals={handleRegisterLocals}
          />
        </>
      )}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </>
  );
};

export default App;
