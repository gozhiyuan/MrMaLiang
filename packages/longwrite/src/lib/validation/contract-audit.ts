import { declaredOutputPaths } from "../../workflow/base.js";

/**
 * Static audit of a compiled workflow's artifact dependencies.
 *
 * The flagship failures were not logic errors inside a stage. They were
 * *declaration* errors between stages: a validator that read an artifact its
 * stage never declared, a citation-plan producer reachable only when outline
 * review happened to be enabled, a recovery copy of a chain whose instructions
 * named a file its inputs omitted. None of those are visible in a unit test of
 * the stage, and all of them cost a full expensive run to discover.
 *
 * This finds them at compile time. It cannot find every dynamic read — a
 * script may open whatever it likes — so it complements, never replaces, the
 * sandboxed execution tests. What it does guarantee is that nothing a stage
 * *declares*, or names in its own prompt, is left without a producer.
 */

export type ContractFinding = {
  severity: "error" | "warning";
  code:
    | "missing_producer"
    | "conditional_producer"
    | "undeclared_read"
    | "unreachable_input";
  stage: string;
  artifact: string;
  message: string;
};

type Unit = {
  id?: unknown;
  type?: unknown;
  when?: unknown;
  inputs?: unknown;
  optional_inputs?: unknown;
  outputs?: unknown;
  skills?: unknown;
  instructions?: unknown;
  stages?: unknown;
  steps?: unknown;
};

/**
 * Artifacts that legitimately exist before any stage runs.
 *
 * These are scaffold outputs and operator-supplied material. Listing them
 * explicitly is the "declared external origin" half of the rule: an input
 * with no producer is an error *unless* it is named here.
 */
export const EXTERNAL_ORIGINS = [
  "longwrite.yaml",
  "malaclaw.yaml",
  "project_brief.md",
  "project-brief.yaml",
  "README.md",
  "references/**",
  "roles/**",
  "schemas/**",
  "fixtures/**",
  ".malaclaw/**",
  "experiments/**",
  "codebases/**",
];

/** Compile one glob-ish artifact pattern to an anchored regular expression. */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split("**")
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
    .join(".*")
    // A `{{item.id}}` template stands for any single concrete path segment.
    .replace(/\\\{\\\{[^}]*\\\}\\\}/g, "[^/]+");
  return new RegExp(`^${escaped}$`);
}

/**
 * Does a declared dependency match a produced path?
 *
 * Tested in both directions on purpose: a producer declaring `fulltext/**`
 * satisfies a consumer declaring `fulltext/*.md`, and the reverse shape shows
 * up too. Treating the match as one-directional produced false "no producer"
 * reports on exactly the stages that were already correct.
 */
