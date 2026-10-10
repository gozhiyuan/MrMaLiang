import { afterEach, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineWorkflow } from "malaclaw/sdk";
import { initFlowState, saveFlowState } from "malaclaw/dist/lib/workflow/state.js";
import { appendFlowFailure } from "malaclaw/dist/lib/workflow/failures.js";
import { runInit } from "../src/commands/init.js";
import { evaluatePaperRun, PaperQualityReview } from "../src/lib/ops/run-evaluation.js";
import { loadProjectConfig } from "../src/lib/project-config.js";
import { describePaperPolicy } from "../src/lib/paper-policy.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function workspace(completed = true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paper-evaluation-")); roots.push(root);
  await runInit(root, { mode: "auto_research_agentic", topic: "Historical computing foundations", researchProvider: "multi", researchPaperProfile: "general_paper" });
  const state = await initFlowState(defineWorkflow({ stages: [
    { id: "final_validate", owner: "automation" }, { id: "package_submission", owner: "automation" },
  ] }).workflow, root);
  if (completed) {
    state.status = "completed";
    for (const unit of Object.values(state.units)) unit.status = "succeeded";
  }
  state.telemetry.recordedTokens = 1234;
  state.telemetry.unmeteredAttempts = [{ unit_key: "draft_sections", reason: "worker_lost", at: "2026-10-10T12:00:00.000Z" }];
  await saveFlowState(root, state);
  await fs.mkdir(path.join(root, "reports"), { recursive: true });
  await fs.writeFile(path.join(root, "reports/release-gates.json"), JSON.stringify({ pass: true,
    gates: [{ id: "citation_verification", pass: true }], policy: describePaperPolicy(await loadProjectConfig(root)) }));
  const bundle = path.join(root, "build/submission/arxiv");
  await fs.mkdir(bundle, { recursive: true });
  await fs.writeFile(path.join(bundle, "longwrite-submission-manifest.json"), JSON.stringify({ release_ready: true, target: "arxiv" }));
  await fs.writeFile(path.join(bundle, "main.tex"), "Fixture source, not an independently buildable paper");
  return root;
}
async function review(root: string) {
  const initial = await evaluatePaperRun(root);
  return PaperQualityReview.parse({ version: 1, reviewer: "fixture reviewer", method: "human", input_digest: initial.input_digest,
    real_sources: true, supported_claims: true, accurate_citations: true, coherent_argument: true, usable_bundle: true,
    notes: "Synthetic assessment fixture; not a live-paper qualification." });
}
it("separates completed execution from quality and preserves cost and failure categories", async () => {
  const root = await workspace();
  await appendFlowFailure(root, { stage: "retrieve", code: "rate_limited", message: "provider unavailable", remediation: "retry when available", recoverable: true, failure_class: "external_environment" });
  const initial = await evaluatePaperRun(root);
  expect(initial.verdict).toBe("needs_review");
  expect(initial.execution.recorded_tokens).toBe(1234);
  // A lost worker's spend is unknown; the report must not present the total as complete.
  expect(initial.execution.unmetered_attempts).toBe(1);
  expect(initial.execution.failures_by_class).toEqual({ external_environment: 1 });
  expect((await evaluatePaperRun(root, await review(root))).verdict).toBe("reviewed_candidate");
});
it("invalidates a quality verdict when accepted prose or packaged source changes", async () => {
  const root = await workspace();
  const previous = await review(root);
  await fs.appendFile(path.join(root, "build/submission/arxiv/main.tex"), "changed");
  expect((await evaluatePaperRun(root, previous)).verdict).toBe("stale_review");
});
it("reports a weak paper as rejected even when the engine and release report succeeded", async () => {
  const root = await workspace();
  const judgment = { ...await review(root), supported_claims: false };
  expect((await evaluatePaperRun(root, judgment)).verdict).toBe("rejected");
});
it("does not accept paused, partially completed, contradictory or legacy release assessments", async () => {
  const paused = await workspace(false);
  expect((await evaluatePaperRun(paused, await review(paused))).verdict).toBe("incomplete");
  const root = await workspace();
  for (const report of [
    { pass: true, gates: [{ id: "citations", pass: false }], policy: describePaperPolicy(await loadProjectConfig(root)) },
    { pass: true, gates: [{ id: "citations", pass: true }] },
    { pass: true, gates: [] },
  ]) {
    await fs.writeFile(path.join(root, "reports/release-gates.json"), JSON.stringify(report));
    expect((await evaluatePaperRun(root, await review(root))).verdict).toBe("incomplete");
  }
});
it("refuses a missing bundle and reviews with incomplete or invented fields", async () => {
  const root = await workspace();
  await fs.unlink(path.join(root, "build/submission/arxiv/main.tex"));
  expect((await evaluatePaperRun(root, await review(root))).verdict).toBe("incomplete");
  const { usable_bundle: _missing, ...incomplete } = await review(root);
  expect(() => PaperQualityReview.parse(incomplete)).toThrow();
  await expect(evaluatePaperRun(root, { ...await review(root), bypass_release: true } as never)).rejects.toThrow();
});
