import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { declaredReadsDigest } from "malaclaw/sdk";
import { loadFlowState } from "malaclaw/dist/lib/workflow/state.js";
import { readFlowFailures } from "malaclaw/dist/lib/workflow/failures.js";
import { loadProjectConfig } from "../project-config.js";
import { describePaperPolicy } from "../paper-policy.js";

export const PaperQualityReview = z.object({
  version: z.literal(1), reviewer: z.string().min(1), method: z.enum(["human", "model"]),
  input_digest: z.string().regex(/^[a-f0-9]{64}$/),
  real_sources: z.boolean(), supported_claims: z.boolean(), accurate_citations: z.boolean(),
  coherent_argument: z.boolean(), usable_bundle: z.boolean(), notes: z.string().min(1).max(8_000),
}).strict();
export type PaperQualityReview = z.infer<typeof PaperQualityReview>;
const ReleaseReport = z.object({
  pass: z.boolean(), gates: z.array(z.object({ id: z.string(), pass: z.boolean() }).passthrough()).min(1),
  policy: z.object({ fingerprint: z.string() }).passthrough().optional(),
}).passthrough();

/** Read-only, never a release override. Bind external judgments to current
 * evidence/prose/package bytes; missing legacy provenance remains unknown. */
export async function evaluatePaperRun(workspaceDir: string, review?: PaperQualityReview) {
  const root = path.resolve(workspaceDir);
  const config = await loadProjectConfig(root);
  const policy = describePaperPolicy(config);
  const [state, failures, inputDigest] = await Promise.all([
    loadFlowState(root), readFlowFailures(root),
    declaredReadsDigest(root, ["longwrite.yaml", "chapters/**", "paper/**", "build/**", "sources/**", "evidence/**", "reports/release-gates.json"]),
  ]);
  let release: z.infer<typeof ReleaseReport> | undefined;
  let releaseProblem: string | undefined;
  try {
    release = ReleaseReport.parse(JSON.parse(await fs.readFile(path.join(root, "reports/release-gates.json"), "utf8")));
  } catch (error) {
    releaseProblem = (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "Release assessment missing; run final validation before qualification."
      : "Release assessment invalid or unreadable; inspect and regenerate final validation before qualification.";
  }
  const parsedReview = review === undefined ? undefined : PaperQualityReview.parse(review);
  const executionComplete = state?.status === "completed" && state.pendingApprovals.length === 0
    && Object.values(state.units).every((unit) => unit.status === "succeeded" || unit.status === "skipped")
    && state.units.final_validate?.status === "succeeded" && state.units.package_submission?.status === "succeeded";
  const releaseReportedPass = release?.pass === true && release.gates.every((gate) => gate.pass);
  const policyCurrent = release?.policy?.fingerprint === policy.fingerprint;
  const reviewCurrent = parsedReview?.input_digest === inputDigest;
  const qualityPass = parsedReview !== undefined && [parsedReview.real_sources, parsedReview.supported_claims,
    parsedReview.accurate_citations, parsedReview.coherent_argument, parsedReview.usable_bundle].every(Boolean);
  const bundleRoot = path.join(root, "build", "submission", config.publication.target);
  const bundleManifest = await fs.readFile(path.join(bundleRoot, "longwrite-submission-manifest.json"), "utf8")
    .then((raw) => JSON.parse(raw) as { release_ready?: boolean; target?: string }).catch(() => null);
  const bundlePresent = bundleManifest?.release_ready === true && bundleManifest.target === config.publication.target
    && await fs.stat(path.join(bundleRoot, "main.tex")).then((stat) => stat.isFile() && stat.size > 0, () => false);
  const eligible = executionComplete && releaseReportedPass && policyCurrent && bundlePresent;
  const verdict = !eligible ? "incomplete" : !parsedReview ? "needs_review"
    : !reviewCurrent ? "stale_review" : !qualityPass ? "rejected" : "reviewed_candidate";
  const failureCounts: Record<string, number> = {};
  for (const failure of failures) failureCounts[failure.failure_class] = (failureCounts[failure.failure_class] ?? 0) + 1;
  return {
    version: 1, project_id: config.project.id, paper_profile: policy.profile,
    verdict, input_digest: inputDigest, policy_fingerprint: policy.fingerprint,
    execution: {
      status: state?.status ?? "not_started", completed: executionComplete,
      completed_units: state ? Object.values(state.units).filter((unit) => unit.status === "succeeded").length : 0,
      pending_approvals: state?.pendingApprovals.length ?? 0,
      recorded_tokens: state?.telemetry.recordedTokens ?? null, active_ms: state?.telemetry.activeMs ?? null,
      // Attempts whose spend is unknown are excluded from recorded_tokens, not zero.
      unmetered_attempts: state?.telemetry.unmeteredAttempts.length ?? null,
      failures_by_class: failureCounts,
    },
    release: { reported_pass: releaseReportedPass, policy_current: policyCurrent, bundle_present: bundlePresent,
      ...(releaseProblem ? { problem: releaseProblem } : {}) },
    quality: { reviewed: parsedReview !== undefined, current: reviewCurrent, pass: qualityPass,
      ...(parsedReview ? { method: parsedReview.method, reviewer: parsedReview.reviewer } : {}) },
    limits: config.run_limits ?? {},
    caveat: "A reviewed candidate is not a scientific correctness guarantee. Bundle usability requires an independent clean build in the review; this command does not build, spend, approve, or change release gates.",
  };
}
