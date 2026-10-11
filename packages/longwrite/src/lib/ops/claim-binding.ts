import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/** What a claim judgment is a judgment OF: exactly the claim judge's inputs.
 *
 * A support rate is a claim about one manuscript checked against one evidence
 * revision. Recorded as a bare number, it outlived both: evidence could be
 * refreshed, or a chapter rewritten, and the old rate still released the new
 * paper. The binding is stamped when judgments are scored and checked wherever
 * the rate is relied on. */
export const CLAIM_JUDGED_INPUTS = ["chapters/*.md", "evidence/citation-ledger.jsonl", "reports/evidence-audit.md"] as const;
export const CLAIM_JUDGMENTS_PATH = "reviews/claim-judgments.jsonl";
export const CLAIM_BINDING_PATH = "reviews/claim-judgments.binding.json";

const Binding = z.object({
  version: z.literal(1),
  judged_inputs_digest: z.string().regex(/^[0-9a-f]{64}$/),
  judgments_digest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Digest of the judged inputs as they stand now. Absent files are part of the
 * identity: a chapter added or removed is a different manuscript. */
export async function judgedInputsDigest(workspaceDir: string): Promise<string> {
  const chapters = await fs.readdir(path.join(workspaceDir, "chapters")).catch(() => [] as string[]);
  const files = [
    ...chapters.filter((name) => name.endsWith(".md")).sort().map((name) => `chapters/${name}`),
    "evidence/citation-ledger.jsonl", "reports/evidence-audit.md",
  ];
  const hash = createHash("sha256");
  for (const rel of files) {
    const bytes = await readOrNull(path.join(workspaceDir, rel));
    hash.update(`${rel}\0${bytes === null ? "absent" : sha(bytes)}\n`);
  }
  return hash.digest("hex");
}

/** Called by the scorer, which runs directly after the judge over the same inputs. */
export async function writeClaimJudgmentBinding(workspaceDir: string): Promise<void> {
  const judgments = await fs.readFile(path.join(workspaceDir, CLAIM_JUDGMENTS_PATH));
  const binding = Binding.parse({ version: 1, judged_inputs_digest: await judgedInputsDigest(workspaceDir), judgments_digest: sha(judgments) });
  await fs.writeFile(path.join(workspaceDir, CLAIM_BINDING_PATH), `${JSON.stringify(binding, null, 2)}\n`, "utf-8");
}

export type ClaimBindingStatus = "no_judgments" | "unbound" | "stale" | "current";

export async function claimJudgmentBinding(workspaceDir: string): Promise<{ status: ClaimBindingStatus; detail: string }> {
  const judgments = await readOrNull(path.join(workspaceDir, CLAIM_JUDGMENTS_PATH));
  if (judgments === null) return { status: "no_judgments", detail: `${CLAIM_JUDGMENTS_PATH} is absent` };
  const raw = await readOrNull(path.join(workspaceDir, CLAIM_BINDING_PATH));
  const parsed = raw === null ? null : Binding.safeParse(JSON.parse(raw.toString("utf-8")));
  if (!parsed?.success) return { status: "unbound", detail: `${CLAIM_JUDGMENTS_PATH} carries no valid revision binding; re-judge claims` };
  if (parsed.data.judgments_digest !== sha(judgments)) {
    return { status: "stale", detail: `${CLAIM_JUDGMENTS_PATH} changed after it was scored; re-score or re-judge claims` };
  }
  if (parsed.data.judged_inputs_digest !== await judgedInputsDigest(workspaceDir)) {
    return { status: "stale", detail: "claim judgments were judged against an earlier manuscript or evidence revision; re-judge claims" };
  }
  return { status: "current", detail: "claim judgments describe the current manuscript and evidence" };
}
