#!/usr/bin/env node
/**
 * Brownout MCP Server (stdio JSON-RPC 2.0)
 * Exposes 4 tools so AI coding agents can verify backend fixes against live load & fault injection.
 */
import readline from 'node:readline';

const API_BASE = (process.env.BROWNOUT_API_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'brownout_run_drill',
    description:
      'Launch a deterministic Brownout resilience drill against an allowlisted target and return summary metrics, baseline diff, and automated failure-mode diagnostics.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: {
          type: 'string',
          description: 'Allowlisted target ID or base URL (e.g. http://127.0.0.1:4001/orders).'
        },
        label: { type: 'string', description: 'Optional human-readable drill label.' },
        seed: { type: 'number', description: 'Deterministic PRNG seed (default 20261219).' },
        durationSec: { type: 'number', description: 'Duration in seconds (default 5).' },
        targetRps: { type: 'number', description: 'Target requests per second (default 15).' },
        error5xxRate: { type: 'number', description: 'Injected HTTP 5xx probability 0..1.' },
        latencyMs: { type: 'number', description: 'Injected latency delay in ms.' },
        malformedJsonRate: { type: 'number', description: 'Malformed JSON rate 0..1.' },
        connectionResetRate: { type: 'number', description: 'TCP drop/reset rate 0..1.' }
      }
    }
  },
  {
    name: 'brownout_get_baseline_diff',
    description: 'Return the latest A/B comparison delta against the pinned Golden Baseline (or a specific comparisonId).',
    inputSchema: {
      type: 'object',
      properties: {
        comparisonId: { type: 'string', description: 'Optional comparison ID (defaults to latest).' }
      }
    }
  },
  {
    name: 'brownout_verify_ledger',
    description: 'Cryptographically verify the append-only SHA-256 hash chain in drill_ledger.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'brownout_abort_all',
    description: 'Emergency kill switch: immediately clear all active fault rules and stop any running drill.',
    inputSchema: { type: 'object', properties: {} }
  }
];

async function apiJson<T>(pathname: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${API_BASE}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }
  });
  const data = (await resp.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!resp.ok) {
    throw new Error(`Brownout API HTTP ${resp.status}: ${data.message || data.error || pathname}`);
  }
  return data;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'brownout_verify_ledger') {
    return await apiJson('/api/ledger/verify');
  }

  if (name === 'brownout_abort_all') {
    return await apiJson('/api/faults/abort-all', { method: 'POST' });
  }

  if (name === 'brownout_get_baseline_diff') {
    const cmpId = typeof args.comparisonId === 'string' && args.comparisonId.trim() ? args.comparisonId : null;
    if (cmpId) {
      return await apiJson(`/api/comparisons/${encodeURIComponent(cmpId)}`);
    }
    const list = await apiJson<{ comparisons: Array<{ id: string }> }>('/api/comparisons');
    if (list.comparisons.length === 0) {
      return { comparisons: [], message: 'No A/B comparisons saved yet.' };
    }
    return await apiJson(`/api/comparisons/${encodeURIComponent(list.comparisons[0].id)}`);
  }

  if (name === 'brownout_run_drill') {
    const targetRef = String(args.target || '');
    const { targets } = await apiJson<{ targets: Array<{ id: string; baseUrl: string }> }>('/api/targets');
    const matched = targets.find((t) => t.id === targetRef || t.baseUrl === targetRef || t.baseUrl.includes(targetRef));
    if (!matched) {
      throw new Error(`Target '${targetRef}' not registered in Brownout allowlisted targets.`);
    }

    const launched = await apiJson<{ run: { id: string } }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        targetId: matched.id,
        label: typeof args.label === 'string' ? args.label : 'MCP Agent Drill',
        mode: 'custom',
        seed: typeof args.seed === 'number' ? args.seed : 20261219,
        schedule: {
          profile: 'constant',
          durationSec: Math.min(60, Math.max(1, Number(args.durationSec ?? 5))),
          targetRps: Math.min(200, Math.max(1, Number(args.targetRps ?? 15))),
          concurrency: 20
        },
        chaos: {
          faultPlacement: 'upstream',
          error5xxRate: Number(args.error5xxRate ?? 0),
          latencyMs: Number(args.latencyMs ?? 0),
          malformedJsonRate: Number(args.malformedJsonRate ?? 0),
          connectionResetRate: Number(args.connectionResetRate ?? 0)
        }
      })
    });

    const runId = launched.run.id;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const detail = await apiJson<{
        run: { id: string; status: string; exitReason: string | null; summary: Record<string, unknown> | null };
        analytics: Record<string, unknown>;
        diagnoses?: unknown[];
      }>(`/api/runs/${encodeURIComponent(runId)}`);
      if (['completed', 'stopped', 'error'].includes(detail.run.status)) {
        const ledger = await apiJson('/api/ledger/verify');
        return {
          runId,
          status: detail.run.status,
          exitReason: detail.run.exitReason,
          summary: detail.run.summary,
          analytics: detail.analytics,
          diagnoses: detail.diagnoses ?? [],
          ledger
        };
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    throw new Error(`Timed out waiting for drill ${runId}`);
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void (async () => {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    if (req.method === 'notifications/initialized') {
      return;
    }
    if (req.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'brownout-mcp', version: '1.0.0' }
        }
      });
      return;
    }
    if (req.method === 'ping') {
      send({ jsonrpc: '2.0', id: req.id ?? null, result: {} });
      return;
    }
    if (req.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: req.id ?? null, result: { tools: TOOLS } });
      return;
    }
    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '');
      const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(name, toolArgs);
        send({
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
        });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }]
          }
        });
      }
      return;
    }

    send({
      jsonrpc: '2.0',
      id: req.id ?? null,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    });
  })();
});
