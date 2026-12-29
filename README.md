# Brownout

**Repository:** https://github.com/Aliraza1503/brownout

**A C++20 open-loop load generator and fault-injection proxy for deterministic A/B resilience drills and SLO burn-rate gating.**

Combines a C++20 coordinated-omission-aware load engine, an SSRF-protected fault-injection proxy with a production-grade resilience middleware suite, SQLite WAL persistence (with safe migration from legacy `chaospulse.db` → `brownout.db`), an emergency kill switch, automated root-cause analytics, and a real-time React observability UI.

---

## Architecture

```text
┌────────────────────┐      WebSocket / REST      ┌──────────────────────────┐
│  React War Room    │ ◄────────────────────────► │  Brownout API (:3001)    │
│  /web (Vite/TS)    │                            │  Express + WS + SQLite   │
└────────────────────┘                            └────────────┬─────────────┘
                                                               │
                 spawns (NDJSON 1 Hz)                          │ /proxy/:runId/*
                                                               ▼
┌────────────────────┐      keep-alive HTTP       ┌──────────────────────────┐
│ C++20 Load Engine  │ ─────────────────────────► │  Chaos Proxy + Pipeline  │
│ /engine (libcurl)  │                            │  1. Reset / Latency /    │
│ • HDR Histogram    │                            │     5xx / Malformed JSON │
│ • Open-Loop Pacer  │                            │  2. LRU + SWR + SF Cache │
│ • SSRF Guard       │                            │  3. Circuit Breaker      │
└────────────────────┘                            │  4. Idempotency Retry    │
                                                  └────────────┬─────────────┘
                                                               │
                                         ┌─────────────────────┴─────────────────────┐
                                         ▼                                           ▼
                            ┌────────────────────┐                     ┌───────────────────────┐
                            │ flaky-orders-api   │                     │ uncached-catalog-api  │
                            │ :4001 (idempotent  │                     │ :4002 (N+1 delay +    │
                            │  POST + faults)    │                     │  CPU spin toggle)     │
                            └────────────────────┘                     └───────────────────────┘
```

---

## Repository Layout

| Path | Responsibility |
| :--- | :--- |
| `engine/` | C++20 load generator (`Histogram`, `PacingScheduler`, `SafetyGuard`, `LoadEngine`, RFC 8259 JSON validator, NDJSON wire protocol, `ctest` suite, multi-stage `Dockerfile`) |
| `api/` | Control plane, SQLite WAL schema, `/proxy/:runId/*` fault pipeline, `resilience/` (`circuitBreaker`, `retryPolicy`, `cacheLayer`, `pipeline`), `metrics/` (`analytics`, `reportGenerator`), REST + `/ws` server, 18 unit tests |
| `samples/` | `flaky-orders-api` (idempotency-key tracking + runtime fault knobs) and `uncached-catalog-api` (N+1 latency simulation + CPU spin toggle) |
| `web/` | Dark-mode observability war room (`ScenarioBuilder`, `LiveTelemetry`, `CircuitBreakerHud`, `FaultTimeline`, `ComparisonMatrix`, `DiagnosticReport`, `RunHistory`) |
| `docker-compose.yml` | Full stack topology with healthchecks and persistent SQLite volume |
| `.github/workflows/ci.yml` | CMake + `ctest`, API typecheck + tests, Web build, and `docker compose config` validation |

---

## Environment Variables (`api/`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DB_PATH` | `./data/brownout.db` | SQLite database path. If missing while `chaospulse.db` exists in the same folder, `chaospulse.db` (plus `-wal`/`-shm` sidecars) is copied safely without deleting the original backup. |
| `ALLOWED_TARGETS` | `localhost:4001,localhost:4002,127.0.0.1:4001,127.0.0.1:4002` | Comma-separated SSRF allowlist (`host:port` or bare hostname for standard ports). Cloud metadata hosts (`169.254.169.254`, `metadata.google.internal`) and non-`http`/`https` schemes are always blocked unconditionally with HTTP `403`. |
| `PORT` | `3001` | Control plane API, WebSocket (`/ws`), and proxy (`/proxy/:runId/*`) port. |

## Security & Operational Guardrails

- **Strict SSRF Guard & Target Allowlist:** Enforced in both `engine/src/safety_guard.cpp` and `api/src/chaosProxy.ts`.
  - Allows only `http`/`https`, rejects embedded credentials (`user:pass@`), disables HTTP redirects (`CURLOPT_FOLLOWLOCATION = 0L`, `redirect: 'manual'`).
  - `api/` enforces `ALLOWED_TARGETS` unconditionally (returning HTTP `403` with `{ "error": "Target not allowed by SSRF policy", "target": "..." }` and logging `[brownout][security] BLOCKED target=...`).
  - Always blocks cloud metadata (`169.254.169.254`, `metadata.google.internal`, `169.254.0.0/16`), unspecified/multicast ranges, and non-`http`/`https` schemes.
