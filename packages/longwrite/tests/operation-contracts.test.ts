import { describe, expect, it, beforeAll } from "vitest";
import { matchesEnvelope } from "malaclaw/dist/lib/schema.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileModeToManifest } from "../src/lib/compiler.js";
import { loadMode } from "../src/lib/modes.js";

/**
 * One operation, one contract — across every stage that runs it.
 *
 * The defect class these cover is not a list of individually forgotten paths.
 * It is that effect envelopes were derived from STAGE IDS by substring
 * (`id.includes("fulltext")`, `id.includes("allocate_evidence")`), while the
 * thing that actually reads and writes files is the COMMAND the stage runs.
 * The same command is scheduled under several ids — initial, corpus recovery,
 * quality refresh, final release — so each new variant silently inherited a
 * different envelope than the one before it:
 *
 *   - `research fulltext` writes `reports/fulltext.md`. Only the initial
 *     variant owned it, so both recovery variants failed `undeclared_write`.
 *   - `evidence index` reads `fulltext/*.md` and writes `evidence/manifest.json`.
 *     No variant declared the bodies, and two owned no manifest.
 *   - `quality_reallocate_outline_evidence` runs `evidence allocate`, but the
 *     substring `allocate_evidence` does not occur in `reallocate_outline_evidence`,
 *     so it received none of that operation's envelope at all.
 *
 * A stage-id rule cannot be audited: nothing fails when a new variant is
 * added. Keying on the operation makes every variant's contract the same
 * object, so these tests are a statement about the compiler, not a checklist.
 */

type Command = { cmd: string; args: string[] };
type Stage = {
  id?: string; command?: Command; reads?: string[]; owns?: string[]; writes?: string[];
  stages?: Stage[]; steps?: Stage[]; validator_commands?: Command[];
};

function flatten(stages: Stage[]): Stage[] {
  return stages.flatMap((stage) => [stage, ...flatten(stage.stages ?? []), ...flatten(stage.steps ?? [])]);
}

/** The subcommand path a stage invokes, e.g. `evidence index`. Values (topics,
 *  limits, paths) and flags are not part of the operation's identity. */
function operationOf(stage: Stage): string | undefined {
  if (!stage.command) return undefined;
  const words: string[] = [];
  for (const token of stage.command.args.slice(1)) {
    if (token.startsWith("--")) break;
    if (token === "." || !/^[a-z][a-z0-9-]*$/.test(token)) continue;
    words.push(token);
  }
  return words.length > 0 ? words.join(" ") : undefined;
}

let stages: Stage[];
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

beforeAll(async () => {
  const mode = await loadMode("auto_research_agentic");
  const manifest = compileModeToManifest(mode, {
    projectId: "operation-contracts", artifactType: "research_paper",
    topic: "memory architecture", researchProvider: "multi",
    researchPolicy: {
      targetCandidates: 240, queryBudget: 30, taxonomy: ["memory"],
      fulltextMaxSources: 40, allowPdfDownload: false, verificationMaxSources: 40,
      writingStrategy: "scaffold_then_revise", semanticScreenEnabled: true,
      outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto",
      improvementMaxRounds: 2, workflowProfile: "deep",
    },
  } as never) as unknown as { workflow: { stages: Stage[]; tool_catalog?: Stage[] } };
  // Catalog actions execute in exactly the same task-isolation boundary once
  // a dispatcher selects them.  Auditing only fixed stages left their
  // validator commands unregistered and their transitive reads invisible.
  stages = flatten([...manifest.workflow.stages, ...(manifest.workflow.tool_catalog ?? [])]);
});

function stage(id: string): Stage {
  const found = stages.find((item) => item.id === id);
  if (!found) throw new Error(`no compiled stage ${id}`);
  return found;
}

/** Every compiled stage that runs one operation. */
function running(operation: string): Stage[] {
  const found = stages.filter((item) => operationOf(item) === operation);
  if (found.length === 0) throw new Error(`no compiled stage runs ${operation}`);
  return found;
}

