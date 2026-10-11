import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/** Which judgments may establish claim support, and what they are worth.
 *
 * A support rate is a claim about one manuscript checked against one evidence
 * revision by a stated reviewer policy. Recorded as a bare number it could be
 * re-minted over stale judgments, edited directly, or computed from judgments
 * about claims the manuscript never made. Three rules close that:
 *
 * - The binding is written only where the judge's task is accepted (its
 *   validator command, inside the task's own input snapshot), never by the
 *   scorer, and it covers every input the judge was given.
 * - The accepted rate is derived from validated judgments, not read back.
 * - Each judgment must describe a cited claim the manuscript makes, and the
 *   samples must meet the reviewer policy the judge was instructed with. */
export const CLAIM_JUDGED_INPUTS = [
  "chapters/*.md", "evidence/citation-ledger.jsonl", "reports/evidence-audit.md", "evidence/section-*.json",
] as const;
export const CLAIM_JUDGMENTS_PATH = "reviews/claim-judgments.jsonl";
export const CLAIM_BINDING_PATH = "reviews/claim-judgments.binding.json";

const Hex = z.string().regex(/^[0-9a-f]{64}$/);
const Binding = z.object({
  version: z.literal(2),
  inputs: z.record(Hex),
  judgments_digest: Hex,
}).strict();

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The judged inputs as they stand: path -> digest, absent files omitted. */
async function judgedInputs(root: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const pattern of CLAIM_JUDGED_INPUTS) {
    const dir = path.posix.dirname(pattern);
    const base = path.posix.basename(pattern);
    const [prefix, suffix] = base.includes("*") ? base.split("*") as [string, string] : [base, undefined];
    const names = suffix === undefined ? [base]
      : (await fs.readdir(path.join(root, dir)).catch(() => [] as string[]))
        .filter((name) => name.startsWith(prefix) && name.endsWith(suffix) && name.length >= prefix.length + suffix.length);
    for (const name of names.sort()) {
      const rel = `${dir}/${name}`;
      const bytes = await fs.readFile(path.join(root, rel)).catch(() => null);
      if (bytes !== null) found[rel] = sha(bytes);
    }
  }
  return found;
}

/** Run by the judge's validator command, inside the judge's task workspace. */
export async function writeClaimJudgmentBinding(root: string): Promise<void> {
  const judgments = await fs.readFile(path.join(root, CLAIM_JUDGMENTS_PATH));
  const binding = Binding.parse({ version: 2, inputs: await judgedInputs(root), judgments_digest: sha(judgments) });
  await fs.writeFile(path.join(root, CLAIM_BINDING_PATH), `${JSON.stringify(binding, null, 2)}\n`, "utf-8");
}

export type ClaimBindingStatus = "no_judgments" | "unbound" | "invalid" | "stale" | "current";

export async function claimJudgmentBinding(root: string): Promise<{ status: ClaimBindingStatus; detail: string }> {
  const judgments = await fs.readFile(path.join(root, CLAIM_JUDGMENTS_PATH)).catch(() => null);
  if (judgments === null) return { status: "no_judgments", detail: `${CLAIM_JUDGMENTS_PATH} is absent` };
  const raw = await fs.readFile(path.join(root, CLAIM_BINDING_PATH), "utf-8").catch(() => null);
  if (raw === null) return { status: "unbound", detail: `${CLAIM_JUDGMENTS_PATH} carries no revision binding from an accepted judge task; re-judge claims` };
  let parsed: z.infer<typeof Binding>;
  try {
    parsed = Binding.parse(JSON.parse(raw));
  } catch (error) {
    return { status: "invalid", detail: `${CLAIM_BINDING_PATH} is not a valid revision binding (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); re-judge claims` };
  }
  if (parsed.judgments_digest !== sha(judgments)) {
    return { status: "stale", detail: `${CLAIM_JUDGMENTS_PATH} changed after its judge task was accepted; re-judge claims` };
  }
  const now = await judgedInputs(root);
  const changed = [...new Set([...Object.keys(parsed.inputs), ...Object.keys(now)])].sort()
    .filter((rel) => parsed.inputs[rel] !== now[rel]);
  if (changed.length > 0) {
    return { status: "stale", detail: `claim judgments were judged against an earlier manuscript or evidence revision (changed: ${changed.join(", ")}); re-judge claims` };
  }
  return { status: "current", detail: "claim judgments describe the current manuscript and evidence" };
}

