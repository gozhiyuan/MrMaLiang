import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * First boundary of the offline live-shaped acceptance fixture.
 *
 * This deliberately goes through the public `maliang` command, not an
 * in-process provider mock or the seed provider.  The preload replaces all
 * five live literature APIs and every full-text URL, so a test failure cannot
 * be hidden by a successful request to the real internet.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const maliang = path.join(repoRoot, "apps", "maliang", "dist", "cli.js");
const preload = path.join(repoRoot, "packages", "longwrite", "tests", "fixtures", "live-provider-fetch.mjs");
const root = path.join(os.tmpdir(), `maliang-live-provider-${Date.now()}`);

afterAll(async () => { if (!process.env.KEEP_WS) await fs.rm(root, { recursive: true, force: true }); });

function command(args: string[]): Buffer {
  return execFileSync(process.execPath, [maliang, ...args], {
    cwd: repoRoot,
    // NODE_OPTIONS parses whitespace before Node sees the path, so an
    // absolute filesystem path is not safe in a repository whose parent
    // directory contains a space.  A file URL is one argument and preserves
    // the intended preload exactly.
    env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    stdio: "pipe",
    timeout: 120_000,
  });
}

function failedCommand(args: string[]): string {
  try {
    command(args);
  } catch (error) {
    const value = error as { stderr?: Buffer | string; stdout?: Buffer | string; message: string };
    return [value.message, value.stdout?.toString(), value.stderr?.toString()].filter(Boolean).join("\n");
  }
  throw new Error(`expected public maliang command to stop: ${args.join(" ")}`);
}

type FlowState = { status?: string; units?: Record<string, { status?: string; lastError?: string }> };

