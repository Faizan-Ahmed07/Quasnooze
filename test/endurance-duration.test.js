import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  parseDurationMs,
  getDurationArg,
  parseModeArg,
  parseBrowserPolicy,
  checkDurationCompliance,
  computeWindowSummary,
  evaluateAcceptance,
} from "../scripts/endurance-app.js";

test("endurance duration parsing accepts valid positive durations", () => {
  assert.equal(parseDurationMs("5s"), 5_000);
  assert.equal(parseDurationMs("30s"), 30_000);
  assert.equal(parseDurationMs("5m"), 300_000);
  assert.equal(parseDurationMs("30m"), 1_800_000);
  assert.equal(parseDurationMs("2h"), 7_200_000);
  assert.equal(parseDurationMs(" 30M "), 1_800_000);
});

test("endurance duration parsing strictly rejects missing, empty, zero, negative & invalid values", () => {
  assert.throws(() => parseDurationMs(undefined), /Missing required/);
  assert.throws(() => parseDurationMs(null), /Missing required/);
  assert.throws(() => parseDurationMs(""), /Empty --duration/);
  assert.throws(() => parseDurationMs("   "), /Empty --duration/);
  assert.throws(() => parseDurationMs("0s"), /greater than zero/);
  assert.throws(() => parseDurationMs("-5m"), /Invalid --duration/);
  assert.throws(() => parseDurationMs("1s"), /Minimum supported/);
  assert.throws(() => parseDurationMs("30"), /Invalid --duration/);
  assert.throws(() => parseDurationMs("abc"), /Invalid --duration/);
});

test("getDurationArg rejects missing and empty flags without silently defaulting", () => {
  assert.throws(() => getDurationArg([]), /Missing required/);
  assert.throws(() => getDurationArg(["--duration"]), /Missing value/);
  assert.equal(getDurationArg(["--duration="]), "");
  assert.equal(getDurationArg(["--duration=30m"]), "30m");
  assert.equal(getDurationArg(["--duration", "30m"]), "30m");
});

test("endurance CLI exits non-zero when --duration is empty, missing, or invalid", () => {
  for (const args of [[], ["--duration="], ["--duration=   "], ["--duration=invalid"]]) {
    const r = spawnSync(process.execPath, ["scripts/endurance-app.js", ...args], { encoding: "utf8" });
    assert.equal(r.status, 1, `expected exit 1 for args ${JSON.stringify(args)}, got ${r.status}`);
    assert.match(r.stderr, /\[endurance\] fatal:/);
  }
});

test("checkDurationCompliance strictly enforces actualWallClockMs >= requested duration (no 1% tolerance)", () => {
  const early = checkDurationCompliance(300_400, 1_800_000);
  assert.equal(early.ok, false);
  assert.match(early.reason, /fell short/);

  const justUnder = checkDurationCompliance(1_799_999, 1_800_000);
  assert.equal(justUnder.ok, false, "1 ms short of 30m must fail");
  assert.equal(justUnder.minRequiredMs, 1_800_000);

  const ninetyNinePct = checkDurationCompliance(Math.floor(1_800_000 * 0.99), 1_800_000);
  assert.equal(ninetyNinePct.ok, false, "99% (29m 42s) must fail strict duration check");

  const exact = checkDurationCompliance(1_800_000, 1_800_000);
  assert.equal(exact.ok, true);

  const ok = checkDurationCompliance(1_800_120, 1_800_000);
  assert.equal(ok.ok, true);
});

test("parseModeArg and parseBrowserPolicy strictly validate CLI flags", () => {
  assert.equal(parseModeArg([]), "recovery");
  assert.equal(parseModeArg(["--mode=uninterrupted"]), "uninterrupted");
  assert.equal(parseModeArg(["--mode", "recovery"]), "recovery");
  assert.throws(() => parseModeArg(["--mode=invalid"]), /Invalid --mode/);
  assert.throws(() => parseModeArg(["--mode"]), /Missing value/);

  assert.equal(parseBrowserPolicy([]), "optional");
  assert.equal(parseBrowserPolicy(["--require-browser"]), "required");
  assert.equal(parseBrowserPolicy(["--backend-only"]), "backend_only");
  assert.throws(() => parseBrowserPolicy(["--require-browser", "--backend-only"]), /Cannot pass both/);
});

