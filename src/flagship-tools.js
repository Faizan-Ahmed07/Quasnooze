/**
 * flagship-tools.js — connects Quasnooze's three flagship experiences
 * (Private Document Intelligence, Reversible File Organization, and Teachable
 * Personal Workflows) to the real production assistant tool pipeline.
 *
 * Every tool delegates directly to the production service instance (zero demo
 * responses, zero special-case example handlers), enforces existing approval
 * gates via `dangerous: true` for consequential mutations, and formats clean
 * user-facing summaries backed by independent verification receipts.
 */
import { TOOL_MAP, DANGEROUS, registerTool } from "./tools.js";
import { parseIndianAmount } from "./indian-context.js";

const strProp = (description) => ({ type: "string", description });
const numProp = (description) => ({ type: "number", description });
const boolProp = (description) => ({ type: "boolean", description });
const strArrayProp = (description) => ({ type: "array", items: { type: "string" }, description });

export const FLAGSHIP_TOOL_GROUPS = Object.freeze({
  docs: Object.freeze(["docs_search", "docs_compare", "docs_ask"]),
  organize: Object.freeze(["organize_list_folders", "organize_plan", "organize_execute", "organize_undo"]),
  workflow: Object.freeze(["workflow_list", "workflow_create", "workflow_run"]),
});

export const FLAGSHIP_TOOL_NAMES = new Set([
  ...FLAGSHIP_TOOL_GROUPS.docs,
  ...FLAGSHIP_TOOL_GROUPS.organize,
  ...FLAGSHIP_TOOL_GROUPS.workflow,
]);

/**
 * Context-window-aware tool discovery: expose flagship tool schemas only when
 * the current request or active session referents touch that domain, keeping
 * local 8k-context models' prompt budget free for user documents & history.
 */
export function selectFlagshipToolNames(text = "", referents = null, { hasAttachments = false } = {}) {
  const t = String(text || "").toLowerCase();
  const active = new Set();
  const wantsDocs = hasAttachments
    ? /\b(approved folder|document library|compare|versions|other documents|my documents)\b/.test(t)
    : /\b(doc|docs|document|documents|proposal|proposals|report|reports|invoice|invoices|gst|pdf|compare|version|versions|budget|lakh|crore|financial year|summary|summarize|cite|citation|source|sources)\b/.test(t);
  const wantsOrg = /\b(organize|organise|folder|folders|downloads|tidy|sort|move|rename|group|batch|plan|preview|undo|revert|rollback|pdfs|untouched|exclude)\b/.test(t);
  const wantsWf = /\b(workflow|workflows|routine|routines|every\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|day|week|month)|weekly|monthly|schedule|scheduled|automate|automation)\b/.test(t);

  if (wantsDocs || referents?.targets?.document) {
    for (const n of FLAGSHIP_TOOL_GROUPS.docs) active.add(n);
  }
  if (wantsOrg || referents?.targets?.organize) {
    for (const n of FLAGSHIP_TOOL_GROUPS.organize) active.add(n);
  }
  if (wantsWf || referents?.targets?.workflow) {
    for (const n of FLAGSHIP_TOOL_GROUPS.workflow) active.add(n);
  }
  return active;
}