describe("offline live-provider boundary", () => {
  it("retrieves a multi-provider corpus through the public Maliang command without network access", async () => {
    const workspace = path.join(root, "paper");
    command([
      "init", workspace, "--template", "paper.survey",
      "--topic", "A survey of memory architectures for planning agents",
      "--research-paper-profile", "flagship_short_paper",
      "--", "--research-provider", "multi", "--research-workflow-profile", "fast",
      "--research-target-candidates", "120", "--research-query-budget", "1",
      "--research-writing-strategy", "scaffold_then_revise", "--target-length-words", "8000",
      "--taxonomy", "memory architecture",
    ]);

    // This is the same public proxy an operator uses.  It invokes LongWrite's
    // real recall pipeline, provider fan-out, merge/deduplication and report
    // writing; only HTTP has been replaced by deterministic fixtures.
    command(["writing", "research", "recall", workspace, "--topic", "memory architectures planning agents", "--provider", "multi", "--target-candidates", "120", "--query-budget", "1"]);

    const records = (await fs.readFile(path.join(workspace, "writing", "sources", "deduped_sources.jsonl"), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as { source: string; url: string });
    expect(records.length).toBeGreaterThanOrEqual(120);
    expect(new Set(records.map((record) => record.source))).toEqual(new Set([
      "arxiv", "semantic_scholar", "openalex", "dblp", "crossref",
    ]));
    expect(records.every((record) => record.url.startsWith("https://fixture.paper/") || record.source === "arxiv")).toBe(true);

    // `fulltext` deliberately remains in the engine-shaped fixture below:
    // it must follow classification and semantic selection, rather than a
    // hand-arranged direct command sequence that skips those dependencies.
  }, 180_000);

  it("repairs an invalid model gate and continues through the real engine topology", async () => {
    const workspace = path.join(root, "engine");
    command([
      "init", workspace, "--template", "paper.survey",
      "--topic", "A survey of memory architectures for planning agents",
      "--research-paper-profile", "flagship_short_paper",
      "--", "--research-provider", "multi", "--research-workflow-profile", "fast",
      "--research-target-candidates", "120", "--research-query-budget", "1",
      "--research-writing-strategy", "scaffold_then_revise", "--target-length-words", "8000",
      "--taxonomy", "memory architecture",
    ]);

    // The scaffold's generic dry-run content is deliberately not accepted as
    // a semantic judgment.  This is the required failed gate: the engine has
    // already performed isolated task commits for retrieval/classification,
    // and stops on a model artifact that its real validator rejects.
    const first = failedCommand(["run", workspace, "--runtime", "dry-run"]);
    expect(first).toContain("semantic_screen");
    const statePath = path.join(workspace, "writing", ".malaclaw", "flow", "state.json");
    const initial = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(initial.status).toBe("failed");
    expect(initial.units?.recall?.status).toBe("succeeded");
    expect(initial.units?.semantic_screen?.lastError).toContain("semantic-screen contract");
    expect(initial.units?.semantic_screen?.lastError).not.toContain("undeclared_write");

    // The repair is generated from the canonical candidates the engine
    // committed, rather than inventing IDs in the fixture.  This is how the
    // eventual full fixture will construct every deterministic model response.
    const candidates = JSON.parse(await fs.readFile(
      path.join(workspace, "writing", "sources", "semantic-screening-candidates.json"), "utf-8",
    )) as { candidates: Array<{ id: string }> };
    const fixturePath = path.join(workspace, "writing", ".malaclaw", "fixtures", "sources", "semantic-screening.json");
    await fs.mkdir(path.dirname(fixturePath), { recursive: true });
    await fs.writeFile(fixturePath, JSON.stringify({
      version: 1,
      screenings: candidates.candidates.map((candidate) => ({
        source_id: candidate.id,
        taxonomy_cells: ["memory architecture"],
        chapter_role: "comparison",
        semantic_relevance: "high",
        rationale: "The retrieved study reports a bounded comparison of memory architecture choices for planning agents.",
        recommended_depth: "B",
        fulltext_priority: true,
      })),
    }, null, 2), "utf-8");

    // Public retry clears only the failed unit.  `--reset` is intentionally
    // not used: the acceptance requirement is that retrieval and accepted
    // state survive the repair rather than being recomputed from scratch.
    command(["writing", "--", "retry", workspace]);
    const second = failedCommand(["run", workspace, "--runtime", "dry-run"]);
    expect(second).toContain("source_evidence_extract");
    const repaired = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(repaired.units?.semantic_screen?.status).toBe("succeeded");
    expect(repaired.units?.fulltext?.status).toBe("succeeded");
    expect(repaired.units?.source_evidence_extract?.lastError).toContain("source-evidence contract");

    // Construct the next fake-model answer from the committed, bounded
    // full-text workset.  The excerpts are copied byte-for-byte from the
    // retrieved body so certification—not a fixture assertion—decides whether
    // the packets are acceptable.
    const evidenceCandidates = JSON.parse(await fs.readFile(
      path.join(workspace, "writing", "sources", "source-evidence-candidates.json"), "utf-8",
    )) as { candidates: Array<{ id: string; fulltext_path: string }> };
    const packets = await Promise.all(evidenceCandidates.candidates.map(async (candidate) => {
      const text = await fs.readFile(path.join(workspace, "writing", candidate.fulltext_path), "utf-8");
      const excerpt = text.split("\n").find((line) => line.trim().split(/\s+/).length >= 12)?.trim();
      if (!excerpt) throw new Error(`fixture full text for ${candidate.id} has no claim-bearing sentence`);
      return {
        source_id: candidate.id,
        recommended_depth: "B",
        claims: [{
          claim: "The study reports a bounded comparison of memory architectures for planning agents.",
          supporting_excerpt: excerpt,
          locator: "fixture opening paragraph",
          comparison_dimensions: ["memory architecture", "planning integration"],
          limitations: ["The fixture represents a bounded offline evidence corpus."],
        }],
      };
    }));
    const packetsFixture = path.join(workspace, "writing", ".malaclaw", "fixtures", "evidence", "source-packets.json");
    await fs.mkdir(path.dirname(packetsFixture), { recursive: true });
    await fs.writeFile(packetsFixture, JSON.stringify({ version: 1, packets }, null, 2), "utf-8");

    command(["writing", "--", "retry", workspace]);
    const third = failedCommand(["run", workspace, "--runtime", "dry-run"]);
    expect(third).toContain("outline");
    const certified = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(certified.units?.source_evidence_extract?.status).toBe("succeeded");
    expect(certified.units?.certify_source_evidence?.status).toBe("succeeded");
    expect(certified.units?.finalize_evidence_depth?.status).toBe("succeeded");
  }, 240_000);
});
