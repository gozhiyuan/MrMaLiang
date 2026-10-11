import { afterEach, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scoreClaimGate } from "../src/lib/ops/claim-gate.js";
import { claimJudgmentBinding } from "../src/lib/ops/claim-binding.js";
import { checkClaimSupport } from "../src/lib/validation/research.js";
import { runResearchDispatchMetrics } from "../src/commands/research.js";

/** A claim-support verdict describes one manuscript against one evidence
 * revision. Changing either is a different question, and the old answer must
 * not release the new paper. */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const judgment = (verdict: string, i: number) =>
  JSON.stringify({ source_id: `s${i}`, chapter: "chapters/section-1.md", claim: `claim ${i}`, verdict });

async function judgedWorkspace(): Promise<string> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "claim-binding-"));
  dirs.push(ws);
  for (const dir of ["chapters", "evidence", "reports", "reviews"]) await fs.mkdir(path.join(ws, dir), { recursive: true });
  await fs.writeFile(path.join(ws, "chapters", "section-1.md"), "# One\n\nA supported claim [source:s1:p1].\n");
  await fs.writeFile(path.join(ws, "evidence", "citation-ledger.jsonl"), `${JSON.stringify({ source_id: "s1", passage: "p1" })}\n`);
  await fs.writeFile(path.join(ws, "reports", "evidence-audit.md"), "# Evidence Audit\n\nStatus: pass\n");
  await fs.writeFile(path.join(ws, "reports", "metrics.json"), "{}");
  await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => judgment("entailed", i)).join("\n"));
  await scoreClaimGate(ws);
  return ws;
}

it("binds scored judgments to the manuscript and evidence they judged", async () => {
  const ws = await judgedWorkspace();
  expect((await claimJudgmentBinding(ws)).status).toBe("current");
  expect((await checkClaimSupport(ws)).pass).toBe(true);
});

it.each([
  ["a revised chapter", "chapters/section-1.md", "# One\n\nA changed, now unjudged claim.\n"],
  ["a new chapter", "chapters/section-2.md", "# Two\n\nNever judged.\n"],
  ["a changed citation ledger", "evidence/citation-ledger.jsonl", `${JSON.stringify({ source_id: "s1", passage: "p9" })}\n`],
  ["a changed evidence audit", "reports/evidence-audit.md", "# Evidence Audit\n\nStatus: repair required\n"],
])("refuses release on a support rate judged before %s", async (_label, file, content) => {
  const ws = await judgedWorkspace();
  await fs.writeFile(path.join(ws, file), content);
  expect((await claimJudgmentBinding(ws)).status).toBe("stale");
  const check = await checkClaimSupport(ws);
  expect(check.pass).toBe(false);
  expect(JSON.stringify(check)).toContain("judged against an earlier manuscript or evidence revision");
});

it("does not accept judgments that carry no binding at all", async () => {
  const ws = await judgedWorkspace();
  await fs.rm(path.join(ws, "reviews", "claim-judgments.binding.json"));
  expect((await claimJudgmentBinding(ws)).status).toBe("unbound");
  expect((await checkClaimSupport(ws)).pass).toBe(false);
});

it("does not accept a binding stamped over different judgments", async () => {
  const ws = await judgedWorkspace();
  await fs.appendFile(path.join(ws, "reviews", "claim-judgments.jsonl"), `\n${judgment("unsupported", 11)}`);
  expect((await claimJudgmentBinding(ws)).status).toBe("stale");
});

it("asks the quality loop to re-judge claims when only the evidence changed", async () => {
  const ws = await judgedWorkspace();
  // This round planned no section revision.
  await fs.writeFile(path.join(ws, "reviews", "revision-action-plan.json"), JSON.stringify({ actions: [] }));
  await runResearchDispatchMetrics(ws);
  expect(JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8")).manuscript_revision_planned).toBe(0);

  await fs.writeFile(path.join(ws, "evidence", "citation-ledger.jsonl"), `${JSON.stringify({ source_id: "s1", passage: "p2" })}\n`);
  await runResearchDispatchMetrics(ws);
  expect(JSON.parse(await fs.readFile(path.join(ws, "reports", "metrics.json"), "utf-8")).manuscript_revision_planned).toBe(1);
});
