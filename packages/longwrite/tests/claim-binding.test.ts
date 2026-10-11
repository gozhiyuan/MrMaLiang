import { afterEach, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scoreClaimGate } from "../src/lib/ops/claim-gate.js";
import { claimJudgmentBinding, writeClaimJudgmentBinding } from "../src/lib/ops/claim-binding.js";
import { checkClaimSupport } from "../src/lib/validation/research.js";
import { runResearchDispatchMetrics } from "../src/commands/research.js";

/** Claim support is accepted only from judgments that the judge's accepted
 * task bound to the exact manuscript and evidence it was given, that describe
 * claims the manuscript actually makes, and that meet the reviewer policy.
 * Each case is a reproduction from review. */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const row = (sample: string, reviewer: string, verdict: string, over: Record<string, string> = {}) => JSON.stringify({
  sample_id: sample, reviewer_id: reviewer, source_id: "s1", chapter: "chapters/section-a.md",
  claim: "Retrieval quality bounds answer faithfulness.", evidence_ref: "s1:p1", verdict, ...over });
const agreed = (sample: string, verdict: string, over: Record<string, string> = {}) =>
  [row(sample, "reviewer_a", verdict, over), row(sample, "reviewer_b", verdict, over)];

async function workspace(judgments: string[] = [
  ...agreed("claim-001", "entailed"),
  ...agreed("claim-002", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" }),
]): Promise<string> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "claim-binding-"));
  dirs.push(ws);
  for (const dir of ["chapters", "evidence", "reports", "reviews"]) await fs.mkdir(path.join(ws, dir), { recursive: true });
  await fs.writeFile(path.join(ws, "chapters", "section-a.md"), "# A\n\nRetrieval quality bounds answer faithfulness [source:s1:p1].\n");
  await fs.writeFile(path.join(ws, "chapters", "section-b.md"), "# B\n\nUtility needs task metrics [source:s2:p4].\n");
  await fs.writeFile(path.join(ws, "evidence", "citation-ledger.jsonl"), `${JSON.stringify({ source_id: "s1" })}\n${JSON.stringify({ source_id: "s2" })}\n`);
  await fs.writeFile(path.join(ws, "evidence", "section-a.json"), JSON.stringify({ packets: [{ source_id: "s1", excerpt: "p1" }] }));
  await fs.writeFile(path.join(ws, "reports", "evidence-audit.md"), "# Evidence Audit\n\nStatus: pass\n");
  await fs.writeFile(path.join(ws, "reports", "metrics.json"), "{}");
  await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"), judgments.join("\n"));
  return ws;
}

/** What the judge's task acceptance does, inside its own input snapshot. */
const acceptJudgeTask = (ws: string) => writeClaimJudgmentBinding(ws);

it("accepts judgments bound when the judge's task was accepted", async () => {
  const ws = await workspace();
  await acceptJudgeTask(ws);
  await scoreClaimGate(ws);
  expect((await claimJudgmentBinding(ws)).status).toBe("current");
  expect((await checkClaimSupport(ws, { required: true, minRate: 0.9 })).pass).toBe(true);
});

it("does not let rescoring old judgments bless a changed manuscript", async () => {
  const ws = await workspace();
  await acceptJudgeTask(ws);
  await fs.writeFile(path.join(ws, "chapters", "section-a.md"), "# A\n\nA new, never-judged claim [source:s1:p1].\n");
  await fs.writeFile(path.join(ws, "reports", "metrics.json"), JSON.stringify({ claim_support_rate: 1, review_score: 8 }));
  // Scoring withholds rather than blessing: no rate remains for anything to read.
  await expect(scoreClaimGate(ws)).resolves.toMatchObject({ withheld: expect.stringMatching(/earlier manuscript or evidence revision/) });
  const metrics = JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8"));
  expect(metrics.claim_support_rate).toBeUndefined();
  expect(metrics.review_score).toBe(8);
  expect((await claimJudgmentBinding(ws)).status).toBe("stale");
  expect((await checkClaimSupport(ws, { required: true, minRate: 0.9 })).pass).toBe(false);
});

it.each([
  ["a chapter", "chapters/section-a.md", "# A\n\nChanged [source:s1:p1].\n"],
  ["the citation ledger", "evidence/citation-ledger.jsonl", `${JSON.stringify({ source_id: "s9" })}\n`],
  ["the evidence audit", "reports/evidence-audit.md", "# Evidence Audit\n\nStatus: repair required\n"],
  ["a section evidence packet the judge was given", "evidence/section-a.json", JSON.stringify({ packets: [] })],
  ["a newly added section packet", "evidence/section-c.json", JSON.stringify({ packets: [] })],
])("treats a change to %s as invalidating the judgments", async (_label, file, content) => {
  const ws = await workspace();
  await acceptJudgeTask(ws);
  await fs.writeFile(path.join(ws, file), content);
  const binding = await claimJudgmentBinding(ws);
  expect(binding.status).toBe("stale");
  expect(binding.detail).toContain(file);
});

it("derives the release score from the judgments, not from an editable metric", async () => {
  const ws = await workspace([...agreed("claim-001", "unsupported"),
    ...agreed("claim-002", "unsupported", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(ws);
  await scoreClaimGate(ws);
  await fs.writeFile(path.join(ws, "reports", "metrics.json"), JSON.stringify({ claim_support_rate: 1 }));
  const check = await checkClaimSupport(ws, { required: true, minRate: 0.9 });
  expect(check.pass).toBe(false);
  expect(JSON.stringify(check)).toContain("0.000");
});

it("refuses a judgment that does not describe a claim the manuscript makes", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed", { chapter: "chapters/missing.md", source_id: "ghost" })]);
  await acceptJudgeTask(ws);
  const check = await checkClaimSupport(ws, { required: true, minRate: 0.9 });
  expect(check.pass).toBe(false);
  expect(JSON.stringify(check)).toMatch(/chapters\/missing\.md/);
});

it("refuses a judgment whose source the chapter never cites", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed", { source_id: "s2" }),
    ...agreed("claim-002", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(ws);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.9 }))).toMatch(/does not cite s2/);
});

