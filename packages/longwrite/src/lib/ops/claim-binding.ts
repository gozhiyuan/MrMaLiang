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
  evidence_ref: z.string().min(1).optional(),
  verdict: z.enum(["entailed", "partial", "unsupported"]),
}).passthrough();
type Judgment = z.infer<typeof Judgment>;

export type ClaimJudgmentAssessment = {
  /** Problems that make the judgments unusable as evidence of support. */
  problems: string[];
  /** Judgment rows that parsed. */
  judged: number;
  /** Distinct samples, each counted once whatever its row count. */
  samples: number;
  entailed: number;
  partial: number;
  unsupported: number;
  /** Mean over unique samples. */
  rate: number;
};

const MARKER = /\[source:([^:\]\s]+)(?::[^\]]*)?\]/g;
/** Text as a reader sees it: citation markers removed, whitespace collapsed. */
const plain = (text: string) => text.replace(MARKER, " ").replace(/\s+/g, " ").replace(/\s+([.,;:!?])/g, "$1").trim();
const VERDICT_SCORE: Record<Judgment["verdict"], number> = { entailed: 1, partial: 0.5, unsupported: 0 };

/** Validate judgments against the manuscript, the evidence and the reviewer
 * policy, and derive support from unique samples. Shared by the scorer and by
 * release, so the two can never disagree about what a judgment is worth. */
export async function assessClaimJudgments(root: string): Promise<ClaimJudgmentAssessment> {
  const raw = await fs.readFile(path.join(root, CLAIM_JUDGMENTS_PATH), "utf-8");
  const problems: string[] = [];
  const valid: Judgment[] = [];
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
  const ledgerSources = new Set((await fs.readFile(path.join(root, "evidence", "citation-ledger.jsonl"), "utf-8").catch(() => ""))
    .split("\n").filter((line) => line.trim()).flatMap((line) => {
      try { const id = (JSON.parse(line) as { source_id?: unknown }).source_id; return typeof id === "string" ? [id] : []; } catch { return []; }
    }));
  // A chapter may be named by its path or by its file id ("introduction" for
  // chapters/introduction.md); anything that resolves to no chapter, or to
  // more than one, names nothing in the manuscript.
  const resolve = (name: string): string | undefined => {
    if (chapters.has(name)) return name;
    const candidates = [`chapters/${name}`, `chapters/${name}.md`].filter((rel) => chapters.has(rel));
    return candidates.length === 1 ? candidates[0] : undefined;
  };

  // Each judgment must reference exactly what the manuscript and evidence
  // contain: the claim verbatim in its chapter, the source cited by that claim's
  // paragraph (an exact marker, so s1 is not s10), backed by the ledger, and
  // any evidence reference drawn from that source.
  for (const judgment of valid) {
    const label = judgment.sample_id ?? judgment.claim;
    const chapter = resolve(judgment.chapter);
    if (chapter === undefined) { problems.push(`${label}: ${judgment.chapter} is not a manuscript chapter`); continue; }
    judgment.chapter = chapter;
    const claim = plain(judgment.claim);
    const paragraph = chapters.get(chapter)!.split(/\n\s*\n|\n/).find((block) => claim.split(" ").length >= 3 && plain(block).includes(claim));
    if (!paragraph) { problems.push(`${label}: "${judgment.claim.slice(0, 80)}" is not a claim ${chapter} makes`); continue; }
    const cited = new Set([...paragraph.matchAll(MARKER)].map((match) => match[1]));
    if (!cited.has(judgment.source_id)) problems.push(`${label}: ${chapter} does not cite ${judgment.source_id} for that claim`);
    if (!ledgerSources.has(judgment.source_id)) problems.push(`${label}: ${judgment.source_id} has no citation-ledger entry`);
    if (judgment.evidence_ref !== undefined && !judgment.evidence_ref.startsWith(`${judgment.source_id}:`) && judgment.evidence_ref !== judgment.source_id) {
      problems.push(`${label}: evidence ${judgment.evidence_ref} is not from ${judgment.source_id}`);
    }
  }

  // One sample is one claim. Its rows must agree on what was judged, each
  // reviewer judges it once, two independent reviewers are required, and their
  // verdicts must agree before release.
  const samples = new Map<string, Judgment[]>();
  for (const judgment of valid) {
    const key = judgment.sample_id ?? `${judgment.chapter}|${judgment.source_id}|${plain(judgment.claim)}`;
    samples.set(key, [...(samples.get(key) ?? []), judgment]);
  }
  let entailed = 0; let partial = 0; let unsupported = 0; let score = 0;
  for (const [sample, rows] of samples) {
    if (new Set(rows.map((r) => `${r.chapter}|${r.source_id}|${plain(r.claim)}`)).size > 1) problems.push(`${sample}: rows describe different claims under one sample id`);
    const reviewers = rows.map((r) => r.reviewer_id ?? "anonymous");
    for (const reviewer of new Set(reviewers)) {
      if (reviewers.filter((r) => r === reviewer).length > 1) problems.push(`${sample}: ${reviewer} judged it more than once`);
    }
    if (new Set(reviewers).size < 2) problems.push(`${sample}: needs two independent reviewers`);
    else if (new Set(rows.map((r) => r.verdict)).size > 1) problems.push(`${sample}: reviewers disagree; resolve before release`);
    // The sample's score is its reviewers' mean, each reviewer counted once.
    const byReviewer = new Map(rows.map((r) => [r.reviewer_id ?? "anonymous", VERDICT_SCORE[r.verdict]]));
    const sampleScore = [...byReviewer.values()].reduce((a, b) => a + b, 0) / byReviewer.size;
    score += sampleScore;
    if (sampleScore === 1) entailed += 1; else if (sampleScore === 0) unsupported += 1; else partial += 1;
  }
  // Samples must come from every section that cites evidence.
  const sampled = new Set(valid.map((j) => j.chapter));
  for (const [chapter, text] of chapters) {
    if (/\[source:[^\]]+\]/.test(text) && !sampled.has(chapter)) problems.push(`${chapter} cites evidence but has no sampled claim`);
  }
  const rate = samples.size === 0 ? 0 : Number((score / samples.size).toFixed(3));
  return { problems, judged: valid.length, samples: samples.size, entailed, partial, unsupported, rate };
}
