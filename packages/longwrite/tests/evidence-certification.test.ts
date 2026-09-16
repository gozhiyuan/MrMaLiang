import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runInit } from "../src/commands/init.js";
import { selectSourceEvidenceCandidates, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH } from "../src/lib/research/semantic-screen.js";
import { assertEvidenceSufficiency, certifyValidatedEvidence } from "../src/lib/research/evidence-certification.js";

/**
 * The evidence acceptance boundary.
 *
 * The defect these cover: the extraction stage's *repair validator* wrote the
 * cumulative validated history as a side effect, while reading artifacts the
 * stage never declared. When the semantic screen was absent it caught the
 * ENOENT, skipped the write, and still reported "pass" — so a downstream
 * existence check saw a stale or absent history and let the run continue to
 * drafting on evidence nothing had certified.
 *
 * Every test here runs against a real initialized workspace, not a
 * hand-populated directory, so a missing scaffold step fails the test rather
 * than being papered over by a fixture.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const FULLTEXT_A = "Memory architecture stores episodic traces. Planning retrieves traces before tool use. The method reports a retrieval ablation.";
const FULLTEXT_B = "The comparison baseline stores concise task summaries. It reports lower retrieval cost under the same planning setting.";

const source = (id: string, depth: "A" | "B" | "C") => ({
  id, title: `${id} memory architecture`, authors: ["Author"], year: 2026,
  venue: "ICLR", url: `https://example.test/${id}`,
  abstract: `${id} studies memory architecture and planning with evaluated retrieval methods.`,
  source: "arxiv", topics: ["memory architecture", "planning"],
  identifiers: { arxiv_id: "2601.00001" }, quality_score: depth === "A" ? 0.9 : 0.8,
  score_rationale: "fixture", citation_depth: depth, citation_depth_rationale: "metadata fixture",
});

const screening = (id: string, depth: "A" | "B") => ({
  source_id: id, taxonomy_cells: ["memory architecture"],
  chapter_role: depth === "A" ? "protagonist" : "comparison",
  semantic_relevance: depth === "A" ? "high" : "medium",
  rationale: "It directly presents a memory architecture and evaluates its planning consequences.",
  recommended_depth: depth, fulltext_priority: true,
});

const packetA = {
  source_id: "paper-a", recommended_depth: "A", claims: [
    { claim: "The method stores episodic traces.", supporting_excerpt: "Memory architecture stores episodic traces", locator: "opening", comparison_dimensions: ["memory representation"], limitations: [] },
    { claim: "Planning retrieves traces before tool use.", supporting_excerpt: "Planning retrieves traces before tool use", locator: "opening", comparison_dimensions: ["planning integration"], limitations: ["One retrieval ablation."] },
  ],
};
const packetB = {
  source_id: "paper-b", recommended_depth: "B", claims: [
    { claim: "The baseline stores concise summaries and reports lower retrieval cost.", supporting_excerpt: "The comparison baseline stores concise task summaries", locator: "opening", comparison_dimensions: ["retrieval cost"], limitations: [] },
  ],
};

/** A real workspace with two ingested sources, screened and candidate-selected. */
async function workspace(options: { ids?: string[] } = {}): Promise<string> {
  const ids = options.ids ?? ["paper-a", "paper-b"];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-certify-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  const sources = ids.map((id) => source(id, id === "paper-a" ? "A" : "B"));
  await fs.writeFile(path.join(dir, "sources", "classified_sources.jsonl"), `${sources.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf-8");
  await fs.writeFile(path.join(dir, "sources", "semantic-screening.json"), JSON.stringify({
    version: 1, screenings: ids.map((id) => screening(id, id === "paper-a" ? "A" : "B")),
  }), "utf-8");
  await fs.mkdir(path.join(dir, "fulltext"), { recursive: true });
  await fs.writeFile(path.join(dir, "fulltext", "paper-a.md"), FULLTEXT_A, "utf-8");
  await fs.writeFile(path.join(dir, "fulltext", "paper-b.md"), FULLTEXT_B, "utf-8");
  await fs.writeFile(path.join(dir, "fulltext", "manifest.json"), JSON.stringify({
    results: ids.map((id) => ({ sourceId: id, status: "ingested", path: `fulltext/${id}.md` })),
  }), "utf-8");
  await selectSourceEvidenceCandidates(dir);
  await fs.mkdir(path.join(dir, "evidence"), { recursive: true });
  return dir;
}

async function writePackets(dir: string, packets: unknown[]): Promise<void> {
  await fs.writeFile(path.join(dir, "evidence", "source-packets.json"), JSON.stringify({ version: 1, packets }), "utf-8");
}

async function readHistory(dir: string): Promise<{ entries: Array<{ packet: { source_id: string }; provenance?: { fulltext_sha256: string } }> }> {
  return JSON.parse(await fs.readFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), "utf-8"));
}

describe("deterministic source-evidence certification", () => {
  it("refuses to certify when the semantic screening it depends on is missing", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA]);
    await fs.rm(path.join(dir, "sources", "semantic-screening.json"));

    await expect(certifyValidatedEvidence(dir)).rejects.toThrow(/semantic-screening\.json is required/);
    // Not merely "did not pass": nothing was written at all, so no downstream
    // existence check can mistake a skipped certification for a completed one.
    await expect(fs.access(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a malformed history instead of silently restarting from zero", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA]);
    await fs.writeFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), JSON.stringify({ version: 1, entries: [{ nonsense: true }] }), "utf-8");

    await expect(certifyValidatedEvidence(dir)).rejects.toThrow(/invalid cumulative evidence history/);
  });

  it("leaves the previous valid history intact when certification fails", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA]);
    await certifyValidatedEvidence(dir);
    const before = await fs.readFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), "utf-8");

    await fs.rm(path.join(dir, "sources", "semantic-screening.json"));
    await expect(certifyValidatedEvidence(dir)).rejects.toThrow();

    expect(await fs.readFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), "utf-8")).toBe(before);
  });

  it("reports insufficient evidence for empty packets rather than passing", async () => {
    const dir = await workspace();
    await writePackets(dir, []);

    const result = await certifyValidatedEvidence(dir);

    expect(result.status).toBe("insufficient_evidence");
    expect(result.total).toBe(0);
    // Still schema-valid: an honest empty record, not a missing one.
    expect((await readHistory(dir)).entries).toEqual([]);
    const report = await fs.readFile(path.join(dir, "reports", "source-evidence-certification.md"), "utf-8");
    expect(report).toContain("Status: insufficient_evidence");
  });

  it("refuses a packet whose excerpt is not in the retrieved text, and says which", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA, {
      source_id: "paper-b", recommended_depth: "B",
      claims: [{ claim: "An invented finding about retrieval.", supporting_excerpt: "the baseline eliminates retrieval cost entirely", locator: "opening", comparison_dimensions: [], limitations: [] }],
    }]);

    const result = await certifyValidatedEvidence(dir);

    expect(result.certifiedThisRound).toBe(1);
    expect(result.rejectedThisRound).toEqual([
      { source_id: "paper-b", reason: expect.stringContaining("not present in fulltext/paper-b.md") },
    ]);
    expect((await readHistory(dir)).entries.map((entry) => entry.packet.source_id)).toEqual(["paper-a"]);
  });

  it("preserves first-round evidence through a second recovery round", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA]);
    await certifyValidatedEvidence(dir);

    // Round two selects a different bounded subset — the usual recovery shape.
    await writePackets(dir, [packetB]);
    const second = await certifyValidatedEvidence(dir);

    expect(second.certifiedThisRound).toBe(1);
    expect(second.carriedForward).toBe(1);
    expect((await readHistory(dir)).entries.map((entry) => entry.packet.source_id).sort()).toEqual(["paper-a", "paper-b"]);
  });

  it("invalidates carried evidence when its source text no longer supports it", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA, packetB]);
    await certifyValidatedEvidence(dir);

    // The retrieved document is replaced — a re-download, a different
    // extraction, a rotated cache. The old excerpts are no longer in it.
    await fs.writeFile(path.join(dir, "fulltext", "paper-b.md"), "An entirely different document about unrelated scheduling heuristics.", "utf-8");
    await writePackets(dir, []);
    const result = await certifyValidatedEvidence(dir);

    expect(result.invalidated).toEqual([
      { source_id: "paper-b", reason: expect.stringContaining("source text changed") },
    ]);
    expect((await readHistory(dir)).entries.map((entry) => entry.packet.source_id)).toEqual(["paper-a"]);
  });

  it("keeps carried evidence whose source text is unchanged, without re-reading it as new", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetA]);
    const first = await certifyValidatedEvidence(dir);
    const digest = (await readHistory(dir)).entries[0]?.provenance?.fulltext_sha256;

    await writePackets(dir, []);
    const second = await certifyValidatedEvidence(dir);

    expect(first.certifiedThisRound).toBe(1);
    expect(second.certifiedThisRound).toBe(0);
    expect(second.carriedForward).toBe(1);
    expect(second.refreshed).toBe(0);
    expect((await readHistory(dir)).entries[0]?.provenance?.fulltext_sha256).toBe(digest);
  });

  it("adopts a pre-certification history without discarding it", async () => {
    const dir = await workspace();
    // A run from before provenance existed: valid entries, no provenance.
    await fs.writeFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), JSON.stringify({
      version: 1, entries: [{ screening: screening("paper-b", "B"), packet: packetB }],
    }), "utf-8");
    await writePackets(dir, [packetA]);

    const result = await certifyValidatedEvidence(dir);

    expect(result.total).toBe(2);
    const entries = (await readHistory(dir)).entries;
    // The legacy entry is re-verified against the text present now and gains
    // provenance, rather than being trusted forever or thrown away.
    expect(entries.find((entry) => entry.packet.source_id === "paper-b")?.provenance?.fulltext_sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("evidence sufficiency gate", () => {
  it("refuses to continue to drafting with no citable validated evidence", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, "evidence", "active-validated-source-evidence.json"), JSON.stringify({ version: 1, entries: [] }), "utf-8");

    await expect(assertEvidenceSufficiency(dir)).rejects.toThrow(/insufficient_evidence/);
    const report = await fs.readFile(path.join(dir, "reports", "evidence-sufficiency.md"), "utf-8");
    expect(report).toContain("Status: insufficient_evidence");
    // The diagnosis names supported next actions and refuses the tempting one.
    expect(report).toContain("Do not relax the excerpt contract");
  });

  it("passes once at least one source is citable", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, "evidence", "active-validated-source-evidence.json"), JSON.stringify({
      version: 1, entries: [{ screening: screening("paper-a", "A"), packet: packetA }],
    }), "utf-8");

    await expect(assertEvidenceSufficiency(dir)).resolves.toMatchObject({ total: 1 });
  });
});
