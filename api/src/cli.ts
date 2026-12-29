#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

interface DrillSpec {
  target: string;
  label?: string;
  mode?: 'baseline' | 'hardened' | 'custom';
  seed?: number;
  schedule?: Record<string, unknown>;
  chaos?: Record<string, unknown>;
  resilience?: Record<string, unknown>;
  assertions?: string[];
  maxP95RegressionPct?: number;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/** Minimal zero-dependency YAML subset parser supporting nested maps, lists, comments, and scalars. */
export function parseSimpleYaml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; obj: Record<string, unknown> | unknown[]; key?: string }> = [
    { indent: -1, obj: root }
  ];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const withoutComment = rawLine.replace(/^\s*#.*$/, '').replace(/\s+#.*$/, '');
    if (!withoutComment.trim()) continue;

    const indent = rawLine.match(/^\s*/)?.[0].length ?? 0;
    const trimmed = withoutComment.trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];

    if (trimmed.startsWith('- ')) {
      const itemText = trimmed.slice(2).trim();
      if (!Array.isArray(parent.obj)) {
        // Convert preceding empty object placeholder into an array on parent's parent if applicable
        if (stack.length >= 2 && parent.key && !Array.isArray(stack[stack.length - 2].obj)) {
          const grand = stack[stack.length - 2].obj as Record<string, unknown>;
          const arr: unknown[] = [];
          grand[parent.key] = arr;
          parent.obj = arr;
        }
      }
      if (Array.isArray(parent.obj)) {
        parent.obj.push(parseScalar(itemText));
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) {
      throw new Error(`Invalid YAML at line ${i + 1}: "${trimmed}"`);
    }
    const key = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();

    if (!Array.isArray(parent.obj)) {
      if (rest === '') {
        const nextObj: Record<string, unknown> = {};
        parent.obj[key] = nextObj;
        stack.push({ indent, obj: nextObj, key });
      } else {
        parent.obj[key] = parseScalar(rest);
      }
    }
  }

  return root;
}

function loadDrillSpec(filePath: string): DrillSpec {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, 'utf8');
  const data = abs.toLowerCase().endsWith('.json')
    ? (JSON.parse(raw) as Record<string, unknown>)
    : parseSimpleYaml(raw);

  if (typeof data.target !== 'string' || !data.target.trim()) {
    throw new Error(`Drill spec '${filePath}' must specify a non-empty 'target'.`);
  }
  return data as unknown as DrillSpec;
}

function parseFlag(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

async function apiJson<T>(baseUrl: string, pathname: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }
  });
  const body = (await resp.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!resp.ok && pathname !== '/api/bql/execute') {
    throw new Error(`HTTP ${resp.status} ${pathname}: ${body.message || body.error || 'request failed'}`);
  }
  return body;
}

async function cmdVerify(apiBase: string): Promise<number> {
  const res = await apiJson<{
    valid: boolean;
    chainLength: number;
    headHash: string;
    brokenAtId?: number;
    reason?: string;
  }>(apiBase, '/api/ledger/verify');

  if (res.valid) {
    console.log(`[brownout] LEDGER VERIFIED · entries=${res.chainLength} · head=${res.headHash.slice(0, 16)}...`);
    return 0;
  }
  console.error(
    `[brownout] LEDGER BROKEN at #${res.brokenAtId ?? '?'} · entries=${res.chainLength} · ${res.reason ?? 'hash mismatch'}`
  );
  return 1;
}

async function cmdAbort(apiBase: string): Promise<number> {
  const res = await apiJson<{
    aborted: boolean;
    clearedRules: number;
    stoppedDrill: boolean;
    timestamp: string;
  }>(apiBase, '/api/faults/abort-all', { method: 'POST' });
  console.log(
    `[brownout] ABORT ALL executed · clearedRules=${res.clearedRules} · stoppedDrill=${res.stoppedDrill} · ts=${res.timestamp}`
  );
  return 0;
}

