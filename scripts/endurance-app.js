#!/usr/bin/env node
/**
 * scripts/endurance-app.js — Phase 11 Application Endurance Harness (v5).
 *
 * Strictly validates --duration=<value> (rejects missing, empty, zero, or invalid
 * values; never falls back silently to a shorter duration) and enforces that
 * actual elapsed wall-clock time is >= 100% of the requested duration.
 *
 * Supports two independently selectable run modes:
 *   --mode=recovery       (default) controlled mid-run backend restart & persistence check
 *   --mode=uninterrupted  continuous run without restart for long-running memory stability
 *
 * Supports explicit browser acceptance policy:
 *   --require-browser     fails if real Chromium cannot connect or completes 0 visits
 *   --backend-only        explicitly labeled backend-only mode when Chromium is absent
 *
 * Cleanly separates measurements across:
 *   - backend            (actual Quasnooze backend subprocess via /api/beta/runtime-stats;
 *                         reports rssMb, heapUsedMb, heapTotalMb, externalMb, arrayBuffersMb,
 *                         eventLoopP50Ms, eventLoopP99Ms, activeHandles, activeRequests, pendingApprovals)
 *   - driver             (this Node test-runner process)
 *   - browser            (real Chromium JS heap + navigation latency when connected, else NOT_MEASURED)
 *   - windowsCompanion   (explicitly NOT_MEASURED unless connected)
 *   - ollamaModelServer  (explicitly NOT_MEASURED unless live Ollama reachable)
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync, statSync, existsSync, openSync, fstatSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export function parseDurationMs(rawInput) {
  if (rawInput === undefined || rawInput === null) {
    throw new Error("Missing required --duration=<value> argument (e.g. --duration=5m, --duration=30m, --duration=2h).");
  }
  const raw = String(rawInput).trim().toLowerCase();
  if (!raw) {
    throw new Error("Empty --duration= argument. Refusing to fall back to a default duration.");
  }
  const m = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(raw);
  if (!m) {
    throw new Error(`Invalid --duration="${raw}". Use a positive number with unit s, m, or h (e.g. 30s, 5m, 30m, 2h).`);
  }
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid --duration="${raw}". Duration must be greater than zero.`);
  }
  const mult = m[2] === "h" ? 3_600_000 : m[2] === "m" ? 60_000 : 1_000;
  const ms = Math.round(n * mult);
  if (ms < 5_000) {
    throw new Error(`Invalid --duration="${raw}". Minimum supported duration is 5s.`);
  }
  return ms;
}

export function getDurationArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? "");
    if (a === "--duration") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value after --duration. Provide e.g. --duration=30m.");
      }
      return next;
    }
    if (a.startsWith("--duration=")) {
      return a.slice("--duration=".length);
    }
  }
  throw new Error("Missing required --duration=<value> argument (e.g. --duration=5m, --duration=30m, --duration=2h).");
}

export function parseModeArg(argv = process.argv.slice(2)) {
  let raw = "recovery";
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? "");
    if (a === "--mode") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value after --mode. Use --mode=recovery or --mode=uninterrupted.");
      }
      raw = next;
    } else if (a.startsWith("--mode=")) {
      raw = a.slice("--mode=".length);
    }
  }
  const mode = String(raw).trim().toLowerCase();
  if (mode !== "recovery" && mode !== "uninterrupted") {
    throw new Error(`Invalid --mode="${raw}". Use "recovery" or "uninterrupted".`);
  }
  return mode;
}

export function parseBrowserPolicy(argv = process.argv.slice(2)) {
  const requireBrowser = argv.includes("--require-browser");
  const backendOnly = argv.includes("--backend-only");
  if (requireBrowser && backendOnly) {
    throw new Error("Cannot pass both --require-browser and --backend-only.");
  }
  return backendOnly ? "backend_only" : (requireBrowser ? "required" : "optional");
}

export function checkDurationCompliance(actualWallClockMs, targetMs) {
  const minRequiredMs = targetMs;
  const ok = actualWallClockMs >= minRequiredMs;
  return {
    ok,
    requestedMs: targetMs,
    minRequiredMs,
    actualWallClockMs,
    ratio: targetMs > 0 ? Math.round((actualWallClockMs / targetMs) * 10000) / 10000 : 0,
    reason: ok
      ? "Actual elapsed time met or exceeded requested duration."
      : `Actual elapsed time (${actualWallClockMs} ms) fell short of requested duration (${targetMs} ms).`,
  };
}

export function computeWindowSummary(snapshots, { warmupAlreadyExcluded = false } = {}) {
  const numeric = snapshots.filter((s) => s?.backend && typeof s.backend === "object" && typeof s.backend.rssMb === "number");
  if (!numeric.length) {
    return {
      warmupExcludedCount: 0,
      steadyStateCount: 0,
      early: null,
      middle: null,
      final: null,
      note: "A positive slope alone does not establish a leak, nor does a negative slope prove stability.",
    };
  }
  const warmupCount = !warmupAlreadyExcluded && numeric.length >= 6
    ? Math.max(1, Math.floor(numeric.length * 0.15))
    : 0;
  const steady = numeric.slice(warmupCount);
  const avg = (arr, fn) => {
    const vals = arr.map(fn).filter((v) => typeof v === "number" && Number.isFinite(v));
    if (!vals.length) return null;
    return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
  };
  const summarizeSlice = (arr) => arr.length ? {
    samples: arr.length,
    elapsedRangeSec: [arr[0].elapsedSec, arr[arr.length - 1].elapsedSec],
    rssMbAvg: avg(arr, (s) => s.backend.rssMb),
    heapUsedMbAvg: avg(arr, (s) => s.backend.heapUsedMb),
    heapTotalMbAvg: avg(arr, (s) => s.backend.heapTotalMb),
    externalMbAvg: avg(arr, (s) => s.backend.externalMb),
    arrayBuffersMbAvg: avg(arr, (s) => s.backend.arrayBuffersMb),
    activeHandlesAvg: avg(arr, (s) => s.backend.activeHandles),
    eventLoopP99MsAvg: avg(arr, (s) => s.backend.eventLoopP99Ms),
    tempStorageBytesAvg: avg(arr, (s) => s.tempStorageBytes),
  } : null;

  const third = Math.max(1, Math.floor(steady.length / 3));
  return {
    warmupExcludedCount: warmupCount,
    steadyStateCount: steady.length,
    early: summarizeSlice(steady.slice(0, third)),
    middle: summarizeSlice(steady.slice(third, third * 2)),
    final: summarizeSlice(steady.slice(third * 2)),
    note: "A positive slope alone does not establish a leak, nor does a negative slope prove stability.",
  };
}

export function evaluateAcceptance({
  mode = "recovery",
  browserPolicy = "required",
  browserMode = "NOT_MEASURED",
  browserPageVisits = 0,
  durationCompliance = { ok: false },
  cyclesCompleted = 0,
  errors = 0,
  persistenceVerified = false,
  restartVerified = false,
  demoMetricsIsolated = false,
  outstandingOperations = { activeRequests: null, pendingApprovals: null },
  finalBackendStats = null,
} = {}) {
  const browserOk = browserPolicy === "required"
    ? (browserMode === "chromium_connected" && browserPageVisits > 0)
    : true;
  const restartOk = mode === "recovery" ? restartVerified === true : true;
  const outstandingOk = outstandingOperations?.activeRequests === 0 && outstandingOperations?.pendingApprovals === 0;
  const requiredTelemetryKeys = [
    "rssMb",
    "heapUsedMb",
    "heapTotalMb",
    "externalMb",
    "arrayBuffersMb",
    "eventLoopP50Ms",
    "eventLoopP99Ms",
    "activeHandles",
    "activeRequests",
    "pendingApprovals",
  ];
  const telemetryComplete = Boolean(finalBackendStats) && requiredTelemetryKeys.every((k) => typeof finalBackendStats[k] === "number" && Number.isFinite(finalBackendStats[k]));
  const checks = {
    durationCompliant: durationCompliance?.ok === true,
    zeroUnexpectedErrors: errors === 0,
    nonzeroWorkload: cyclesCompleted > 0,
    browserCoverage: browserOk,
    persistenceVerified: persistenceVerified === true,
    restartRecovery: restartOk,
    demoMetricsIsolated: demoMetricsIsolated === true,
    noOutstandingOperations: outstandingOk,
    telemetryComplete,
  };
  const failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return {
    status: failedChecks.length === 0 ? "pass" : "fail",
    checks,
    failedChecks,
  };
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
    });
    srv.on("error", reject);
  });
}

function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * (s.length - 1)))] * 100) / 100;
}

function summarizeSeries(values) {
  if (!values.length) return { count: 0, medianMs: null, p95Ms: null, maxMs: null };
  return {
    count: values.length,
    medianMs: pct(values, 50),
    p95Ms: pct(values, 95),
    maxMs: Math.round(Math.max(...values) * 100) / 100,
  };
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

function readElapsedMin(point) {
  if (!point || typeof point !== "object") return NaN;
  if (typeof point.elapsedMs === "number" && Number.isFinite(point.elapsedMs)) {
    return point.elapsedMs / 60_000;
  }
  if (typeof point.elapsedSec === "number" && Number.isFinite(point.elapsedSec)) {
    return point.elapsedSec / 60;
  }
  return NaN;
}

/**
 * Legacy 2-point estimator retained solely for transparent side-by-side
 * comparison when recalculating historical v3/v4/v5 endurance reports.
 */