test("evaluateAcceptance rejects missing Chromium in required mode, missing telemetry & unresolved ops", () => {
  const fullStats = {
    rssMb: 90,
    heapUsedMb: 18,
    heapTotalMb: 28,
    externalMb: 4,
    arrayBuffersMb: 0.2,
    eventLoopP50Ms: 20,
    eventLoopP99Ms: 25,
    activeHandles: 6,
    activeRequests: 0,
    pendingApprovals: 0,
  };
  const passing = evaluateAcceptance({
    mode: "recovery",
    browserPolicy: "required",
    browserMode: "chromium_connected",
    browserPageVisits: 12,
    durationCompliance: { ok: true },
    cyclesCompleted: 100,
    errors: 0,
    persistenceVerified: true,
    restartVerified: true,
    demoMetricsIsolated: true,
    outstandingOperations: { activeRequests: 0, pendingApprovals: 0 },
    finalBackendStats: fullStats,
  });
  assert.equal(passing.status, "pass");
  assert.deepEqual(passing.failedChecks, []);

  const missingBrowser = evaluateAcceptance({
    mode: "recovery",
    browserPolicy: "required",
    browserMode: "PLAYWRIGHT_UNAVAILABLE",
    browserPageVisits: 0,
    durationCompliance: { ok: true },
    cyclesCompleted: 100,
    errors: 0,
    persistenceVerified: true,
    restartVerified: true,
    demoMetricsIsolated: true,
    outstandingOperations: { activeRequests: 0, pendingApprovals: 0 },
    finalBackendStats: fullStats,
  });
  assert.equal(missingBrowser.status, "fail");
  assert.ok(missingBrowser.failedChecks.includes("browserCoverage"));

  const backendOnlyPass = evaluateAcceptance({
    mode: "uninterrupted",
    browserPolicy: "backend_only",
    browserMode: "BACKEND_ONLY_EXPLICIT",
    browserPageVisits: 0,
    durationCompliance: { ok: true },
    cyclesCompleted: 100,
    errors: 0,
    persistenceVerified: true,
    restartVerified: false,
    demoMetricsIsolated: true,
    outstandingOperations: { activeRequests: 0, pendingApprovals: 0 },
    finalBackendStats: fullStats,
  });
  assert.equal(backendOnlyPass.status, "pass");

  const pendingFail = evaluateAcceptance({
    mode: "uninterrupted",
    browserPolicy: "backend_only",
    durationCompliance: { ok: true },
    cyclesCompleted: 100,
    errors: 0,
    persistenceVerified: false,
    demoMetricsIsolated: true,
    outstandingOperations: { activeRequests: 1, pendingApprovals: 2 },
    finalBackendStats: { ...fullStats, arrayBuffersMb: undefined },
  });
  assert.equal(pendingFail.status, "fail");
  assert.ok(pendingFail.failedChecks.includes("persistenceVerified"));
  assert.ok(pendingFail.failedChecks.includes("noOutstandingOperations"));
  assert.ok(pendingFail.failedChecks.includes("telemetryComplete"));
});

test("computeWindowSummary separates warm-up from early/middle/final steady-state windows", () => {
  const snaps = Array.from({ length: 12 }, (_, i) => ({
    elapsedSec: (i + 1) * 10,
    tempStorageBytes: 1000 + i * 100,
    backend: {
      rssMb: 80 + i,
      heapUsedMb: 15 + i * 0.5,
      heapTotalMb: 25,
      externalMb: 3,
      arrayBuffersMb: 0.2,
      activeHandles: 6,
      eventLoopP99Ms: 22,
    },
  }));
  const summary = computeWindowSummary(snaps);
  assert.equal(summary.warmupExcludedCount, 1);
  assert.equal(summary.steadyStateCount, 11);
  assert.ok(summary.early && summary.middle && summary.final);
  assert.ok(summary.final.rssMbAvg > summary.early.rssMbAvg);
  assert.match(summary.note, /does not establish a leak/i);
});
