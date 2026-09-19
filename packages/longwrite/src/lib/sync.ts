import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { loadMode } from "./modes.js";
import { compileModeToManifest, manifestToYaml } from "./compiler.js";
import { LongWriteProjectConfig, loadProjectConfig } from "./project-config.js";
import type { ResearchProviderId } from "./research/providers.js";
import { detectLanguage } from "./scaffold.js";
import { loadRuntimeProfileIfSelected } from "./runtime-profiles.js";
import { ensureWorkspaceEnvFiles } from "./workspace-env.js";
import { requireSupportedNode } from "./node-runtime.js";
import { compileBriefBodies, hasBrief } from "./brief/sync.js";
import { GENERATED_FILES, findOwnershipConflicts, writeGenerated } from "./brief/ownership.js";
import type { OwnershipConflict } from "./brief/ownership.js";
import { writeEvidenceSchemas } from "./research/evidence-schemas.js";

function projectBrief(config: LongWriteProjectConfig, modeName: string): string {
  const writing = config.writing;
  const language = config.project.artifact_type === "novel"
    ? detectLanguage(config.research.topic, writing.language)
    : writing.language;
  const directives = [
    ...config.project.authors.map((author) => `- Author: ${author.name}${author.email ? ` <${author.email}>` : ""}`),
    ...(language ? [`- Language: write ALL prose, reviews, and artifacts in ${language}.`] : []),
    ...(writing.genre ? [`- Genre: ${writing.genre}`] : []),
    ...(writing.audience ? [`- Audience: ${writing.audience}`] : []),
    ...(writing.target_length_words ? [`- Target length: about ${writing.target_length_words} words total.`] : []),
    ...(writing.style_instructions ? [`- Style: ${writing.style_instructions}`] : []),
    ...(writing.reference_instructions ? [`- Reference-use instructions: ${writing.reference_instructions}`] : []),
    ...(config.project.artifact_type === "research_paper" ? [`- Research paper kind: ${config.research.paper_kind}; paper profile: ${config.research.paper_profile}.`] : []),
    ...(config.project.artifact_type === "research_paper" ? [`- Publication target: ${config.publication.target}${config.publication.anonymous ? " (anonymous)" : ""}.`] : []),
    ...(config.publication.required_sections.length ? [`- Required submission sections: ${config.publication.required_sections.join(", ")}.`] : []),
    `- Research target: ${config.research.target_candidates} candidates across up to ${config.research.query_budget} queries.`,
    ...config.research.taxonomy.map((term) => `- Taxonomy coverage cell: ${term}`),
    ...writing.reference_links.map((link) => `- Reference link: ${link}`),
    ...writing.reference_files.map((file) => `- Reference file: ${file}`),
    ...((writing.reference_links.length || writing.reference_files.length) ? [
      "- Reference-use policy: Recognized arXiv, DOI, and OpenReview links are authoritative scholarly seeds and must resolve exactly through the research pipeline before citation. Other links/files remain context for scope, terminology, or style and are not citable evidence until independently retrieved and validated.",
      "- Reference-file access: Prefer files copied into this workspace under references/. External absolute paths may be unavailable to a headless runtime.",
    ] : []),
  ];

  return (
    `# Project Brief\n\n` +
    `Mode: ${modeName} (${config.project.mode})\n` +
    `Artifact: ${config.project.artifact_type}\n\n` +
    `## Topic\n\n${config.research.topic ?? "TODO: describe what you want to write."}\n` +
    (directives.length > 0 ? `\n## Style and Language\n\n${directives.join("\n")}\n` : "")
  );
}

export type SyncWorkspaceResult = {
  written: string[];
  /** Generated files edited by hand. Non-empty means NOTHING was written. */
  conflicts: OwnershipConflict[];
  /** The plain-language plan, when this workspace is brief-driven. */
  plan?: string[];
};

/**
 * The compile options a workspace's configuration implies.
 *
 * Exported so `maliang check` audits the workflow this project will actually
 * run. Recomputing a default there instead would let `check` report "every
 * dependency has a producer" about a workflow nobody is going to execute —
 * a free command whose reassurance does not apply to the real run is worse
 * than no command at all.
 */