export function legacyTwoPointSlopePerMin(points, readVal) {
  const valid = (Array.isArray(points) ? points : []).filter((s) => {
    const t = readElapsedMin(s);
    const y = readVal(s);
    return Number.isFinite(t) && typeof y === "number" && Number.isFinite(y);
  });
  if (valid.length < 2) return null;
  const startPt = valid[Math.min(1, valid.length - 1)];
  const endPt = valid[valid.length - 1];
  const dMin = readElapsedMin(endPt) - readElapsedMin(startPt);
  if (dMin <= 0) return null;
  return round4((readVal(endPt) - readVal(startPt)) / dMin);
}

/**
 * Ordinary least-squares linear regression + robust Theil-Sen median slope
 * over all valid observations using actual elapsed timestamps in minutes.
 */
export function analyzeMemoryTrend(points, readVal) {
  const obs = [];
  for (let i = 0; i < (Array.isArray(points) ? points.length : 0); i += 1) {
    const p = points[i];
    const t = readElapsedMin(p);
    const y = readVal(p);
    if (Number.isFinite(t) && typeof y === "number" && Number.isFinite(y)) {
      obs.push({ t, y, order: i });
    }
  }
  if (obs.length < 2) return null;
  obs.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.order - b.order));

  const n = obs.length;
  const tMin = obs[0].t;
  const tMax = obs[n - 1].t;
  const timeSpanMin = tMax - tMin;
  if (!(timeSpanMin > 0)) return null;

  let sumT = 0;
  let sumY = 0;
  let minMb = Infinity;
  let maxMb = -Infinity;
  for (const pt of obs) {
    sumT += pt.t;
    sumY += pt.y;
    if (pt.y < minMb) minMb = pt.y;
    if (pt.y > maxMb) maxMb = pt.y;
  }
  const meanT = sumT / n;
  const meanY = sumY / n;

  let varT = 0;
  let covTY = 0;
  let ssTot = 0;
  for (const pt of obs) {
    const dt = pt.t - meanT;
    const dy = pt.y - meanY;
    varT += dt * dt;
    covTY += dt * dy;
    ssTot += dy * dy;
  }
  if (!(varT > 0)) return null;

  const slope = covTY / varT;
  const intercept = meanY - slope * meanT;
  let ssRes = 0;
  for (const pt of obs) {
    const err = pt.y - (intercept + slope * pt.t);
    ssRes += err * err;
  }
  const rSquared = ssTot === 0 ? 1 : Math.max(0, Math.min(1, 1 - ssRes / ssTot));

  // Robust Theil-Sen median pairwise slope (capped sample size keeps runtime bounded).
  const tsObs = n <= 250
    ? obs
    : Array.from({ length: 250 }, (_, k) => obs[Math.round((k * (n - 1)) / 249)]);
  const pairSlopes = [];
  for (let i = 0; i < tsObs.length; i += 1) {
    for (let j = i + 1; j < tsObs.length; j += 1) {
      const dt = tsObs[j].t - tsObs[i].t;
      if (dt > 0) pairSlopes.push((tsObs[j].y - tsObs[i].y) / dt);
    }
  }
  let theilSenSlope = null;
  if (pairSlopes.length) {
    pairSlopes.sort((a, b) => a - b);
    const mid = Math.floor(pairSlopes.length / 2);
    theilSenSlope = pairSlopes.length % 2 === 1
      ? pairSlopes[mid]
      : (pairSlopes[mid - 1] + pairSlopes[mid]) / 2;
  }

  const firstMb = obs[0].y;
  const lastMb = obs[n - 1].y;
  const endpointDeltaMb = lastMb - firstMb;
  const endpointSlopeMbPerMin = endpointDeltaMb / timeSpanMin;

  return {
    sampleCount: n,
    timeSpanMin: round4(timeSpanMin),
    olsSlopeMbPerMin: round4(slope),
    rSquared: round4(rSquared),
    theilSenSlopeMbPerMin: theilSenSlope === null ? null : round4(theilSenSlope),
    endpointDeltaMb: round4(endpointDeltaMb),
    endpointSlopeMbPerMin: round4(endpointSlopeMbPerMin),
    firstMb: round4(firstMb),
    lastMb: round4(lastMb),
    minMb: round4(minMb),
    maxMb: round4(maxMb),
  };
}

