import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runInit } from "../src/commands/init.js";
import { selectSourceEvidenceCandidates } from "../src/lib/research/semantic-screen.js";
import { certifyValidatedEvidence } from "../src/lib/research/evidence-certification.js";
import { EVIDENCE_DOMAIN_IDS, evidenceDomain } from "../src/lib/research/evidence-domains.js";

/**
 * Topic portability of the evidence contract.
 *
 * Three deliberately non-overlapping subjects, none of which is about
 * self-modifying software. Under the generic domain each must be able to
 * produce fully valid A-depth evidence with nothing but the universal core:
 * source identity, claim, exact excerpt, locator, limitations, comparison
 * dimensions. Under the self-improvement domain the specialized checks must
 * still bite.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

type Topic = {
  key: string;
  topic: string;
  taxonomy: string[];
  fulltext: string;
  excerpts: [string, string];
  dimension: string;
};

const TOPICS: Topic[] = [
  {
    key: "triage",
    topic: "Emergency department triage protocols",
    taxonomy: ["triage acuity scoring"],
    fulltext: "Nurses assigned acuity using a five level scale at first contact. Undertriage fell in the intervention arm across two hospitals. The authors note the single-region sample limits generalization.",
    excerpts: [
      "Nurses assigned acuity using a five level scale at first contact",
      "Undertriage fell in the intervention arm across two hospitals",
    ],
    dimension: "undertriage rate",
  },
  {
    key: "perovskite",
    topic: "Perovskite thin-film synthesis routes",
    taxonomy: ["solution-processed deposition"],
    fulltext: "Antisolvent dripping produced uniform grain boundaries in every deposited film. Devices retained eighty percent of initial efficiency after one thousand hours. Humidity above sixty percent was not tested.",
    excerpts: [
      "Antisolvent dripping produced uniform grain boundaries in every deposited film",
      "Devices retained eighty percent of initial efficiency after one thousand hours",
    ],
    dimension: "operational stability",
  },
  {
    key: "tutoring",
    topic: "Structured tutoring in secondary education",
    taxonomy: ["small-group tutoring dosage"],
    fulltext: "Daily small group tutoring raised mathematics attainment by a third of a standard deviation. Effects were larger for students entering below grade level. The trial did not follow cohorts beyond one academic year.",
    excerpts: [
      "Daily small group tutoring raised mathematics attainment by a third of a standard deviation",
      "Effects were larger for students entering below grade level",
    ],
    dimension: "effect size by prior attainment",
  },
];

const classifiedSource = (topic: Topic) => ({
  id: topic.key, title: `${topic.topic}: a controlled study`, authors: ["Author"], year: 2026,
  venue: "Journal", url: `https://example.test/${topic.key}`,
  abstract: `A controlled study of ${topic.topic.toLowerCase()} reporting measured outcomes and stated limitations.`,
  source: "crossref", topics: topic.taxonomy, identifiers: { doi: `10.0000/${topic.key}` },
  quality_score: 0.9, score_rationale: "fixture",
  citation_depth: "A", citation_depth_rationale: "metadata fixture",
});

/** A real initialized workspace for one topic, at one evidence domain. */
async function workspace(topic: Topic, domain: "generic" | "system_improvement"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `longwrite-domain-${topic.key}-`));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: topic.topic,
    researchProvider: "multi", taxonomy: topic.taxonomy,
  });
  const configPath = path.join(dir, "longwrite.yaml");
  const config = parseYaml(await fs.readFile(configPath, "utf-8")) as { research: Record<string, unknown> };
  config.research.evidence_domain = domain;
  await fs.writeFile(configPath, stringifyYaml(config), "utf-8");

  await fs.writeFile(path.join(dir, "sources", "classified_sources.jsonl"), `${JSON.stringify(classifiedSource(topic))}\n`, "utf-8");
  await fs.writeFile(path.join(dir, "sources", "semantic-screening.json"), JSON.stringify({
    version: 1,
    screenings: [{
      source_id: topic.key, taxonomy_cells: topic.taxonomy, chapter_role: "protagonist",
      semantic_relevance: "high",
      rationale: `It is a controlled study directly on ${topic.topic.toLowerCase()} with reported outcomes.`,
      recommended_depth: "A", fulltext_priority: true,
    }],
  }), "utf-8");
  await fs.mkdir(path.join(dir, "fulltext"), { recursive: true });
  await fs.writeFile(path.join(dir, "fulltext", `${topic.key}.md`), topic.fulltext, "utf-8");
  await fs.writeFile(path.join(dir, "fulltext", "manifest.json"), JSON.stringify({
    results: [{ sourceId: topic.key, status: "ingested", path: `fulltext/${topic.key}.md` }],
  }), "utf-8");
  await selectSourceEvidenceCandidates(dir);
  await fs.mkdir(path.join(dir, "evidence"), { recursive: true });
  return dir;
}

