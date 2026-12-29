import { CircuitEventRecord, RunRecord, TargetRecord, TelemetryPointRecord } from '../db';
import { RunAnalyticsResult, computeErrorRate } from '../metrics/analytics';

export type BqlSubject = 'spikes' | 'ticks' | 'errors' | 'faults' | 'drills' | 'runs' | 'events';
export type BqlCompOp = '=' | '!=' | '>' | '>=' | '<' | '<=';

export type BqlValue =
  | { kind: 'number'; raw: number; unit: string | null; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean };

export type BqlExpr =
  | { type: 'compare'; field: string; op: BqlCompOp; value: BqlValue }
  | { type: 'and'; left: BqlExpr; right: BqlExpr }
  | { type: 'or'; left: BqlExpr; right: BqlExpr }
  | { type: 'not'; expr: BqlExpr };

export interface BqlFindAst {
  mode: 'query';
  subject: BqlSubject;
  where: BqlExpr | null;
  sinceMs: number | null;
  limit: number;
}

export interface BqlAssertAst {
  mode: 'assert';
  condition: BqlExpr;
  where: BqlExpr | null;
  runRef: string | null; // explicit run id or null (= latest / provided runId)
}

export type BqlAst = BqlFindAst | BqlAssertAst;

export interface BqlExecuteResult {
  ok: boolean;
  mode: 'query' | 'assert';
  passed?: boolean;
  ast?: BqlAst;
  summary?: string;
  matches: Array<Record<string, unknown>>;
  offendingTimestamps: string[];
  error?: string;
}

export class BqlSyntaxError extends Error {
  public readonly position: number;
  public readonly mode: 'query' | 'assert';

  constructor(message: string, position: number, mode: 'query' | 'assert' = 'query') {
    super(message);
    this.name = 'BqlSyntaxError';
    this.position = position;
    this.mode = mode;
  }
}

type TokenKind = 'ident' | 'number' | 'string' | 'op' | 'lparen' | 'rparen' | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  unit?: string | null;
  pos: number;
}

const VALID_SUBJECTS: BqlSubject[] = ['spikes', 'ticks', 'errors', 'faults', 'drills', 'runs', 'events'];
const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000
};

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(', pos: i });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')', pos: i });
      i += 1;
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === '>=' || two === '<=' || two === '!=' || two === '==') {
      tokens.push({ kind: 'op', value: two === '==' ? '=' : two, pos: i });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '>' || ch === '<') {
      tokens.push({ kind: 'op', value: ch, pos: i });
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let str = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          i += 1;
        }
        str += input[i];
        i += 1;
      }
      if (i >= input.length) {
        throw new BqlSyntaxError(`Unterminated string literal starting at col ${start + 1}`, start);
      }
      i += 1; // closing quote
      tokens.push({ kind: 'string', value: str, pos: start });
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const start = i;
      let raw = '';
      if (ch === '-') {
        raw += '-';
        i += 1;
      }
      while (i < input.length && /[0-9.]/.test(input[i])) {
        raw += input[i];
        i += 1;
      }
      let unit: string | null = null;
      const unitStart = i;
      while (i < input.length && /[a-zA-Z%]/.test(input[i])) {
        i += 1;
      }
      if (i > unitStart) {
        unit = input.slice(unitStart, i).toLowerCase();
      }
      if (Number.isNaN(Number(raw))) {
        throw new BqlSyntaxError(`Invalid number '${raw}' at col ${start + 1}`, start);
      }
      tokens.push({ kind: 'number', value: raw, unit, pos: start });
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < input.length && /[a-zA-Z0-9_.:/-]/.test(input[i])) {
        i += 1;
      }
      tokens.push({ kind: 'ident', value: input.slice(start, i), pos: start });
      continue;
    }

    throw new BqlSyntaxError(`Unexpected character '${ch}' at col ${i + 1}`, i);
  }

  tokens.push({ kind: 'eof', value: '', pos: input.length });
  return tokens;
}

