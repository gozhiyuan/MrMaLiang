import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runInit } from "../src/commands/init.js";
import {
  ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH,
  VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH,
  finalizeEvidenceBackedDepth,
  selectSourceEvidenceCandidates,
} from "../src/lib/research/semantic-screen.js";
import { certifyValidatedEvidence } from "../src/lib/research/evidence-certification.js";

/**
 * The two evidence-trust boundaries, exercised certifier -> finalizer.
 *
 * Both defects here are invisible to a test that calls either stage alone,
 * which is why these compose them:
 *
 *   R7  Finalization replaced a certified history entry with the CURRENT raw
 *       packet whenever the source id already appeared in history. Sharing a
 *       source id is not evidence that the new packet was certified, so a
 *       proposal certification had just REJECTED still set the final citation
 *       depth.
 *
 *   R8  Carry-forward accepted an earlier entry whenever its full-text hash
 *       was unchanged. Per-entry provenance recorded the text it was read
 *       from but never the acceptance policy that judged it, so tightening
 *       the evidence domain left old entries certified under a contract they
 *       had never been checked against.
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

/** One claim, exactly copied from FULLTEXT_B. Certifiable at depth B. */
const packetBValid = {
  source_id: "paper-b", recommended_depth: "B", claims: [
    { claim: "The baseline stores concise summaries.", supporting_excerpt: "The comparison baseline stores concise task summaries", locator: "opening", comparison_dimensions: ["retrieval cost"], limitations: [] },
  ],
};

/** Two claims, both exactly copied from FULLTEXT_B. Certifiable at depth B,
 *  and enough claims to satisfy the A minimum if a depth ever came from a
 *  screening rather than from what was accepted. */
const packetBTwoClaims = {
  source_id: "paper-b", recommended_depth: "B", claims: [
    { claim: "The baseline stores concise summaries.", supporting_excerpt: "The comparison baseline stores concise task summaries", locator: "opening", comparison_dimensions: ["retrieval cost"], limitations: [] },
    { claim: "The baseline reports lower retrieval cost.", supporting_excerpt: "It reports lower retrieval cost under the same planning setting", locator: "results", comparison_dimensions: ["retrieval cost"], limitations: [] },
  ],
};

/** The same source promoted to A by adding a claim whose excerpt appears
 *  nowhere in FULLTEXT_B. Certification must refuse the whole packet. */
const packetBForgedA = {
  source_id: "paper-b", recommended_depth: "A", claims: [
    { claim: "The baseline stores concise summaries.", supporting_excerpt: "The comparison baseline stores concise task summaries", locator: "opening", comparison_dimensions: ["retrieval cost"], limitations: [] },
    { claim: "The baseline removes retrieval cost entirely.", supporting_excerpt: "The baseline eliminates retrieval cost entirely in every planning setting", locator: "results", comparison_dimensions: ["retrieval cost"], limitations: [] },
  ],
};

async function writeScreenings(dir: string, screenings: unknown[]): Promise<void> {
  await fs.writeFile(path.join(dir, "sources", "semantic-screening.json"), JSON.stringify({ version: 1, screenings }), "utf-8");
}

async function writePackets(dir: string, packets: unknown[]): Promise<void> {
  await fs.writeFile(path.join(dir, "evidence", "source-packets.json"), JSON.stringify({ version: 1, packets }), "utf-8");
}

/** Remove a source from the bounded evidence workset. */
async function dropCandidate(dir: string, id: string): Promise<void> {
  const file = path.join(dir, "sources", "source-evidence-candidates.json");
  const doc = JSON.parse(await fs.readFile(file, "utf-8")) as { candidates?: Array<{ id?: string }> };
  doc.candidates = (doc.candidates ?? []).filter((candidate) => candidate.id !== id);
  await fs.writeFile(file, JSON.stringify(doc), "utf-8");
}

/** Write the durable history directly, to stage a pre-provenance record. */
async function writeHistory(dir: string, entries: unknown[]): Promise<void> {
  await fs.mkdir(path.join(dir, "evidence"), { recursive: true });
  await fs.writeFile(path.join(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH),
    JSON.stringify({ version: 1, entries }), "utf-8");
}

async function readJson(dir: string, rel: string): Promise<any> {
  return JSON.parse(await fs.readFile(path.join(dir, rel), "utf-8"));
}

async function finalizedDepth(dir: string, id: string): Promise<string | undefined> {
  const raw = await fs.readFile(path.join(dir, "sources", "classified_sources.jsonl"), "utf-8");
  return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; citation_depth: string })
    .find((item) => item.id === id)?.citation_depth;
}