/** An A-depth packet using only the generic evidence core. */
function corePacket(topic: Topic): unknown {
  return {
    source_id: topic.key, recommended_depth: "A",
    claims: topic.excerpts.map((excerpt, index) => ({
      claim: `The study reports a measured outcome for ${topic.topic.toLowerCase()} (${index + 1}).`,
      supporting_excerpt: excerpt,
      locator: "results",
      comparison_dimensions: [topic.dimension],
      limitations: ["The paper states the bound on its own generalization."],
    })),
  };
}

describe("evidence domain extensions", () => {
  for (const topic of TOPICS) {
    it(`certifies core-only evidence for an unrelated discipline: ${topic.key}`, async () => {
      const dir = await workspace(topic, "generic");
      await fs.writeFile(path.join(dir, "evidence", "source-packets.json"),
        JSON.stringify({ version: 1, packets: [corePacket(topic)] }), "utf-8");

      const result = await certifyValidatedEvidence(dir);

      expect(result.rejectedThisRound).toEqual([]);
      expect(result.status).toBe("certified");
      expect(result.certifiedThisRound).toBe(1);
    });

    it(`applies the self-improvement extension when the project selects it: ${topic.key}`, async () => {
      const dir = await workspace(topic, "system_improvement");
      await fs.writeFile(path.join(dir, "evidence", "source-packets.json"),
        JSON.stringify({ version: 1, packets: [corePacket(topic)] }), "utf-8");

      const result = await certifyValidatedEvidence(dir);

      // The very same packet that is complete under `generic` is incomplete
      // here — which is the point: strictness is a project's declared choice.
      expect(result.rejectedThisRound).toEqual([
        { source_id: topic.key, reason: expect.stringContaining("[system_improvement v1]") },
      ]);
      expect(result.status).toBe("insufficient_evidence");
    });
  }

  it("never lets a domain waive the generic core", async () => {
    const topic = TOPICS[0]!;
    const dir = await workspace(topic, "generic");
    await fs.writeFile(path.join(dir, "evidence", "source-packets.json"), JSON.stringify({
      version: 1,
      packets: [{
        source_id: topic.key, recommended_depth: "A",
        claims: [{
          claim: "An assertion this source does not actually make anywhere in its text.",
          supporting_excerpt: "undertriage was eliminated entirely across every participating hospital",
          locator: "results", comparison_dimensions: [topic.dimension], limitations: [],
        }],
      }],
    }), "utf-8");

    const result = await certifyValidatedEvidence(dir);

    expect(result.rejectedThisRound).toEqual([
      { source_id: topic.key, reason: expect.stringContaining("not present in") },
    ]);
  });

  it("versions every registered domain so a record can name the contract that certified it", () => {
    for (const id of EVIDENCE_DOMAIN_IDS) {
      const domain = evidenceDomain(id);
      expect(domain.id).toBe(id);
      expect(domain.version).toBeGreaterThanOrEqual(1);
    }
    // An unknown or absent selection falls back to the permissive core rather
    // than to whichever specialization happens to be listed first.
    expect(evidenceDomain(undefined).id).toBe("generic");
  });
});