function artifactMatches(required: string, produced: string): boolean {
  if (required === produced) return true;
  return patternToRegExp(required).test(produced) || patternToRegExp(produced).test(required);
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asUnits(value: unknown): Unit[] {
  return Array.isArray(value) ? (value.filter((item) => item && typeof item === "object") as Unit[]) : [];
}

/** Workspace-relative artifact paths named in a prompt. */
const ARTIFACT_IN_PROSE = /\b((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_*.-]+\.(?:json|jsonl|md|bib|yaml|yml|sqlite|tex|csv))\b/g;

type Placed = { unit: Unit; scope: string; conditional: boolean; position: number };

/**
 * Flatten to execution order, carrying each unit's scope and guard state.
 *
 * `scope` identifies the loop or foreach body a unit belongs to. A unit inside
 * a loop may legitimately read what a later sibling produced on a previous
 * round, so "upstream" is relaxed within one scope. Across scopes the ordinary
 * forward rule applies.
 *
 * `conditional` means "guarded by an authored `when`", inherited from
 * ancestors. A loop or foreach container is NOT a guard: a loop body with
 * `max_rounds >= 1` runs, and a foreach runs once per item. Counting them as
 * guards reported every drafting consumer of `chapters/*.md` as depending on
 * a conditional producer, which is noise that would have hidden the one
 * finding that mattered.
 */
function flatten(units: Unit[], scope: string, conditionalScope: boolean, counter: { value: number }): Placed[] {
  const out: Placed[] = [];
  for (const unit of units) {
    const conditional = conditionalScope || typeof unit.when === "string";
    out.push({ unit, scope, conditional, position: counter.value++ });
    const id = String(unit.id ?? "<anonymous>");
    const children = asUnits(unit.stages);
    const steps = asUnits(unit.steps);
    const nested = children.length > 0 || steps.length > 0;
    const childScope = nested ? `${scope}/${id}` : scope;
    if (children.length > 0) out.push(...flatten(children, childScope, conditional, counter));
    if (steps.length > 0) out.push(...flatten(steps, childScope, conditional, counter));
  }
  return out;
}

export type AuditOptions = {
  /** Extra pre-existing artifacts for this configuration. */
  externalOrigins?: string[];
  /** Report prompt-named artifacts a stage never declared. Default true. */
  checkUndeclaredReads?: boolean;
};

export function auditWorkflowContracts(
  workflow: { stages?: unknown; tool_catalog?: unknown },
  options: AuditOptions = {},
): ContractFinding[] {
  const external = [...EXTERNAL_ORIGINS, ...(options.externalOrigins ?? [])];
  const findings: ContractFinding[] = [];
  const counter = { value: 0 };
  const ordered = flatten(asUnits(workflow.stages), "", false, counter);
  // Catalog actions are dispatched rather than ordered, so what they produce
  // is real but never guaranteed to have happened by any particular point.
  const catalog = flatten(asUnits(workflow.tool_catalog), "tool_catalog", true, counter);
  const everything = [...ordered, ...catalog];

  const producersFor = (required: string, exclude: string): Placed[] =>
    everything.filter((entry) =>
      String(entry.unit.id ?? "") !== exclude
      && declaredOutputPaths(entry.unit).some((output) => artifactMatches(required, output)));

  for (const { unit, scope, conditional, position } of ordered) {
    const kind = String(unit.type);
    // Container units own no artifacts of their own; their children are audited.
    if (kind === "loop" || kind === "foreach") continue;
    const id = String(unit.id ?? "<anonymous>");
    const declaredOutputs = declaredOutputPaths(unit);
    const required = asStrings(unit.inputs);
    const declared = [
      ...required,
      ...asStrings(unit.optional_inputs),
      ...asStrings(unit.skills),
      ...declaredOutputs,
    ];

    for (const artifact of required) {
      if (external.some((pattern) => artifactMatches(artifact, pattern))) continue;
      // A stage that rewrites its own artifact in place reads what it owns.
      if (declaredOutputs.some((output) => artifactMatches(artifact, output))) continue;

      const candidates = producersFor(artifact, id);
      if (candidates.length === 0) {
        findings.push({
          severity: "error", code: "missing_producer", stage: id, artifact,
          message: `"${id}" requires "${artifact}", which no stage produces and which is not a declared external origin.`,
        });
        continue;
      }
      const upstream = candidates.filter((producer) =>
        producer.position < position
        // Within one loop body, a later sibling produced it on a prior round.
        || (scope !== "" && producer.scope === scope));
      if (upstream.length === 0) {
        findings.push({
          severity: "error", code: "unreachable_input", stage: id, artifact,
          message: `"${id}" requires "${artifact}", but every producer (${names(candidates)}) runs after it.`,
        });
        continue;
      }
      // The citation-plan class of defect: the consumer always runs, but the
      // only thing that produces its input sits behind a guard or a loop.
      if (!conditional && upstream.every((producer) => producer.conditional)) {
        findings.push({
          severity: "error", code: "conditional_producer", stage: id, artifact,
          message: `"${id}" always runs and requires "${artifact}", but it is produced only conditionally (${names(upstream)}). Guard the consumer, make a producer unconditional, or declare the input optional.`,
        });
      }
    }

    if (options.checkUndeclaredReads === false) continue;
    for (const match of asStrings(unit.instructions).join("\n").matchAll(ARTIFACT_IN_PROSE)) {
      const artifact = match[1]!;
      if (declared.some((entry) => artifactMatches(artifact, entry))) continue;
      if (external.some((pattern) => artifactMatches(artifact, pattern))) continue;
      findings.push({
        severity: "error", code: "undeclared_read", stage: id, artifact,
        message: `"${id}" tells the worker to read "${artifact}", but the stage declares it neither as an input nor as a skill, so the engine will not stage it into the task workspace.`,
      });
    }
  }

  return findings;
}

function names(placed: Placed[]): string {
  return [...new Set(placed.map((entry) => String(entry.unit.id ?? "<anonymous>")))].join(", ");
}

/** Render findings for a CI failure message. */
export function formatContractFindings(findings: ContractFinding[]): string {
  return findings
    .map((finding) => `[${finding.severity}] ${finding.code} :: ${finding.message}`)
    .join("\n");
}
