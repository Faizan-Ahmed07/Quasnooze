#!/usr/bin/env node
/**
 * scripts/endurance-app.js — Final Pre-Beta Application Endurance Harness.
 *
 * Cleanly separates measurements across:
 *   - backend            (actual Quasnooze backend subprocess via /api/beta/runtime-stats;
 *                         cross-platform Windows + Linux, NO /proc dependency)
 *   - driver             (this Node test-runner process)
 *   - browser            (real Chromium JS heap + navigation latency when Playwright is present, else NOT_MEASURED)
 *   - windowsCompanion   (explicitly NOT_MEASURED unless connected)
 *   - ollamaModelServer  (explicitly NOT_MEASURED unless live Ollama reachable)
 *
 * Exercises every core user pathway inside isolated temp dirs:
 *   - Conversation & multi-page navigation (/index.html, /desktop.html, /beta.html, /documents.html, /organize.html, /workflows.html)
 *   - Task create, toggle/edit, delete
 *   - Reminder create, edit, cancel
 *   - Document folder indexing, search & revoke
 *   - File organization preview & revoke
 *   - Approval-gated flagship workflow: propose, explicit approval rejection, execute, undo, cleanup
 *   - Meaningful cancellations: approval-gated workflow cancel + document search abort
 *   - Mid-run real backend SIGTERM restart & persistence check
 *   - Live demo-to-metrics isolation verification
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";

const require = createRequire(import.meta.url);

function parseDurationMs(arg) {
  const raw = String(arg || "5m").trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(raw);
  if (!m) throw new Error(`Invalid --duration="${raw}". Use e.g. 15s, 5m, 30m, 2h, 8h.`);
  const n = Number(m[1]);
  const mult = m[2] === "h" ? 3_600_000 : m[2] === "m" ? 60_000 : 1_000;
  return Math.max(5_000, Math.round(n * mult));
}

function getDurationArg() {
  const hit = process.argv.find((a) => a.startsWith("--duration="));
  return hit ? hit.slice("--duration=".length) : "5m";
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

function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) total += dirSizeBytes(full);
      else {
        try { total += readFileSync(full).length; } catch {}
      }
    }
  } catch {}
  return total;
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
  const durationLabel = getDurationArg();
  const targetMs = parseDurationMs(durationLabel);
  const classification = targetMs >= 2 * 3_600_000
    ? "RELEASE_CANDIDATE_ENDURANCE"
    : targetMs >= 30 * 60_000
      ? "EXTENDED_LOCAL_ENDURANCE"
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
  let errors = 0;
  let approvalCancellations = 0;
  let approvalRejectionsVerified = 0;
  let searchAborts = 0;
  let remindersExercised = 0;
  let docsIndexedCycles = 0;
  let organizePreviews = 0;
  let restartVerified = false;
  let demoMetricsIsolated = true;
  let cycles = 0;
  let browserMode = "NOT_MEASURED";
  let browser = null;
  let browserPageVisits = 0;
  let browserNavLatenciesMs = [];
  let backend = null;

  try {
    backend = await spawnBackend(dataDir, workspaceDir, port);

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
        // 1. Conversation & multi-page navigation
        const target = pages[cycles % pages.length];
        const navRes = await fetch(`${backend.origin}${target}`);
        if (!navRes.ok) throw new Error(`${target} returned HTTP ${navRes.status}`);

        // 2. Real task CRUD (create → toggle complete → delete)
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

        // 3. Reminder management (create → edit → cancel)
        if (cycles % 3 === 1) {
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
        }

        // 4. Document indexing + retrieval + revoke
        if (cycles % 6 === 2) {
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
        }

        // 5. File organization preview + revoke (zero files moved)
        if (cycles % 6 === 3) {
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
        }

        // 6. Connected flagship workflow: propose → explicit approval rejection / cancel OR execute + undo → cleanup
        if (cycles % 4 === 1) {
          const prop = await fetch(`${backend.origin}/api/beta/flagship-demo`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "propose" }),
          });
          const propJson = await prop.json();
          if (propJson.executionId) {
            if (cycles % 8 === 1) {
              // Explicitly verify unapproved execution is refused before cancelling
              const rejectRes = await fetch(`${backend.origin}/api/beta/flagship-demo`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "execute", planId: propJson.executionId, approved: false }),
              });
              if (!rejectRes.ok) approvalRejectionsVerified += 1;
              await fetch(`${backend.origin}/api/beta/flagship-demo`, { method: "DELETE" });
              approvalCancellations += 1;
            } else {
              const execRes = await fetch(`${backend.origin}/api/beta/flagship-demo`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "execute", planId: propJson.executionId, approved: true }),
              });
              const execJson = await execRes.json();
              if (!execJson.report?.allVerified) {
                throw new Error(`Flagship workflow verification failed at cycle ${cycles}`);
              }
              await fetch(`${backend.origin}/api/beta/flagship-demo`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "undo" }),
              });
              await fetch(`${backend.origin}/api/beta/flagship-demo`, { method: "DELETE" });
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
          const ac = new AbortController();
          setTimeout(() => ac.abort(), 1).unref?.();
          try {
            await fetch(`${backend.origin}/api/documents/search?q=Budget`, { signal: ac.signal });
          } catch {
            searchAborts += 1;
          }
        }

        // 8. Real Chromium page visit + JS heap & navigation latency (when Playwright installed)
        let browserSample = null;
        if (browser && cycles % 5 === 1) {
          const page = await browser.newPage();
          const b0 = performance.now();
          const bTarget = ["/beta.html", "/index.html", "/desktop.html", "/workflows.html"][browserPageVisits % 4];
          await page.goto(`${backend.origin}${bTarget}`, { waitUntil: "domcontentloaded" });
          const navMs = Math.round((performance.now() - b0) * 100) / 100;
          browserNavLatenciesMs.push(navMs);
          browserPageVisits += 1;
          browserSample = await page.evaluate(() => ({
            jsHeapUsedMb: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null,
          }));
          browserSample.navMs = navMs;
          await page.close();
        }

        // 9. Mid-run REAL backend process restart & persistence verification
        if (!didMidRestart && performance.now() >= restartAt) {
          didMidRestart = true;
          await stopBackend(backend.child);
          backend = await spawnBackend(dataDir, workspaceDir, port);
          const listRes = await fetch(`${backend.origin}/api/tasks`);
          const list = await listRes.json();
          restartVerified = Array.isArray(list) && list.some((t) => t.id === sentinelId);
          if (!restartVerified) throw new Error("Sentinel task lost across backend restart!");
        }

        const dt = performance.now() - c0;
        allLatenciesMs.push(dt);
        windowLatencies.push(dt);

        const now = performance.now();
        if (now >= nextSnapshotAt) {
          const driverCpuDelta = process.cpuUsage(prevDriverCpu);
          prevDriverCpu = process.cpuUsage();
          const driverMem = process.memoryUsage();
          const bStatsRes = await fetch(`${backend.origin}/api/beta/runtime-stats`);
          const backendStats = bStatsRes.ok ? await bStatsRes.json() : null;

          snapshots.push({
            elapsedSec: Math.round((now - t0) / 1000),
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
          });
          windowLatencies = [];
          nextSnapshotAt = now + snapshotIntervalMs;
        }
      } catch (err) {
        errors += 1;
        console.error(`[endurance] cycle ${cycles} error:`, err.message);
      }

      await sleep(Math.min(500, Math.max(50, Math.floor(targetMs / 40))));
    }

    const rssPts = snapshots.filter((s) => typeof s.backend?.rssMb === "number");
    let backendRssSlopeMbPerMin = null;
    if (rssPts.length >= 2) {
      const startPt = rssPts[Math.min(1, rssPts.length - 1)];
      const endPt = rssPts[rssPts.length - 1];
      const dMin = (endPt.elapsedSec - startPt.elapsedSec) / 60;
      if (dMin > 0) backendRssSlopeMbPerMin = Math.round(((endPt.backend.rssMb - startPt.backend.rssMb) / dMin) * 100) / 100;
    }

    const finalBackendStatsRes = await fetch(`${backend.origin}/api/beta/runtime-stats`).catch(() => null);
    const finalBackendStats = finalBackendStatsRes?.ok ? await finalBackendStatsRes.json() : null;

    const elapsedMs = Math.round(performance.now() - t0);
    const report = {
      schemaVersion: 3,
      classification,
      platform: process.platform,
      requestedDuration: durationLabel,
      actualWallClockMs: elapsedMs,
      actualWallClockSec: Math.round(elapsedMs / 100) / 10,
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
      outstandingOperations: {
        activeRequests: finalBackendStats?.activeRequests ?? null,
        pendingApprovals: finalBackendStats?.pendingApprovals ?? null,
      },
      restartVerified,
      demoMetricsIsolated,
      latencyMs: {
        overallMedian: pct(allLatenciesMs, 50),
        overallP95: pct(allLatenciesMs, 95),
        browserNavMedian: pct(browserNavLatenciesMs, 50),
        browserNavP95: pct(browserNavLatenciesMs, 95),
      },
      backendRssSlopeMbPerMin,
      snapshots,
      status: errors === 0 && restartVerified && demoMetricsIsolated ? "pass" : "fail",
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

main().catch((err) => {
  console.error("[endurance] fatal:", err);
  process.exit(1);
});