/** Includes post-stage validator commands.  They execute in the same isolated
 * task workspace and therefore need the same read/write audit as a primary
 * command, but are deliberately kept out of `running()` so the historical
 * per-command tests below stay focused on their named primary operation. */
function runningAny(operation: string): Stage[] {
  const found = stages.filter((item) => operationOf(item) === operation
    || ((item as { validator_commands?: Command[] }).validator_commands ?? [])
      .some((command) => operationOf({ command }) === operation));
  if (found.length === 0) throw new Error(`no compiled stage runs ${operation}`);
  return found;
}

function expectEachReads(operation: string, required: string[]): void {
  for (const item of running(operation)) {
    for (const path of required) {
      expect(item.reads ?? [], `${item.id} (${operation}) must read ${path}`).toContain(path);
    }
  }
}

function expectEachOwns(operation: string, required: string[]): void {
  for (const item of running(operation)) {
    for (const path of required) {
      expect(item.owns ?? [], `${item.id} (${operation}) must own ${path}`).toContain(path);
    }
  }
}

describe("R1 — indexing, allocation and drafting receive their real inputs", () => {
  it("gives evidence indexing the full-text bodies it chunks, not just the manifest", () => {
    // `buildEvidenceIndex` readdirs `fulltext/` and catches the failure by
    // setting `entries = []`. Undeclared, the directory is absent in the task
    // workspace, so the stage indexed nothing and reported success.
    expectEachReads("evidence index", ["fulltext/*.md", "sources/classified_sources.jsonl"]);
  });

  it("gives allocation the evidence artifacts its search reads", () => {
    // Search loads `evidence/manifest.json` to choose a backend and reads the
    // chunk records; without them it threw, and allocation caught the throw
    // as "no results" and emitted empty packets.
    expectEachReads("evidence allocate", ["evidence/manifest.json", "evidence/chunks.jsonl"]);
  });

  it("gives scaffold drafting its citation plan", () => {
    expect(stage("draft").reads ?? []).toContain("sources/citation_plan.jsonl");
  });

  it("gives catalog section repairs the source and packet evidence their ledger validator resolves", () => {
    for (const item of runningAny("evidence validate-ledger")) {
      expect(item.reads ?? []).toEqual(expect.arrayContaining(["sources/classified_sources.jsonl", "chapters/**", "evidence/section-*.json"]));
      expect(item.owns ?? []).toContain("evidence/citation-ledger.jsonl");
    }
  });
});

describe("R2 — every variant of an operation declares that operation's effects", () => {
  it("owns the ingestion report every full-text variant writes", () => {
    // Written even when every download fails, so this is not conditional on
    // external access.
    expectEachOwns("research fulltext-finalize", ["reports/fulltext.md", "fulltext/manifest.json"]);
  });

  it("owns the evidence manifest and optional embeddings every indexing variant writes", () => {
    expectEachOwns("evidence index", ["evidence/manifest.json", "evidence/chunks.jsonl", "evidence/embeddings.jsonl"]);
  });

  it("gives every survey-contract variant the catalog it reads and the table it writes", () => {
    expectEachReads("research survey-contract", ["sources/classified_sources.jsonl"]);
    expectEachOwns("research survey-contract", ["tables/related-work-matrix.md"]);
  });

  it("owns the per-section evidence packets every allocation variant writes", () => {
    expectEachOwns("evidence allocate", ["evidence/section-*.json", "evidence/coverage.json"]);
  });

  it("owns the per-section verification records, not only the markdown report", () => {
    // `verify --section introduction` writes BOTH `-introduction.jsonl` and
    // `-introduction.md`. Asserted through the engine's own envelope matcher
    // against the real path, so the declaration is judged by what it PERMITS
    // rather than by the spelling someone chose.
    const owns = stage("verify_section_citations").owns ?? [];
    for (const written of ["sources/citation-verification-introduction.jsonl", "reports/source-verification-introduction.md"]) {
      expect(owns.some((pattern) => matchesEnvelope(pattern, written)), `nothing in ${JSON.stringify(owns)} permits ${written}`).toBe(true);
    }
  });

  it("owns generated comparison tables in the initial build as well as the rebuild", () => {
    expectEachOwns("build research", ["tables/*.md"]);
  });

  it("reads the outline and artifact plan every manuscript build resolves", () => {
    expectEachReads("build research", ["outline.json", "reviews/artifact-plan.json"]);
  });
});