/** A real initialized workspace with two ingested, screened sources. */
async function workspace(domain: "generic" | "system_improvement" = "generic"): Promise<string> {
  const ids = ["paper-a", "paper-b"];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-evidence-trust-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  if (domain !== "generic") await setDomain(dir, domain);

  const sources = ids.map((id) => source(id, id === "paper-a" ? "A" : "B"));
  const jsonl = `${sources.map((item) => JSON.stringify(item)).join("\n")}\n`;
  // Finalization reads the metadata-provisional catalog and WRITES the
  // classified one, so both must exist for the composed path to run.
  await fs.writeFile(path.join(dir, "sources", "classified_sources.jsonl"), jsonl, "utf-8");
  await fs.writeFile(path.join(dir, "sources", "metadata-classified_sources.jsonl"), jsonl, "utf-8");
  await writeScreenings(dir, ids.map((id) => screening(id, id === "paper-a" ? "A" : "B")));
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

async function setDomain(dir: string, domain: "generic" | "system_improvement"): Promise<void> {
  const configPath = path.join(dir, "longwrite.yaml");
  const config = parseYaml(await fs.readFile(configPath, "utf-8")) as { research: Record<string, unknown> };
  config.research.evidence_domain = domain;
  await fs.writeFile(configPath, stringifyYaml(config), "utf-8");
}

describe("R7 — finalization uses only the evidence certification accepted", () => {
  it("does not raise the finalized depth using a packet certification rejected", async () => {
    const dir = await workspace();

    // Round 1: a modest, honest, certifiable B packet.
    await writePackets(dir, [packetBValid]);
    expect((await certifyValidatedEvidence(dir)).certifiedThisRound).toBe(1);
    await finalizeEvidenceBackedDepth(dir, { withCitationPlan: false });
    expect(await finalizedDepth(dir, "paper-b")).toBe("B");

    // Round 2: the same source re-proposed at A, carrying one invented
    // excerpt, and re-screened as an A-worthy protagonist.
    await writeScreenings(dir, [screening("paper-a", "A"), screening("paper-b", "A")]);
    await writePackets(dir, [packetBForgedA]);

    const certification = await certifyValidatedEvidence(dir);

    // Certification does its job: the forged packet is refused and the valid
    // B entry from round 1 is what remains certified.
    expect(certification.rejectedThisRound.map((item) => item.source_id)).toContain("paper-b");
    expect(certification.certifiedThisRound).toBe(0);
    expect((await readJson(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH)).entries).toHaveLength(1);

    await finalizeEvidenceBackedDepth(dir, { withCitationPlan: false });

    // The rejected proposal must not set the depth. Its two claims (one
    // invented) are what would satisfy the A minimum; the accepted packet
    // has one.
    expect(await finalizedDepth(dir, "paper-b")).toBe("B");
  });

  it("keeps the finalized depth and the active evidence packet on the same accepted version", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetBValid]);
    await certifyValidatedEvidence(dir);
    await writeScreenings(dir, [screening("paper-a", "A"), screening("paper-b", "A")]);
    await writePackets(dir, [packetBForgedA]);
    await certifyValidatedEvidence(dir);

    await finalizeEvidenceBackedDepth(dir, { withCitationPlan: false });

    // Active evidence is filtered from certified history, so it holds the
    // one-claim B packet. A depth of A here would mean the published depth
    // and the evidence backing it came from different packets.
    const active = await readJson(dir, ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH);
    const entry = active.entries.find((item: any) => item.packet.source_id === "paper-b");
    expect(entry?.packet.claims).toHaveLength(1);
    expect(await finalizedDepth(dir, "paper-b")).toBe("B");
  });
});

describe("R8 — certification carries evidence forward only under the policy that certified it", () => {
  it("revalidates unchanged source text when the evidence domain changes", async () => {
    const dir = await workspace("generic");

    // Certified under `generic`, which asks nothing of system-improvement
    // status fields.
    await writePackets(dir, [packetBValid]);
    expect((await certifyValidatedEvidence(dir)).status).toBe("certified");

    // Tighten the policy. The source text is untouched, and this round
    // proposes nothing new.
    await setDomain(dir, "system_improvement");
    await writePackets(dir, []);

    const certification = await certifyValidatedEvidence(dir);

    // The carried packet has no later_use/cross_task_transfer/meta_improvement
    // on a B-depth claim, which `system_improvement` requires. It cannot stay
    // certified merely because its bytes did not move.
    expect(certification.invalidated.map((item) => item.source_id)).toContain("paper-b");
    expect(certification.status).toBe("insufficient_evidence");
    expect((await readJson(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH)).entries).toHaveLength(0);
  });

  it("records the certifying policy on each entry so a later round can compare it", async () => {
    const dir = await workspace("generic");
    await writePackets(dir, [packetBValid]);

    await certifyValidatedEvidence(dir);

    const [entry] = (await readJson(dir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH)).entries;
    expect(entry.provenance.policy).toMatchObject({ domain_id: "generic", domain_version: 1 });
  });

  it("does not let a changed claim minimum leave an under-supported entry certified", async () => {
    const dir = await workspace("generic");
    await writePackets(dir, [packetBValid]);
    expect((await certifyValidatedEvidence(dir)).status).toBe("certified");

    // Raise the bar for B from 1 supported claim to 2. The one-claim entry
    // no longer meets the contract it would be judged by today.
    const configPath = path.join(dir, "longwrite.yaml");
    const config = parseYaml(await fs.readFile(configPath, "utf-8")) as { research: Record<string, any> };
    config.research.semantic_screen = { ...config.research.semantic_screen, min_supported_claims_for_b: 2 };
    await fs.writeFile(configPath, stringifyYaml(config), "utf-8");
    await writePackets(dir, []);

    const certification = await certifyValidatedEvidence(dir);

    expect(certification.invalidated.map((item) => item.source_id)).toContain("paper-b");
    expect(certification.status).toBe("insufficient_evidence");
  });
});