- **Emergency Kill Switch (`POST /api/faults/abort-all`):** Idempotently clears all active fault rules, signals all running load drills/C++20 worker processes to stop gracefully, and returns `{ "aborted": true, "clearedRules": <n>, "stoppedDrill": <bool>, "timestamp": "<ISO>" }`.
- **Graceful Shutdown (`SIGTERM`/`SIGINT`):** Clears all in-memory fault rules, stops any spawned C++20 workers, and closes HTTP + SQLite cleanly before exiting with code `0`.
- **Hard Resource Ceilings:** `concurrency <= 200`, `durationSec <= 120`, `targetRps <= 2000`, `maxBodyBytes <= 1048576`, bounded open sockets per worker.
- **Deterministic Replay:** Optional `seed` drives `std::mt19937_64` (C++) and `mulberry32` (TS) across arrival jitter, fault injection, and retry backoff.

---

## Quick Start

### Option A: Full Stack with Docker Compose
```bash
docker compose up --build
```
- War Room UI: `http://localhost:8080`
- Control Plane API / Health: `http://localhost:3001/api/health`

*(Note: `api/Dockerfile` runs standalone; to embed the compiled C++20 `brownout-engine` binary inside the API container, copy it from the `engine` image or build `engine/` separately. When the binary is absent on local dev machines, the API transparently falls back to its real-HTTP Node.js open-loop runner and reports `engineMode: "node-fallback"`.)*

### Option B: Local Development (Windows / macOS / Linux)
```bash
# Terminal 1 — Sample microservices
node samples/flaky-orders-api/server.js
# Terminal 2
node samples/uncached-catalog-api/server.js

# Terminal 3 — Control plane API + ChaosProxy + WebSocket
cd api
npm install
npm test
npm run dev

# Terminal 4 — War room frontend
cd web
npm install
npm run dev
```
Open `http://localhost:5173`. Add `http://127.0.0.1:4001/orders` or `http://127.0.0.1:4002/items?limit=50` via the **+ Target** button when running locally outside Docker.

---

## Verification Commands

```bash
# 1. C++20 engine (Linux / WSL / Docker)
cd engine && cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build --parallel && ctest --test-dir build --output-on-failure

# 2. API TypeScript build + 18 unit tests
cd api && npm test

# 3. Web TypeScript check + Vite production bundle
cd web && npm run build

# 4. Compose schema check
docker compose config --quiet
```

See [BENCHMARKS.md](./BENCHMARKS.md) for benchmark methodology, verification commands, and measured local test results.

---

## Phase 5: Headless CLI Gate, MCP Server & Self-Observability

### 1. Headless CLI & GitHub Actions SLO Gate
Run deterministic drills from CI/CD pipelines and emit PR-ready Markdown summary tables (`0` on `PASS`, `1` on `FAIL`/`REGRESSION`):

```bash
cd api && npm run build

# Run a YAML/JSON drill spec with BQL SLO assertions
npm run brownout -- run --config ../drill.yaml --slo-gate --api http://127.0.0.1:3001

# Cryptographically verify the append-only SHA-256 drill_ledger chain
npm run brownout -- verify --api http://127.0.0.1:3001

# Emergency kill switch: clear all active fault rules & halt running drills
npm run brownout -- abort --api http://127.0.0.1:3001
```

Sample workflow template: [`.github/workflows/brownout-gate.yml`](./.github/workflows/brownout-gate.yml) · sample drill spec: [`drill.yaml`](./drill.yaml).

### 2. Brownout MCP Server (`mcp/brownout-mcp.ts`)
Lightweight stdio JSON-RPC 2.0 MCP server exposing `brownout_run_drill`, `brownout_get_baseline_diff`, `brownout_verify_ledger`, and `brownout_abort_all`.

Add to your MCP client config (Claude Desktop, Cursor, or Antigravity):

```json
{
  "mcpServers": {
    "brownout": {
      "command": "npx",
      "args": ["--prefix", "api", "tsx", "mcp/brownout-mcp.ts"],
      "env": {
        "BROWNOUT_API_URL": "http://127.0.0.1:3001"
      }
    }
  }
}
```

### 3. Prometheus Self-Observability (`GET /metrics`)
Scrape `http://127.0.0.1:3001/metrics` (`text/plain; version=0.0.4`):
- `brownout_active_fault_rules` (gauge)
- `brownout_injected_faults_total{type="503|jitter|malformed_json|tcp_drop"}` (counter)
- `brownout_aborts_total{reason="manual|auto_abort|shutdown"}` (counter)
- `brownout_event_loop_lag_ms` (gauge)
- `brownout_ledger_chain_length` (gauge)

### 4. Production Docker Compose
```bash
docker compose up --build
```
- Editorial UI & Live Console: `http://localhost:5173`
- API, Fault Proxy, `/metrics`: `http://localhost:3001`
- Persistent SQLite volume: `brownout_data:/data/brownout.db`