async function cmdRun(apiBase: string, args: string[]): Promise<number> {
  const configPath = parseFlag(args, '--config');
  const sloGate = args.includes('--slo-gate');
  if (!configPath) {
    console.error('Usage: brownout run --config drill.yaml [--slo-gate] [--api http://127.0.0.1:3001]');
    return 1;
  }

  const spec = loadDrillSpec(configPath);
  const { targets } = await apiJson<{
    targets: Array<{ id: string; baseUrl: string; name: string }>;
  }>(apiBase, '/api/targets');

  let target = targets.find((t) => t.id === spec.target || t.baseUrl === spec.target || t.baseUrl.includes(spec.target));
  if (!target && /^https?:\/\//i.test(spec.target)) {
    const created = await apiJson<{ target: { id: string; baseUrl: string; name: string } }>(
      apiBase,
      '/api/targets',
      {
        method: 'POST',
        body: JSON.stringify({
          name: `CI Target (${spec.target})`,
          baseUrl: spec.target,
          method: 'GET',
          expectJson: true
        })
      }
    );
    target = created.target;
  }
  if (!target) {
    throw new Error(`Target '${spec.target}' not found in ${apiBase}/api/targets (and not a full allowlisted URL).`);
  }

  const schedule = {
    profile: 'constant',
    durationSec: 6,
    targetRps: 15,
    concurrency: 15,
    ...(spec.schedule ?? {})
  };
  const chaos = {
    faultPlacement: 'upstream',
    error5xxRate: 0,
    latencyMs: 0,
    jitterMs: 0,
    malformedJsonRate: 0,
    connectionResetRate: 0,
    ...(spec.chaos ?? {})
  };
  const resilience = spec.resilience ?? {};

  const launched = await apiJson<{ run: { id: string; label: string; status: string } }>(
    apiBase,
    '/api/runs',
    {
      method: 'POST',
      body: JSON.stringify({
        targetId: target.id,
        label: spec.label ?? `CI Gate · ${path.basename(configPath)}`,
        mode: spec.mode ?? 'hardened',
        seed: spec.seed ?? 20261219,
        schedule,
        chaos,
        resilience
      })
    }
  );

  const runId = launched.run.id;
  interface RunDetailResponse {
    run: { id: string; status: string; exitReason: string | null; summary: Record<string, unknown> | null };
    analytics: {
      overallErrorRate: number;
      p50Median: number;
      p95Median: number;
      p99Max: number;
      slo: { burnRate: number; passed: boolean; observedAvailabilityPct: number };
    };
    diagnoses?: Array<{ code: string; severity: string; confidence: number; title: string }>;
  }
  let detail: RunDetailResponse | null = null;

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const fetched = await apiJson<RunDetailResponse>(apiBase, `/api/runs/${encodeURIComponent(runId)}`);
    detail = fetched;
    if (['completed', 'stopped', 'error'].includes(fetched.run.status)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 750));
  }

  if (!detail) {
    throw new Error(`Timed out waiting for run '${runId}' to finish.`);
  }

  const assertions = Array.isArray(spec.assertions) && spec.assertions.length > 0
    ? spec.assertions
    : ['ASSERT burn_rate < 1.5'];

  const assertionResults: Array<{ query: string; passed: boolean; summary: string }> = [];
  let allPassed = detail.run.status !== 'error' && detail.run.exitReason !== 'auto_aborted';

  for (const q of assertions) {
    const res = await apiJson<{ ok: boolean; passed?: boolean; summary?: string; error?: string }>(
      apiBase,
      '/api/bql/execute',
      {
        method: 'POST',
        body: JSON.stringify({ query: q, runId })
      }
    );
    const passed = Boolean(res.ok && res.passed);
    if (!passed) allPassed = false;
    assertionResults.push({
      query: q,
      passed,
      summary: res.error ?? res.summary ?? (passed ? 'PASS' : 'FAIL')
    });
  }

  // Baseline diff check against most recent baseline run for same target
  const { runs } = await apiJson<{
    runs: Array<{ id: string; mode: string; targetId: string; summary: Record<string, unknown> | null }>;
  }>(apiBase, '/api/runs?limit=50');
  const baseline = runs.find((r) => r.id !== runId && r.targetId === target!.id && r.mode === 'baseline');
  const drillP95 = Number((detail.run.summary as { overallP95?: number } | null)?.overallP95 ?? detail.analytics.p95Median);
  const baseP95 = baseline ? Number((baseline.summary as { overallP95?: number } | null)?.overallP95 ?? 0) : null;
  const maxRegPct = spec.maxP95RegressionPct ?? null;
  let regressionNote = '—';
  if (baseP95 !== null && baseP95 > 0) {
    const deltaPct = ((drillP95 - baseP95) / baseP95) * 100;
    regressionNote = `${deltaPct >= 0 ? '+' : ''}${deltaPct.toFixed(1)}% vs ${baseline!.id} (${baseP95.toFixed(1)}ms)`;
    if (maxRegPct !== null && deltaPct > maxRegPct) {
      allPassed = false;
    }
  }

  const verify = await apiJson<{ valid: boolean; chainLength: number; headHash: string }>(
    apiBase,
    '/api/ledger/verify'
  );

  // Markdown summary table (PR-comment ready)
  const verdict = allPassed ? 'PASS' : 'FAIL';
  const lines = [
    `### Brownout SLO Gate — **${verdict}**`,
    '',
    `| Metric | Value |`,
    `| :--- | :--- |`,
    `| Run ID | \`${runId}\` (\`${detail.run.exitReason ?? detail.run.status}\`) |`,
    `| Target | \`${target.baseUrl}\` |`,
    `| p50 / p95 / p99 | \`${detail.analytics.p50Median.toFixed(1)}ms\` / \`${drillP95.toFixed(1)}ms\` / \`${detail.analytics.p99Max.toFixed(1)}ms\` |`,
    `| Error Rate / Burn Rate | \`${(detail.analytics.overallErrorRate * 100).toFixed(2)}%\` / \`${detail.analytics.slo.burnRate.toFixed(2)}x\` |`,
    `| Baseline Delta | ${regressionNote} |`,
    `| Ledger Chain | \`${verify.valid ? 'verified' : 'broken'}\` (\`${verify.chainLength}\` entries · \`${verify.headHash.slice(0, 12)}...\`) |`,
    ''
  ];

  lines.push('| BQL Assertion | Verdict | Detail |', '| :--- | :---: | :--- |');
  for (const ar of assertionResults) {
    lines.push(`| \`${ar.query}\` | ${ar.passed ? 'PASS' : 'FAIL'} | ${ar.summary} |`);
  }

  const diags = detail.diagnoses ?? [];
  if (diags.length > 0) {
    lines.push('', '**Detected Failure Modes:**');
    for (const d of diags) {
      lines.push(`- \`${d.code}\` (${d.severity}, ${Math.round(d.confidence * 100)}% conf): ${d.title}`);
    }
  }

  console.log(lines.join('\n'));

  if (sloGate && !allPassed) {
    return 1;
  }
  return allPassed ? 0 : 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? '';
  const apiBase = parseFlag(args, '--api') ?? process.env.BROWNOUT_API_URL ?? 'http://127.0.0.1:3001';

  let code = 0;
  if (cmd === 'verify') {
    code = await cmdVerify(apiBase);
  } else if (cmd === 'abort') {
    code = await cmdAbort(apiBase);
  } else if (cmd === 'run') {
    code = await cmdRun(apiBase, args.slice(1));
  } else {
    console.log(
      [
        'Brownout Headless CLI',
        '',
        'Commands:',
        '  brownout run --config <drill.yaml|json> [--slo-gate] [--api <url>]',
        '  brownout verify [--api <url>]',
        '  brownout abort [--api <url>]'
      ].join('\n')
    );
    code = cmd ? 1 : 0;
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(`[brownout] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
