import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { config } from './config';
import { logger } from './logger';
import { HdrHistogramAccumulator, MergedHdrHistogramResult } from './metrics/hdrMerge';
import { createMulberry32 } from './resilience/retryPolicy';

export type LoadProfile = 'constant' | 'ramp' | 'spike' | 'step';

export interface AdaptiveRampConfig {
  enabled: boolean;
  startRps: number;
  stepRps: number;
  stepSeconds: number;
  maxRps: number;
  maxBurnRate?: number;
  maxP99Ms?: number;
  availabilityTargetPct?: number;
}

export interface AutoAbortEvent {
  runId: string;
  breakingPointRps: number;
  elapsedSec: number;
  reason: 'burn_rate' | 'p99';
  observedBurnRate: number;
  observedP99Ms: number;
  threshold: number;
  tsMs: number;
}

export interface StepStage {
  atSec: number;
  rps: number;
}

export interface EngineScheduleConfig {
  profile: LoadProfile;
  durationSec: number;
  targetRps: number;
  startRps?: number;
  endRps?: number;
  baselineRps?: number;
  spikeRps?: number;
  spikeStartSec?: number;
  spikeDurationSec?: number;
  steps?: StepStage[];
  adaptiveRamp?: AdaptiveRampConfig;
  slo?: {
    availabilityTargetPct?: number;
    p95TargetMs?: number;
  };
  concurrency: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  gracePeriodMs?: number;
  expectJson?: boolean;
  seed?: number | null;
  arrivalJitterRatio?: number;
}

export interface EngineTick {
  type: 'tick';
  seq: number;
  tsMs: number;
  elapsedSec: number;
  scheduledRps: number;
  sent: number;
  droppedSaturation: number;
  ok: number;
  err4xx: number;
  err429: number;
  err5xx: number;
  timeouts: number;
  connResets: number;
  badJson: number;
  inFlight: number;
  queueLagMsP95: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  max: number;
  mean: number;
}

export interface EngineSummary {
  type: 'summary';
  runId: string;
  exitReason: 'completed' | 'stopped' | 'auto_aborted' | 'error';
  totalSent: number;
  totalOk: number;
  totalErr5xx: number;
  totalTimeouts: number;
  totalConnResets: number;
  totalBadJson: number;
  totalDroppedSaturation: number;
  overallP50: number;
  overallP95: number;
  overallP99: number;
  overallP999: number;
  maxObservedMs: number;
  durationSec: number;
  achievedRps: number;
  autoAborted?: boolean;
  breakingPointRps?: number | null;
  autoAbortReason?: string | null;
  workerCount?: number;
  mergedHistogram?: MergedHdrHistogramResult;
}

export interface EngineRunHandlers {
  onTick: (tick: EngineTick) => void;
  onAutoAbort?: (ev: AutoAbortEvent) => void;
  onError?: (code: string, message: string) => void;
  onComplete: (summary: EngineSummary) => void;
}

export interface EngineLaunchHandle {
  engineMode: 'cpp' | 'node-fallback';
  stop: () => void;
  done: Promise<EngineSummary>;
}

/** Minimal O(1) bounded histogram used solely in the Node.js fallback runner. */
class BoundedLatencyHistogram {
  private readonly samples: number[] = [];
  private count = 0;
  private sum = 0;
  private maxVal = 0;
  private readonly maxReservoir = 16_384;

  record(ms: number): void {
    const v = Number.isFinite(ms) && ms >= 0 ? ms : 0;
    this.count += 1;
    this.sum += v;
    if (v > this.maxVal) this.maxVal = v;
    if (this.samples.length < this.maxReservoir) {
      this.samples.push(v);
    } else {
      // Deterministic stride replacement keeps bounded memory under high load
      this.samples[this.count % this.maxReservoir] = v;
    }
  }

  percentile(q: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
    const lo = Math.floor(idx);
    const hi = Math.min(sorted.length - 1, lo + 1);
    const frac = idx - lo;
    return Number((sorted[lo] + frac * (sorted[hi] - sorted[lo])).toFixed(2));
  }

  mean(): number {
    return this.count > 0 ? Number((this.sum / this.count).toFixed(2)) : 0;
  }

