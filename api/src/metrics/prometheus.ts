import { monitorEventLoopDelay } from 'node:perf_hooks';

export type InjectedFaultMetricType = '503' | 'jitter' | 'malformed_json' | 'tcp_drop';
export type AbortReasonMetric = 'manual' | 'auto_abort' | 'shutdown';

const elMonitor = monitorEventLoopDelay({ resolution: 20 });
elMonitor.enable();

const injectedFaultsTotal: Record<InjectedFaultMetricType, number> = {
  '503': 0,
  jitter: 0,
  malformed_json: 0,
  tcp_drop: 0
};

const abortsTotal: Record<AbortReasonMetric, number> = {
  manual: 0,
  auto_abort: 0,
  shutdown: 0
};

export function recordInjectedFaultMetric(faultType: InjectedFaultMetricType): void {
  injectedFaultsTotal[faultType] += 1;
}

export function recordAbortMetric(reason: AbortReasonMetric): void {
  abortsTotal[reason] += 1;
}

export function getEventLoopLagMs(): number {
  const meanNs = elMonitor.mean;
  if (!Number.isFinite(meanNs) || meanNs <= 0) return 0;
  return Number((meanNs / 1_000_000).toFixed(2));
}

export function renderPrometheusMetrics(opts: {
  activeFaultRules: number;
  ledgerChainLength: number;
}): string {
  const lagMs = getEventLoopLagMs();
  const lines = [
    '# HELP brownout_active_fault_rules Number of currently armed fault-injection rules across active proxies.',
    '# TYPE brownout_active_fault_rules gauge',
    `brownout_active_fault_rules ${opts.activeFaultRules}`,
    '',
    '# HELP brownout_injected_faults_total Total number of faults injected by the Brownout proxy.',
    '# TYPE brownout_injected_faults_total counter',
    `brownout_injected_faults_total{type="503"} ${injectedFaultsTotal['503']}`,
    `brownout_injected_faults_total{type="jitter"} ${injectedFaultsTotal.jitter}`,
    `brownout_injected_faults_total{type="malformed_json"} ${injectedFaultsTotal.malformed_json}`,
    `brownout_injected_faults_total{type="tcp_drop"} ${injectedFaultsTotal.tcp_drop}`,
    '',
    '# HELP brownout_aborts_total Total number of emergency or automated drill aborts.',
    '# TYPE brownout_aborts_total counter',
    `brownout_aborts_total{reason="manual"} ${abortsTotal.manual}`,
    `brownout_aborts_total{reason="auto_abort"} ${abortsTotal.auto_abort}`,
    `brownout_aborts_total{reason="shutdown"} ${abortsTotal.shutdown}`,
    '',
    '# HELP brownout_event_loop_lag_ms Mean Node.js event loop lag in milliseconds.',
    '# TYPE brownout_event_loop_lag_ms gauge',
    `brownout_event_loop_lag_ms ${lagMs}`,
    '',
    '# HELP brownout_ledger_chain_length Total entries stored in the SHA-256 append-only drill ledger.',
    '# TYPE brownout_ledger_chain_length gauge',
    `brownout_ledger_chain_length ${opts.ledgerChainLength}`,
    ''
  ];
  return lines.join('\n');
}
