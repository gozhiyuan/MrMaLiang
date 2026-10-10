import fs from "node:fs/promises";
import path from "node:path";
import type { CompiledBrief } from "./compile.js";
import type { PaperBrief } from "./schema.js";
import { paperProfile } from "../paper-profiles.js";
import type { PaperPolicy } from "../paper-policy.js";

/**
 * The plain-language summary shown before anything is spent.
 *
 * Someone approving a run should be able to read what they are approving
 * without knowing what a stage, an effect declaration or a workflow profile
 * is. Everything here is derived from the compiled configuration, so it
 * cannot describe a run other than the one that will happen.
 */

export type PlanSummary = {
  lines: string[];
  /** Local prerequisites that are missing. Not network-checked. */
  missingPrerequisites: string[];
  unresolved: string[];
};

/** Check only what can be checked locally, for free. */
async function checkPrerequisites(workspaceDir: string, brief: PaperBrief): Promise<string[]> {
  const missing: string[] = [];
  for (const document of brief.materials.documents) {
    // An absolute path outside the workspace may simply be unavailable to a
    // headless runtime, which is a different problem from a typo; say which.
    const target = path.isAbsolute(document) ? document : path.join(workspaceDir, document);
    const exists = await fs.access(target).then(() => true, () => false);
    if (!exists) missing.push(`Supplied document not found: ${document}`);
    else if (path.isAbsolute(document)) {
      missing.push(`${document} is outside the workspace; copy it under references/ so a headless runtime can read it.`);
    }
  }
  return missing;
}

/** The subset of the compiled configuration the summary describes. */
export type EffectiveConfig = {
  research: {
    query_budget: number;
    target_candidates: number;
    evidence_domain?: string;
    fulltext: { max_core_sources: number };
    semantic_screen: { max_evidence_sources: number };
    quality_control: { max_improvement_rounds: number };
    outline_review: { max_rounds: number; approval_mode: string };
  };
  run_limits?: { max_recorded_tokens?: number; max_unit_minutes?: number; max_active_run_minutes?: number };
  publication?: { min_pages?: number; page_limit?: number };
  writing?: { target_length_words?: number };
};

/**
 * `config` is the FINAL compiled configuration, after advanced overrides.
 *
 * Rendering from `compiled.limits` instead described the brief's intent
 * rather than the run: an override could move a limit and the summary would
 * still quote the pre-override number, so the one document an operator reads
 * before approving a spend disagreed with what was about to happen.
 */
