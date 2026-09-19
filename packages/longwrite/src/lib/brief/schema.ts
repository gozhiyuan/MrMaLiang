import { z } from "zod";
import { EVIDENCE_DOMAIN_IDS } from "../research/evidence-domains.js";
import { PAPER_PROFILE_IDS } from "../paper-profiles.js";

/**
 * The paper brief: what a person is asked for, in their own terms.
 *
 * Starting a project used to mean answering fifty `longwrite init` flags —
 * research provider, workflow profile, target candidates, query budget,
 * full-text caps, semantic-screen thresholds, outline review rounds. Those
 * are pipeline settings. Someone who wants a survey written should describe
 * the paper; deterministic code turns that into a bounded workflow.
 *
 * Only `topic` is required. Everything else is asked for when it materially
 * changes the work, and has a defensible default when it does not.
 *
 * This file is the user's. It is never rewritten by `longwrite sync`; the
 * component configuration and the flow manifest are generated FROM it. See
 * brief/compile.ts for the compilation, and brief/ownership.ts for how a
 * hand-edit to a generated file is detected instead of silently overwritten.
 */

/**
 * Named effort levels.
 *
 * A preset is a shorthand, not an authority: `resolveEffort` in compile.ts
 * takes the MINIMUM of a preset and anything the brief states explicitly, so
 * choosing "thorough" can never quietly raise a ceiling the person set.
 */
export const EFFORT_PRESETS = ["quick", "standard", "thorough", "exhaustive"] as const;
export type EffortPreset = typeof EFFORT_PRESETS[number];

export const OUTPUT_FORMATS = ["markdown", "pdf"] as const;

const Materials = z.object({
  /** Links to cite. Recognized arXiv/DOI/OpenReview links are authoritative
   *  scholarly seeds; anything else is context until independently retrieved. */
  references: z.array(z.string().min(1)).max(200).default([]),
  /** Local files to read for scope, terminology or style. */
  documents: z.array(z.string().min(1)).max(100).default([]),
  /** Repositories to use as evidence. Selecting any of these makes the paper
   *  repository-backed, which changes the compiled workflow. */
  repositories: z.array(z.string().min(1)).max(20).default([]),
  /** Results the author already has. Empirical papers only. */
  results: z.array(z.string().min(1)).max(20).default([]),
}).strict().default({ references: [], documents: [], repositories: [], results: [] });

const Length = z.object({
  target_words: z.number().int().min(500).max(200_000).optional(),
  /** A floor the manuscript must reach. */
  min_pages: z.number().int().min(1).max(200).optional(),
  /** A ceiling it must not exceed, e.g. a venue's page limit. Separate from
   *  min_pages on purpose: they are opposite constraints, and mapping a
   *  minimum onto a limit turned "at least ten pages" into "at most ten". */
  max_pages: z.number().int().min(1).max(200).optional(),
  formats: z.array(z.enum(OUTPUT_FORMATS)).min(1).max(2).default(["markdown"]),
}).strict().default({ formats: ["markdown"] });

const Budget = z.object({
  /** Hard ceilings. A preset may lower these; it may never raise them. */
  max_recorded_tokens: z.number().int().positive().optional(),
  max_unit_minutes: z.number().int().positive().optional(),
  max_active_run_minutes: z.number().int().positive().optional(),
  /** Maximum sources retrieved and read in full. */
  max_sources: z.number().int().min(1).max(400).optional(),
}).strict().default({});

const Review = z.object({
  /** Whether a person approves the outline before drafting spends anything. */
  outline_approval: z.enum(["auto", "human"]).default("auto"),
  /** How often pending approval gates are surfaced. */
  cadence: z.enum(["manual", "daily", "interval"]).default("manual"),
}).strict().default({ outline_approval: "auto", cadence: "manual" });

export const PaperBrief = z.object({
  version: z.literal(1),

  /** The only required field. Everything else has a defensible default.
   *  The minimum is deliberately low: "RAG" and "MoE routing" are real
   *  topics, and a length threshold is a poor proxy for a useful one. The
   *  authoring skill asks for specificity; the schema only rejects empty. */
  topic: z.string().min(3).max(2_000),

  /** A sharper statement of what the paper answers, when the author has one. */
  research_question: z.string().min(3).max(2_000).optional(),

  kind: z.enum(["survey", "empirical"]).default("survey"),

  /**
   * A stable identity for the workspace.
   *
   * Derived from the topic when absent. Pinned explicitly by `init` so that
   * editing the topic later renames the paper and not the project — and so
   * an id somebody chose is not quietly replaced on the next sync.
   */
  project_id: z.string().regex(/^[a-z][a-z0-9-]*$/).max(60).optional(),

  /**
   * The release/corpus/figure gate preset.
   *
   * Derived from length and repositories when absent, which is what most
   * briefs want. Named explicitly when somebody has chosen one, because a
   * derived profile changing underneath an edit to `length` would silently
   * move every gate with it.
   */
  paper_profile: z.enum(PAPER_PROFILE_IDS).optional(),

  /**
   * Where the literature comes from.
   *
   * A first-class field rather than an advanced override, because it decides
   * whether the run is real: `seed` builds the corpus from fixtures for an
   * offline rehearsal and compiles a materially different workflow (no
   * outline review, no evidence certification chain). Someone reading the
   * brief has to be able to see that they are rehearsing.
   */
  provider: z.enum(["seed", "arxiv", "semantic_scholar", "dblp", "crossref", "openalex", "multi"]).default("multi"),

  scope: z.object({
    include: z.array(z.string().min(2).max(200)).max(30).default([]),
    exclude: z.array(z.string().min(2).max(200)).max(30).default([]),
  }).strict().default({ include: [], exclude: [] }),

  audience: z.string().min(4).max(500).optional(),
  contribution: z.string().min(4).max(1_000).optional(),
  language: z.string().min(2).max(60).optional(),
  style: z.string().min(4).max(1_000).optional(),

  materials: Materials,
  length: Length,
  effort: z.enum(EFFORT_PRESETS).default("standard"),
  budget: Budget,
  review: Review,

  /** Which versioned domain extension the evidence contract applies. */
  evidence_domain: z.enum(EVIDENCE_DOMAIN_IDS).default("generic"),

  authors: z.array(z.object({
    name: z.string().min(1),
    email: z.string().email().optional(),
  }).strict()).max(20).default([]),

  /** Copied verbatim into the generated brief document. This is where an
   *  author's own notes survive regeneration; nothing else in a generated
   *  file does. */
  notes: z.string().max(20_000).optional(),

  /**
   * Provenance written by `init`, never an author override. It preserves the
   * initializer's derived configuration for an untouched workspace, but is
   * applied only while the brief fields that produced it still match. This
   * prevents old profile defaults from silently defeating a later effort or
   * topic edit.
   */
  derived_defaults: z.object({
    effort: z.enum(EFFORT_PRESETS),
    topic: z.string(),
    paper_profile: z.enum(PAPER_PROFILE_IDS).optional(),
    overrides: z.record(z.unknown()),
  }).strict().optional(),

  /**
   * Escape hatch for someone who genuinely needs a component setting the
   * brief does not model. Merged over the compiled configuration and
   * reported in the plan summary, so an override is always visible rather
   * than being a silent divergence between the brief and the workflow.
   */
  advanced: z.record(z.unknown()).default({}),
}).strict();

export type PaperBrief = z.infer<typeof PaperBrief>;

export const BRIEF_PATH = "project-brief.yaml";