describe("F1 — a re-screening certification rejected cannot raise the finalized depth", () => {
  it("keeps the depth of the accepted pair when only the screening changed", async () => {
    const dir = await workspace();

    // Round 1: a certifiable two-claim B packet, screened as B.
    await writePackets(dir, [packetBTwoClaims]);
    expect((await certifyValidatedEvidence(dir)).certifiedThisRound).toBe(1);
    await finalizeEvidenceBackedDepth(dir, { withCitationPlan: false });
    expect(await finalizedDepth(dir, "paper-b")).toBe("B");

    // Round 2: identical packet BYTES, re-screened as an A protagonist, and
    // dropped from the bounded workset so certification refuses the round.
    await writeScreenings(dir, [screening("paper-a", "A"), screening("paper-b", "A")]);
    await dropCandidate(dir, "paper-b");

    const certification = await certifyValidatedEvidence(dir);
    expect(certification.rejectedThisRound.map((item) => item.source_id)).toContain("paper-b");
    expect(certification.certifiedThisRound).toBe(0);

    await finalizeEvidenceBackedDepth(dir, { withCitationPlan: false });

    // The packet was never in doubt; the SCREENING is what certification
    // refused, and depth is read from the screening.
    expect(await finalizedDepth(dir, "paper-b")).toBe("B");
  });

  it("finalizes depth from the same screening it publishes as active evidence", async () => {
    const dir = await workspace();
    await writePackets(dir, [packetBTwoClaims]);
    await certifyValidatedEvidence(dir);
    await writeScreenings(dir, [screening("paper-a", "A"), screening("paper-b", "A")]);
    await dropCandidate(dir, "paper-b");
    await certifyValidatedEvidence(dir);

    await finalizeEvidenceBackedDepth(dir, { withCitationPlan: false });

    // Active evidence is filtered straight from certified history, so a depth
    // taken from anywhere else makes the two artifacts disagree.
    const active = await readJson(dir, ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH);
    const entry = active.entries.find((item: any) => item.packet.source_id === "paper-b");
    expect(entry?.screening.recommended_depth).toBe("B");
    expect(await finalizedDepth(dir, "paper-b")).toBe("B");
  });
});

describe("F2 — legacy evidence with no recorded path is still judged by current policy", () => {
  it("invalidates a pre-provenance entry that the current domain would refuse", async () => {
    const dir = await workspace("generic");

    // A real pre-certification record: no provenance, and its source is not in
    // the current bounded workset, so no full-text path can be resolved for it.
    await writeHistory(dir, [{
      screening: screening("paper-legacy", "B"),
      packet: { ...packetBValid, source_id: "paper-legacy" },
    }]);
    await writePackets(dir, []);
    await setDomain(dir, "system_improvement");

    const certification = await certifyValidatedEvidence(dir);

    // Its claim carries no system-improvement status field, which this domain
    // requires at B depth. Unreadable text is not a reason to stop asking.
    expect(certification.invalidated.map((item) => item.source_id)).toContain("paper-legacy");
    expect(certification.status).toBe("insufficient_evidence");
  });

  it("still retains a pre-provenance entry the current policy accepts", async () => {
    // The guard: text that cannot be re-read is not by itself disqualifying.
    const dir = await workspace("generic");
    await writeHistory(dir, [{
      screening: screening("paper-legacy", "B"),
      packet: { ...packetBValid, source_id: "paper-legacy" },
    }]);
    await writePackets(dir, []);

    const certification = await certifyValidatedEvidence(dir);

    expect(certification.invalidated).toEqual([]);
    expect(certification.unverifiedLegacy).toBe(1);
    expect(certification.status).toBe("certified");
  });
});