export function linearSlopePerMin(points, readVal) {
  return analyzeMemoryTrend(points, readVal)?.olsSlopeMbPerMin ?? null;
}

/**
 * Pure recalculation helper for existing historical endurance JSON reports.
 * Leaves the input object untouched, isolates the final backend PID in recovery
 * mode, applies warm-up exclusion exactly once, and computes OLS + Theil-Sen
 * memory trends alongside the legacy 2-point estimate for transparency.
 */
export function recalculateReportTrends(report, { warmupFraction = 0.15 } = {}) {
  const snapshots = Array.isArray(report?.snapshots) ? report.snapshots : [];
  const mode = report?.mode || (report?.restartVerified === "NOT_APPLICABLE_UNINTERRUPTED_MODE" ? "uninterrupted" : "recovery");
  const backendSnaps = snapshots.filter((s) => s?.backend && typeof s.backend === "object" && typeof s.backend.pid === "number");
  const finalPid = backendSnaps.length ? backendSnaps[backendSnaps.length - 1].backend.pid : null;
  const scoped = mode === "recovery" && finalPid !== null
    ? snapshots.filter((s) => s?.backend?.pid === finalPid)
    : snapshots;

  const warmupExcludedCount = scoped.length >= 6
    ? Math.max(1, Math.floor(scoped.length * warmupFraction))
    : 0;
  const steady = scoped.slice(warmupExcludedCount);

  const memoryTrends = {
    rssMb: analyzeMemoryTrend(steady, (s) => s?.backend?.rssMb),
    heapUsedMb: analyzeMemoryTrend(steady, (s) => s?.backend?.heapUsedMb),
    heapTotalMb: analyzeMemoryTrend(steady, (s) => s?.backend?.heapTotalMb),
    externalMb: analyzeMemoryTrend(steady, (s) => s?.backend?.externalMb),
    arrayBuffersMb: analyzeMemoryTrend(steady, (s) => s?.backend?.arrayBuffersMb),
  };
  const legacyTwoPointComparison = {
    rssMbPerMin: legacyTwoPointSlopePerMin(steady, (s) => s?.backend?.rssMb),
    heapUsedMbPerMin: legacyTwoPointSlopePerMin(steady, (s) => s?.backend?.heapUsedMb),
    externalMbPerMin: legacyTwoPointSlopePerMin(steady, (s) => s?.backend?.externalMb),
  };
  const windowSummary = {
    ...computeWindowSummary(steady, { warmupAlreadyExcluded: true }),
    warmupExcludedCount,
  };

  return {
    sourceSchemaVersion: report?.schemaVersion ?? null,
    mode,
    slopeScope: mode === "recovery" && finalPid !== null
      ? `steady_state_post_restart_pid_${finalPid}`
      : "steady_state_all_snapshots",
    totalSnapshots: snapshots.length,
    scopedSnapshots: scoped.length,
    warmupExcludedCount,
    steadyStateCount: steady.length,
    backendRssSlopeMbPerMin: memoryTrends.rssMb?.olsSlopeMbPerMin ?? null,
    backendHeapSlopeMbPerMin: memoryTrends.heapUsedMb?.olsSlopeMbPerMin ?? null,
    backendHeapTotalSlopeMbPerMin: memoryTrends.heapTotalMb?.olsSlopeMbPerMin ?? null,
    backendExternalSlopeMbPerMin: memoryTrends.externalMb?.olsSlopeMbPerMin ?? null,
    backendArrayBuffersSlopeMbPerMin: memoryTrends.arrayBuffersMb?.olsSlopeMbPerMin ?? null,
    memoryTrends,
    legacyTwoPointComparison,
    windowSummary,
    note: "A positive slope alone does not establish a leak, nor does a negative slope prove stability.",
  };
}