export async function renderPlanSummary(
  workspaceDir: string,
  brief: PaperBrief,
  compiled: CompiledBrief,
  config: EffectiveConfig,
  policy?: PaperPolicy,
): Promise<PlanSummary> {
  const profile = paperProfile(compiled.paperProfileId);
  const research = config.research;
  const runLimits = config.run_limits ?? {};
  const words = config.writing?.target_length_words ?? brief.length.target_words ?? profile.targetWords;
  const repositories = brief.materials.repositories;

  const lines = [
    "# What will be produced",
    "",
    `A ${brief.kind === "survey" ? "literature survey" : "empirical paper"} of about ${words.toLocaleString("en-US")} words`
      + `${config.publication?.min_pages ? ` (at least ${config.publication.min_pages} pages)` : ""}`
      + `${config.publication?.page_limit ? ` (at most ${config.publication.page_limit} pages)` : ""}`
      + `, as ${brief.length.formats.join(" and ")}.`,
    "",
    `**Question.** ${brief.research_question ?? brief.topic}`,
    ...(brief.audience ? ["", `**Audience.** ${brief.audience}`] : []),
    ...(brief.contribution ? ["", `**Intended contribution.** ${brief.contribution}`] : []),
    "",
    "## Where the evidence comes from",
    "",
    `- Literature search across multiple providers, up to ${research.query_budget} queries and ${research.target_candidates} candidates.`,
    `- Full text retrieved for up to ${research.fulltext.max_core_sources} sources; up to ${research.semantic_screen.max_evidence_sources} read for claim-level evidence.`,
    "- Claim-bearing evidence must carry an exact excerpt and locator from retrieved full text. Independent claim review judges whether it supports the manuscript claim; traceability alone is not proof.",
    ...(research.evidence_domain && research.evidence_domain !== "generic"
      ? [`- Evidence contract: the ${research.evidence_domain} domain extension adds required fields to every A/B claim.`]
      : []),
    ...(brief.materials.references.length > 0
      ? [`- ${brief.materials.references.length} supplied reference link(s). Recognized arXiv/DOI/OpenReview links are resolved through the pipeline before citation; others are context only.`]
      : []),
    ...(brief.materials.documents.length > 0
      ? [`- ${brief.materials.documents.length} supplied document(s), used for scope and terminology, not as citable evidence.`]
      : []),
    ...(repositories.length > 0
      ? [`- ${repositories.length} repository/repositories used as code evidence: ${repositories.join(", ")}.`]
      : []),
    "",
    "## Experiments",
    "",
    brief.kind === "empirical"
      ? "This paper reports your own results. It cannot run until an audited experiment bundle is imported; nothing is executed on your behalf."
      : "None. A survey reports evidence from published work; no experiments are run.",
    "",
    "## Review checkpoints",
    "",
    research.outline_review.approval_mode === "human"
      ? "- You approve the outline before any drafting is spent."
      : "- The outline is checked automatically against a structure audit; no approval is requested.",
    `- Up to ${research.outline_review.max_rounds} outline revision round(s) and ${research.quality_control.max_improvement_rounds} manuscript-quality round(s).`,
    `- Pending gates are surfaced ${brief.review.cadence === "manual" ? "only when you ask" : `on a ${brief.review.cadence} cadence`}.`,
    "- The run stops before drafting if no source has validated evidence behind it.",
    "",
    "## Limits",
    "",
    `- Effort preset: ${brief.effort}.`,
    `- ${(runLimits.max_recorded_tokens ?? 0).toLocaleString("en-US")} recorded-token guardrail; `
      + `${runLimits.max_unit_minutes} minutes per unit; ${runLimits.max_active_run_minutes} minutes of active run time.`,
    "- Token use is recorded when a unit finishes, so one active unit can exceed the token guardrail; the run then pauses before another unit starts.",
    "- Reaching a limit pauses at a checkpoint. Nothing is downgraded and no gate is auto-approved.",
  ];

  const missingPrerequisites = await checkPrerequisites(workspaceDir, brief);
  const unresolved = [...compiled.unsupported];

  if (policy) {
    lines.push("", "## Acceptance policy", "",
      `Profile: ${policy.profile}; effective policy fingerprint: ${policy.fingerprint}.`,
      "", "Integrity (not optional):", ...policy.integrity.map((item) => `- ${item}`),
      "", "Configured requirements (zero/disabled bounds retain their documented meaning):",
      ...policy.requirements.map((item) => `- ${item.path}: ${JSON.stringify(item.value)}`),
      "", "Guidance (not a new release gate):", ...policy.guidance.map((item) => `- ${item}`));
    if (policy.risks.length) lines.push("", "## Scope and budget risks", "", ...policy.risks.map((item) => `- ${item}`));
  }

  if (compiled.assumptions.length > 0) {
    lines.push("", "## Assumptions made for you", "", ...compiled.assumptions.map((item) => `- ${item}`));
  }
  if (unresolved.length > 0) {
    lines.push("", "## Not supported as asked", "", ...unresolved.map((item) => `- ${item}`));
  }
  if (missingPrerequisites.length > 0) {
    lines.push("", "## Missing local prerequisites", "", ...missingPrerequisites.map((item) => `- ${item}`));
  }
  lines.push(
    "", "---", "",
    "This summary describes configuration only. Nothing above has contacted a provider or spent anything.",
    "",
  );

  return { lines, missingPrerequisites, unresolved };
}

/** The generated author-facing brief document, with the author's notes kept. */
export function renderBriefDocument(brief: PaperBrief, compiled: CompiledBrief): string {
  const directives = [
    ...brief.authors.map((author) => `- Author: ${author.name}${author.email ? ` <${author.email}>` : ""}`),
    ...(brief.language ? [`- Language: write ALL prose, reviews, and artifacts in ${brief.language}.`] : []),
    ...(brief.audience ? [`- Audience: ${brief.audience}`] : []),
    ...(brief.contribution ? [`- Intended contribution: ${brief.contribution}`] : []),
    ...(brief.length.target_words ? [`- Target length: about ${brief.length.target_words} words total.`] : []),
    ...(brief.style ? [`- Style: ${brief.style}`] : []),
    `- Paper kind: ${brief.kind}; profile: ${compiled.paperProfileId}.`,
    ...brief.scope.include.map((term) => `- Coverage cell: ${term}`),
    ...brief.scope.exclude.map((term) => `- Out of scope: ${term}`),
    ...brief.materials.references.map((link) => `- Reference link: ${link}`),
    ...brief.materials.documents.map((file) => `- Reference file: ${file}`),
    ...(brief.materials.references.length || brief.materials.documents.length
      ? [
        "- Reference-use policy: recognized arXiv, DOI, and OpenReview links are authoritative scholarly seeds and must resolve exactly through the research pipeline before citation. Other links and files remain context for scope, terminology, or style and are not citable evidence until independently retrieved and validated.",
        "- Reference-file access: prefer files copied into this workspace under references/. External absolute paths may be unavailable to a headless runtime.",
      ]
      : []),
  ];

  return [
    "# Project Brief",
    "",
    "## Topic",
    "",
    brief.research_question ?? brief.topic,
    ...(brief.research_question && brief.research_question !== brief.topic ? ["", `Context: ${brief.topic}`] : []),
    "",
    "## Style and Language",
    "",
    ...directives,
    // The one part of a generated file that carries the author's own words.
    // Everything else here is derived, so this is where a note survives.
    ...(brief.notes ? ["", "## Author notes", "", brief.notes] : []),
    "",
  ].join("\n");
}