export async function compileOptionsFor(
  config: LongWriteProjectConfig,
): Promise<Parameters<typeof compileModeToManifest>[1]> {
  const runtimeProfile = await loadRuntimeProfileIfSelected(config.runtime_profile);
  return {
    projectId: config.project.id,
    projectName: config.project.name,
    topic: config.research.topic,
    researchProvider: config.research.provider as ResearchProviderId,
    runtimeProfile,
    runLimits: config.run_limits,
    executionDefaults: {
      model: config.execution.default_model,
      model_reasoning_effort: config.execution.default_model_reasoning_effort,
    },
    stageOverrides: config.execution.stage_overrides,
    researchPolicy: {
      // Survey workspaces are brief-driven by the public initializer.  The
      // generated Markdown brief must remain a stable input across resumes.
      briefDriven: config.research.paper_kind === "survey",
      workflowProfile: config.research.workflow_profile,
      targetCandidates: config.research.target_candidates,
      queryBudget: config.research.query_budget,
      taxonomy: config.research.taxonomy,
      maxLandmarkCandidates: config.research.corpus_gates.max_landmark_candidates,
      paperProfile: config.research.paper_profile,
      evidenceDomain: config.research.evidence_domain,
      codebases: config.research.codebases,
      codebaseDiscovery: {
        enabled: config.research.codebase_discovery.enabled,
        queryBudget: config.research.codebase_discovery.query_budget,
        maxCandidates: config.research.codebase_discovery.max_candidates,
        maxReadmeFetches: config.research.codebase_discovery.max_readme_fetches,
        maxSelected: config.research.codebase_discovery.max_selected,
        requireLicense: config.research.codebase_discovery.require_license,
        includeArchived: config.research.codebase_discovery.include_archived,
        languages: config.research.codebase_discovery.languages,
      },
      fulltextMaxSources: config.research.fulltext.max_core_sources,
      allowPdfDownload: config.research.fulltext.allow_pdf_download,
      semanticScreenEnabled: config.research.semantic_screen.enabled,
      outlineReviewEnabled: config.research.outline_review.enabled,
      outlineReviewMaxRounds: config.research.outline_review.max_rounds,
      outlineApprovalMode: config.research.outline_review.approval_mode,
      improvementMaxRounds: config.research.quality_control.max_improvement_rounds,
      verificationMaxSources: config.research.verification.max_sources,
      writingStrategy: config.research.writing_strategy,
      experiment: {
        enabled: config.research.experiment.enabled,
        manifestPath: config.research.experiment.manifest_path,
        codebaseId: config.research.experiment.codebase_id,
        inputId: config.research.experiment.input_id,
      },
    },
  };
}

/**
 * Regenerate every derived workspace file.
 *
 * For a paper workspace the canonical source is `project-brief.yaml`, and
 * `longwrite.yaml`, `malaclaw.yaml` and `project_brief.md` are all outputs of
 * it. For a novel or a technical book there is no brief, and `longwrite.yaml`
 * remains the source.
 *
 * Either way the derived files are inputs workers and the flow engine
 * actually read, which is why this stays an explicit command: a config edit
 * that never reached them would drift silently.
 *
 * Nothing is written until every regenerated body has been checked for
 * conflicts. `project_brief.md` used to be overwritten unconditionally, so
 * anything an author put there vanished without a warning.
 */
export async function syncWorkspace(
  workspaceDir: string,
  options: { force?: boolean } = {},
): Promise<SyncWorkspaceResult> {
  requireSupportedNode("Syncing a LongWrite workspace");
  const resolved = path.resolve(workspaceDir);

  // A brief-driven workspace regenerates its component configuration FROM the
  // brief. Bodies are computed first and written only once every one of them
  // has been checked: a regeneration that silently discarded a hand edit is
  // the behaviour this replaces, and a half-written workspace would be worse.
  const briefDriven = await hasBrief(resolved);
  let plan: string[] | undefined;
  const bodies: Record<string, string> = {};
  if (briefDriven) {
    const compiled = await compileBriefBodies(resolved);
    plan = compiled.plan.lines;
    Object.assign(bodies, compiled.bodies);
  }

  // The config the manifest is compiled from is the one just regenerated,
  // so a stale longwrite.yaml on disk cannot leak into the manifest.
  const config = briefDriven
    ? LongWriteProjectConfig.parse(parseYaml(bodies["longwrite.yaml"]!))
    : await loadProjectConfig(resolved);
  const mode = await loadMode(config.project.mode);

  if (!briefDriven) {
    // Non-brief workspaces (novels, technical books, imported empirical
    // bundles) still derive their brief document from longwrite.yaml.
    bodies["project_brief.md"] = projectBrief(config, mode.name);
  }

  const manifest = compileModeToManifest(mode, await compileOptionsFor(config));
  // The manifest is always generated. Stamping it means a hand edit is a
  // detected conflict on the next sync rather than work that disappears.
  bodies["malaclaw.yaml"] = manifestToYaml(manifest);

  // Check EVERY regenerated body before committing any of them. A conflict
  // found on the third file after two were already written would leave the
  // workspace describing a configuration that exists nowhere.
  const conflicts = options.force === true ? [] : await findOwnershipConflicts(resolved, bodies);
  if (conflicts.length > 0) return { written: [], conflicts };

  const written: string[] = [];
  written.push(...await ensureWorkspaceEnvFiles(resolved));
  // Published before the manifest that references them: MalaClaw preflights
  // every declared schema_ref and refuses the run if one is missing, so a
  // workspace must never carry a manifest whose contracts it cannot resolve.
  written.push(...await writeEvidenceSchemas(resolved));
  for (const file of GENERATED_FILES) {
    const body = bodies[file.path];
    if (body === undefined) continue;
    await writeGenerated(resolved, file, body);
    written.push(file.path);
  }

  return { written, conflicts: [], ...(plan ? { plan } : {}) };
}