describe("R3 — planning and reservation decisions reach the stages that execute them", () => {
  it("gives recall the search plan whose query variants it is meant to execute", () => {
    expectEachReads("research recall", ["sources/search-plan.json"]);
  });

  it("gives initial full-text ingestion the semantic screening that ranks it", () => {
    expectEachReads("research fulltext-plan", ["sources/semantic-screening.json"]);
  });

  it("gives every selector the target ledger it reserves against", () => {
    for (const operation of ["research select-source-evidence-candidates", "research select-semantic-candidates"]) {
      expectEachReads(operation, ["research/target-ledger.json"]);
      // Reserving is a write to the ledger, so declaring the read without the
      // write turns a working reservation into an undeclared_write.
      expectEachOwns(operation, ["research/target-ledger.json"]);
    }
  });

  it("gives target reconciliation the previous ledger it preserves history from", () => {
    expectEachReads("research reconcile-targets", ["research/target-ledger.json"]);
  });
});

describe("R4 — merge writers read the state they merge into", () => {
  /** `owns` permits a write; it does not place the previous file in the task
   *  workspace. A command that MERGES must also read, or it overwrites. */
  const mergesMetrics = ["render_visual_review", "visual_review", "corpus_gates", "baseline_review", "review"];

  it("reads reports/metrics.json wherever it owns it", () => {
    for (const item of stages) {
      if (!(item.owns ?? []).includes("reports/metrics.json")) continue;
      expect(item.reads ?? [], `${item.id} merges into reports/metrics.json without reading it`)
        .toContain("reports/metrics.json");
    }
    // Not vacuous: these stages really do own it.
    for (const id of mergesMetrics) {
      expect(stage(id).owns ?? [], `${id} should own reports/metrics.json`).toContain("reports/metrics.json");
    }
  });

  it("reads score history wherever it appends to it", () => {
    for (const item of stages) {
      if (!(item.owns ?? []).includes("reports/score-history.json")) continue;
      expect(item.reads ?? [], `${item.id} appends to score history without reading it`)
        .toContain("reports/score-history.json");
    }
  });

  it("reads the evidence citation ledger wherever it consolidates into it", () => {
    for (const item of stages) {
      if (!(item.owns ?? []).includes("evidence/citation-ledger.jsonl")) continue;
      expect(item.reads ?? [], `${item.id} writes the citation ledger without reading it`)
        .toEqual(expect.arrayContaining([expect.stringMatching(/^evidence\/(\*\*|citation-ledger\.jsonl)$/)]));
    }
  });
});

describe("R5 — release validation and packaging see the whole release artifact", () => {
  it("stages the same artifact families for both stages that run the full domain validator", () => {
    // `final_validate` and `final_release_assessment` invoke the SAME
    // validator. Only the latter had been given the artifact families it
    // inspects, so the former diagnosed present files as missing.
    //
    // Compared on the family globs rather than on every path: a stage may
    // legitimately add its own narrow input (a recovery plan, a dispatch
    // record). What it may not do is inspect a smaller workspace than the
    // validator it runs.
    const families = (item: Stage) => new Set((item.reads ?? []).filter((path) => path.endsWith("/**")));
    const [first, ...rest] = running("validate research");
    for (const other of rest) {
      expect(families(other), `${other.id} sees fewer artifact families than ${first!.id}, yet runs the same validator`)
        .toEqual(families(first!));
    }
  });

  it("gives release validation the catalog, plan, bibliography and outline it checks", () => {
    expectEachReads("validate research", [
      "sources/**", "evidence/**", "reports/**", "outline.json", "paper/**", "build/**",
    ]);
  });

  it("owns the metric snapshot release validation writes", () => {
    expectEachOwns("validate research", ["reports/metrics.json"]);
  });

  it("gives packaging the whole source tree it copies", () => {
    // `packagePublicationWorkspace` copies `paper/` recursively. Reading only
    // main.tex and references.bib produced a bundle with no section files and
    // still marked it release_ready.
    expectEachReads("publication package", ["paper/**", "outline.json"]);
  });
});

