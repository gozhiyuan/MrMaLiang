import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runInit } from "../src/commands/init.js";
import {
  repairSourceEvidencePackets,
  selectSourceEvidenceCandidates,
  VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH,
} from "../src/lib/research/semantic-screen.js";
import { certifyValidatedEvidence } from "../src/lib/research/evidence-certification.js";

/**
 * Release qualification: the failure shapes, not the happy path.
 *
 * One successful flagship run demonstrates one successful path. These are the
 * risk dimensions from the reliability plan that the per-feature tests do not
 * already cover — malformed and contradictory model output, corrupt full
 * text, stale artifacts, and concurrent workspaces. Every one of them runs
 * against a real initialized workspace with a fake corpus; nothing here
 * contacts a provider.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const FULLTEXT = "Memory architecture stores episodic traces. Planning retrieves traces before tool use. The method reports a retrieval ablation.";

const source = (id: string) => ({
  id, title: `${id} memory architecture`, authors: ["Author"], year: 2026,
  venue: "ICLR", url: `https://example.test/${id}`,
  abstract: `${id} studies memory architecture and planning with evaluated retrieval methods.`,
  source: "arxiv", topics: ["memory architecture"], identifiers: { arxiv_id: "2601.00001" },
  quality_score: 0.9, score_rationale: "fixture",
  citation_depth: "A", citation_depth_rationale: "metadata fixture",
});

const screening = (id: string) => ({
  source_id: id, taxonomy_cells: ["memory architecture"], chapter_role: "protagonist",
  semantic_relevance: "high",
  rationale: "It directly presents a memory architecture and evaluates its planning consequences.",
  recommended_depth: "A", fulltext_priority: true,
});

const packet = (id: string, depth: "A" | "B" = "A") => ({
  source_id: id, recommended_depth: depth,
  claims: [
    { claim: "The method stores episodic traces.", supporting_excerpt: "Memory architecture stores episodic traces", locator: "opening", comparison_dimensions: ["memory representation"], limitations: [] },
    { claim: "Planning retrieves traces before tool use.", supporting_excerpt: "Planning retrieves traces before tool use", locator: "opening", comparison_dimensions: ["planning integration"], limitations: ["One ablation."] },
  ],
});

async function workspace(id = "paper-a", prefix = "release"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `longwrite-${prefix}-`));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  await fs.writeFile(path.join(dir, "sources", "classified_sources.jsonl"), `${JSON.stringify(source(id))}\n`, "utf-8");
  await fs.writeFile(path.join(dir, "sources", "semantic-screening.json"),
    JSON.stringify({ version: 1, screenings: [screening(id)] }), "utf-8");
  await fs.mkdir(path.join(dir, "fulltext"), { recursive: true });
  await fs.writeFile(path.join(dir, "fulltext", `${id}.md`), FULLTEXT, "utf-8");
  await fs.writeFile(path.join(dir, "fulltext", "manifest.json"),
    JSON.stringify({ results: [{ sourceId: id, status: "ingested", path: `fulltext/${id}.md` }] }), "utf-8");
  await selectSourceEvidenceCandidates(dir);
  await fs.mkdir(path.join(dir, "evidence"), { recursive: true });
  return dir;
}

const writePackets = (dir: string, packets: unknown[]) =>
  fs.writeFile(path.join(dir, "evidence", "source-packets.json"), JSON.stringify({ version: 1, packets }), "utf-8");

const readHistory = async (dir: string) =>
  JSON.parse(await fs.readFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), "utf-8")) as
    { entries: Array<{ packet: { source_id: string; recommended_depth: string } }> };

describe("malformed model output", () => {
  it("normalizes a fence-wrapped envelope rather than failing on punctuation", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, "evidence", "source-packets.json"),
      "```json\n" + JSON.stringify({ version: 1, packets: [packet("paper-a")] }, null, 2) + "\n```", "utf-8");

    const result = await repairSourceEvidencePackets(dir);

    expect(result.normalized).toBe(true);
    // The pre-normalization bytes are retained: a repair that destroys the
    // original leaves nothing to audit when the normalization is wrong.
    await expect(fs.access(path.join(dir, "evidence", "source-packets.json.pre-normalization.md"))).resolves.toBeUndefined();
  });

  it("refuses output that is not JSON at all, without writing a history", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, "evidence", "source-packets.json"),
      "I could not find enough evidence, so here is a summary instead.", "utf-8");

    await expect(certifyValidatedEvidence(dir)).rejects.toThrow();
    await expect(fs.access(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a packet whose shape is wrong", async () => {
    const dir = await workspace();
    await writePackets(dir, [{ source_id: "paper-a", recommended_depth: "S", claims: [] }]);

    await expect(certifyValidatedEvidence(dir)).rejects.toThrow();
  });
});

describe("contradictory model output", () => {
  it("keeps one packet per source and says which was refused", async () => {
    const dir = await workspace();
    // The same source at two depths in one round. Accepting both would make
    // the history's depth for that source a matter of iteration order.
    await writePackets(dir, [packet("paper-a", "A"), packet("paper-a", "B")]);

    const result = await certifyValidatedEvidence(dir);

    expect(result.certifiedThisRound).toBe(1);
    expect(result.rejectedThisRound).toEqual([
      { source_id: "paper-a", reason: expect.stringContaining("duplicate packet") },
    ]);
    expect((await readHistory(dir)).entries).toHaveLength(1);
  });

  it("refuses a packet for a source the screening never assessed", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, "sources", "semantic-screening.json"),
      JSON.stringify({ version: 1, screenings: [screening("someone-else")] }), "utf-8");
    await writePackets(dir, [packet("paper-a")]);

    const result = await certifyValidatedEvidence(dir);

    expect(result.rejectedThisRound[0]?.reason).toContain("no semantic screening");
    expect(result.status).toBe("insufficient_evidence");
  });
});

describe("corrupt or missing full text", () => {
  it("refuses a packet whose declared full text is gone", async () => {
    const dir = await workspace();
    await writePackets(dir, [packet("paper-a")]);
    await fs.rm(path.join(dir, "fulltext", "paper-a.md"));

    const result = await certifyValidatedEvidence(dir);

    expect(result.rejectedThisRound[0]?.reason).toContain("is not present in the workspace");
  });

  it("refuses a packet whose full text is empty", async () => {
    const dir = await workspace();
    await writePackets(dir, [packet("paper-a")]);
    await fs.writeFile(path.join(dir, "fulltext", "paper-a.md"), "", "utf-8");

    const result = await certifyValidatedEvidence(dir);

    expect(result.rejectedThisRound[0]?.reason).toContain("not present in fulltext/paper-a.md");
  });

  it("refuses a packet whose full text is binary noise", async () => {
    const dir = await workspace();
    await writePackets(dir, [packet("paper-a")]);
    await fs.writeFile(path.join(dir, "fulltext", "paper-a.md"), Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02]));

    const result = await certifyValidatedEvidence(dir);

    expect(result.certifiedThisRound).toBe(0);
    expect(result.status).toBe("insufficient_evidence");
  });
});

describe("stale artifacts", () => {
  it("carries an entry whose source left the current candidate set", async () => {
    const dir = await workspace();
    await writePackets(dir, [packet("paper-a")]);
    await certifyValidatedEvidence(dir);

    // A later round narrows the candidates. The earlier evidence was really
    // validated against real text and must not be discarded for being out of
    // this round's bounded subset.
    await fs.writeFile(path.join(dir, "sources", "source-evidence-candidates.json"),
      JSON.stringify({ version: 1, candidates: [] }), "utf-8");
    await writePackets(dir, []);
    const result = await certifyValidatedEvidence(dir);

    expect(result.carriedForward).toBe(1);
    expect((await readHistory(dir)).entries).toHaveLength(1);
  });

  it("refuses a history whose version it does not recognize", async () => {
    const dir = await workspace();
    await writePackets(dir, [packet("paper-a")]);
    await fs.writeFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH),
      JSON.stringify({ version: 99, entries: [] }), "utf-8");

    await expect(certifyValidatedEvidence(dir)).rejects.toThrow(/invalid cumulative evidence history/);
  });
});

describe("concurrent workspaces", () => {
  it("certifies two workspaces at once with no cross-run leakage", async () => {
    const [left, right] = await Promise.all([
      workspace("paper-a", "concurrent-a"),
      workspace("paper-b", "concurrent-b"),
    ]);
    await Promise.all([
      writePackets(left, [packet("paper-a")]),
      writePackets(right, [packet("paper-b")]),
    ]);

    const [leftResult, rightResult] = await Promise.all([
      certifyValidatedEvidence(left),
      certifyValidatedEvidence(right),
    ]);

    expect(leftResult.status).toBe("certified");
    expect(rightResult.status).toBe("certified");
    // Each history contains exactly its own source. A shared cache or a
    // module-level accumulator would show up here as the other run's source.
    expect((await readHistory(left)).entries.map((entry) => entry.packet.source_id)).toEqual(["paper-a"]);
    expect((await readHistory(right)).entries.map((entry) => entry.packet.source_id)).toEqual(["paper-b"]);
  });

  it("keeps a failure in one workspace out of the other", async () => {
    const [left, right] = await Promise.all([
      workspace("paper-a", "isolate-a"),
      workspace("paper-b", "isolate-b"),
    ]);
    await writePackets(left, [packet("paper-a")]);
    // The right-hand workspace is broken in a way that throws.
    await fs.rm(path.join(right, "sources", "semantic-screening.json"));
    await writePackets(right, [packet("paper-b")]);

    const [leftResult, rightResult] = await Promise.allSettled([
      certifyValidatedEvidence(left),
      certifyValidatedEvidence(right),
    ]);

    expect(leftResult.status).toBe("fulfilled");
    expect(rightResult.status).toBe("rejected");
    expect((await readHistory(left)).entries).toHaveLength(1);
    await expect(fs.access(path.join(right, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH)))
      .rejects.toMatchObject({ code: "ENOENT" });
  });
});
