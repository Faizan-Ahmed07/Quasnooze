import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkflowEngine } from "../src/workflows.js";
import { createFileOrganizer } from "../src/file-organizer.js";
import { createDocumentLibrary } from "../src/document-library.js";

test("Phase 11.5 durability: approval enforcement & planHash mismatch move zero files", async () => {
  const root = mkdtempSync(join(tmpdir(), "qz-fault-appr-"));
  try {
    const folder = join(root, "inbox");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "notes.txt");
    writeFileSync(file, "important user data");

    let state = null;
    const journal = [];
    const org = createFileOrganizer({
      loadState: () => state,
      saveState: (s) => { state = structuredClone(s); },
      journalApi: {
        loadFileJournal: () => journal,
        appendFileJournal: (e) => { journal.push(e); return journal; },
        updateFileJournalEntry: (id, patch) => Object.assign(journal.find((j) => j.id === id) || {}, patch),
        updateFileJournalEntries: (updates) => {
          for (const u of updates) Object.assign(journal.find((j) => j.id === u.id) || {}, u.patch);
          return { ok: true };
        },
      },
    });
    const [approved] = org.approveFolders([{ path: folder, label: "Inbox" }]);
    const plan = await org.createPlan({ folderId: approved.id, strategy: "category" });

    // Unapproved execution fails closed
    await assert.rejects(
      () => org.executePlan({ planId: plan.planId, planHash: plan.planHash, approved: false }),
      /approval/i,
    );
    assert.equal(existsSync(file), true);
    assert.equal(journal.length, 0);

    // Tampered planHash fails closed
    await assert.rejects(
      () => org.executePlan({ planId: plan.planId, planHash: "0000badhash", approved: true }),
      /hash/i,
    );
    assert.equal(existsSync(file), true);
    assert.equal(journal.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phase 11.5 durability: crash before consequential step triggers RECOVERY_REQUIRED & prevents duplicate replay", async () => {
  let persisted = null;
  let preExecSnapshot = null;
  const sideEffects = [];

  const engine1 = createWorkflowEngine({
    loadState: () => persisted,
    saveState: (s) => { persisted = structuredClone(s); },
    services: {
      loadTasks: () => [],
      organizePlan: async () => ({
        planId: "plan-crash-1",
        planHash: "h1",
        operations: [{ opId: "op1" }],
      }),
      organizeExecute: async ({ planId }) => {
        preExecSnapshot = structuredClone(persisted);
        sideEffects.push(planId);
        throw new Error("SIMULATED_POWER_LOSS");
      },
    },
  });

  const wf = engine1.createWorkflow({
    name: "Organize crash test",
    steps: [
      { id: "s1", action: "organize.plan", args: { folderId: "f1", strategy: "category" } },
      { id: "s2", action: "organize.execute", args: { conflictMode: "skip" } },
    ],
  });

  const crashed = await engine1.executeWorkflow({ workflowId: wf.id, approved: true, idempotencyKey: "idem-crash-1" });
  assert.equal(crashed.status, "PARTIALLY_COMPLETED");
  assert.ok(preExecSnapshot, "checkpoint must be persisted BEFORE consequential side effect runs");
  const inFlight = preExecSnapshot.executions.find((e) => e.executionId === crashed.executionId);
  assert.equal(inFlight.status, "RUNNING");
  assert.equal(inFlight.checkpoint.inFlightStep.action, "organize.execute");

  // Simulate process restart with a fresh engine instance loading persisted RUNNING state
  persisted = structuredClone(preExecSnapshot);
  const engine2 = createWorkflowEngine({
    loadState: () => persisted,
    saveState: (s) => { persisted = structuredClone(s); },
    services: {
      loadTasks: () => [],
      organizeExecute: async () => {
        sideEffects.push("SHOULD_NOT_REPLAY");
        return { batch: { batchId: "b", verified: true, counts: { applied: 0, verified: 0, skipped: 0, failed: 0 }, status: "verified" } };
      },
    },
  });
  const changed = engine2.reconcileInterruptedExecutions();
  assert.equal(changed, true);
  const afterReconcile = persisted.executions.find((e) => e.executionId === crashed.executionId);
  assert.equal(afterReconcile.status, "RECOVERY_REQUIRED");
  assert.equal(persisted.triggerRecords["idem-crash-1"].status, "recovery_required");
  assert.equal(sideEffects.length, 1, "reconciliation must NOT auto-replay interrupted consequential action");

  // Duplicate idempotencyKey across restart refuses replay
  const dup = await engine2.executeWorkflow({ workflowId: wf.id, approved: true, idempotencyKey: "idem-crash-1" });
  assert.equal(dup.skipped, true, "duplicate idempotencyKey across restart must not replay");
  assert.equal(dup.duplicate, true);
  assert.equal(sideEffects.length, 1);
});

test("Phase 11.5 durability: user-modified files preserved & SHA-256 mismatch flags undo recovery_required", async () => {
  const root = mkdtempSync(join(tmpdir(), "qz-fault-undo-"));
  try {
    const folder = join(root, "docs");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "budget.md");
    writeFileSync(file, "original budget");

    let state = null;
    const journal = [];
    const org = createFileOrganizer({
      loadState: () => state,
      saveState: (s) => { state = structuredClone(s); },
      journalApi: {
        loadFileJournal: () => journal,
        appendFileJournal: (e) => { journal.push(e); return journal; },
        updateFileJournalEntry: (id, patch) => {
          const item = journal.find((j) => j.id === id);
          if (!item) return null;
          Object.assign(item, patch);
          return item;
        },
        updateFileJournalEntries: (updates) => {
          const items = updates.map((u) => journal.find((j) => j.id === u.id));
          if (items.some((x) => !x)) return { ok: false };
          updates.forEach((u, i) => Object.assign(items[i], u.patch));
          return { ok: true };
        },
      },
    });
    const [approved] = org.approveFolders([{ path: folder, label: "Docs" }]);
    const plan = await org.createPlan({ folderId: approved.id, strategy: "category" });
    const exec = await org.executePlan({ planId: plan.planId, planHash: plan.planHash, approved: true });
    assert.equal(exec.batch.verified, true);

    const movedDest = plan.operations[0].proposedPath;
    // User modifies the moved file externally after apply
    writeFileSync(movedDest, "USER EDITED CONTENT - MUST NOT BE OVERWRITTEN");

    const undoRes = await org.undoBatch({ batchId: exec.batch.batchId });
    assert.equal(undoRes.skipped, 1, "user-modified file must be skipped during undo");
    assert.equal(undoRes.restored, 0);
    assert.equal(readFileSync(movedDest, "utf8"), "USER EDITED CONTENT - MUST NOT BE OVERWRITTEN");
    assert.equal(existsSync(file), false);
    assert.equal(journal.find((j) => j.kind === "apply")?.status, "applied", "original apply entry must not be falsely marked undone");

    // Now test injected journal persistence failure during undo -> MUST report recovery_required & verified=false
    const folder2 = join(root, "docs2");
    mkdirSync(folder2, { recursive: true });
    writeFileSync(join(folder2, "report.md"), "immutable report");
    let state2 = null;
    const journal2 = [];
    const orgFailJournal = createFileOrganizer({
      loadState: () => state2,
      saveState: (s) => { state2 = structuredClone(s); },
      journalApi: {
        loadFileJournal: () => journal2,
        appendFileJournal: (e) => { journal2.push(e); return journal2; },
        updateFileJournalEntry: (id, patch) => Object.assign(journal2.find((j) => j.id === id) || {}, patch),
        updateFileJournalEntries: () => ({ ok: false, error: "INJECTED_DISK_FULL" }),
      },
    });
    const [app2] = orgFailJournal.approveFolders([{ path: folder2, label: "Docs2" }]);
    const plan2 = await orgFailJournal.createPlan({ folderId: app2.id, strategy: "category" });
    const exec2 = await orgFailJournal.executePlan({ planId: plan2.planId, planHash: plan2.planHash, approved: true });
    const undoFail = await orgFailJournal.undoBatch({ batchId: exec2.batch.batchId });
    assert.equal(undoFail.status, "recovery_required");
    assert.equal(undoFail.verified, false);
    assert.equal(undoFail.recoveryRequired, 1);
    assert.equal(journal2.find((j) => j.kind === "apply")?.status, "applied", "apply journal stays untouched when atomic undo journal fails");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phase 11.5 durability: document freshness catches modified/deleted files & store persists across reload", async () => {
  const root = mkdtempSync(join(tmpdir(), "qz-fault-doc-"));
  const dataDir = mkdtempSync(join(tmpdir(), "qz-fault-data-"));
  const origPinch = process.env.PINCH_DATA;
  const origQz = process.env.QUASNOOZE_DATA;
  process.env.PINCH_DATA = dataDir;
  process.env.QUASNOOZE_DATA = dataDir;
  try {
    const docsDir = join(root, "docs");
    mkdirSync(docsDir, { recursive: true });
    const f1 = join(docsDir, "alpha.md");
    const f2 = join(docsDir, "beta.md");
    writeFileSync(f1, "version one alpha");
    writeFileSync(f2, "version one beta");

    let docState = null;
    const lib = createDocumentLibrary({
      loadState: () => docState,
      saveState: (s) => { docState = structuredClone(s); },
    });
    lib.addFolder({ path: docsDir, label: "Docs" });
    await lib.reindex({ force: false });

    // Modify file on disk -> preview/compare must read live updated text (never stale cache)
    writeFileSync(f1, "version TWO alpha updated");
    const diff = await lib.compare({ leftPath: f1, rightPath: f2 });
    assert.equal(diff.identical, false);
    const preview = await lib.preview({ path: f1, recordRecent: false });
    assert.match(preview.preview || preview.content || JSON.stringify(preview), /version TWO/);

    // Delete file -> preview must honestly flag deleted/stale and never serve cached text
    unlinkSync(f1);
    const deletedPreview = await lib.preview({ path: f1, recordRecent: false });
    assert.equal(deletedPreview.deleted, true);
    assert.equal(deletedPreview.stale, true);

    // Fresh isolated subprocess verifies durable task + reminder persistence without touching repo data/
    const writeRun = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import * as s from "./src/store.js";
       s.ensureData();
       s.saveTask({ id: "persist-1", title: "Survive reload", done: false, createdAt: new Date().toISOString() });
       s.updateTask("persist-1", (t) => ({ ...t, done: true }));
       s.addReminder({ id: "rem-1", text: "Check backup", fireAt: new Date(Date.now() + 60000).toISOString(), fired: true });`,
    ], { env: { ...process.env, PINCH_DATA: dataDir, QUASNOOZE_DATA: dataDir }, encoding: "utf8" });
    assert.equal(writeRun.status, 0, writeRun.stderr);

    const readRun = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import * as s from "./src/store.js";
       console.log(JSON.stringify({
         taskDone: s.loadTasks().find((t) => t.id === "persist-1")?.done,
         remFired: s.loadReminders().find((r) => r.id === "rem-1")?.fired,
       }));`,
    ], { env: { ...process.env, PINCH_DATA: dataDir, QUASNOOZE_DATA: dataDir }, encoding: "utf8" });
    assert.equal(readRun.status, 0, readRun.stderr);
    const reloaded = JSON.parse(readRun.stdout.trim());
    assert.equal(reloaded.taskDone, true);
    assert.equal(reloaded.remFired, true);
    // Pretty-printed reminders compatibility check (required by CI smoke grep)
    assert.match(readFileSync(join(dataDir, "reminders.json"), "utf8"), /"fired": true/);
  } finally {
    if (origPinch === undefined) delete process.env.PINCH_DATA; else process.env.PINCH_DATA = origPinch;
    if (origQz === undefined) delete process.env.QUASNOOZE_DATA; else process.env.QUASNOOZE_DATA = origQz;
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
