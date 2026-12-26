import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  analyzeMemoryTrend,
  linearSlopePerMin,
  legacyTwoPointSlopePerMin,
  recalculateReportTrends,
} from "../scripts/endurance-app.js";

const pt = (elapsedSec, rssMb, extra = {}) => ({
  elapsedSec,
  backend: { pid: extra.pid ?? 100, rssMb, heapUsedMb: extra.heapUsedMb ?? rssMb / 4, externalMb: extra.externalMb ?? 2, arrayBuffersMb: 0.1, heapTotalMb: rssMb / 2 },
  ...extra.top,
});

test("1. positive linear growth yields exact OLS slope, R^2=1, endpoint delta, and Theil-Sen slope", () => {
  // Exact +2.0 MB/min over 5 minutes
  const points = [0, 60, 120, 180, 240, 300].map((s, i) => pt(s, 100 + i * 2));
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.equal(trend.sampleCount, 6);
  assert.equal(trend.timeSpanMin, 5);
  assert.equal(trend.olsSlopeMbPerMin, 2);
  assert.equal(trend.rSquared, 1);
  assert.equal(trend.theilSenSlopeMbPerMin, 2);
  assert.equal(trend.endpointDeltaMb, 10);
  assert.equal(trend.endpointSlopeMbPerMin, 2);
  assert.equal(linearSlopePerMin(points, (p) => p.backend.rssMb), 2);
});

test("2. negative growth yields exact negative OLS and Theil-Sen slopes", () => {
  const points = [0, 60, 120, 180, 240].map((s, i) => pt(s, 120 - i * 1.5));
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.equal(trend.olsSlopeMbPerMin, -1.5);
  assert.equal(trend.theilSenSlopeMbPerMin, -1.5);
  assert.equal(trend.endpointDeltaMb, -6);
  assert.equal(trend.rSquared, 1);
});

test("3. constant measurements yield zero slope, zero delta, and R^2=1", () => {
  const points = [0, 30, 60, 90, 120].map((s) => pt(s, 88.5));
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.equal(trend.olsSlopeMbPerMin, 0);
  assert.equal(trend.theilSenSlopeMbPerMin, 0);
  assert.equal(trend.endpointDeltaMb, 0);
  assert.equal(trend.rSquared, 1);
});

test("4. exactly two distinct valid measurements return a valid slope (not null)", () => {
  const points = [pt(60, 100), pt(180, 105)];
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.ok(trend, "two distinct points must not return null");
  assert.equal(trend.sampleCount, 2);
  assert.equal(trend.timeSpanMin, 2);
  assert.equal(trend.olsSlopeMbPerMin, 2.5);
  assert.equal(trend.theilSenSlopeMbPerMin, 2.5);
  assert.equal(trend.endpointDeltaMb, 5);
  // Regression check against legacy bug which returned null for 2 points:
  assert.equal(legacyTwoPointSlopePerMin(points, (p) => p.backend.rssMb), null);
});

test("5. single snapshot returns null", () => {
  assert.equal(analyzeMemoryTrend([pt(60, 100)], (p) => p.backend.rssMb), null);
  assert.equal(linearSlopePerMin([pt(60, 100)], (p) => p.backend.rssMb), null);
  assert.equal(analyzeMemoryTrend([], (p) => p.backend.rssMb), null);
});

test("6. irregular timestamps use actual elapsed minutes (not index spacing)", () => {
  // Exact linear y = 50 + 3 * t_min with irregular spacing + fractional elapsedMs
  const msTimes = [0, 12_500, 90_000, 105_000, 300_000, 600_000];
  const points = msTimes.map((elapsedMs) => ({
    elapsedMs,
    elapsedSec: elapsedMs / 1000,
    backend: { rssMb: 50 + 3 * (elapsedMs / 60_000) },
  }));
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.equal(trend.sampleCount, 6);
  assert.equal(trend.timeSpanMin, 10);
  assert.equal(trend.olsSlopeMbPerMin, 3);
  assert.equal(trend.theilSenSlopeMbPerMin, 3);
  assert.equal(trend.rSquared, 1);
});

test("7. duplicate timestamps: all-identical returns null; partial duplicates handled cleanly", () => {
  const identical = [pt(60, 90), pt(60, 92), pt(60, 95)];
  assert.equal(analyzeMemoryTrend(identical, (p) => p.backend.rssMb), null);

  // Two observations at t=0 (mean 100), two at t=2m (mean 104) => OLS slope = +2.0 MB/min
  const partial = [pt(0, 99), pt(0, 101), pt(120, 103), pt(120, 105)];
  const trend = analyzeMemoryTrend(partial, (p) => p.backend.rssMb);
  assert.equal(trend.sampleCount, 4);
  assert.equal(trend.timeSpanMin, 2);
  assert.equal(trend.olsSlopeMbPerMin, 2);
  assert.equal(trend.theilSenSlopeMbPerMin, 2);
});