class BqlParser {
  private readonly tokens: Token[];
  private cursor = 0;
  private mode: 'query' | 'assert' = 'query';

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.cursor] ?? this.tokens[this.tokens.length - 1];
  }

  private next(): Token {
    const tok = this.peek();
    this.cursor += 1;
    return tok;
  }

  private matchKeyword(kw: string): boolean {
    const tok = this.peek();
    if (tok.kind === 'ident' && tok.value.toUpperCase() === kw) {
      this.cursor += 1;
      return true;
    }
    return false;
  }

  private isKeyword(kw: string): boolean {
    const tok = this.peek();
    return tok.kind === 'ident' && tok.value.toUpperCase() === kw;
  }

  parse(): BqlAst {
    const first = this.peek();
    if (first.kind === 'eof') {
      throw new BqlSyntaxError(
        'Empty BQL query. Try: FIND spikes WHERE target=4001 AND p99 > 50ms',
        0
      );
    }

    if (this.matchKeyword('FIND')) {
      this.mode = 'query';
      return this.parseFind();
    }

    if (this.matchKeyword('ASSERT')) {
      this.mode = 'assert';
      return this.parseAssert();
    }

    throw new BqlSyntaxError(
      `Expected query to start with FIND or ASSERT at col ${first.pos + 1}, got '${first.value}'`,
      first.pos
    );
  }

  private parseFind(): BqlFindAst {
    const subjTok = this.next();
    const subjectLower = subjTok.value.toLowerCase() as BqlSubject;
    if (subjTok.kind !== 'ident' || !VALID_SUBJECTS.includes(subjectLower)) {
      throw new BqlSyntaxError(
        `Invalid FIND subject '${subjTok.value}' at col ${subjTok.pos + 1}; expected one of ${VALID_SUBJECTS.join(', ')}`,
        subjTok.pos,
        'query'
      );
    }

    let where: BqlExpr | null = null;
    let sinceMs: number | null = null;
    let limit = 50;

    while (this.peek().kind !== 'eof') {
      if (this.matchKeyword('WHERE')) {
        where = this.parseOr();
      } else if (this.matchKeyword('SINCE') || this.matchKeyword('LAST')) {
        const durTok = this.next();
        if (durTok.kind !== 'number' || !durTok.unit || !(durTok.unit in DURATION_UNITS)) {
          throw new BqlSyntaxError(
            `Expected duration like '15m', '1h', or '30s' at col ${durTok.pos + 1}`,
            durTok.pos,
            'query'
          );
        }
        sinceMs = Math.max(1000, Number(durTok.value) * DURATION_UNITS[durTok.unit]);
      } else if (this.matchKeyword('LIMIT')) {
        const limTok = this.next();
        const limNum = Number(limTok.value);
        if (limTok.kind !== 'number' || !Number.isInteger(limNum) || limNum <= 0) {
          throw new BqlSyntaxError(
            `LIMIT expects a positive integer at col ${limTok.pos + 1}`,
            limTok.pos,
            'query'
          );
        }
        limit = Math.min(500, limNum);
      } else {
        const bad = this.peek();
        throw new BqlSyntaxError(
          `Unexpected token '${bad.value}' at col ${bad.pos + 1}; expected WHERE, SINCE/LAST, or LIMIT`,
          bad.pos,
          'query'
        );
      }
    }

    return { mode: 'query', subject: subjectLower, where, sinceMs, limit };
  }

  private parseAssert(): BqlAssertAst {
    const condition = this.parseOr();
    let runRef: string | null = null;
    let where: BqlExpr | null = null;

    while (this.peek().kind !== 'eof') {
      if (this.matchKeyword('ON')) {
        const refTok = this.next();
        if (refTok.kind !== 'ident' && refTok.kind !== 'string') {
          throw new BqlSyntaxError(
            `Expected run id or 'latest' after ON at col ${refTok.pos + 1}`,
            refTok.pos,
            'assert'
          );
        }
        runRef = refTok.value.toLowerCase() === 'latest' ? null : refTok.value;
      } else if (this.matchKeyword('WHERE')) {
        where = this.parseOr();
      } else {
        const bad = this.peek();
        throw new BqlSyntaxError(
          `Unexpected token '${bad.value}' at col ${bad.pos + 1}; expected AND, OR, ON, or WHERE`,
          bad.pos,
          'assert'
        );
      }
    }

    return { mode: 'assert', condition, where, runRef };
  }

  private parseOr(): BqlExpr {
    let left = this.parseAnd();
    while (this.matchKeyword('OR')) {
      const right = this.parseAnd();
      left = { type: 'or', left, right };
    }
    return left;
  }

  private parseAnd(): BqlExpr {
    let left = this.parseUnary();
    while (this.matchKeyword('AND')) {
      const right = this.parseUnary();
      left = { type: 'and', left, right };
    }
    return left;
  }

  private parseUnary(): BqlExpr {
    if (this.matchKeyword('NOT')) {
      return { type: 'not', expr: this.parseUnary() };
    }
    if (this.peek().kind === 'lparen') {
      this.next();
      const inner = this.parseOr();
      if (this.peek().kind !== 'rparen') {
        throw new BqlSyntaxError(
          `Expected ')' at col ${this.peek().pos + 1}`,
          this.peek().pos,
          this.mode
        );
      }
      this.next();
      return inner;
    }
    return this.parseComparison();
  }

  private parseComparison(): BqlExpr {
    const fieldTok = this.next();
    if (fieldTok.kind !== 'ident') {
      throw new BqlSyntaxError(
        `Expected field name at col ${fieldTok.pos + 1}, got '${fieldTok.value || 'EOF'}'`,
        fieldTok.pos,
        this.mode
      );
    }

    const opTok = this.next();
    if (opTok.kind !== 'op') {
      throw new BqlSyntaxError(
        `Expected comparison operator (=, !=, >, >=, <, <=) after '${fieldTok.value}' at col ${opTok.pos + 1}`,
        opTok.pos,
        this.mode
      );
    }

    const valTok = this.next();
    if (valTok.kind === 'eof' || valTok.kind === 'op' || valTok.kind === 'lparen' || valTok.kind === 'rparen') {
      throw new BqlSyntaxError(
        `Expected value after '${opTok.value}' at col ${valTok.pos + 1}`,
        valTok.pos,
        this.mode
      );
    }

    // Prevent accidentally swallowing trailing clause keyword as a value
    if (valTok.kind === 'ident' && ['AND', 'OR', 'WHERE', 'LIMIT', 'SINCE', 'LAST', 'ON'].includes(valTok.value.toUpperCase())) {
      throw new BqlSyntaxError(
        `Missing comparison value before '${valTok.value}' at col ${valTok.pos + 1}`,
        valTok.pos,
        this.mode
      );
    }

    let parsedValue: BqlValue;
    if (valTok.kind === 'number') {
      const raw = Number(valTok.value);
      const unit = valTok.unit ?? null;
      let normalized = raw;
      if (unit === 's') normalized = raw * 1000;
      else if (unit === 'm') normalized = raw * 60_000;
      else if (unit === '%') normalized = raw / 100;
      else if (unit && !['ms', 'x', 'rps'].includes(unit)) {
        throw new BqlSyntaxError(
          `Unknown unit '${unit}' at col ${valTok.pos + 1}; supported: ms, s, %, x, rps`,
          valTok.pos,
          this.mode
        );
      }
      parsedValue = { kind: 'number', raw, unit, value: normalized };
    } else if (valTok.kind === 'string') {
      parsedValue = { kind: 'string', value: valTok.value };
    } else if (valTok.value.toLowerCase() === 'true' || valTok.value.toLowerCase() === 'false') {
      parsedValue = { kind: 'boolean', value: valTok.value.toLowerCase() === 'true' };
    } else {
      parsedValue = { kind: 'string', value: valTok.value };
    }

    // Avoid unused helper warning
    if (this.isKeyword('__NEVER__')) {
      return { type: 'compare', field: fieldTok.value.toLowerCase(), op: opTok.value as BqlCompOp, value: parsedValue };
    }

    return {
      type: 'compare',
      field: fieldTok.value.toLowerCase(),
      op: opTok.value as BqlCompOp,
      value: parsedValue
    };
  }
}