function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) total += dirSizeBytes(full);
      else {
        try { total += statSync(full).size; } catch {}
      }
    }
  } catch {}
  return total;
}

const TRACKED_STORE_FILES = [
  "workflows.json",
  "file-organize.json",
  "file-journal.json",
  "documents-library.json",
  "tasks.json",
  "reminders.json",
];

function collectPerStoreMetrics(dataDir) {
  const out = {};
  for (const name of TRACKED_STORE_FILES) {
    const full = join(dataDir, name);
    let fd = null;
    try {
      fd = openSync(full, "r");
      const st = fstatSync(fd);
      let records = null;
      if (st.isFile() && st.size <= 5 * 1024 * 1024) {
        try {
          const parsed = JSON.parse(readFileSync(fd, "utf8"));
          if (Array.isArray(parsed)) records = parsed.length;
          else if (parsed && typeof parsed === "object") {
            if (Array.isArray(parsed.executions) || Array.isArray(parsed.workflows)) {
              records = {
                workflows: Array.isArray(parsed.workflows) ? parsed.workflows.length : 0,
                executions: Array.isArray(parsed.executions) ? parsed.executions.length : 0,
                triggerRecords: parsed.triggerRecords && typeof parsed.triggerRecords === "object" ? Object.keys(parsed.triggerRecords).length : 0,
              };
            } else if (Array.isArray(parsed.batches) || Array.isArray(parsed.folders)) {
              records = {
                folders: Array.isArray(parsed.folders) ? parsed.folders.length : 0,
                batches: Array.isArray(parsed.batches) ? parsed.batches.length : 0,
              };
            }
          }
        } catch {}
      }
      out[name] = { bytes: st.size, records };
    } catch {
      out[name] = { bytes: 0, records: 0 };
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(origin, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}

async function spawnBackend(dataDir, workspaceDir, port) {
  const child = spawn(
    process.execPath,
    ["-e", 'import("./src/server.js").then(m => { const s = m.createQuasnoozeServer(); s.listen(Number(process.env.PINCH_PORT), "127.0.0.1"); })'],
    {
      cwd: resolve("."),
      env: {
        ...process.env,
        PINCH_DATA: dataDir,
        QUASNOOZE_DATA: dataDir,
        PINCH_WORKSPACE: workspaceDir,
        QUASNOOZE_WORKSPACE: workspaceDir,
        PINCH_HOST: "127.0.0.1",
        QUASNOOZE_HOST: "127.0.0.1",
        PINCH_PORT: String(port),
        QUASNOOZE_PORT: String(port),
        PINCH_KEY: "",
        QUASNOOZE_KEY: "",
        LLM_PROVIDER: "ollama",
        OLLAMA_URL: "http://127.0.0.1:1",
        TELEGRAM_TOKEN: "",
        DISCORD_TOKEN: "",
        SLACK_BOT_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const origin = `http://127.0.0.1:${port}`;
  const ok = await waitForHealth(origin);
  if (!ok) {
    child.kill("SIGTERM");
    throw new Error(`Backend failed to start on ${origin}: ${stderr.slice(0, 400)}`);
  }
  return { child, origin, getStderr: () => stderr };
}

async function stopBackend(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((r) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 4_000);
    child.once("exit", () => { clearTimeout(t); r(); });
  });
}

async function tryLoadPlaywright() {
  for (const spec of ["playwright", "playwright-core"]) {
    try {
      const mod = await import(spec);
      if (mod.chromium) return mod.chromium;
    } catch {}
    try {
      const mod = require(spec);
      if (mod.chromium) return mod.chromium;
    } catch {}
  }
  const extraDirs = [
    process.env.PLAYWRIGHT_DIR,
    "/tmp/pw/node_modules/playwright-core",
    join(tmpdir(), "pw", "node_modules", "playwright-core"),
  ].filter(Boolean);
  for (const dir of extraDirs) {
    if (existsSync(dir)) {
      try {
        const mod = require(dir);
        if (mod.chromium) return mod.chromium;
      } catch {}
    }
  }
  return null;
}

async function main() {
  const argv = process.argv.slice(2);
  const recalcFlag = argv.find((a) => a.startsWith("--recalculate="));
  if (recalcFlag) {
    const inputPath = resolve(recalcFlag.slice("--recalculate=".length));
    const parsed = JSON.parse(readFileSync(inputPath, "utf8"));
    console.log(JSON.stringify(recalculateReportTrends(parsed), null, 2));
    return;
  }
  const durationLabel = getDurationArg(argv);
  const mode = parseModeArg(argv);
  const browserPolicy = parseBrowserPolicy(argv);
  const targetMs = parseDurationMs(durationLabel);
  const classification = targetMs >= 2 * 3_600_000
    ? (mode === "uninterrupted" ? "RELEASE_CANDIDATE_UNINTERRUPTED_2H_PLUS" : "RELEASE_CANDIDATE_ENDURANCE")
    : targetMs >= 30 * 60_000
      ? "EXTENDED_ENDURANCE_30M_PLUS"
      : targetMs >= 5 * 60_000
        ? "PR_VALIDATION_ENDURANCE_5M"
        : "SMOKE_CHECK_NOT_ENDURANCE";

  const dataDir = mkdtempSync(join(tmpdir(), "quasnooze-endurance-data-"));
  const workspaceDir = mkdtempSync(join(tmpdir(), "quasnooze-endurance-ws-"));
  const docsFixtureDir = join(workspaceDir, "endurance-docs");
  const orgFixtureDir = join(workspaceDir, "endurance-org");
  mkdirSync(docsFixtureDir, { recursive: true });
  mkdirSync(orgFixtureDir, { recursive: true });
  writeFileSync(join(docsFixtureDir, "project-note.md"), "# Endurance Doc\nBudget: $4,200\nUpdated: 2026-12-26\n");
  writeFileSync(join(orgFixtureDir, "invoice-sample.txt"), "Endurance sample invoice 2026-12\n");
  writeFileSync(join(orgFixtureDir, "keep-data.csv"), "k,v\na,1\n");

  const port = await getFreePort();
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const snapshotIntervalMs = Math.max(5_000, Math.min(60_000, Math.floor(targetMs / 6)));
  const snapshots = [];
  const allLatenciesMs = [];
  const opBuckets = {
    nav: [],
    readiness: [],
    tasks: [],
    reminders: [],
    docsIndex: [],
    orgPreview: [],
    flagshipPropose: [],
    flagshipReject: [],
    flagshipExecute: [],
    flagshipUndo: [],
    flagshipCleanup: [],
    searchAbort: [],
    restart: [],
    browserNav: [],
  };
  const recordOp = async (name, fn) => {
    const o0 = performance.now();
    try {
      return await fn();
    } finally {
      opBuckets[name].push(Math.round((performance.now() - o0) * 100) / 100);
    }
  };

  let errors = 0;
  let operationsCompleted = 0;
  let operationsCancelled = 0;
  let operationsFailed = 0;
  let approvalCancellations = 0;
  let approvalRejectionsVerified = 0;
  let searchAborts = 0;
  let remindersExercised = 0;
  let docsIndexedCycles = 0;
  let organizePreviews = 0;
  let persistenceVerified = false;
  let restartVerified = false;
  let demoMetricsIsolated = true;
  let cycles = 0;
  let browserMode = browserPolicy === "backend_only" ? "BACKEND_ONLY_EXPLICIT" : "NOT_MEASURED";
  let browser = null;
  let browserPageVisits = 0;
  let backend = null;

  try {
    backend = await spawnBackend(dataDir, workspaceDir, port);

    if (browserPolicy !== "backend_only") {
      const chromium = await tryLoadPlaywright();
      if (chromium) {
        try {
          browser = await chromium.launch({
            headless: true,
            ...(process.env.QUASNOOZE_CHROMIUM_EXECUTABLE ? { executablePath: process.env.QUASNOOZE_CHROMIUM_EXECUTABLE } : {}),
            args: ["--no-sandbox", "--disable-dev-shm-usage"],
          });
          browserMode = "chromium_connected";
        } catch {
          browser = null;
          browserMode = "CHROMIUM_LAUNCH_FAILED";
        }
      } else {
        browserMode = "PLAYWRIGHT_UNAVAILABLE";
      }
      if (browserPolicy === "required" && browserMode !== "chromium_connected") {
        throw new Error(`Browser-required mode failed: ${browserMode}`);
      }
    }

    // Create a persistent sentinel task BEFORE restart check
    const sentinelRes = await fetch(`${backend.origin}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Endurance persistence sentinel task" }),
    });
    const sentinel = await sentinelRes.json();
    const sentinelId = sentinel.id;

    let nextSnapshotAt = t0 + snapshotIntervalMs;
    let didMidRestart = false;
    const restartAt = t0 + targetMs * 0.5;
    let windowLatencies = [];
    let prevDriverCpu = process.cpuUsage();

    const pages = [
      "/index.html",
      "/desktop.html",
      "/beta.html",
      "/documents.html",
      "/organize.html",
      "/workflows.html",
      "/api/beta/readiness",
    ];

    while (performance.now() - t0 < targetMs) {
      cycles += 1;
      const c0 = performance.now();
      try {
        // 1. Conversation & multi-page navigation (separate /api/beta/readiness from static HTML nav)
        const target = pages[cycles % pages.length];
        await recordOp(target === "/api/beta/readiness" ? "readiness" : "nav", async () => {
          const navRes = await fetch(`${backend.origin}${target}`);
          if (!navRes.ok) throw new Error(`${target} returned HTTP ${navRes.status}`);
        });

        // 2. Real task CRUD (create → toggle complete → delete)
        await recordOp("tasks", async () => {
          const created = await fetch(`${backend.origin}/api/tasks`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: `Endurance task #${cycles}` }),
          });
          if (!created.ok) throw new Error(`POST /api/tasks HTTP ${created.status}`);
          const task = await created.json();
          await fetch(`${backend.origin}/api/tasks`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: task.id, done: true }),
          });
          await fetch(`${backend.origin}/api/tasks?id=${encodeURIComponent(task.id)}`, { method: "DELETE" });
        });

        // 3. Reminder management (create → edit → cancel)
        if (cycles % 3 === 1) {
          await recordOp("reminders", async () => {
            const futureAt = new Date(Date.now() + 3_600_000).toISOString();
            const remRes = await fetch(`${backend.origin}/api/reminders`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ text: `Endurance reminder #${cycles}`, at: futureAt }),
            });
            if (!remRes.ok) throw new Error(`POST /api/reminders HTTP ${remRes.status}`);
            const rem = await remRes.json();
            const editRes = await fetch(`${backend.origin}/api/reminders`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: rem.id, text: `Endurance reminder edited #${cycles}` }),
            });
            if (!editRes.ok) throw new Error(`EDIT /api/reminders HTTP ${editRes.status}`);
            const cancelRes = await fetch(`${backend.origin}/api/reminders`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: rem.id, cancelled: true }),
            });
            if (!cancelRes.ok) throw new Error(`CANCEL /api/reminders HTTP ${cancelRes.status}`);
            remindersExercised += 1;
          });
        }

        // 4. Document indexing + retrieval + revoke
        if (cycles % 6 === 2) {
          await recordOp("docsIndex", async () => {
            const addDoc = await fetch(`${backend.origin}/api/documents/folders`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ path: docsFixtureDir, label: "Endurance Docs" }),
            });
            if (addDoc.ok) {
              const added = await addDoc.json();
              const qRes = await fetch(`${backend.origin}/api/documents/search?q=Budget`);
              if (!qRes.ok) throw new Error(`GET /api/documents/search HTTP ${qRes.status}`);
              await fetch(`${backend.origin}/api/documents/folders?id=${encodeURIComponent(added.folder.id)}`, { method: "DELETE" });
              docsIndexedCycles += 1;
            }
          });
        }

        // 5. File organization preview + revoke (zero files moved)
        if (cycles % 6 === 3) {
          await recordOp("orgPreview", async () => {
            const addOrg = await fetch(`${backend.origin}/api/organize/folders`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ path: orgFixtureDir, label: "Endurance Organize" }),
            });
            if (addOrg.ok) {
              const added = await addOrg.json();
              const planRes = await fetch(`${backend.origin}/api/organize/plan`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ folderId: added.folder.id, strategy: "category", excludeExts: [".csv"] }),
              });
              if (!planRes.ok) throw new Error(`POST /api/organize/plan HTTP ${planRes.status}`);
              await fetch(`${backend.origin}/api/organize/folders?id=${encodeURIComponent(added.folder.id)}`, { method: "DELETE" });
              organizePreviews += 1;
            }
          });
        }

        // 6. Connected flagship workflow: propose → explicit approval rejection / cancel OR execute + undo → cleanup
        if (cycles % 4 === 1) {
          const propJson = await recordOp("flagshipPropose", async () => {
            const prop = await fetch(`${backend.origin}/api/beta/flagship-demo`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "propose" }),
            });
            return prop.json();
          });
          if (propJson.executionId) {
            if (cycles % 8 === 1) {
              await recordOp("flagshipReject", async () => {
                const rejectRes = await fetch(`${backend.origin}/api/beta/flagship-demo`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ action: "execute", planId: propJson.executionId, approved: false }),
                });
                if (!rejectRes.ok) approvalRejectionsVerified += 1;
              });
              await recordOp("flagshipCleanup", () => fetch(`${backend.origin}/api/beta/flagship-demo`, { method: "DELETE" }));
              approvalCancellations += 1;
            } else {
              await recordOp("flagshipExecute", async () => {
                const execRes = await fetch(`${backend.origin}/api/beta/flagship-demo`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ action: "execute", planId: propJson.executionId, approved: true }),
                });
                const execJson = await execRes.json();
                if (!execJson.report?.allVerified) {
                  throw new Error(`Flagship workflow verification failed at cycle ${cycles}`);
                }
              });
              await recordOp("flagshipUndo", () => fetch(`${backend.origin}/api/beta/flagship-demo`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "undo" }),
              }));
              await recordOp("flagshipCleanup", () => fetch(`${backend.origin}/api/beta/flagship-demo`, { method: "DELETE" }));
            }
          }
          const mRes = await fetch(`${backend.origin}/api/beta/metrics`);
          const mJson = await mRes.json();
          if (mJson.tasksCompleted !== 0 || mJson.operationsVerified !== 0) {
            demoMetricsIsolated = false;
          }
        }

        // 7. Meaningful document search cancellation probe
        if (cycles % 5 === 0) {
          await recordOp("searchAbort", async () => {
            const ac = new AbortController();
            setTimeout(() => ac.abort(), 1).unref?.();
            try {
              await fetch(`${backend.origin}/api/documents/search?q=Budget`, { signal: ac.signal });
            } catch {
              searchAborts += 1;
            }
          });
        }

        // 8. Real Chromium page visit + JS heap & navigation latency (when Playwright installed)
        let browserSample = null;
        if (browser && cycles % 5 === 1) {
          browserSample = await recordOp("browserNav", async () => {
            const page = await browser.newPage();
            const b0 = performance.now();
            const bTarget = ["/beta.html", "/index.html", "/desktop.html", "/workflows.html"][browserPageVisits % 4];
            await page.goto(`${backend.origin}${bTarget}`, { waitUntil: "domcontentloaded" });
            const navMs = Math.round((performance.now() - b0) * 100) / 100;
            browserPageVisits += 1;
            const sample = await page.evaluate(() => ({
              jsHeapUsedMb: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null,
            }));
            sample.navMs = navMs;
            await page.close();
            return sample;
          });
        }

        // 9. Mid-run REAL backend process restart & persistence verification (recovery mode only)
        if (mode === "recovery" && !didMidRestart && performance.now() >= restartAt) {
          didMidRestart = true;
          await recordOp("restart", async () => {
            await stopBackend(backend.child);
            backend = await spawnBackend(dataDir, workspaceDir, port);
            const listRes = await fetch(`${backend.origin}/api/tasks`);
            const list = await listRes.json();
            restartVerified = Array.isArray(list) && list.some((t) => t.id === sentinelId);
            if (!restartVerified) throw new Error("Sentinel task lost across backend restart!");
          });
        }

        const dt = performance.now() - c0;
        allLatenciesMs.push(dt);
        windowLatencies.push(dt);
        operationsCompleted += 1;

        const now = performance.now();
        if (now >= nextSnapshotAt) {
          const driverCpuDelta = process.cpuUsage(prevDriverCpu);
          prevDriverCpu = process.cpuUsage();
          const driverMem = process.memoryUsage();
          const bStatsRes = await fetch(`${backend.origin}/api/beta/runtime-stats`);
          const backendStats = bStatsRes.ok ? await bStatsRes.json() : null;

          snapshots.push({
            elapsedMs: Math.round(now - t0),
            elapsedSec: Math.round(((now - t0) / 1000) * 1000) / 1000,
            cycles,
            errors,
            backend: backendStats || "NOT_MEASURED",
            driver: {
              source: "endurance_test_driver",
              rssMb: Math.round((driverMem.rss / 1048576) * 100) / 100,
              cpuMs: Math.round((driverCpuDelta.user + driverCpuDelta.system) / 1000),
            },
            browser: browserSample || browserMode,
            windowLatencyMedianMs: pct(windowLatencies, 50),
            windowLatencyP95Ms: pct(windowLatencies, 95),
            tempStorageBytes: dirSizeBytes(dataDir),
            stores: collectPerStoreMetrics(dataDir),
          });
          windowLatencies = [];
          nextSnapshotAt = now + snapshotIntervalMs;
        }
      } catch (err) {
        errors += 1;
        operationsFailed += 1;
        console.error(`[endurance] cycle ${cycles} error:`, err.message);
      }

      await sleep(Math.min(500, Math.max(50, Math.floor(targetMs / 40))));
    }

    // Final persistence verification in BOTH recovery and uninterrupted modes.
    const finalTasksRes = await fetch(`${backend.origin}/api/tasks`).catch(() => null);
    if (finalTasksRes?.ok) {
      const finalTasks = await finalTasksRes.json().catch(() => null);
      persistenceVerified = Array.isArray(finalTasks) && finalTasks.some((t) => t.id === sentinelId);
    }

    operationsCancelled = approvalCancellations + searchAborts;
    const finalBackendStatsRes = await fetch(`${backend.origin}/api/beta/runtime-stats`).catch(() => null);
    const finalBackendStats = finalBackendStatsRes?.ok ? await finalBackendStatsRes.json() : null;

    const elapsedMs = Math.round(performance.now() - t0);
    const durationCompliance = checkDurationCompliance(elapsedMs, targetMs);
    const operationLatencyMs = Object.fromEntries(
      Object.entries(opBuckets).map(([k, vals]) => [k, summarizeSeries(vals)]),
    );

    const recalculated = recalculateReportTrends({
      schemaVersion: 6,
      mode,
      snapshots,
    });
    const outstandingOperations = {
      activeRequests: finalBackendStats?.activeRequests ?? null,
      pendingApprovals: finalBackendStats?.pendingApprovals ?? null,
    };
    const acceptance = evaluateAcceptance({
      mode,
      browserPolicy,
      browserMode,
      browserPageVisits,
      durationCompliance,
      cyclesCompleted: cycles,
      errors,
      persistenceVerified,
      restartVerified,
      demoMetricsIsolated,
      outstandingOperations,
      finalBackendStats,
    });

    const report = {
      schemaVersion: 6,
      classification,
      mode,
      browserPolicy,
      platform: process.platform,
      requestedDuration: durationLabel,
      actualWallClockMs: elapsedMs,
      actualWallClockSec: Math.round(elapsedMs / 100) / 10,
      durationCompliance,
      startedAt,
      completedAt: new Date().toISOString(),
      measurements: {
        backend: "measured_via_loopback_runtime_stats",
        driver: "measured_separately",
        browser: browserMode,
        windowsCompanion: "NOT_MEASURED",
        ollamaModelServer: "NOT_MEASURED",
      },
      cyclesCompleted: cycles,
      operations: {
        completed: operationsCompleted,
        cancelled: operationsCancelled,
        failed: operationsFailed,
      },
      errors,
      pathwaysExercised: {
        remindersExercised,
        docsIndexedCycles,
        organizePreviews,
        approvalRejectionsVerified,
        browserPageVisits,
      },
      cancellations: {
        approvalGatedWorkflowsCancelled: approvalCancellations,
        documentSearchAborts: searchAborts,
      },
      outstandingOperations,
      persistenceVerified,
      restartVerified: mode === "recovery" ? restartVerified : "NOT_APPLICABLE_UNINTERRUPTED_MODE",
      demoMetricsIsolated,
      latencyMs: {
        overallMedian: pct(allLatenciesMs, 50),
        overallP95: pct(allLatenciesMs, 95),
        browserNavMedian: pct(opBuckets.browserNav, 50),
        browserNavP95: pct(opBuckets.browserNav, 95),
      },
      operationLatencyMs,
      backendRssSlopeMbPerMin: recalculated.backendRssSlopeMbPerMin,
      backendHeapSlopeMbPerMin: recalculated.backendHeapSlopeMbPerMin,
      backendHeapTotalSlopeMbPerMin: recalculated.backendHeapTotalSlopeMbPerMin,
      backendExternalSlopeMbPerMin: recalculated.backendExternalSlopeMbPerMin,
      backendArrayBuffersSlopeMbPerMin: recalculated.backendArrayBuffersSlopeMbPerMin,
      memoryTrends: recalculated.memoryTrends,
      slopeScope: recalculated.slopeScope,
      windowSummary: recalculated.windowSummary,
      finalStores: collectPerStoreMetrics(dataDir),
      acceptance,
      snapshots,
      status: acceptance.status,
    };

    const outDir = resolve("reports");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "phase10-endurance-report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === "pass" ? 0 : 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (backend) await stopBackend(backend.child);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error("[endurance] fatal:", err.message || err);
    process.exit(1);
  });
}