test("8. GC sawtooth tracks underlying steady baseline instead of endpoint swing", () => {
  // Repeating GC cycle [90, 98, 106, 90, 98, 106, 90, 98, 106] every minute
  // Endpoints go 90 -> 106 (+16 MB across 8 min = +2.0 MB/min endpoint bias),
  // whereas OLS captures the much flatter repeating sawtooth slope.
  const vals = [90, 98, 106, 90, 98, 106, 90, 98, 106];
  const points = vals.map((v, i) => pt(i * 60, v));
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.equal(trend.endpointSlopeMbPerMin, 2);
  assert.ok(Math.abs(trend.olsSlopeMbPerMin) < 1, `expected OLS slope < 1 MB/min, got ${trend.olsSlopeMbPerMin}`);
  assert.ok(trend.rSquared < 0.25, `expected low R^2 for pure sawtooth, got ${trend.rSquared}`);
});

test("9. large final allocation spike is visible in OLS/endpoint while resisted by Theil-Sen", () => {
  // Steady 100 MB for 9 minutes, then sudden 200 MB spike at minute 10
  const points = [0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600].map((s, i) => pt(s, i === 10 ? 200 : 100));
  const trend = analyzeMemoryTrend(points, (p) => p.backend.rssMb);
  assert.equal(trend.theilSenSlopeMbPerMin, 0, "Theil-Sen median pairwise slope should resist single final outlier");
  assert.equal(trend.endpointDeltaMb, 100);
  assert.equal(trend.endpointSlopeMbPerMin, 10);
  assert.ok(trend.olsSlopeMbPerMin > 4 && trend.olsSlopeMbPerMin < 6, `OLS should reflect partial pull (~4.55), got ${trend.olsSlopeMbPerMin}`);
});

test("10. missing and nonfinite values are rejected cleanly without NaN propagation", () => {
  const points = [
    pt(0, NaN),
    pt(30, Infinity),
    pt(60, 100),
    { elapsedSec: 90, backend: { rssMb: null } },
    { elapsedSec: 120, backend: { rssMb: "110" } },
    { elapsedSec: NaN, backend: { rssMb: 999 } },
    pt(180, 104),
    pt(240, -Infinity),
    pt(300, 108),
  ];
  const trend = analyzeMemoryTrend(points, (p) => p.backend?.rssMb);
  assert.equal(trend.sampleCount, 3);
  assert.equal(trend.timeSpanMin, 4);
  assert.equal(trend.olsSlopeMbPerMin, 2);
  assert.equal(trend.rSquared, 1);
  assert.equal(trend.theilSenSlopeMbPerMin, 2);
});

test("11. backend process restart isolates calculations to final PID in recovery mode", () => {
  const report = {
    schemaVersion: 5,
    mode: "recovery",
    snapshots: [
      pt(0, 50, { pid: 100 }),
      pt(60, 150, { pid: 100 }),
      pt(120, 250, { pid: 100 }),
      // Restart to PID 200 (flat ~90 MB)
      pt(180, 90, { pid: 200 }),
      pt(240, 90, { pid: 200 }),
      pt(300, 90, { pid: 200 }),
    ],
  };
  const before = structuredClone(report);
  const recalc = recalculateReportTrends(report);
  assert.deepEqual(report, before, "recalculateReportTrends must never mutate historical report");
  assert.equal(recalc.slopeScope, "steady_state_post_restart_pid_200");
  assert.equal(recalc.scopedSnapshots, 3);
  assert.equal(recalc.backendRssSlopeMbPerMin, 0);
  assert.equal(recalc.memoryTrends.rssMb.sampleCount, 3);
});

test("12. warm-up exclusion is applied exactly once across trends and windowSummary", () => {
  // 10 snapshots: warmupCount = floor(10 * 0.15) = 1 (first spike 500 MB excluded ONCE)
  const snaps = [
    pt(0, 500),
    ...Array.from({ length: 9 }, (_, i) => pt((i + 1) * 60, 100 + i)),
  ];
  const report = { schemaVersion: 5, mode: "uninterrupted", snapshots: snaps };
  const recalc = recalculateReportTrends(report);
  assert.equal(recalc.warmupExcludedCount, 1);
  assert.equal(recalc.steadyStateCount, 9);
  assert.equal(recalc.memoryTrends.rssMb.sampleCount, 9);
  assert.equal(recalc.windowSummary.warmupExcludedCount, 1);
  assert.equal(recalc.windowSummary.steadyStateCount, 9);
  assert.equal(recalc.backendRssSlopeMbPerMin, 1);
  assert.equal(recalc.memoryTrends.rssMb.rSquared, 1);
});

test("CLI --recalculate prints corrected OLS metrics without altering historical JSON file", () => {
  const dir = mkdtempSync(join(tmpdir(), "qz-recalc-"));
  try {
    const file = join(dir, "historical.json");
    const original = JSON.stringify({
      schemaVersion: 5,
      mode: "recovery",
      backendRssSlopeMbPerMin: 24.94,
      snapshots: [
        pt(180, 90, { pid: 42 }),
        pt(220, 95, { pid: 42 }),
        pt(260, 97, { pid: 42 }),
      ],
    }, null, 2);
    writeFileSync(file, original);

    const r = spawnSync(process.execPath, ["scripts/endurance-app.js", `--recalculate=${file}`], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.memoryTrends.rssMb.sampleCount, 3);
    assert.ok(out.legacyTwoPointComparison.rssMbPerMin !== out.backendRssSlopeMbPerMin);
    assert.equal(readFileSync(file, "utf8"), original, "historical file on disk must stay unchanged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
