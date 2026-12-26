import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Phase 11: store updateFileJournalEntries patches atomically & updateTask avoids duplicate reads", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "qz-p11-store-"));
  const origPinch = process.env.PINCH_DATA;
  const origQz = process.env.QUASNOOZE_DATA;
  process.env.PINCH_DATA = dataDir;
  process.env.QUASNOOZE_DATA = dataDir;
  try {
    const store = await import(`../src/store.js?p11=${Date.now()}`);
    store.ensureData();
    const now = new Date().toISOString();
    store.appendFileJournal([
      { id: "e1", batchId: "b1", kind: "apply", action: "move", source: "/a", destination: "/b", status: "applied", at: now, turnId: null },
      { id: "e2", batchId: "b1", kind: "undo", action: "move", source: "/b", destination: "/a", status: "pending", at: now, turnId: null },
    ]);

    // Missing entry refuses entire batch (no partial update)
    const failBatch = store.updateFileJournalEntries([
      { id: "e1", patch: { status: "undone" } },
      { id: "missing", patch: { status: "applied" } },
    ]);
    assert.equal(failBatch.ok, false);
    assert.equal(store.loadFileJournal().find((e) => e.id === "e1").status, "applied");

    // Valid batch updates both entries together
    const okBatch = store.updateFileJournalEntries([
      { id: "e2", patch: { status: "applied" } },
      { id: "e1", patch: { status: "undone" } },
    ]);
    assert.equal(okBatch.ok, true);
    const after = store.loadFileJournal();
    assert.equal(after.find((e) => e.id === "e1").status, "undone");
    assert.equal(after.find((e) => e.id === "e2").status, "applied");

    // Invalid status fails closed with zero partial write
    const badStatus = store.updateFileJournalEntries([
      { id: "e1", patch: { status: "invalid_status" } },
    ]);
    assert.equal(badStatus.ok, false);
    assert.equal(store.loadFileJournal().find((e) => e.id === "e1").status, "undone");

    // updateTask returns null when missing, updates cleanly when present
    assert.equal(store.updateTask("nope", (t) => t), null);
    store.saveTask({ id: "t1", title: "Alpha", done: false, createdAt: now });
    const updated = store.updateTask("t1", (t) => ({ ...t, done: true, title: "Alpha done" }));
    assert.equal(updated.done, true);
    assert.equal(updated.title, "Alpha done");
    assert.equal(store.loadTasks().find((t) => t.id === "t1").done, true);
  } finally {
    if (origPinch === undefined) delete process.env.PINCH_DATA; else process.env.PINCH_DATA = origPinch;
    if (origQz === undefined) delete process.env.QUASNOOZE_DATA; else process.env.QUASNOOZE_DATA = origQz;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 11: workflows skip redundant writes on read-only steps, keep consequential checkpoints & prune terminal checkpoint blobs", async () => {
  const { createWorkflowEngine } = await import("../src/workflows.js");
  let wfState = null;
  let saveCalls = 0;
  const engine = createWorkflowEngine({
    loadState: () => wfState,
    saveState: (s) => { saveCalls += 1; wfState = structuredClone(s); },
    services: {
      loadTasks: () => [{ id: "t1", title: "Check logs", done: false }],
      pendingReminders: () => [],
      docSearch: async () => ({ hits: [{ fileName: "a.md", start: 1, end: 1, path: "/a.md" }], searchMs: 1 }),
    },
  });

  const wf = engine.createWorkflow({
    name: "Read-only steps",
    steps: [
      { id: "s1", action: "tasks.list" },
      { id: "s2", action: "reminders.list" },
      { id: "s3", action: "docs.search", args: { query: "a" } },
      { id: "s4", action: "summary.build", args: { title: "Summary" } },
    ],
  });
  saveCalls = 0;
  const exec = await engine.executeWorkflow({ workflowId: wf.id });
  assert.equal(exec.status, "VERIFIED");
  assert.equal(saveCalls, 1, "read-only workflow should persist once at terminal completion, not before/after every read step");
  assert.equal(exec.checkpoint, null, "terminal execution should prune bulky resumable checkpoint blob");
  assert.ok(exec.stepResults.find((r) => r.action === "summary.build")?.data?.text, "summary text stays available for UI");

  // Consequential + approval gate workflow still persists pre/post side effect & full resumable checkpoint on pause
  const tmpDir = mkdtempSync(join(tmpdir(), "qz-p11-wf-"));
  try {
    let wfState2 = null;
    let saves2 = 0;
    const engine2 = createWorkflowEngine({
      loadState: () => wfState2,
      saveState: (s) => { saves2 += 1; wfState2 = structuredClone(s); },
      services: {
        loadTasks: () => [],
        isApprovedFolder: (p) => String(p).startsWith(tmpDir),
      },
    });
    const wf2 = engine2.createWorkflow({
      name: "Approval + report",
      steps: [
        { id: "s1", action: "tasks.list" },
        { id: "s2", action: "summary.build", args: { title: "Paused Summary" } },
        { id: "s3", action: "approval.gate", args: { message: "Approve?" } },
        { id: "s4", action: "report.save", args: { folder: tmpDir, fileName: "out.md" } },
      ],
    });
    saves2 = 0;
    const paused = await engine2.executeWorkflow({ workflowId: wf2.id, approved: false });
    assert.equal(paused.status, "AWAITING_APPROVAL");
    assert.equal(saves2, 1, "approval pause writes once with full resumable checkpoint");
    assert.ok(paused.checkpoint?.lastSummary.includes("Paused Summary"), "paused execution retains resumable summary checkpoint");

    saves2 = 0;
    const resumed = await engine2.executeWorkflow({ workflowId: wf2.id, resumeExecutionId: paused.executionId, approved: true });
    assert.equal(resumed.status, "VERIFIED");
    assert.equal(saves2, 3, "resume persists RUNNING, pre-report.save consequential checkpoint, and terminal VERIFIED");
    assert.equal(resumed.checkpoint, null);
    assert.match(readFileSync(join(tmpDir, "out.md"), "utf8"), /Paused Summary/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 11: document compare performs zero state writes & fileOrganizer batches folder approve/remove and undo journal updates", async () => {
  const { createDocumentLibrary } = await import("../src/document-library.js");
  const { createFileOrganizer } = await import("../src/file-organizer.js");
  const root = mkdtempSync(join(tmpdir(), "qz-p11-org-"));
  try {
    const docsDir = join(root, "docs");
    const reportsDir = join(root, "reports");
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    const f1 = join(docsDir, "plan-v1.md");
    const f2 = join(docsDir, "plan-v2.md");
    writeFileSync(f1, "Budget: $10\n");
    writeFileSync(f2, "Budget: $20\n");

    let docState = null;
    let docSaves = 0;
    const lib = createDocumentLibrary({
      loadState: () => docState,
      saveState: (s) => { docSaves += 1; docState = structuredClone(s); },
    });
    lib.addFolder({ path: docsDir, label: "Docs" });
    await lib.reindex({ force: false });
    docSaves = 0;
    const diff = await lib.compare({ leftPath: f1, rightPath: f2 });
    assert.equal(diff.identical, false);
    assert.equal(docSaves, 0, "read-only compare must not write documents-library.json");

    let orgState = null;
    let orgSaves = 0;
    let batchJournalCalls = 0;
    const journal = [];
    const org = createFileOrganizer({
      loadState: () => orgState,
      saveState: (s) => { orgSaves += 1; orgState = structuredClone(s); },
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
          batchJournalCalls += 1;
          for (const u of updates) {
            const item = journal.find((j) => j.id === u.id);
            if (!item) return { ok: false };
            Object.assign(item, u.patch);
          }
          return { ok: true };
        },
      },
    });
    const [a, b] = org.approveFolders([
      { path: docsDir, label: "Docs" },
      { path: reportsDir, label: "Reports" },
    ]);
    assert.equal(orgSaves, 1, "approveFolders batches two folders into one write");
    assert.ok(a.id && b.id);

    const plan = await org.createPlan({ folderId: a.id, strategy: "category" });
    const exec = await org.executePlan({ planId: plan.planId, planHash: plan.planHash, approved: true });
    assert.equal(exec.batch.verified, true);

    const undone = await org.undoBatch({ batchId: exec.batch.batchId });
    assert.equal(undone.verified, true);
    assert.equal(batchJournalCalls, plan.operations.length, "undoBatch uses atomic updateFileJournalEntries once per file");

    orgSaves = 0;
    const removed = org.removeFolders([a.id, b.id]);
    assert.equal(removed, 2);
    assert.equal(orgSaves, 1, "removeFolders batches removal into one write");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