export function parseBql(query: string): BqlAst {
  const trimmed = query.trim();
  const modeHint: 'query' | 'assert' = /^assert\b/i.test(trimmed) ? 'assert' : 'query';
  if (trimmed.length === 0) {
    throw new BqlSyntaxError(
      'Empty BQL query. Try: FIND spikes WHERE target=4001 AND p99 > 50ms',
      0,
      modeHint
    );
  }
  if (!/^(find|assert)\b/i.test(trimmed)) {
    const firstWord = trimmed.split(/\s+/)[0];
    throw new BqlSyntaxError(
      `Expected query to start with FIND or ASSERT at col 1, got '${firstWord}'`,
      0,
      modeHint
    );
  }
  try {
    const tokens = tokenize(trimmed);
    return new BqlParser(tokens).parse();
  } catch (err) {
    if (err instanceof BqlSyntaxError) {
      throw new BqlSyntaxError(err.message, err.position, modeHint);
    }
    throw err;
  }
}

function normalizeFieldName(field: string): string {
  const map: Record<string, string> = {
    errorrate: 'error_rate',
    err_rate: 'error_rate',
    burnrate: 'burn_rate',
    retryamp: 'retry_amp',
    retry_amplification: 'retry_amp',
    retryamplification: 'retry_amp',
    cachehitrate: 'cache_hit_rate',
    queuelag: 'queue_lag_ms',
    queue_lag: 'queue_lag_ms',
    queuelagmsp95: 'queue_lag_ms',
    elapsed: 'elapsed_sec',
    elapsedsec: 'elapsed_sec',
    runid: 'run_id',
    breaker: 'breaker_state',
    breakerstate: 'breaker_state',
    availability: 'availability_pct',
    err_5xx: 'err5xx',
    http5xx: 'err5xx',
    badjson: 'bad_json',
    connresets: 'conn_resets'
  };
  const compact = field.toLowerCase();
  return map[compact] ?? compact;
}

