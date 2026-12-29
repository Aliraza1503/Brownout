import React from 'react';
import { GaugeMark } from './GaugeMark';

interface Props {
  onOpenConsole: (tab?: 'timeline' | 'swimlanes' | 'diff' | 'control') => void;
  onViewDemoDrill: () => void;
}

const INVARIANTS = [
  { code: 'INV-01', title: 'Local loopback only', meta: ':3001 · :4001 · :4002' },
  { code: 'INV-02', title: 'Zero coordinated omission', meta: 'fixed arrival clock' },
  { code: 'INV-03', title: 'Atomic fault teardown', meta: 'cleared on abort & exit' },
  { code: 'INV-04', title: 'SSRF allowlist guard', meta: 'HTTP 403 outside scope' }
];

export const LandingPage: React.FC<Props> = ({ onOpenConsole, onViewDemoDrill }) => {
  return (
    <div className="paper-page">
      {/* 1. Full-Width Flat Hairline Top Bar */}
      <header className="site-header">
        <div className="paper-container site-header-inner">
          <button
            type="button"
            className="site-brand"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          >
            <GaugeMark size={18} needleColor="#A62B2B" />
            <span className="site-brand-word">Brownout</span>
            <span className="site-brand-divider" aria-hidden="true" />
            <span className="site-brand-meta">v1.4 · local</span>
          </button>

          <nav className="site-nav" aria-label="Primary navigation">
            <button type="button" className="site-nav-link" onClick={() => onOpenConsole('timeline')}>
              Console
            </button>
            <a className="site-nav-link" href="#why">
              Why
            </a>
            <a className="site-nav-link" href="#capabilities">
              Capabilities
            </a>
            <a className="site-nav-link" href="#ci-gate">
              CI Gate
            </a>
            <button
              type="button"
              className="paper-btn paper-btn-solid paper-btn-sm"
              onClick={() => onOpenConsole('timeline')}
            >
              Open Console
            </button>
          </nav>
        </div>
      </header>

      {/* 2. Clean 7/5 Hero Split */}
      <section className="hero-section">
        <div className="paper-container hero-grid">
          <div>
            <div className="hero-tag">C++20 OPEN-LOOP · SLO GATE</div>

            <h1 className="hero-headline">
              Every backend breaks under load.{' '}
              <span className="accent-italic">Know exactly when.</span>
            </h1>

            <p className="hero-pitch">
              A local open-loop load generator and allowlisted fault-injection proxy for
              deterministic A/B resilience drills and automatic SLO burn-rate gating.
            </p>

            <div className="hero-ctas">
              <button
                type="button"
                className="paper-btn paper-btn-solid"
                onClick={() => onOpenConsole('timeline')}
              >
                Open Console
              </button>
              <button
                type="button"
                className="paper-btn paper-btn-outline"
                onClick={onViewDemoDrill}
              >
                View Demo Drill
              </button>
            </div>
          </div>

          {/* Flat Straight-Edged Engineering Spec & Diff Sheet */}
          <aside className="spec-sheet" aria-label="Sample engineering spec and diff sheet">
            <div className="spec-top">
              <span className="spec-route">3001 → 4001 / 4002</span>
              <span className="spec-health">
                <span className="spec-health-dot" aria-hidden="true" />
                healthy
              </span>
            </div>

            <div className="spec-subbar">
              <span>BASELINE VS HARDENED</span>
              <span>SEED · 77421</span>
            </div>

            <div className="spec-rows">
              <div className="spec-row">
                <span className="spec-metric">p95</span>
                <span className="spec-pair">148.0ms → 10.2ms</span>
                <span className="spec-delta ok">-93.1%</span>
              </div>
              <div className="spec-row">
                <span className="spec-metric">retry ratio</span>
                <span className="spec-pair">3.4× → 1.1×</span>
                <span className="spec-delta ok">-67.6%</span>
              </div>
              <div className="spec-row">
                <span className="spec-metric">burn rate</span>
                <span className="spec-pair">14.8× SLO budget</span>
                <span className="spec-delta err">breach</span>
              </div>
            </div>

            <div className="spec-foot">
              sha256: 8f3c2d1a7e4b90c6e512 · verified
            </div>
          </aside>
        </div>
      </section>

      {/* 3. Left-Aligned Invariant Strip with Vertical Hairline Dividers */}
      <div className="paper-container">
        <div className="invariant-strip" aria-label="Operational invariants">
          {INVARIANTS.map((inv) => (
            <div key={inv.code} className="invariant-cell">
              <span className="invariant-code">{inv.code}</span>
              <span className="invariant-title">{inv.title}</span>
              <span className="invariant-meta">{inv.meta}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Why Section */}
      <section id="why" className="editorial-section">
        <div className="paper-container">
          <div className="section-kicker">— THE STATUS QUO</div>
          <h2 className="section-serif-title">
            Your load test passed on localhost.
            <br />
            Production broke anyway.
          </h2>

          <div className="why-grid">
            <div>
              <h3 className="why-col-title">Closed-loop tests hide tail spikes</h3>
              <p className="chapter-body">
                When a worker waits for a slow response before sending the next request, latency
                spikes quietly disappear from the percentile report.
              </p>
              <div className="why-mini-list">
                <div className="why-mini-row">
                  <span className="mono" style={{ color: 'var(--ink-muted)', fontSize: 11 }}>09:14</span>
                  <span>Target slowed to 420ms</span>
                </div>
                <div className="why-mini-row">
                  <span className="mono" style={{ color: 'var(--ink-muted)', fontSize: 11 }}>09:15</span>
                  <span>Closed-loop sender paused silently</span>
                </div>
                <div className="why-mini-row">
                  <span className="mono" style={{ color: 'var(--red)', fontSize: 11 }}>p99</span>
                  <span>Reported healthy — customers timed out</span>
                </div>
              </div>
            </div>

            <div>
              <h3 className="why-col-title">Ad-hoc chaos leaves stuck faults</h3>
              <p className="chapter-body">
                Killing a proxy mid-drill shouldn&apos;t leave a downstream service returning 503s.
                Brownout binds every fault to an allowlisted target and clears rules on abort or exit.
              </p>
              <div className="why-mini-list">
                <div className="why-mini-row">
                  <span className="mono" style={{ color: 'var(--ink-muted)', fontSize: 11 }}>SIGINT</span>
                  <span>Fault rules cleared atomically</span>
                </div>
                <div className="why-mini-row">
                  <span className="mono" style={{ color: 'var(--ink-muted)', fontSize: 11 }}>SSRF</span>
                  <span>Unlisted hosts blocked with 403</span>
                </div>
                <div className="why-mini-row">
                  <span className="mono" style={{ color: 'var(--green)', fontSize: 11 }}>SAFE</span>
                  <span>Abort All resets proxy in one click</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Numbered Capability Chapters (01-05) with Tight Left Index Rail */}
      <section id="capabilities" className="editorial-section" style={{ paddingBottom: 24 }}>
        <div className="paper-container">
          <div className="section-kicker">— CAPABILITY INDEX</div>
          <h2 className="section-serif-title">Five primitives, zero mock data</h2>
          <p className="section-lead">
            Every run produces reproducible, auditable receipts across load pacing, fault windows,
            and resilience deltas.
          </p>

          <div className="chapters-list">
            {/* 01 Open-Loop Load */}
            <div className="chapter-index-row">
              <div className="chapter-rail">
                <span className="chapter-rail-num">01</span>
                <span className="chapter-rail-tag">OPEN-LOOP</span>
              </div>

              <div className="chapter-content">
                <h3 className="chapter-title">Measure latency without hiding queue lag.</h3>
                <p className="chapter-body">
                  An open-loop pacing scheduler dispatches requests on fixed arrival timestamps
                  backed by log-linear HDR histogram buckets with multi-worker merging (
                  <code className="mono" style={{ fontSize: 12 }}>POST /api/metrics/merge</code>
                  ). Dispatch delay is tracked separately from upstream latency
                  so coordinated omission cannot mask a saturation cliff.
                </p>
                <p className="chapter-note">
                  When your p95 climbs past the SLO line, you see the exact second it gave way.
                </p>
              </div>

              <div className="diagram-plate">
                <svg viewBox="0 0 420 124" width="100%" height="124" aria-label="Latency distribution curve vs SLO threshold">
                  <line x1="20" y1="104" x2="400" y2="104" stroke="#D4D1C7" strokeWidth="1" />
                  <line
                    x1="20"
                    y1="42"
                    x2="400"
                    y2="42"
                    stroke="#A62B2B"
                    strokeWidth="1"
                    strokeDasharray="4 4"
                  />
                  <text x="24" y="34" fill="#A62B2B" fontSize="9.5" fontFamily="JetBrains Mono, monospace">
                    SLO p95 · 120ms
                  </text>
                  <path
                    d="M 20 96 C 80 92, 110 70, 165 64 C 220 58, 265 88, 310 54 C 340 30, 370 28, 396 32 L 396 104 L 20 104 Z"
                    fill="#ECEAE3"
                  />
                  <path
                    d="M 20 96 C 80 92, 110 70, 165 64 C 220 58, 265 88, 310 54 C 340 30, 370 28, 396 32"
                    fill="none"
                    stroke="#141413"
                    strokeWidth="1.75"
                  />
                  <circle cx="328" cy="42" r="4.5" fill="#A62B2B" />
                </svg>
                <div className="diagram-caption">
                  OPEN-LOOP P95 · 148MS BREACH · QUEUE LAG TRACKED
                </div>
              </div>
            </div>

            {/* 02 Parallel Fault Swimlanes */}
            <div className="chapter-index-row">
              <div className="chapter-rail">
                <span className="chapter-rail-num">02</span>
                <span className="chapter-rail-tag">SWIMLANES</span>
              </div>

              <div className="chapter-content">
                <h3 className="chapter-title">See overlapping faults in one calm glance.</h3>
                <p className="chapter-body">
                  Baseline-vs-drill swimlanes align load generation, proxy fault windows (jitter
                  ranges, malformed JSON, abrupt TCP drops), and upstream ports 4001 / 4002 side by
                  side — with automatic AUTO_ABORT markers on adaptive ramp breaking points.
                </p>
                <p className="chapter-note">
                  Scrub to any second to reconstruct the exact state around a latency spike.
                </p>
              </div>

              <div className="diagram-plate">
                <div className="paper-swimlane-row">
                  <span className="paper-swimlane-label">Loadgen</span>
                  <div className="paper-swimlane-track">
                    <div
                      className="paper-swimlane-bar"
                      style={{ left: '8%', width: '74%', background: '#141413' }}
                    />
                  </div>
                </div>
                <div className="paper-swimlane-row">
                  <span className="paper-swimlane-label">Proxy 3001</span>
                  <div className="paper-swimlane-track">
                    <div
                      className="paper-swimlane-bar"
                      style={{ left: '28%', width: '42%', background: '#1D6F4E' }}
                    />
                  </div>
                </div>
                <div className="paper-swimlane-row" style={{ marginBottom: 4 }}>
                  <span className="paper-swimlane-label">Upstream 4001</span>
                  <div className="paper-swimlane-track">
                    <div
                      className="paper-swimlane-bar"
                      style={{ left: '36%', width: '26%', background: '#A62B2B' }}
                    />
                  </div>
                </div>
                <div className="diagram-caption">
                  T=00S — T=20S · THREE LANES, OVERLAPPING FAULT WINDOW
                </div>
              </div>
            </div>

            {/* 03 What Changed (Delta Receipts) */}
            <div className="chapter-index-row">
              <div className="chapter-rail">
                <span className="chapter-rail-num">03</span>
                <span className="chapter-rail-tag">DIFF RECEIPT</span>
              </div>

              <div className="chapter-content">
                <h3 className="chapter-title">Delta receipts, not hand-waving.</h3>
                <p className="chapter-body">
                  Every A/B drill replays the exact PRNG seed and fault pipeline, persisting delta
                  receipts, automated failure-mode diagnoses, and SHA-256 hash-chained ledger
                  entries you can query directly with BQL (
                  <code className="mono" style={{ fontSize: 12 }}>FIND</code> /{' '}
                  <code className="mono" style={{ fontSize: 12 }}>ASSERT</code>).
                </p>
                <p className="chapter-note">
                  Deterministic replay turns &ldquo;it felt faster&rdquo; into signed evidence.
                </p>
              </div>

              <div className="diagram-plate">
                <table className="delta-receipt" aria-label="Sample delta receipt">
                  <tbody>
                    <tr>
                      <td>p50</td>
                      <td style={{ color: 'var(--green)' }}>-96.5%</td>
                    </tr>
                    <tr>
                      <td>p95</td>
                      <td style={{ color: 'var(--red)' }}>+18% (baseline)</td>
                    </tr>
                    <tr>
                      <td>Errors</td>
                      <td style={{ color: 'var(--ink)' }}>steady · 0.00%</td>
                    </tr>
                  </tbody>
                </table>
                <div className="diagram-caption">
                  DETERMINISTIC A/B DELTA · SEED 77421
                </div>
              </div>
            </div>

            {/* 04 Dependency Chain */}
            <div className="chapter-index-row">
              <div className="chapter-rail">
                <span className="chapter-rail-num">04</span>
                <span className="chapter-rail-tag">TOPOLOGY</span>
              </div>

              <div className="chapter-content">
                <h3 className="chapter-title">Keep the fault blast radius explicit.</h3>
                <p className="chapter-body">
                  Traffic flows strictly through the allowlisted proxy chain. Cloud metadata
                  endpoints, non-HTTP schemes, and unlisted hosts are rejected with HTTP 403 before
                  a single fault rule is armed.
                </p>
                <p className="chapter-note">
                  Built to run safely against local ports 4001 and 4002.
                </p>
              </div>

              <div className="diagram-plate">
                <div className="dep-chain" aria-label="Local service dependency chain">
                  <div className="dep-box">client</div>
                  <div className="dep-line" />
                  <div className="dep-box active">proxy :3001</div>
                  <div className="dep-line" />
                  <div className="dep-box">4001</div>
                  <div className="dep-line" />
                  <div className="dep-box">4002</div>
                </div>
                <div className="diagram-caption">
                  ALLOWLISTED LOCAL TOPOLOGY · SSRF GUARD ACTIVE
                </div>
              </div>
            </div>

            {/* 05 CI/CD Gate */}
            <div id="ci-gate" className="chapter-index-row" style={{ borderBottom: 'none' }}>
              <div className="chapter-rail">
                <span className="chapter-rail-num">05</span>
                <span className="chapter-rail-tag">CI/CD GATE</span>
              </div>

              <div className="chapter-content">
                <h3 className="chapter-title">Fail the build before users feel it.</h3>
                <p className="chapter-body">
                  Wire the same deterministic drill definition into pull requests. Export JSON,
                  Markdown, or CSV receipts and fail pipelines cleanly when p95 latency or error
                  budget burn exceeds your threshold.
                </p>
                <p className="chapter-note">
                  One command from local laptop to automated release gate.
                </p>
              </div>

              <div className="diagram-plate">
                <pre className="cli-plate" style={{ margin: 0 }}>
                  <span className="cli-muted">$ </span>
                  brownout run --config drill.yaml --slo-gate
                  {'\n'}
                  <span className="cli-muted">  target    </span>127.0.0.1:4001/orders
                  {'\n'}
                  <span className="cli-muted">  seed      </span>77421 · spike 25→60 rps
                  {'\n'}
                  <span className="cli-muted">  assert    </span>ASSERT burn_rate &lt; 1.5
                  {'\n'}
                  <span className="cli-green">  verdict   PASS · 0.00% errors · ledger verified</span>
                </pre>
                <div className="diagram-caption">
                  DETERMINISTIC EXIT CODES · MARKDOWN &amp; CSV RECEIPTS
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 5. "What Brownout Refuses" 2x3 Grid */}
      <section className="editorial-section">
        <div className="paper-container">
          <div className="section-kicker">— DESIGN COMMITMENTS</div>
          <h2 className="section-serif-title">What Brownout refuses</h2>

          <div className="refuses-grid">
            {[
              'Fake setTimeout chaos',
              'Coordinated omission',
              'Stuck faults after crash',
              'Cloud vendor lock-in',
              'Open SSRF targets',
              'Guessing root cause'
            ].map((item) => (
              <div key={item} className="refuse-item">
                <span className="refuse-x" aria-hidden="true">×</span>
                <span className="refuse-text">{item}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Quiet Footer */}
      <footer className="paper-container paper-footer">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <GaugeMark size={16} needleColor="#A62B2B" />
          <span className="serif" style={{ fontSize: 17, color: 'var(--ink)' }}>Brownout</span>
          <span>· Open-loop load, BQL assertions &amp; SHA-256 drill ledger</span>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 18 }}>
          <span className="mono" style={{ fontSize: 11 }}>:5173 · :3001 · :4001 · :4002</span>
          <button
            type="button"
            className="paper-btn paper-btn-outline paper-btn-sm"
            onClick={() => onOpenConsole('timeline')}
          >
            Open Console
          </button>
        </div>
      </footer>
    </div>
  );
};
