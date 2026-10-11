import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { repairClaimJudgments, scoreClaimGate } from "../src/lib/ops/claim-gate.js";
import { writeClaimJudgmentBinding } from "../src/lib/ops/claim-binding.js";
// Judgments are scored only once the judge task that wrote them is accepted and bound.
const scoreBound = async (ws: string) => { await writeClaimJudgmentBinding(ws); return scoreClaimGate(ws); };

const tempDirs: string[] = [];
afterEach(async () => { while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true }); });

const judgment = (verdict: string, i: number) =>
  JSON.stringify({ source_id: `s${i}`, chapter: "chapters/section-1.md", claim: `claim ${i}`, verdict });

describe("claim gate scorer", () => {
  it("computes weighted support rate, overwrites metrics, lists unsupported", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "claim-gate-"));
    tempDirs.push(ws);
    for (const dir of ["reviews", "reports", "chapters", "evidence"]) await fs.mkdir(path.join(ws, dir), { recursive: true });
    await fs.writeFile(path.join(ws, "chapters", "section-1.md"),
      `# One\n\n${[1, 2, 3, 4].map((i) => `Claim number ${i} holds here [source:s${i}:p1].`).join("\n\n")}\n`);
    await fs.writeFile(path.join(ws, "evidence", "citation-ledger.jsonl"), [1, 2, 3, 4].map((i) => JSON.stringify({ source_id: `s${i}` })).join("\n"));
    await fs.writeFile(path.join(ws, "reports", "metrics.json"), JSON.stringify({ review_score: 8, claim_support_rate: 1.0 }), "utf-8");
    const sample = (verdict: string, i: number) => ["reviewer_a", "reviewer_b"].map((reviewer_id) => JSON.stringify({
      sample_id: `claim-${i}`, reviewer_id, source_id: `s${i}`, chapter: "chapters/section-1.md", claim: `Claim number ${i} holds here.`, verdict }));
    await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"),
      [...sample("entailed", 1), ...sample("entailed", 2), ...sample("partial", 3), ...sample("unsupported", 4), "not json"].join("\n"), "utf-8");

    const result = await scoreBound(ws) as Awaited<ReturnType<typeof scoreClaimGate>> & { supportRate: number; findings: string[] };
    expect(result.supportRate).toBe(0.625); // (2 + 0.5) / 4 unique samples
    expect(result.findings).toHaveLength(1); // malformed line reported, not fatal
    const metrics = JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8"));
    expect(metrics.claim_support_rate).toBe(0.625); // judge's self-assertion overwritten
    expect(metrics.review_score).toBe(8); // merged, not clobbered
    const report = await fs.readFile(path.join(ws, "reports", "claim-gate.md"), "utf-8");
    expect(report).toContain("Unsupported claims");
  });

  it("throws when no valid judgments exist", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "claim-gate-"));
    tempDirs.push(ws);
    await fs.mkdir(path.join(ws, "reviews"), { recursive: true });
    await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"), "nope\n", "utf-8");
    await expect(scoreBound(ws)).rejects.toThrow(/no valid judgments/);
  });

  it("normalizes a model-produced JSON array into validated JSONL without losing provenance", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "claim-gate-"));
    tempDirs.push(ws);
    await fs.mkdir(path.join(ws, "reviews"), { recursive: true });
    await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"), JSON.stringify([
      {
        source_id: "s1", chapter: "chapters/section-1.md", claim: "grounded claim", verdict: "entailed",
        evidence_locators: [{ packet: "evidence/section-1.json", locator: { paragraph: 3 } }],
      },
    ]), "utf-8");

    const repaired = await repairClaimJudgments(ws);
    expect(repaired).toMatchObject({ normalized: true, judgments: 1 });
    const normalized = await fs.readFile(path.join(ws, "reviews", "claim-judgments.jsonl"), "utf-8");
    expect(normalized.trim().startsWith("{")).toBe(true);
    await fs.access(path.join(ws, "reviews", "claim-judgments.jsonl.pre-normalization.json"));
    const scored = await scoreBound(ws);
    expect(scored.supportRate).toBe(1);
  });

  it("fails visibly rather than discarding malformed judgment rows", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "claim-gate-"));
    tempDirs.push(ws);
    await fs.mkdir(path.join(ws, "reviews"), { recursive: true });
    await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"), JSON.stringify([
      { source_id: "s1", verdict: "entailed" },
    ]), "utf-8");
    await expect(repairClaimJudgments(ws)).rejects.toThrow(/invalid judgment row/);
    const report = await fs.readFile(path.join(ws, "reports", "claim-judgment-repair.md"), "utf-8");
    expect(report).toContain("Status: failed");
    expect(report).toContain("chapter");
  });
});