  max(): number {
    return Number(this.maxVal.toFixed(2));
  }

  mergeFrom(other: BoundedLatencyHistogram): void {
    for (const s of other.samples) {
      this.record(s);
    }
  }

  reset(): void {
    this.samples.length = 0;
    this.count = 0;
    this.sum = 0;
    this.maxVal = 0;
  }
}

export function adaptiveRampRpsAt(cfg: AdaptiveRampConfig, tSec: number): number {
  const stepSec = Math.max(0.5, cfg.stepSeconds);
  const steps = Math.max(0, Math.floor(Math.max(0, tSec) / stepSec));
  return Math.min(cfg.maxRps, Math.max(1, cfg.startRps + steps * cfg.stepRps));
}

function rpsAt(cfg: EngineScheduleConfig, tSec: number): number {
  const t = Math.max(0, Math.min(cfg.durationSec, tSec));
  switch (cfg.profile) {
    case 'constant':
      return cfg.targetRps;
    case 'ramp': {
      if (cfg.adaptiveRamp?.enabled) {
        return adaptiveRampRpsAt(cfg.adaptiveRamp, t);
      }
      const start = cfg.startRps ?? cfg.targetRps;
      const end = cfg.endRps ?? cfg.targetRps;
      return start + (end - start) * (t / Math.max(0.1, cfg.durationSec));
    }
    case 'spike': {
      const base = cfg.baselineRps ?? cfg.targetRps;
      const peak = cfg.spikeRps ?? cfg.targetRps * 3;
      const s0 = cfg.spikeStartSec ?? cfg.durationSec * 0.35;
      const s1 = s0 + (cfg.spikeDurationSec ?? cfg.durationSec * 0.25);
      return t >= s0 && t < s1 ? peak : base;
    }
    case 'step': {
      const stages = [...(cfg.steps ?? [])].sort((a, b) => a.atSec - b.atSec);
      let active = stages.length > 0 && stages[0].atSec <= 0 ? stages[0].rps : cfg.targetRps;
      for (const s of stages) {
        if (t >= s.atSec) active = s.rps;
      }
      return active;
    }
  }
}

function buildScheduleOffsets(cfg: EngineScheduleConfig): number[] {
  const dt = 0.01; // 10ms integration grid
  const rng =
    cfg.seed !== null && cfg.seed !== undefined
      ? createMulberry32((cfg.seed ^ 0x517cc1b7) >>> 0)
      : Math.random;
  const jitterRatio = Math.max(0, Math.min(0.45, cfg.arrivalJitterRatio ?? 0));

  const offsets: number[] = [];
  let acc = 0.5; // midpoint sampling matching C++ scheduler
  for (let t = 0; t < cfg.durationSec; t += dt) {
    const rate = Math.max(0, rpsAt(cfg, t + dt * 0.5));
    acc += rate * dt;
    while (acc >= 1) {
      acc -= 1;
      let offset = t + dt * 0.5;
      if (jitterRatio > 0 && rate > 0) {
        const delta = (rng() * 2 - 1) * (jitterRatio / rate);
        offset = Math.max(offsets[offsets.length - 1] ?? 0, Math.min(cfg.durationSec, offset + delta));
      }
      offsets.push(offset);
    }
  }
  return offsets;
}