describe("the contract is keyed on the operation, not the stage id", () => {
  it("gives every stage running one operation that operation's whole contract", () => {
    const byOperation = new Map<string, Stage[]>();
    for (const item of stages) {
      const operation = operationOf(item);
      if (!operation) continue;
      byOperation.set(operation, [...(byOperation.get(operation) ?? []), item]);
    }
    const shared = [...byOperation.entries()].filter(([, group]) => group.length > 1);
    expect(shared.length).toBeGreaterThan(8);

    /** A concrete path the pattern permits, for comparing COVERAGE rather
     *  than spelling: `data/**` and `data/*.csv` are different strings that
     *  both permit `data/source-years.csv`. */
    const example = (pattern: string) => pattern.replace(/\*\*/g, "sample/file").replace(/(?<!sample\/file.*)\*/g, "sample");

    for (const [operation, group] of shared) {
      // Stage-specific inputs legitimately differ (a recovery variant reads a
      // recovery plan). What must NOT differ is the operation's own effects:
      // every variant writes the same files, because it is the same code.
      const owned = group.map((item) => (item.owns ?? []).filter((path) => !path.includes("{{")));
      const union = [...new Set(owned.flat())];
      for (let index = 0; index < group.length; index += 1) {
        const mine = owned[index]!;
        const missing = union.filter((pattern) => {
          const concrete = example(pattern);
          return !mine.some((candidate) => candidate === pattern || matchesEnvelope(candidate, concrete));
        });
        expect(missing, `${group[index]!.id} (${operation}) cannot write what its siblings can: ${missing.join(", ")}`)
          .toEqual([]);
      }
    }
  });
});

describe("follow-up: dependency closures the first pass left incomplete", () => {
  it("F4 — owns every report the expansion pipeline writes", () => {
    // `runResearchExpand` runs recall, enrichment, scoring and classification
    // in one command. Each leaves its own report behind, and the checkpoint is
    // what a resumed expansion reads.
    expectEachOwns("research expand", [
      "reports/metadata-enrichment.md",
      "reports/reference-seeds.md",
      "reports/research-expansion-checkpoint.json",
      "reports/research-tooling.md",
    ]);
  });

  it("F5 — gives every selector the evidence reconciliation reads", () => {
    // `reserveForSelector` advances a reserved target by inspecting the
    // artifacts of record. Without them a certified reserved landmark stays at
    // `fulltext_ingested` forever and is never allocated to a section.
    for (const operation of [
      "evidence allocate",
      "research select-source-evidence-candidates",
      "research select-semantic-candidates",
      "research fulltext-plan", "research fulltext-finalize",
    ]) {
      expectEachReads(operation, ["evidence/active-validated-source-evidence.json"]);
    }
    expectEachReads("evidence allocate", ["evidence/citation-ledger.jsonl", "fulltext/*.md"]);
  });

  it("F6 — reads the cached full-text bodies it decides not to refetch", () => {
    // Cache reuse needs the body AND the original document, not just the
    // manifest naming them. Hidden by isolation, a no-op refresh turned three
    // cached successes into three failed fetches and overwrote the manifest.
    expectEachReads("research fulltext-item", ["fulltext/{{item.id}}.md", "sources/documents/{{item.id}}.*"]);
    expectEachReads("research fulltext-finalize", ["fulltext/*.md", "sources/documents/**"]);
  });

  it("F7 — reads the chapter identities the survey contract checks against", () => {
    // `restoreOutlineChapterIds` reads `chapters/`. Absent, a renamed section
    // looks like "no existing identity to conflict with" and the mismatch
    // passes.
    expectEachReads("research survey-contract", ["chapters/**"]);
  });

  it("F8 — gives final-release planning the stall counter it routes on", () => {
    expectEachReads("research generate-final-release-plan", ["reports/metrics.json"]);
    expect(stage("final_release_plan").reads ?? []).toContain("reports/metrics.json");
  });
});