const Judgment = z.object({
  sample_id: z.string().min(1).optional(),
  reviewer_id: z.string().min(1).optional(),
  source_id: z.string().min(1),
  chapter: z.string().min(1),
  claim: z.string().min(1),
  verdict: z.enum(["entailed", "partial", "unsupported"]),
}).passthrough();

export type ClaimJudgmentAssessment = {
  /** Problems that make the judgments unusable as evidence of support. */
  problems: string[];
  judged: number;
  rate: number;
};

/** Validate judgments against the manuscript and the reviewer policy, and
 * derive the support rate from those that survive. */
export async function assessClaimJudgments(root: string): Promise<ClaimJudgmentAssessment> {
  const raw = await fs.readFile(path.join(root, CLAIM_JUDGMENTS_PATH), "utf-8");
  const problems: string[] = [];
  const valid: z.infer<typeof Judgment>[] = [];
  raw.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { problems.push(`row ${index + 1} is not JSON`); return; }
    const parsed = Judgment.safeParse(value);
    if (parsed.success) valid.push(parsed.data); else problems.push(`row ${index + 1} violates the claim-judgment schema`);
  });
  const chapters = new Map<string, string>();
  for (const name of await fs.readdir(path.join(root, "chapters")).catch(() => [] as string[])) {
    if (name.endsWith(".md")) chapters.set(`chapters/${name}`, await fs.readFile(path.join(root, "chapters", name), "utf-8"));
  }
  // A chapter may be named by its path or by its file id ("introduction" for
  // chapters/introduction.md); anything that resolves to no chapter, or to
  // more than one, names nothing in the manuscript.
  const resolve = (name: string): string | undefined => {
    if (chapters.has(name)) return name;
    const candidates = [`chapters/${name}`, `chapters/${name}.md`].filter((rel) => chapters.has(rel));
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  // A judgment is evidence about the manuscript only if it names a chapter
  // that exists and a source that chapter actually cites.
  for (const judgment of valid) {
    const chapter = resolve(judgment.chapter);
    const text = chapter === undefined ? undefined : chapters.get(chapter);
    if (chapter === undefined || text === undefined) problems.push(`${judgment.sample_id ?? judgment.claim}: ${judgment.chapter} is not a manuscript chapter`);
    else {
      judgment.chapter = chapter;
      if (!text.includes(`[source:${judgment.source_id}`)) problems.push(`${judgment.sample_id ?? judgment.claim}: ${chapter} does not cite ${judgment.source_id}`);
    }
  }
  // The judge is instructed to double-review every sample: two independent
  // reviewers, with disagreement resolved before release.
  const samples = new Map<string, z.infer<typeof Judgment>[]>();
  for (const judgment of valid) {
    const key = judgment.sample_id ?? `${judgment.chapter}|${judgment.source_id}|${judgment.claim}`;
    samples.set(key, [...(samples.get(key) ?? []), judgment]);
  }
  for (const [sample, rows] of samples) {
    if (new Set(rows.map((r) => r.reviewer_id ?? "anonymous")).size < 2) problems.push(`${sample}: needs two independent reviewers`);
    else if (new Set(rows.map((r) => r.verdict)).size > 1) problems.push(`${sample}: reviewers disagree; resolve before release`);
  }
  // Samples must come from every section that cites evidence.
  const sampled = new Set(valid.map((j) => j.chapter));
  for (const [chapter, text] of chapters) {
    if (/\[source:[^\]]+\]/.test(text) && !sampled.has(chapter)) problems.push(`${chapter} cites evidence but has no sampled claim`);
  }
  const entailed = valid.filter((j) => j.verdict === "entailed").length;
  const partial = valid.filter((j) => j.verdict === "partial").length;
  const rate = valid.length === 0 ? 0 : Number(((entailed + 0.5 * partial) / valid.length).toFixed(3));
  return { problems, judged: valid.length, rate };
}