export function isCppEngineAvailable(): boolean {
  try {
    fs.accessSync(config.engineBinaryPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class EngineRunner {
  private readonly active = new Map<string, EngineLaunchHandle>();

  startRun(params: {
    runId: string;
    targetUrl: string;
    method: string;
    headers?: Record<string, string>;
    body?: string | null;
    schedule: EngineScheduleConfig;
    handlers: EngineRunHandlers;
  }): EngineLaunchHandle {
    const useCpp = isCppEngineAvailable();
    const handle = useCpp
      ? this.spawnCppEngine(params)
      : config.allowNodeEngineFallback
        ? this.runNodeFallbackEngine(params)
        : this.failMissingEngine(params.runId, params.handlers);

    this.active.set(params.runId, handle);
    handle.done.finally(() => {
      this.active.delete(params.runId);
    });
    return handle;
  }

  listActiveRunIds(): string[] {
    return [...this.active.keys()];
  }

  stopRun(runId: string): boolean {
    const handle = this.active.get(runId);
    if (!handle) return false;
    handle.stop();
    return true;
  }

  /** Stops every active drill / spawned worker process cleanly. Returns count signaled. */
  stopAllRuns(): number {
    let stopped = 0;
    for (const handle of this.active.values()) {
      handle.stop();
      stopped += 1;
    }
    return stopped;
  }

  async waitForAll(timeoutMs = 3000): Promise<void> {
    if (this.active.size === 0) return;
    const pending = [...this.active.values()].map((h) => h.done.catch(() => undefined));
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
    ]);
  }

  private failMissingEngine(runId: string, handlers: EngineRunHandlers): EngineLaunchHandle {
    const summary: EngineSummary = {
      type: 'summary',
      runId,
      exitReason: 'error',
      totalSent: 0,
      totalOk: 0,
      totalErr5xx: 0,
      totalTimeouts: 0,
      totalConnResets: 0,
      totalBadJson: 0,
      totalDroppedSaturation: 0,
      overallP50: 0,
      overallP95: 0,
      overallP99: 0,
      overallP999: 0,
      maxObservedMs: 0,
      durationSec: 0,
      achievedRps: 0
    };
    handlers.onError?.('ENGINE_BINARY_MISSING', `C++ engine binary not found at ${config.engineBinaryPath}`);
    handlers.onComplete(summary);
    return {
      engineMode: 'cpp',
      stop: () => {},
      done: Promise.resolve(summary)
    };
  }

  private spawnCppEngine(params: {
    runId: string;
    targetUrl: string;
    method: string;
    headers?: Record<string, string>;
    body?: string | null;
    schedule: EngineScheduleConfig;
    handlers: EngineRunHandlers;
  }): EngineLaunchHandle {
    const payload = {
      runId: params.runId,
      url: params.targetUrl,
      method: params.method,
      headers: params.headers ?? {},
      body: params.body ?? '',
      profile: params.schedule.profile,
      durationSec: params.schedule.durationSec,
      targetRps: params.schedule.targetRps,
      startRps: params.schedule.startRps,
      endRps: params.schedule.endRps,
      baselineRps: params.schedule.baselineRps,
      spikeRps: params.schedule.spikeRps,
      spikeStartSec: params.schedule.spikeStartSec,
      spikeDurationSec: params.schedule.spikeDurationSec,
      steps: params.schedule.steps,
      concurrency: params.schedule.concurrency,
      timeoutMs: params.schedule.timeoutMs ?? 8000,
      connectTimeoutMs: params.schedule.connectTimeoutMs ?? 3000,
      gracePeriodMs: params.schedule.gracePeriodMs ?? 5000,
      expectJson: params.schedule.expectJson ?? true,
      seed: params.schedule.seed ?? undefined,
      arrivalJitterRatio: params.schedule.arrivalJitterRatio ?? 0
    };

    const child: ChildProcess = spawn(config.engineBinaryPath, ['--config', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    });

    let resolvedSummary: EngineSummary | null = null;
    const rl = readline.createInterface({ input: child.stdout! });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as { type?: string };
        if (msg.type === 'tick') {
          params.handlers.onTick(msg as EngineTick);
        } else if (msg.type === 'summary') {
          resolvedSummary = msg as EngineSummary;
        } else if (msg.type === 'error') {
          const e = msg as { code?: string; message?: string };
          params.handlers.onError?.(e.code ?? 'ENGINE_ERROR', e.message ?? 'Unknown engine error');
        }
      } catch {
        logger.warn('Failed to parse engine NDJSON line', { runId: params.runId, line: trimmed.slice(0, 200) });
      }
    });

    child.stderr?.on('data', (chunk) => {
      logger.warn('C++ engine stderr', { runId: params.runId, text: String(chunk).trim() });
    });

    child.stdin?.write(JSON.stringify(payload));
    child.stdin?.end();

    const done = new Promise<EngineSummary>((resolve) => {
      child.on('close', (code) => {
        rl.close();
        const finalSummary: EngineSummary = resolvedSummary ?? {
          type: 'summary',
          runId: params.runId,
          exitReason: code === 0 ? 'completed' : 'error',
          totalSent: 0,
          totalOk: 0,
          totalErr5xx: 0,
          totalTimeouts: 0,
          totalConnResets: 0,
          totalBadJson: 0,
          totalDroppedSaturation: 0,
          overallP50: 0,
          overallP95: 0,
          overallP99: 0,
          overallP999: 0,
          maxObservedMs: 0,
          durationSec: params.schedule.durationSec,
          achievedRps: 0
        };
        params.handlers.onComplete(finalSummary);
        resolve(finalSummary);
      });
    });

    return {
      engineMode: 'cpp',
      stop: () => {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            if (!child.killed && child.exitCode === null) {
              child.kill('SIGKILL');
            }
          }, 2500);
          killTimer.unref();
          child.once('close', () => clearTimeout(killTimer));
        }
      },
      done
    };
  }

  private runNodeFallbackEngine(params: {
    runId: string;
    targetUrl: string;
    method: string;
    headers?: Record<string, string>;
    body?: string | null;
    schedule: EngineScheduleConfig;
    handlers: EngineRunHandlers;
  }): EngineLaunchHandle {
    logger.info('Running real HTTP load via Node.js fallback engine (C++ binary unavailable)', {
      runId: params.runId,
      targetUrl: params.targetUrl
    });

    let stopped = false;
    let autoAbortInfo: AutoAbortEvent | null = null;
    const adaptive = params.schedule.profile === 'ramp' && params.schedule.adaptiveRamp?.enabled
      ? params.schedule.adaptiveRamp
      : null;
    const urlObj = new URL(params.targetUrl);
    const isHttps = urlObj.protocol === 'https:';
    const agent = isHttps
      ? new https.Agent({ keepAlive: true, maxSockets: params.schedule.concurrency })
      : new http.Agent({ keepAlive: true, maxSockets: params.schedule.concurrency });

    const offsets = adaptive ? [] : buildScheduleOffsets(params.schedule);
    const reqTimeoutMs = params.schedule.timeoutMs ?? 8000;
    const expectJson = params.schedule.expectJson ?? true;
    const method = (params.method || 'GET').toUpperCase();
    const reqBody = params.body && method !== 'GET' && method !== 'HEAD' ? Buffer.from(params.body) : null;

    let inFlight = 0;
    let seq = 0;
    const startMs = Date.now();
    const overallLat = new BoundedLatencyHistogram();
    const overallHdr = new HdrHistogramAccumulator();

    const winLat = new BoundedLatencyHistogram();
    const winLag = new BoundedLatencyHistogram();
    const win = {
      sent: 0,
      droppedSaturation: 0,
      ok: 0,
      err4xx: 0,
      err429: 0,
      err5xx: 0,
      timeouts: 0,
      connResets: 0,
      badJson: 0
    };
    const total = {
      sent: 0,
      droppedSaturation: 0,
      ok: 0,
      err5xx: 0,
      timeouts: 0,
      connResets: 0,
      badJson: 0
    };

    const flushTick = (elapsedSec: number) => {
      seq += 1;
      const tick: EngineTick = {
        type: 'tick',
        seq,
        tsMs: Date.now(),
        elapsedSec: Math.max(1, Math.round(elapsedSec)),
        scheduledRps: Math.round(rpsAt(params.schedule, elapsedSec)),
        sent: win.sent,
        droppedSaturation: win.droppedSaturation,
        ok: win.ok,
        err4xx: win.err4xx,
        err429: win.err429,
        err5xx: win.err5xx,
        timeouts: win.timeouts,
        connResets: win.connResets,
        badJson: win.badJson,
        inFlight,
        queueLagMsP95: winLag.percentile(0.95),
        p50: winLat.percentile(0.50),
        p95: winLat.percentile(0.95),
        p99: winLat.percentile(0.99),
        p999: winLat.percentile(0.999),
        max: winLat.max(),
        mean: winLat.mean()
      };
      overallLat.mergeFrom(winLat);
      winLat.reset();
      winLag.reset();
      win.sent = 0;
      win.droppedSaturation = 0;
      win.ok = 0;
      win.err4xx = 0;
      win.err429 = 0;
      win.err5xx = 0;
      win.timeouts = 0;
      win.connResets = 0;
      win.badJson = 0;
      params.handlers.onTick(tick);

      // Adaptive RPS ramp live burn-rate & p99 auto-abort circuit breaker
      if (adaptive && !autoAbortInfo && tick.sent > 0) {
        const errs = tick.err5xx + tick.timeouts + tick.connResets + tick.badJson + tick.err429;
        const errRate = errs / Math.max(1, tick.sent);
        const availTarget = adaptive.availabilityTargetPct ?? params.schedule.slo?.availabilityTargetPct ?? 99.0;
        const errBudget = Math.max(0.0001, (100 - availTarget) / 100);
        const burnRate = errRate / errBudget;
        const maxBurn = adaptive.maxBurnRate ?? 14.4;
        const maxP99 = adaptive.maxP99Ms ?? 250;

        if (burnRate > maxBurn || tick.p99 > maxP99) {
          const reason: AutoAbortEvent['reason'] = burnRate > maxBurn ? 'burn_rate' : 'p99';
          const threshold = reason === 'burn_rate' ? maxBurn : maxP99;
          autoAbortInfo = {
            runId: params.runId,
            breakingPointRps: tick.scheduledRps,
            elapsedSec: tick.elapsedSec,
            reason,
            observedBurnRate: Number(burnRate.toFixed(2)),
            observedP99Ms: tick.p99,
            threshold,
            tsMs: Date.now()
          };
          stopped = true;
          params.handlers.onAutoAbort?.(autoAbortInfo);
        }
      }
    };

    const executeOne = (scheduledMs: number): Promise<void> => {
      const actualStart = Date.now();
      winLag.record(Math.max(0, actualStart - scheduledMs));
      inFlight += 1;
      win.sent += 1;
      total.sent += 1;

      return new Promise((resolve) => {
        let finished = false;
        const done = (kind: keyof typeof win) => {
          if (finished) return;
          finished = true;
          win[kind] += 1;
          if (kind === 'ok' || kind === 'err5xx' || kind === 'timeouts' || kind === 'connResets' || kind === 'badJson') {
            total[kind] += 1;
          }
          const latMs = Date.now() - actualStart;
          winLat.record(latMs);
          overallHdr.recordMs(latMs);
          inFlight -= 1;
          resolve();
        };

        const transport = isHttps ? https : http;
        const req = transport.request(
          urlObj,
          {
            method,
            agent,
            timeout: reqTimeoutMs,
            headers: {
              'User-Agent': 'Brownout-Engine/1.0-node-fallback',
              'X-Brownout-Run-Id': params.runId,
              'X-ChaosPulse-Run-Id': params.runId,
              ...(params.headers ?? {}),
              ...(reqBody ? { 'Content-Length': String(reqBody.length) } : {})
            }
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const chunks: Buffer[] = [];
            let size = 0;
            let overflowed = false;
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > config.limits.maxBodyBytes) {
                overflowed = true;
                req.destroy();
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (overflowed) {
                done('badJson');
                return;
              }
              const cl = res.headers['content-length'];
              if (method !== 'HEAD' && cl && Number(cl) !== size) {
                done('badJson');
                return;
              }
              if (status === 429) {
                done('err429');
              } else if (status >= 500) {
                done('err5xx');
              } else if (status >= 400) {
                done('err4xx');
              } else if (status >= 200 && status < 300) {
                if (expectJson && method !== 'HEAD' && status !== 204) {
                  try {
                    JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    done('ok');
                  } catch {
                    done('badJson');
                  }
                } else {
                  done('ok');
                }
              } else {
                done('err4xx');
              }
            });
            res.on('aborted', () => done('badJson'));
            res.on('error', () => done('connResets'));
          }
        );

        req.on('timeout', () => {
          req.destroy();
          done('timeouts');
        });
        req.on('error', () => done('connResets'));
        if (reqBody) req.write(reqBody);
        req.end();
      });
    };

    const donePromise = new Promise<EngineSummary>((resolve) => {
      const activeRequests = new Set<Promise<void>>();
      let nextIdx = 0;
      let nextTickMs = startMs + 1000;
      let adaptiveAcc = 0.5;
      let lastLoopMs = startMs;

      const dispatchTimer = setInterval(() => {
        const now = Date.now();
        const elapsedSec = (now - startMs) / 1000;
        if (now >= nextTickMs) {
          flushTick(elapsedSec);
          nextTickMs += 1000;
        }

        if (stopped) {
          clearInterval(dispatchTimer);
          void finalize();
          return;
        }

        if (adaptive) {
          const dtSec = Math.max(0.001, Math.min(0.25, (now - lastLoopMs) / 1000));
          lastLoopMs = now;
          const currentRps = adaptiveRampRpsAt(adaptive, elapsedSec);
          adaptiveAcc += currentRps * dtSec;
          while (adaptiveAcc >= 1) {
            adaptiveAcc -= 1;
            if (inFlight >= params.schedule.concurrency) {
              win.droppedSaturation += 1;
              total.droppedSaturation += 1;
            } else {
              const p = executeOne(now);
              activeRequests.add(p);
              void p.finally(() => activeRequests.delete(p));
            }
          }
          if (elapsedSec >= params.schedule.durationSec) {
            clearInterval(dispatchTimer);
            void finalize();
          }
        } else {
          while (nextIdx < offsets.length) {
            const scheduledMs = startMs + offsets[nextIdx] * 1000;
            if (scheduledMs > now) break;
            nextIdx += 1;
            if (inFlight >= params.schedule.concurrency) {
              win.droppedSaturation += 1;
              total.droppedSaturation += 1;
            } else {
              const p = executeOne(scheduledMs);
              activeRequests.add(p);
              void p.finally(() => activeRequests.delete(p));
            }
          }

          if (nextIdx >= offsets.length && now - startMs >= params.schedule.durationSec * 1000) {
            clearInterval(dispatchTimer);
            void finalize();
          }
        }
      }, 15);

      const finalize = async () => {
        const graceMs = Math.min(params.schedule.gracePeriodMs ?? 5000, 10_000);
        await Promise.race([
          Promise.allSettled([...activeRequests]),
          new Promise((r) => setTimeout(r, graceMs))
        ]);
        agent.destroy();

        const elapsedSec = Math.max(0.1, (Date.now() - startMs) / 1000);
        if (win.sent > 0 || win.droppedSaturation > 0 || seq === 0) {
          flushTick(elapsedSec);
        }

        const mergedHistogram = overallHdr.exportMerged(1);
        const summary: EngineSummary = {
          type: 'summary',
          runId: params.runId,
          exitReason: autoAbortInfo ? 'auto_aborted' : stopped ? 'stopped' : 'completed',
          totalSent: total.sent,
          totalOk: total.ok,
          totalErr5xx: total.err5xx,
          totalTimeouts: total.timeouts,
          totalConnResets: total.connResets,
          totalBadJson: total.badJson,
          totalDroppedSaturation: total.droppedSaturation,
          overallP50: overallLat.percentile(0.50),
          overallP95: overallLat.percentile(0.95),
          overallP99: overallLat.percentile(0.99),
          overallP999: overallLat.percentile(0.999),
          maxObservedMs: overallLat.max(),
          durationSec: Number(elapsedSec.toFixed(3)),
          achievedRps: Number((total.sent / elapsedSec).toFixed(2)),
          autoAborted: Boolean(autoAbortInfo),
          breakingPointRps: autoAbortInfo ? autoAbortInfo.breakingPointRps : null,
          autoAbortReason: autoAbortInfo
            ? `${autoAbortInfo.reason} (${autoAbortInfo.reason === 'burn_rate' ? `${autoAbortInfo.observedBurnRate}x` : `${autoAbortInfo.observedP99Ms}ms`} > ${autoAbortInfo.threshold})`
            : null,
          workerCount: mergedHistogram.workerCount,
          mergedHistogram
        };
        params.handlers.onComplete(summary);
        resolve(summary);
      };
    });

    return {
      engineMode: 'node-fallback',
      stop: () => {
        stopped = true;
      },
      done: donePromise
    };
  }
}