describe("the contract registry cannot omit an operation silently", () => {
  it("has a contract or a reviewed exemption for every command the compiler emits", async () => {
    // The structural lesson of F8. Replacing stage-id substring rules with a
    // registry made every unregistered operation resolve to "no extra
    // effects" — indistinguishable from a reviewed decision that it needs
    // none. `research generate-final-release-plan` lost `reports/**` that way
    // and started planning from an assumed-zero stall count.
    const { OPERATION_CONTRACTS, OPERATIONS_WITHOUT_EXTRA_EFFECTS } =
      await import("../src/workflow/operation-contracts.js");

    const emitted = new Set<string>();
    for (const item of stages) {
      const commands = [item.command, ...((item as { validator_commands?: Command[] }).validator_commands ?? [])];
      for (const command of commands) {
        const key = command === undefined ? undefined : operationOf({ command });
        if (key) emitted.add(key);
      }
    }
    expect(emitted.size).toBeGreaterThan(30);

    const unaccounted = [...emitted]
      .filter((key) => !(key in OPERATION_CONTRACTS))
      .filter((key) => !OPERATIONS_WITHOUT_EXTRA_EFFECTS.includes(key))
      .sort();

    expect(unaccounted, `these commands have neither a contract nor a reviewed exemption: ${unaccounted.join(", ")}`)
      .toEqual([]);
  });
});

describe("transitive audit of the operations with no extra envelope", () => {
  it("keeps the reviewed exemptions, their variants, and their boundary anchors in sync", async () => {
    const { OPERATIONS_WITHOUT_EXTRA_EFFECTS, TRANSITIVE_OPERATION_AUDIT } =
      await import("../src/workflow/operation-contracts.js");

    // This is deliberately not a mere list-membership test.  Each record is
    // the implementation inspected, its required data inputs, and the
    // artifacts it can create.  Check every compiled variant, including
    // validators: a recovery or quality-loop variant must not receive a
    // smaller task workspace merely because its stage id differs.
    expect(Object.keys(TRANSITIVE_OPERATION_AUDIT).sort())
      .toEqual([...OPERATIONS_WITHOUT_EXTRA_EFFECTS].sort());
    expect(Object.keys(TRANSITIVE_OPERATION_AUDIT)).toHaveLength(39); // review claims and dispatch-metrics carry explicit contracts

    const permits = (patterns: readonly string[], concrete: string) =>
      patterns.some((pattern) => pattern === concrete || matchesEnvelope(pattern, concrete));

    for (const [operation, audit] of Object.entries(TRANSITIVE_OPERATION_AUDIT)) {
      expect(audit.implementation, `${operation} must name the implementation inspected`).toMatch(/^(commands|lib)\/.+#/);
      const [relativeSource, exportedSymbol] = audit.implementation.split("#") as [string, string];
      const implementation = await fs.readFile(path.join(packageRoot, "src", relativeSource), "utf-8");
      expect(implementation, `${operation} audit points at a real command implementation`)
        .toContain(`function ${exportedSymbol}`);
      const variants = runningAny(operation);
      for (const item of variants) {
        for (const read of audit.reads) {
          expect(permits(item.reads ?? [], read),
            `${item.id} (${operation}) omits audited transitive read ${read} from ${audit.implementation}`)
            .toBe(true);
        }
        // Script stages that produce an observation declare it as `outputs`
        // rather than an owned workspace mutation.  Either envelope is a
        // valid permission, but a path in neither is a real task-boundary
        // regression.
        const outputPaths = (item as Stage & { outputs?: Array<string | { path: string }> }).outputs ?? [];
        const writable = [...(item.owns ?? []), ...outputPaths.map((output) =>
          typeof output === "string" ? output : output.path)];
        for (const write of audit.writes) {
          expect(permits(writable, write),
            `${item.id} (${operation}) omits audited transitive write ${write} from ${audit.implementation}`)
            .toBe(true);
        }
      }
    }
  });
});