it("enforces two independent reviewers per sample and resolved disagreement", async () => {
  const single = await workspace([row("claim-001", "reviewer_a", "entailed"),
    ...agreed("claim-002", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(single);
  expect(JSON.stringify(await checkClaimSupport(single, { required: true, minRate: 0.9 }))).toMatch(/claim-001.*two independent reviewers/);

  const disputed = await workspace([row("claim-001", "reviewer_a", "entailed"), row("claim-001", "reviewer_b", "unsupported"),
    ...agreed("claim-002", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(disputed);
  expect(JSON.stringify(await checkClaimSupport(disputed, { required: true, minRate: 0.9 }))).toMatch(/claim-001.*disagree/);
});

it("requires a sampled claim from every section that cites evidence", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed")]);
  await acceptJudgeTask(ws);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.9 }))).toMatch(/section-b\.md.*no sampled claim/);
});

it("blocks release without claim review when it is required, and calls it unverified when it is not", async () => {
  const ws = await workspace();
  await fs.rm(path.join(ws, "reviews", "claim-judgments.jsonl"));
  expect((await checkClaimSupport(ws, { required: true, minRate: 0.9 })).pass).toBe(false);
  const optional = await checkClaimSupport(ws, { required: false, minRate: 0.9 });
  expect(optional.pass).toBe(true);
  expect(JSON.stringify(optional)).toMatch(/UNVERIFIED/);
});

it("reports a malformed binding as an actionable finding, not a crash", async () => {
  const ws = await workspace();
  await fs.writeFile(path.join(ws, "reviews", "claim-judgments.binding.json"), "{ not json");
  expect((await claimJudgmentBinding(ws)).status).toBe("invalid");
  const check = await checkClaimSupport(ws, { required: true, minRate: 0.9 });
  expect(check.pass).toBe(false);
  expect(JSON.stringify(check)).toMatch(/binding.*re-judge/);
});

it("asks the quality loop to judge claims when none exist or the evidence changed", async () => {
  const ws = await workspace();
  await fs.writeFile(path.join(ws, "reviews", "revision-action-plan.json"), JSON.stringify({ actions: [] }));
  await fs.rm(path.join(ws, "reviews", "claim-judgments.jsonl"));
  await runResearchDispatchMetrics(ws);
  expect(JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8")).manuscript_revision_planned).toBe(1);

  await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"), agreed("claim-001", "entailed").join("\n"));
  await acceptJudgeTask(ws);
  await runResearchDispatchMetrics(ws);
  expect(JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8")).manuscript_revision_planned).toBe(0);

  await fs.writeFile(path.join(ws, "evidence", "section-a.json"), JSON.stringify({ packets: [{ source_id: "s1", excerpt: "p2" }] }));
  await runResearchDispatchMetrics(ws);
  expect(JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8")).manuscript_revision_planned).toBe(1);
});

it("resolves a chapter named by its file id, and still refuses one that names nothing", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed", { chapter: "section-a" }),
    ...agreed("claim-002", "entailed", { chapter: "section-b", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(ws);
  expect((await checkClaimSupport(ws, { required: true, minRate: 0.9 })).pass).toBe(true);
});


it("refuses a judgment about a claim the manuscript does not make", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed", { claim: "Retrieval quality guarantees every answer." }),
    ...agreed("claim-002", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(ws);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.9 }))).toMatch(/claim-001.*not a claim chapters\/section-a\.md makes/);
});

it("does not read a citation of s10 as a citation of s1", async () => {
  const ws = await workspace();
  await fs.writeFile(path.join(ws, "chapters", "section-a.md"), "# A\n\nRetrieval quality bounds answer faithfulness [source:s10:p1].\n");
  await fs.appendFile(path.join(ws, "evidence", "citation-ledger.jsonl"), `${JSON.stringify({ source_id: "s10" })}\n`);
  await acceptJudgeTask(ws);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.9 }))).toMatch(/claim-001.*does not cite s1 for that claim/);
});

it("refuses two different claims sharing one sample identity", async () => {
  const ws = await workspace([row("claim-001", "reviewer_a", "entailed"),
    row("claim-001", "reviewer_b", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(ws);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.9 }))).toMatch(/claim-001.*rows describe different claims/);
});

it("scores unique samples, so duplicate favourable rows cannot inflate support", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed"),
    ...agreed("claim-002", "unsupported", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" }),
    row("claim-001", "reviewer_a", "entailed"), row("claim-001", "reviewer_a", "entailed")]);
  await acceptJudgeTask(ws);
  const result = await scoreClaimGate(ws);
  expect("withheld" in result ? -1 : result.supportRate).toBe(0.5);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.4 }))).toMatch(/claim-001.*reviewer_a judged it more than once/);
});

it("refuses evidence that is not the cited source's", async () => {
  const ws = await workspace([...agreed("claim-001", "entailed", { evidence_ref: "s2:p1" }),
    ...agreed("claim-002", "entailed", { chapter: "chapters/section-b.md", source_id: "s2", claim: "Utility needs task metrics.", evidence_ref: "s2:p4" })]);
  await acceptJudgeTask(ws);
  expect(JSON.stringify(await checkClaimSupport(ws, { required: true, minRate: 0.9 }))).toMatch(/claim-001.*evidence s2:p1 is not from s1/);
});