export function buildFlagshipTools({ docLibrary, fileOrganizer, workflowStudio } = {}) {
  const tools = [];

  if (docLibrary) {
    tools.push(
      {
        name: "docs_search",
        description: "Search approved local documents (freshness-checked, cited).",
        parameters: {
          type: "object",
          properties: {
            query: strProp("Search query"),
            ext: strProp("Extension, e.g. .md"),
            days: numProp("Updated within N days"),
            folderId: strProp("Folder ID"),
            limit: numProp("Max hits"),
          },
          required: ["query"],
        },
        async run({ query, ext = "", days = 0, folderId = "", limit = 8 }) {
          const cleanQuery = String(query || "").trim();
          if (!cleanQuery) return { ok: false, output: "Provide a document search query." };
          const amount = parseIndianAmount(cleanQuery);
          const result = await docLibrary.search({
            query: cleanQuery,
            ext: String(ext || ""),
            days: Number(days) || 0,
            folderId: String(folderId || ""),
            limit: Math.max(1, Math.min(20, Number(limit) || 8)),
          });
          const hits = Array.isArray(result?.hits) ? result.hits : [];
          if (!hits.length) {
            return {
              ok: true,
              output: `No matching documents found in approved folders for "${cleanQuery}".` +
                (amount !== null ? ` (Interpreted amount: ${amount.toLocaleString("en-IN")})` : ""),
              data: { hits: [], count: 0, parsedAmount: amount },
            };
          }
          const lines = hits.map((h, i) => {
            const loc = h.start && h.end ? ` (lines ${h.start}-${h.end})` : "";
            const name = h.fileName || h.path || "document";
            const snippet = String(h.snippet || h.text || "").replace(/\s+/g, " ").trim().slice(0, 180);
            return `${i + 1}. ${name}${loc}${snippet ? ` — ${snippet}` : ""}`;
          });
          return {
            ok: true,
            output: `Found ${hits.length} matching source(s):\n${lines.join("\n")}`,
            sources: hits.map((h) => ({ path: h.path, fileName: h.fileName, start: h.start, end: h.end })),
            data: { hits, count: hits.length, parsedAmount: amount },
          };
        },
      },
      {
        name: "docs_compare",
        description: "Compare two approved document versions (read-only diff).",
        parameters: {
          type: "object",
          properties: {
            leftPath: strProp("Earlier path"),
            rightPath: strProp("Newer path"),
          },
          required: ["leftPath", "rightPath"],
        },
        async run({ leftPath, rightPath }) {
          if (!leftPath || !rightPath) return { ok: false, output: "Provide both leftPath and rightPath to compare." };
          try {
            const diff = await docLibrary.compare({ leftPath: String(leftPath), rightPath: String(rightPath) });
            if (diff?.identical) {
              return {
                ok: true,
                output: `The two documents are identical (${diff.leftName || leftPath} and ${diff.rightName || rightPath}).`,
                data: diff,
              };
            }
            const added = Array.isArray(diff?.added) ? diff.added : [];
            const removed = Array.isArray(diff?.removed) ? diff.removed : [];
            const lines = [
              `Compared ${diff.leftName || leftPath} vs ${diff.rightName || rightPath}: ${removed.length} line(s) removed, ${added.length} line(s) added.`,
            ];
            for (const r of removed.slice(0, 8)) lines.push(`- ${typeof r === "string" ? r : (r.text || JSON.stringify(r))}`);
            for (const a of added.slice(0, 8)) lines.push(`+ ${typeof a === "string" ? a : (a.text || JSON.stringify(a))}`);
            return {
              ok: true,
              output: lines.join("\n"),
              data: diff,
            };
          } catch (err) {
            return { ok: false, output: `Could not compare documents: ${err.message}` };
          }
        },
      },
      {
        name: "docs_ask",
        description: "Answer a question over approved documents with citations.",
        parameters: {
          type: "object",
          properties: {
            question: strProp("Question"),
            ext: strProp("Extension"),
            days: numProp("Updated within N days"),
            folderId: strProp("Folder ID"),
          },
          required: ["question"],
        },
        async run({ question, ext = "", days = 0, folderId = "" }) {
          const q = String(question || "").trim();
          if (!q) return { ok: false, output: "Provide a question to ask your documents." };
          try {
            const result = await docLibrary.ask({
              question: q,
              ext: String(ext || ""),
              days: Number(days) || 0,
              folderId: String(folderId || ""),
            });
            const citations = Array.isArray(result?.citations) ? result.citations : [];
            const citeText = citations.length
              ? `\nSources: ${citations.map((c) => c.fileName || c.path || c).join(", ")}`
              : "";
            return {
              ok: true,
              output: `${result?.answer || "No grounded answer found in approved documents."}${citeText}`,
              sources: citations,
              data: result,
            };
          } catch (err) {
            return { ok: false, output: `Could not query documents: ${err.message}` };
          }
        },
      },
    );
  }

  if (fileOrganizer) {
    tools.push(
      {
        name: "organize_list_folders",
        description: "List folders approved for file organization.",
        parameters: { type: "object", properties: {} },
        async run() {
          const overview = fileOrganizer.getOverview();
          const folders = Array.isArray(overview?.folders) ? overview.folders : [];
          if (!folders.length) {
            return { ok: true, output: "No folders are approved for file organization yet.", data: { folders: [] } };
          }
          return {
            ok: true,
            output: folders.map((f, i) => `${i + 1}. ${f.label || f.path} (${f.id}) — ${f.path}`).join("\n"),
            data: { folders },
          };
        },
      },
      {
        name: "organize_plan",
        description: "Preview organizing an approved folder (moves nothing).",
        parameters: {
          type: "object",
          properties: {
            folderId: strProp("Folder ID or label"),
            strategy: strProp("category|project|year_month|document_category|extension"),
            request: strProp("Natural request"),
            excludeExts: strArrayProp("Extensions to skip"),
            conflictMode: strProp("skip|rename"),
          },
          required: ["folderId"],
        },
        async run({ folderId, strategy = "category", request = "", excludeExts = [], conflictMode = "skip" }) {
          try {
            const folders = fileOrganizer.getOverview()?.folders || [];
            const needle = String(folderId || "").trim();
            const match = folders.find((f) => f.id === needle || f.label?.toLowerCase() === needle.toLowerCase() || f.path === needle);
            if (!match) {
              return {
                ok: false,
                output: folders.length
                  ? `Folder "${needle}" is not approved. Approved folders: ${folders.map((f) => `${f.label} (${f.id})`).join(", ")}.`
                  : "No folders are approved for organization yet. Approve a folder first before previewing changes.",
              };
            }
            const plan = await fileOrganizer.createPlan({
              folderId: match.id,
              strategy: String(strategy || "category"),
              request: String(request || ""),
              excludeExts: Array.isArray(excludeExts) ? excludeExts : [],
              conflictMode: conflictMode === "rename" ? "rename" : "skip",
            });
            const ops = Array.isArray(plan?.operations) ? plan.operations : [];
            const lines = [
              `Preview plan ${plan.planId} (hash ${String(plan.planHash || "").slice(0, 10)}) for ${match.label || match.path}: ${ops.length} planned move(s). Nothing has been moved yet.`,
            ];
            for (const op of ops.slice(0, 10)) {
              lines.push(`- ${op.currentName} → ${op.proposedRelPath || op.proposedName}`);
            }
            if (ops.length > 10) lines.push(`…and ${ops.length - 10} more.`);
            return {
              ok: true,
              output: lines.join("\n"),
              data: { planId: plan.planId, planHash: plan.planHash, count: ops.length, folderId: match.id },
            };
          } catch (err) {
            return { ok: false, output: `Could not create organization preview: ${err.message}` };
          }
        },
      },
      {
        name: "organize_execute",
        dangerous: true,
        description: "Apply a previewed organization plan (SHA-256 verified, undoable).",
        parameters: {
          type: "object",
          properties: {
            planId: strProp("Plan ID"),
            planHash: strProp("Plan SHA-256 hash"),
            conflictMode: strProp("skip|rename"),
          },
          required: ["planId", "planHash"],
        },
        async run({ planId, planHash, conflictMode = "skip" }) {
          try {
            const out = await fileOrganizer.executePlan({
              planId: String(planId),
              planHash: String(planHash),
              approved: true,
              conflictMode: conflictMode === "rename" ? "rename" : "skip",
            });
            const batch = out?.batch;
            if (!batch) return { ok: false, output: "Organization returned no receipt batch." };
            const ok = batch.verified === true;
            return {
              ok,
              output: `Batch ${batch.batchId} (${batch.status}): applied ${batch.counts?.applied ?? 0}, SHA-256 verified ${batch.counts?.verified ?? 0}, skipped ${batch.counts?.skipped ?? 0}, failed ${batch.counts?.failed ?? 0}.` +
                (ok ? " Reversible via undo." : " Verification incomplete — inspect before trusting."),
              data: { batchId: batch.batchId, status: batch.status, verified: batch.verified, counts: batch.counts },
            };
          } catch (err) {
            return { ok: false, output: `Organization was not executed: ${err.message}` };
          }
        },
      },
      {
        name: "organize_undo",
        dangerous: true,
        description: "Undo a file organization batch safely (preserves edited files).",
        parameters: {
          type: "object",
          properties: {
            batchId: strProp("Batch ID"),
          },
          required: ["batchId"],
        },
        async run({ batchId }) {
          try {
            const res = await fileOrganizer.undoBatch({ batchId: String(batchId) });
            const ok = res?.verified === true && res?.recoveryRequired === 0 && res?.failed === 0;
            return {
              ok,
              output: `Undo ${batchId} (${res.status}): restored ${res.restored}, skipped ${res.skipped}, failed ${res.failed}, recovery required ${res.recoveryRequired}.`,
              data: res,
            };
          } catch (err) {
            return { ok: false, output: `Undo could not run: ${err.message}` };
          }
        },
      },
    );
  }

  if (workflowStudio) {
    tools.push(
      {
        name: "workflow_list",
        description: "List saved personal workflows.",
        parameters: { type: "object", properties: {} },
        async run() {
          const overview = workflowStudio.getOverview();
          const list = Array.isArray(overview?.workflows) ? overview.workflows : [];
          if (!list.length) {
            return { ok: true, output: "No saved workflows yet.", data: { workflows: [] } };
          }
          const lines = list.map((w, i) => {
            const sched = w.trigger?.label || w.trigger?.kind || "manual";
            return `${i + 1}. ${w.name} (${w.id}, v${w.version}) — ${w.enabled ? "enabled" : "disabled"} · ${sched}`;
          });
          return { ok: true, output: lines.join("\n"), data: { workflows: list } };
        },
      },
      {
        name: "workflow_create",
        description: "Create a workflow (consequential schedules start disabled).",
        parameters: {
          type: "object",
          properties: {
            request: strProp("Workflow description"),
            name: strProp("Workflow name"),
            enable: boolProp("Enable if non-consequential"),
          },
          required: ["request"],
        },
        async run({ request, name = "", enable = false }) {
          const text = String(request || "").trim();
          if (!text) return { ok: false, output: "Describe the workflow you want to create." };
          try {
            const parsed = workflowStudio.parseWorkflowRequest(text);
            const steps = Array.isArray(parsed?.steps) && parsed.steps.length
              ? parsed.steps
              : [
                { id: "s1", action: "docs.search", args: { query: text, days: 7 } },
                { id: "s2", action: "summary.build", args: { title: name || parsed?.name || "Weekly Summary" } },
              ];
            const hasConsequential = steps.some((s) => ["organize.execute", "report.save", "tasks.add"].includes(s.action));
            const wf = workflowStudio.createWorkflow({
              name: String(name || parsed?.name || text.slice(0, 60)),
              description: parsed?.description || text,
              trigger: parsed?.trigger || { kind: "manual", label: "Manual" },
              parameters: parsed?.parameters || [],
              steps,
              enabled: hasConsequential ? false : Boolean(enable),
            });
            // Independent persistence verification
            const saved = workflowStudio.getOverview()?.workflows?.find((w) => w.id === wf.id);
            if (!saved) {
              return { ok: false, output: "Workflow creation could not be verified on disk." };
            }
            return {
              ok: true,
              output: `Created workflow "${saved.name}" (${saved.id}, v${saved.version}) — schedule: ${saved.trigger?.label || "manual"}, status: ${saved.enabled ? "enabled" : "disabled (requires explicit approval before scheduled consequential actions)"}.`,
              data: { workflowId: saved.id, version: saved.version, enabled: saved.enabled, trigger: saved.trigger, hasConsequential },
            };
          } catch (err) {
            return { ok: false, output: `Could not create workflow: ${err.message}` };
          }
        },
      },
      {
        name: "workflow_run",
        dangerous: true,
        description: "Run a saved workflow with checkpoints and verification.",
        parameters: {
          type: "object",
          properties: {
            workflowId: strProp("Workflow ID"),
            approved: boolProp("Owner approval"),
          },
          required: ["workflowId"],
        },
        async run({ workflowId, approved = false }) {
          try {
            const exec = await workflowStudio.executeWorkflow({
              workflowId: String(workflowId),
              approved: Boolean(approved),
            });
            const ok = exec?.status === "VERIFIED";
            return {
              ok,
              output: `Workflow run ${exec.executionId} finished with status ${exec.status}` +
                (exec.status === "AWAITING_APPROVAL" ? " — review and approve before continuing." : "."),
              data: { executionId: exec.executionId, status: exec.status, verified: exec.verified },
            };
          } catch (err) {
            return { ok: false, output: `Workflow could not run: ${err.message}` };
          }
        },
      },
    );
  }

  return tools;
}

/**
 * Register flagship tools into the shared production tool map without
 * overwriting existing built-ins. Returns names registered or already present.
 */
export function registerFlagshipTools(services = {}) {
  const tools = buildFlagshipTools(services);
  const registered = [];
  for (const tool of tools) {
    if (TOOL_MAP.has(tool.name)) {
      if (tool.dangerous) DANGEROUS.add(tool.name);
      registered.push(tool.name);
      continue;
    }
    registerTool(tool, { dangerous: Boolean(tool.dangerous) });
    registered.push(tool.name);
  }
  return registered;
}