function compareValues(actual: unknown, op: BqlCompOp, expected: BqlValue, field: string): boolean {
  if (actual === undefined || actual === null) return false;

  // Special match: target=4001 matches port substring inside URL, name, or id
  if (field === 'target' && (op === '=' || op === '!=')) {
    const needle = String(expected.value).toLowerCase();
    const hay = String(actual).toLowerCase();
    const hit = hay.includes(needle);
    return op === '=' ? hit : !hit;
  }

  if (expected.kind === 'number' && typeof actual === 'number') {
    switch (op) {
      case '=':
        return Math.abs(actual - expected.value) < 1e-6;
      case '!=':
        return Math.abs(actual - expected.value) >= 1e-6;
      case '>':
        return actual > expected.value;
      case '>=':
        return actual >= expected.value;
      case '<':
        return actual < expected.value;
      case '<=':
        return actual <= expected.value;
    }
  }

  if (expected.kind === 'boolean') {
    const aBool = typeof actual === 'boolean' ? actual : String(actual).toLowerCase() === 'true';
    return op === '=' ? aBool === expected.value : op === '!=' ? aBool !== expected.value : false;
  }

  const aStr = String(actual).toLowerCase();
  const eStr = String(expected.value).toLowerCase();
  switch (op) {
    case '=':
      return aStr === eStr;
    case '!=':
      return aStr !== eStr;
    case '>':
      return aStr > eStr;
    case '>=':
      return aStr >= eStr;
    case '<':
      return aStr < eStr;
    case '<=':
      return aStr <= eStr;
  }
}

export function evalBqlExpr(expr: BqlExpr, row: Record<string, unknown>): boolean {
  switch (expr.type) {
    case 'and':
      return evalBqlExpr(expr.left, row) && evalBqlExpr(expr.right, row);
    case 'or':
      return evalBqlExpr(expr.left, row) || evalBqlExpr(expr.right, row);
    case 'not':
      return !evalBqlExpr(expr.expr, row);
    case 'compare': {
      const key = normalizeFieldName(expr.field);
      return compareValues(row[key], expr.op, expr.value, key);
    }
  }
}

export interface BqlDataContext {
  targets: TargetRecord[];
  runs: RunRecord[];
  getTelemetry: (runId: string) => TelemetryPointRecord[];
  getCircuitEvents: (runId: string) => CircuitEventRecord[];
  analyze: (run: RunRecord, telemetry: TelemetryPointRecord[]) => RunAnalyticsResult;
  defaultRunId?: string | null;
}

function targetDescriptor(target?: TargetRecord): string {
  if (!target) return '';
  return `${target.id} ${target.name} ${target.baseUrl}`;
}

function tickToRow(
  pt: TelemetryPointRecord,
  run: RunRecord,
  target: TargetRecord | undefined
): Record<string, unknown> {
  const errRate = computeErrorRate(pt);
  const availTargetPct =
    ((run.scheduleConfig as { slo?: { availabilityTargetPct?: number } })?.slo?.availabilityTargetPct) ?? 99.0;
  const errBudgetRatio = Math.max(0.0001, (100 - availTargetPct) / 100);
  const burnRate = Number((errRate / errBudgetRatio).toFixed(2));
  const errs = pt.err5xx + pt.timeouts + pt.connResets + pt.badJson + pt.err429;
  const tsIso = new Date(pt.tsMs).toISOString();

  return {
    id: pt.id,
    run_id: run.id,
    label: run.label,
    mode: run.mode,
    status: run.status,
    target: targetDescriptor(target),
    target_url: target?.baseUrl ?? run.targetId,
    ts_ms: pt.tsMs,
    ts: tsIso,
    elapsed_sec: pt.elapsedSec,
    sent: pt.sent,
    ok: pt.ok,
    errors: errs,
    err5xx: pt.err5xx,
    err429: pt.err429,
    timeouts: pt.timeouts,
    conn_resets: pt.connResets,
    bad_json: pt.badJson,
    error_rate: Number(errRate.toFixed(4)),
    burn_rate: burnRate,
    p50: pt.p50,
    p95: pt.p95,
    p99: pt.p99,
    p999: pt.p999,
    max_ms: pt.maxMs,
    mean_ms: pt.meanMs,
    queue_lag_ms: pt.queueLagMsP95,
    cache_hits: pt.cacheHits,
    cache_hit_rate:
      pt.cacheHits + pt.cacheMisses > 0
        ? Number((pt.cacheHits / (pt.cacheHits + pt.cacheMisses)).toFixed(4))
        : 0,
    retry_attempts: pt.retryAttempts,
    retry_amp: pt.retryAmplification,
    injected_faults: pt.injectedFaults,
    breaker_state: pt.breakerState
  };
}

function runToRow(
  run: RunRecord,
  target: TargetRecord | undefined,
  analytics: RunAnalyticsResult
): Record<string, unknown> {
  const sum = (run.summary ?? {}) as { overallP50?: number; overallP95?: number; overallP99?: number };
  return {
    id: run.id,
    run_id: run.id,
    label: run.label,
    mode: run.mode,
    status: run.status,
    seed: run.seed,
    target: targetDescriptor(target),
    target_url: target?.baseUrl ?? run.targetId,
    ts: run.endedAt ?? run.startedAt ?? run.createdAt,
    ts_ms: new Date(run.endedAt ?? run.startedAt ?? run.createdAt).getTime(),
    sent: analytics.totalSent,
    errors: analytics.totalErrors,
    err5xx: analytics.errorBreakdown.err5xx,
    timeouts: analytics.errorBreakdown.timeouts,
    conn_resets: analytics.errorBreakdown.connResets,
    bad_json: analytics.errorBreakdown.badJson,
    error_rate: Number(analytics.overallErrorRate.toFixed(4)),
    availability_pct: analytics.slo.observedAvailabilityPct,
    burn_rate: analytics.slo.burnRate,
    p50: sum.overallP50 ?? analytics.p50Median,
    p95: sum.overallP95 ?? analytics.p95Median,
    p99: sum.overallP99 ?? analytics.p99Max,
    cache_hit_rate: Number(analytics.cacheHitRate.toFixed(4)),
    retry_amp: analytics.peakRetryAmplification,
    slo_passed: analytics.slo.passed
  };
}

export function executeBql(query: string, ctx: BqlDataContext): BqlExecuteResult {
  let ast: BqlAst;
  try {
    ast = parseBql(query);
  } catch (err) {
    const e = err instanceof BqlSyntaxError ? err : new BqlSyntaxError(String(err), 0);
    return {
      ok: false,
      mode: e.mode,
      matches: [],
      offendingTimestamps: [],
      error: e.message
    };
  }

  const targetMap = new Map(ctx.targets.map((t) => [t.id, t]));

  if (ast.mode === 'query') {
    const allRows: Array<Record<string, unknown>> = [];

    if (ast.subject === 'drills' || ast.subject === 'runs') {
      for (const run of ctx.runs) {
        const tel = ctx.getTelemetry(run.id);
        const analytics = ctx.analyze(run, tel);
        allRows.push(runToRow(run, targetMap.get(run.targetId), analytics));
      }
    } else if (ast.subject === 'events') {
      for (const run of ctx.runs) {
        const target = targetMap.get(run.targetId);
        for (const ev of ctx.getCircuitEvents(run.id)) {
          allRows.push({
            id: ev.id,
            run_id: run.id,
            label: run.label,
            target: targetDescriptor(target),
            ts_ms: ev.tsMs,
            ts: new Date(ev.tsMs).toISOString(),
            elapsed_sec: ev.elapsedSec,
            from_state: ev.fromState,
            to_state: ev.toState,
            breaker_state: ev.toState,
            reason: ev.reason,
            failure_rate: ev.failureRate,
            error_rate: ev.failureRate
          });
        }
      }
    } else {
      for (const run of ctx.runs) {
        const target = targetMap.get(run.targetId);
        for (const pt of ctx.getTelemetry(run.id)) {
          const row = tickToRow(pt, run, target);
          if (ast.subject === 'spikes') {
            const p95Limit =
              ((run.scheduleConfig as { slo?: { p95TargetMs?: number } })?.slo?.p95TargetMs) ?? 150;
            const isSpike =
              pt.p99 > 50 || pt.p95 > p95Limit || Number(row.error_rate) > 0 || pt.injectedFaults > 0;
            if (!isSpike && !ast.where) continue;
          } else if (ast.subject === 'errors' && Number(row.errors) === 0) {
            continue;
          } else if (ast.subject === 'faults' && pt.injectedFaults === 0 && Number(row.errors) === 0) {
            continue;
          }
          allRows.push(row);
        }
      }
    }

    const newestTs = allRows.reduce((max, r) => Math.max(max, Number(r.ts_ms) || 0), 0);
    const cutoffTs = ast.sinceMs !== null ? (newestTs > 0 ? newestTs : Date.now()) - ast.sinceMs : null;

    const filtered = allRows
      .filter((r) => (cutoffTs !== null ? Number(r.ts_ms) >= cutoffTs : true))
      .filter((r) => (ast.where ? evalBqlExpr(ast.where, r) : true))
      .sort((a, b) => (Number(b.ts_ms) || 0) - (Number(a.ts_ms) || 0))
      .slice(0, ast.limit);

    const offendingTimestamps = [
      ...new Set(
        filtered
          .filter((r) => Number(r.errors) > 0 || Number(r.p95) > 150 || Number(r.burn_rate) > 1.5)
          .map((r) => String(r.ts))
      )
    ];

    return {
      ok: true,
      mode: 'query',
      ast,
      summary: `Matched ${filtered.length} ${ast.subject} row(s)`,
      matches: filtered,
      offendingTimestamps
    };
  }

  // ASSERT mode: evaluate against selected run (explicit ON, body runId, or latest run matching WHERE)
  let targetRun: RunRecord | undefined;
  if (ast.runRef) {
    targetRun = ctx.runs.find((r) => r.id === ast.runRef);
  } else if (ctx.defaultRunId) {
    targetRun = ctx.runs.find((r) => r.id === ctx.defaultRunId);
  } else if (ast.where) {
    targetRun = ctx.runs.find((r) => {
      const target = targetMap.get(r.targetId);
      const tel = ctx.getTelemetry(r.id);
      const row = runToRow(r, target, ctx.analyze(r, tel));
      return evalBqlExpr(ast.where!, row);
    });
  } else {
    targetRun = ctx.runs[0];
  }

  if (!targetRun) {
    return {
      ok: true,
      mode: 'assert',
      passed: false,
      ast,
      summary: ast.runRef
        ? `Run '${ast.runRef}' not found`
        : 'No recorded drills available to evaluate assertion',
      matches: [],
      offendingTimestamps: []
    };
  }

  const target = targetMap.get(targetRun.targetId);
  const telemetry = ctx.getTelemetry(targetRun.id);
  const analytics = ctx.analyze(targetRun, telemetry);
  const summaryRow = runToRow(targetRun, target, analytics);
  const passed = evalBqlExpr(ast.condition, summaryRow);

  const offendingRows = telemetry
    .map((pt) => tickToRow(pt, targetRun!, target))
    .filter((row) => !evalBqlExpr(ast.condition, row));

  return {
    ok: true,
    mode: 'assert',
    passed,
    ast,
    summary: passed
      ? `PASS on ${targetRun.id} (${targetRun.label}) — p95=${Number(summaryRow.p95).toFixed(1)}ms, error_rate=${(Number(summaryRow.error_rate) * 100).toFixed(2)}%, burn_rate=${Number(summaryRow.burn_rate).toFixed(2)}x`
      : `FAIL on ${targetRun.id} (${targetRun.label}) — p95=${Number(summaryRow.p95).toFixed(1)}ms, error_rate=${(Number(summaryRow.error_rate) * 100).toFixed(2)}%, burn_rate=${Number(summaryRow.burn_rate).toFixed(2)}x`,
    matches: passed ? [summaryRow] : offendingRows.length > 0 ? offendingRows : [summaryRow],
    offendingTimestamps: offendingRows.map((r) => String(r.ts))
  };
}
