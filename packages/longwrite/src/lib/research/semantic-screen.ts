import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { reserveForSelector, settleSelectorReservation } from "./reservation.js";
import { toJsonl, parseJsonl } from "./jsonl.js";
import { writeBibtex } from "./bibtex.js";
import { buildCitationPlan, plannedSections } from "./citation-plan.js";
import type { ClassifiedSource, CitationDepth } from "./types.js";
import { loadProjectConfig } from "../project-config.js";
import { evidenceDomain } from "./evidence-domains.js";

/** Agentic-only bridge between metadata triage and deep reading.  It never
 * searches, scores, or promotes sources itself: scripts select/validate the
 * bounded workset, while the LLM supplies inspectable semantic judgments. */

export const SEMANTIC_CANDIDATES_PATH = "sources/semantic-screening-candidates.json";
export const SEMANTIC_SCREEN_PATH = "sources/semantic-screening.json";
export const SOURCE_EVIDENCE_CANDIDATES_PATH = "sources/source-evidence-candidates.json";
export const SOURCE_EVIDENCE_PATH = "evidence/source-packets.json";
/** Durable, cumulative record of evidence packets which have already passed
 * excerpt validation. Recovery rounds may replace their working artifacts,
 * but must never silently discard validated evidence from an earlier round. */
export const VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH = "evidence/validated-source-evidence.json";
/** Citation-ready projection of the durable history. It contains only
 * packets whose source IDs are still present at A/B depth in the current
 * classified corpus; archived packets remain in the history for audit. */
export const ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH = "evidence/active-validated-source-evidence.json";
const METADATA_CLASSIFIED_PATH = "sources/metadata-classified_sources.jsonl";

const Depth = z.enum(["A", "B", "C", "D"]);

const SemanticCandidate = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  abstract: z.string(),
  year: z.number().int(),
  venue: z.string(),
  topics: z.array(z.string()),
  quality_score: z.number(),
  metadata_depth: Depth,
  taxonomy_cells: z.array(z.string()),
  selection_reasons: z.array(z.string()).min(1),
}).strict();

export const SemanticCandidateSet = z.object({
  version: z.literal(1),
  candidates: z.array(SemanticCandidate),
}).strict();

const SemanticScreening = z.object({
  source_id: z.string().min(1),
  taxonomy_cells: z.array(z.string().min(2)).max(12),
  chapter_role: z.enum(["protagonist", "comparison", "background", "exclude"]),
  semantic_relevance: z.enum(["high", "medium", "low"]),
  rationale: z.string().min(20).max(2_000),
  recommended_depth: Depth,
  fulltext_priority: z.boolean(),
}).strict();

export const SemanticScreen = z.object({
  version: z.literal(1),
  screenings: z.array(SemanticScreening).max(200),
}).strict();
export type SemanticScreen = z.infer<typeof SemanticScreen>;

const EvidenceStatus = z.enum(["demonstrated", "partial", "reported_without_evaluation", "not_reported", "not_applicable", "contradicted"]);

const SourceEvidenceClaim = z.object({
  claim: z.string().min(12).max(1_000),
  supporting_excerpt: z.string().min(12).max(700),
  locator: z.string().min(1).max(300),
  comparison_dimensions: z.array(z.string().min(2).max(160)).max(8).default([]),
  limitations: z.array(z.string().min(4).max(500)).max(8).default([]),
  /** System-card fields. All optional so existing packets remain valid; a
   * claim about a candidate self-improvement system should populate the
   * ones it can support from full-text evidence, not leave every field off
   * because the extracted excerpt was short. */
  modified_object: z.string().min(2).max(200).optional(),
  proposer_or_improver: z.string().min(2).max(200).optional(),
  evaluation_mechanism: z.string().min(2).max(300).optional(),
  persistence_scope: z.string().min(2).max(300).optional(),
  later_use: EvidenceStatus.optional(),
  cross_task_transfer: EvidenceStatus.optional(),
  meta_improvement: EvidenceStatus.optional(),
  human_oversight: z.string().min(2).max(300).optional(),
  sandbox_rollback_provenance: z.string().min(2).max(300).optional(),
  benchmarks: z.array(z.string().min(2).max(200)).max(8).default([]),
}).strict();

/** Exact-string provenance is necessary but not sufficient for claim evidence:
 * provider landing pages often contain only a title, author list, DOI, and a
 * "View PDF" link. Those strings are real excerpts but cannot entail a
 * substantive manuscript claim. Keep this deterministic boundary narrow and
 * auditable; semantic entailment remains the claim judge's responsibility. */
export function isClaimBearingEvidenceExcerpt(excerpt: string, sourceTitle = ""): boolean {
  const compact = excerpt.replace(/\s+/g, " ").trim();
  if (compact.split(" ").length < 4) return false;
  const metadataSignals = [
    /\bsubmitted on\b/i, /\btitle\s*:/i, /\bauthors?\s*:/i,
    /\bview (?:a )?pdf\b/i, /\bjournal homepage\b/i, /\bissn\b/i,
  ].filter((pattern) => pattern.test(compact)).length;
  if (metadataSignals >= 2 || /\bsubmitted on\b.*\bview (?:a )?pdf\b/i.test(compact)) return false;
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
  const normalizedTitle = normalize(sourceTitle);
  const normalizedExcerpt = normalize(compact);
  if (normalizedTitle && normalizedExcerpt.startsWith(normalizedTitle)) {
    const remainder = normalizedExcerpt.slice(normalizedTitle.length).trim().split(" ").filter(Boolean);
    // A title followed only by a short author list is bibliographic metadata,
    // not a source claim. Real abstract prose easily exceeds this boundary or
    // includes sentence punctuation after the title block.
    if (remainder.length <= 24 && !/[.!?]/.test(compact)) return false;
  }
  return true;
}

const SourceEvidencePacket = z.object({
  source_id: z.string().min(1),
  recommended_depth: z.enum(["A", "B", "C"]),
  claims: z.array(SourceEvidenceClaim).min(1).max(5),
}).strict();

export const SourceEvidencePackets = z.object({
  version: z.literal(1),
  packets: z.array(SourceEvidencePacket).max(100),
}).strict();
export type SourceEvidencePackets = z.infer<typeof SourceEvidencePackets>;

/**
 * Agents commonly express a paragraph/page locator as a small object and a
 * single limitation as a string. Both retain the same information but do not
 * match the durable packet schema. Normalize only these lossless variants
 * before exact-excerpt validation; unsupported claims and malformed packets
 * still fail closed below.
 */
function normalizeSourceEvidencePacketShape(value: unknown): { value: unknown; normalized: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value, normalized: false };
  const root = value as Record<string, unknown>;
  if (!Array.isArray(root.packets)) return { value, normalized: false };
  let normalized = false;
  const packets = root.packets.map((packet) => {
    if (!packet || typeof packet !== "object" || Array.isArray(packet)) return packet;
    const packetRecord = packet as Record<string, unknown>;
    if (!Array.isArray(packetRecord.claims)) return packet;
    const claims = packetRecord.claims.map((claim) => {
      if (!claim || typeof claim !== "object" || Array.isArray(claim)) return claim;
      const claimRecord = claim as Record<string, unknown>;
      const next = { ...claimRecord };
      if (next.locator && typeof next.locator === "object" && !Array.isArray(next.locator)) {
        const parts = Object.entries(next.locator as Record<string, unknown>)
          .filter(([, entry]) => typeof entry === "string" || typeof entry === "number")
          .map(([key, entry]) => `${key}: ${entry}`);
        if (parts.length > 0) {
          next.locator = parts.join("; ");
          normalized = true;
        }
      }
      if (typeof next.limitations === "string") {
        next.limitations = [next.limitations];
        normalized = true;
      }
      return next;
    });
    return { ...packetRecord, claims };
  });
  return { value: normalized ? { ...root, packets } : value, normalized };
}

/**
 * What text an entry was certified against.
 *
 * Without this, "already validated" is permanent: a re-downloaded PDF, a
 * different extraction of the same paper, or a rotated cache silently leaves
 * excerpts attributed to text that is no longer there. The digest is what
 * lets certification notice that a source changed underneath its evidence.
 *
 * Optional on purpose. Runs that predate certification have entries with no
 * provenance; refusing to parse them would discard real validated evidence to
 * make a schema tidy. They are retained, counted, and reported separately as
 * unverified rather than being treated as freshly certified.
 */
/**
 * Which acceptance contract certified an entry.
 *
 * A digest records what text was read. It says nothing about the rules that
 * judged it, and those rules are configurable: `evidence_domain` adds
 * required claim fields, and the A/B claim minimums set how much support a
 * depth needs. Without this, the carry-forward shortcut compared hashes and
 * stopped there, so tightening either one left every earlier entry certified
 * under a contract it had never been checked against.
 *
 * Optional for the same reason provenance itself is: entries written before
 * policy identity existed are real validated work. An entry whose policy is
 * absent is treated as certified under an unknown contract and revalidated
 * against the current one, rather than being discarded or trusted.
 */
export const EvidenceCertificationPolicy = z.object({
  domain_id: z.string().min(1),
  domain_version: z.number().int().min(0),
  min_supported_claims_for_a: z.number().int().min(1).max(10),
  min_supported_claims_for_b: z.number().int().min(1).max(10),
}).strict();
export type EvidenceCertificationPolicy = z.infer<typeof EvidenceCertificationPolicy>;

export const EvidenceProvenance = z.object({
  fulltext_path: z.string().min(1),
  fulltext_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  certified_at: z.string().min(1),
  policy: EvidenceCertificationPolicy.optional(),
}).strict();

const ValidatedSourceEvidenceEntry = z.object({
  screening: SemanticScreening,
  packet: SourceEvidencePacket,
  provenance: EvidenceProvenance.optional(),
}).strict();
export type ValidatedSourceEvidenceEntry = z.infer<typeof ValidatedSourceEvidenceEntry>;

export const ValidatedSourceEvidenceHistory = z.object({
  version: z.literal(1),
  entries: z.array(ValidatedSourceEvidenceEntry).max(500),
}).strict();
export type ValidatedSourceEvidenceHistory = z.infer<typeof ValidatedSourceEvidenceHistory>;

/** Load the durable record. A missing file is an empty history; a malformed
 * one is a hard stop, because starting over from zero is indistinguishable
 * from having lost every earlier round's validated evidence. */
export async function readValidatedEvidenceHistory(workspaceDir: string): Promise<ValidatedSourceEvidenceHistory> {
  try {
    return ValidatedSourceEvidenceHistory.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), "utf-8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: [] };
    throw new Error(`${VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH}: invalid cumulative evidence history`, { cause: error });
  }
}

/** Restore cumulative validated evidence from completed workflow units. A
 * MalaClaw checkpoint exists only after its unit succeeds, so it is a safe
 * provenance source. This deliberately recognizes every agentic recovery
 * namespace (initial corpus recovery, manuscript-quality loops, and final
 * release recovery): an incremental expansion must never discard previously
 * validated evidence merely because its current batch is small. */
export async function backfillValidatedEvidenceHistory(workspaceDir: string): Promise<{ recovered: number; total: number; reportPath: string }> {
  const root = path.join(workspaceDir, ".malaclaw", "flow", "checkpoints");
  const reportPath = "reports/validated-evidence-history-backfill.md";
  let names: string[];
  try {
    names = await fs.readdir(root, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("No flow checkpoints are available to backfill validated evidence history.");
    throw error;
  }
  const packetSuffixes = ["quality_source_evidence_extract", "corpus_recovery_source_evidence_extract"];
  const screenSuffixes = ["quality_semantic_screen", "corpus_recovery_semantic_screen"];
  const stageScope = (name: string, suffixes: string[]): string | undefined => {
    for (const suffix of suffixes) {
      const marker = `-${suffix}/`;
      const index = name.indexOf(marker);
      if (index >= 0) return name.slice(24, index);
    }
    return undefined;
  };
  const packetFiles = names.filter((name) => name.endsWith("/evidence/source-packets.json") && Boolean(stageScope(name, packetSuffixes))).sort();
  const screenFiles = names.filter((name) => name.endsWith("/sources/semantic-screening.json") && Boolean(stageScope(name, screenSuffixes))).sort();
  const checkpointTime = (name: string) => name.slice(0, 24);
  const history = await readValidatedEvidenceHistory(workspaceDir);
  const merged = new Map(history.entries.map((entry) => [entry.packet.source_id, entry]));
  let recovered = 0;
  for (const packetFile of packetFiles) {
    const scope = stageScope(packetFile, packetSuffixes);
    const screenFile = screenFiles
      .filter((candidate) => stageScope(candidate, screenSuffixes) === scope && checkpointTime(candidate) <= checkpointTime(packetFile))
      .at(-1);
    if (!screenFile) continue;
    const [packets, screen] = await Promise.all([
      fs.readFile(path.join(root, packetFile), "utf-8").then((value) => SourceEvidencePackets.parse(JSON.parse(value))),
      fs.readFile(path.join(root, screenFile), "utf-8").then((value) => SemanticScreen.parse(JSON.parse(value))),
    ]);
    const screeningById = new Map(screen.screenings.map((item) => [item.source_id, item]));
    for (const packet of packets.packets) {
      const screening = screeningById.get(packet.source_id);
      if (!screening) continue;
      merged.set(packet.source_id, { screening, packet });
      recovered += 1;
    }
  }
  const artifact = ValidatedSourceEvidenceHistory.parse({ version: 1, entries: [...merged.values()] });
  await Promise.all([
    fs.mkdir(path.join(workspaceDir, "evidence"), { recursive: true }),
    fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true }),
  ]);
  await fs.writeFile(path.join(workspaceDir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH), `${JSON.stringify(artifact, null, 2)}\n`, "utf-8");
  await fs.writeFile(path.join(workspaceDir, reportPath), [
    "# Validated evidence history backfill", "",
    `- Completed extraction checkpoints inspected: ${packetFiles.length}`,
    `- Packet records recovered: ${recovered}`,
    `- Cumulative validated packets: ${artifact.entries.length}`,
    "- Provenance: completed source-evidence extraction checkpoints paired with the preceding semantic screen in the same workflow recovery scope.", "",
  ].join("\n"), "utf-8");
  return { recovered, total: artifact.entries.length, reportPath };
}

/** One-time companion migration for the pre-cumulative-recovery workflow.
 * Earlier successful finalization checkpoints retain source metadata that an
 * old expansion path could subsequently overwrite. Restore their union to
 * the durable recall corpus so the evidence history can still refer to live
 * classified sources on the next deterministic rebuild. */
export async function restoreRecoveryCorpusFromCheckpoints(workspaceDir: string): Promise<{ restored: number; total: number; reportPath: string }> {
  const root = path.join(workspaceDir, ".malaclaw", "flow", "checkpoints");
  const reportPath = "reports/recovery-corpus-restore.md";
  let names: string[];
  try {
    names = await fs.readdir(root, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("No flow checkpoints are available to restore the recovery corpus.");
    throw error;
  }
  const snapshotFiles = names.filter((name) => name.endsWith("_finalize_evidence_depth/sources/classified_sources.jsonl")).sort();
  const merged = new Map<string, ClassifiedSource>();
  for (const file of snapshotFiles) {
    const sources = parseJsonl<ClassifiedSource>(await fs.readFile(path.join(root, file), "utf-8"));
    for (const source of sources) if (!merged.has(source.id)) merged.set(source.id, source);
  }
  const beforeCurrent = merged.size;
  try {
    const current = parseJsonl<ClassifiedSource>(await fs.readFile(path.join(workspaceDir, "sources", "deduped_sources.jsonl"), "utf-8"));
    // Prefer the latest provider metadata/provenance when the same ID exists.
    for (const source of current) merged.set(source.id, source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "sources", "deduped_sources.jsonl"), toJsonl([...merged.values()]), "utf-8");
  await fs.writeFile(path.join(workspaceDir, reportPath), [
    "# Recovery corpus restore", "",
    `- Finalization checkpoints inspected: ${snapshotFiles.length}`,
    `- Sources recovered from checkpoints: ${beforeCurrent}`,
    `- Durable deduplicated corpus after merge: ${merged.size}`,
    "- Current corpus metadata wins on duplicate source IDs; the next score/classify pass rederives all provisional fields.", "",
  ].join("\n"), "utf-8");
  return { restored: beforeCurrent, total: merged.size, reportPath };
}



/** The one definition of "same text" for excerpt matching. Exported so the
 * certification stage cannot drift from the extraction validator. */
export function normalizeEvidenceText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}
const normalize = normalizeEvidenceText;

function sourceMatchesCell(source: ClassifiedSource, cell: string): boolean {
  const terms = normalize(cell).split(" ").filter((term) => term.length >= 4);
  if (terms.length === 0) return false;
  const text = normalize(`${source.title} ${source.abstract} ${source.topics.join(" ")}`);
  return terms.filter((term) => text.includes(term)).length >= Math.min(2, terms.length);
}

async function readClassified(workspaceDir: string, rel = "sources/classified_sources.jsonl"): Promise<ClassifiedSource[]> {
  return parseJsonl<ClassifiedSource>(await fs.readFile(path.join(workspaceDir, rel), "utf-8"));
}

function unwrapFence(raw: string): { content: string; normalized: boolean } {
  const trimmed = raw.trim();
  const matched = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  return matched ? { content: matched[1]!.trim(), normalized: true } : { content: trimmed, normalized: false };
}

/** Script-selected subset: LQS rank is retained, while every taxonomy cell
 * reserves candidates so an early keyword miss cannot starve deep reading. */
export async function selectSemanticCandidates(
  workspaceDir: string,
): Promise<{ selected: string[]; written: string[] }> {
  const config = await loadProjectConfig(workspaceDir);
  const settings = config.research.semantic_screen;
  const sources = await readClassified(workspaceDir);
  // BEFORE any ranking, and before anything is written: an over-subscribed
  // reserve is a decision someone has to make, not a set of targets to drop
  // quietly at the cap.
  const { reservedIds, excluded } = await reserveForSelector(
    workspaceDir, "semantic_screen", settings.max_candidates);
  const ranked = [...sources].filter((source) => source.citation_depth !== "D")
    .sort((a, b) => b.quality_score - a.quality_score || b.year - a.year);
  const selected = new Map<string, { source: ClassifiedSource; reasons: string[] }>();
  // Reserved targets first, so the ranking spends what is left rather than
  // deciding what is kept.
  const byId = new Map(sources.map((source) => [source.id, source]));
  for (const id of reservedIds) {
    const source = byId.get(id);
    if (source) selected.set(id, { source, reasons: ["reserved target"] });
  }
  // Reserve taxonomy coverage *before* spending the remaining capacity on the
  // global LQS ranking. Filling rank first would make the reserve a no-op at
  // the cap and recreate the exact blind spot this stage is meant to expose.
  for (const cell of config.research.taxonomy) {
    for (const source of ranked.filter((candidate) => sourceMatchesCell(candidate, cell)).slice(0, settings.min_candidates_per_taxonomy_cell)) {
      const current = selected.get(source.id);
      if (current) current.reasons.push(`taxonomy reserve: ${cell}`);
      else if (selected.size < settings.max_candidates) selected.set(source.id, { source, reasons: [`taxonomy reserve: ${cell}`] });
    }
  }
  const excludedIds = new Set(excluded.map((entry) => entry.source_id));
  for (const source of ranked) {
    if (selected.size >= settings.max_candidates) break;
    // A target excluded for a recorded reason does not come back in through
    // the ranking it was excluded from.
    if (excludedIds.has(source.id)) continue;
    const current = selected.get(source.id);
    if (current) current.reasons.push("metadata LQS rank");
    else selected.set(source.id, { source, reasons: ["metadata LQS rank"] });
  }
  const candidates = [...selected.values()].map(({ source, reasons }) => ({
    id: source.id, title: source.title, abstract: source.abstract, year: source.year,
    venue: source.venue, topics: source.topics, quality_score: source.quality_score,
    metadata_depth: source.citation_depth, taxonomy_cells: config.research.taxonomy.filter((cell) => sourceMatchesCell(source, cell)),
    selection_reasons: [...new Set(reasons)],
  })).sort((a, b) => b.quality_score - a.quality_score || b.year - a.year);
  const artifact = SemanticCandidateSet.parse({ version: 1, candidates });
  await fs.mkdir(path.join(workspaceDir, "sources"), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(workspaceDir, SEMANTIC_CANDIDATES_PATH), `${JSON.stringify(artifact, null, 2)}\n`, "utf-8"),
    fs.copyFile(path.join(workspaceDir, "sources", "classified_sources.jsonl"), path.join(workspaceDir, METADATA_CLASSIFIED_PATH)),
  ]);
  await settleSelectorReservation(workspaceDir, "semantic_screen", [...selected.keys()], reservedIds, excluded);
  return { selected: [...selected.keys()], written: [SEMANTIC_CANDIDATES_PATH, METADATA_CLASSIFIED_PATH] };
}

export async function repairSemanticScreen(workspaceDir: string): Promise<{ normalized: boolean; reportPath: string }> {
  const target = path.join(workspaceDir, SEMANTIC_SCREEN_PATH);
  const reportPath = path.join(workspaceDir, "reports", "semantic-screen-repair.md");
  const raw = await fs.readFile(target, "utf-8");
  const { content, normalized } = unwrapFence(raw);
  try {
    const [screen, candidates, config] = await Promise.all([
      Promise.resolve(SemanticScreen.parse(JSON.parse(content))),
      fs.readFile(path.join(workspaceDir, SEMANTIC_CANDIDATES_PATH), "utf-8").then((value) => SemanticCandidateSet.parse(JSON.parse(value))),
      loadProjectConfig(workspaceDir),
    ]);
    const allowed = new Set(candidates.candidates.map((candidate) => candidate.id));
    const seen = new Set<string>();
    for (const screening of screen.screenings) {
      if (!allowed.has(screening.source_id)) throw new Error(`screening names source outside bounded candidate set: ${screening.source_id}`);
      if (seen.has(screening.source_id)) throw new Error(`duplicate screening for source ${screening.source_id}`);
      seen.add(screening.source_id);
      for (const cell of screening.taxonomy_cells) if (!config.research.taxonomy.includes(cell)) throw new Error(`screening names unconfigured taxonomy cell: ${cell}`);
      if (screening.chapter_role === "exclude" && screening.fulltext_priority) throw new Error(`excluded source ${screening.source_id} cannot request full text`);
    }
    if (screen.screenings.length === 0) throw new Error("screening must assess at least one bounded candidate");
    if (normalized) {
      await fs.writeFile(`${target}.pre-normalization.md`, raw, "utf-8");
      await fs.writeFile(target, `${JSON.stringify(screen, null, 2)}\n`, "utf-8");
    }
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, ["# Semantic-screen contract repair", "", "- Status: pass", `- Valid screenings: ${screen.screenings.length}`, `- Full-text priorities: ${screen.screenings.filter((item) => item.fulltext_priority).length}`, `- Envelope normalized: ${normalized ? "yes" : "no"}`, ""].join("\n"), "utf-8");
  } catch (error) {
    const detail = error instanceof z.ZodError
      ? error.issues.slice(0, 8).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
      : error instanceof Error ? error.message.split("\n")[0] : String(error);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, ["# Semantic-screen contract repair", "", "- Status: failed", `- Detail: ${detail}`, "- Required repair: write one JSON object that only screens sources in sources/semantic-screening-candidates.json.", ""].join("\n"), "utf-8");
    throw new Error(`${SEMANTIC_SCREEN_PATH}: invalid semantic-screen contract; see reports/semantic-screen-repair.md`);
  }
  return { normalized, reportPath: "reports/semantic-screen-repair.md" };
}

/** Select only ingested, semantically approved sources for costly claim-level
 * reading. The stage deliberately leaves unapproved sources at C/D later. */
export async function selectSourceEvidenceCandidates(
  workspaceDir: string,
): Promise<{ selected: string[]; written: string[] }> {
  const config = await loadProjectConfig(workspaceDir);
  const { reservedIds, excluded } = await reserveForSelector(
    workspaceDir, "source_evidence", config.research.semantic_screen.max_evidence_sources);
  const [screen, manifestRaw, sources] = await Promise.all([
    fs.readFile(path.join(workspaceDir, SEMANTIC_SCREEN_PATH), "utf-8").then((value) => SemanticScreen.parse(JSON.parse(value))),
    fs.readFile(path.join(workspaceDir, "fulltext", "manifest.json"), "utf-8"),
    readClassified(workspaceDir),
  ]);
  const manifest = JSON.parse(manifestRaw) as { results?: Array<{ sourceId?: string; status?: string; path?: string }> };
  const ingested = new Map((manifest.results ?? []).flatMap((result) => result.status === "ingested" && result.sourceId && result.path ? [[result.sourceId, result.path] as const] : []));
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const excludedIds = new Set(excluded.map((entry) => entry.source_id));
  const eligible = screen.screenings
    .filter((item) => item.fulltext_priority && item.semantic_relevance !== "low" && item.recommended_depth !== "D" && ingested.has(item.source_id))
    .filter((item) => !excludedIds.has(item.source_id));
  // Reserved first, then rank spends what is left. Ordering rank first makes
  // the reserve a no-op at the cap.
  const reservedFirst = new Set(reservedIds.filter((id) => eligible.some((item) => item.source_id === id)));
  const ordered = [
    ...eligible.filter((item) => reservedFirst.has(item.source_id)),
    ...eligible.filter((item) => !reservedFirst.has(item.source_id))
      .sort((a, b) => (a.recommended_depth === "A" ? 0 : 1) - (b.recommended_depth === "A" ? 0 : 1)),
  ];
  const candidates = ordered.slice(0, config.research.semantic_screen.max_evidence_sources).flatMap((screening) => {
    const source = sourceById.get(screening.source_id);
    const fulltext_path = ingested.get(screening.source_id);
    return source && fulltext_path ? [{ id: source.id, title: source.title, recommended_depth: screening.recommended_depth, taxonomy_cells: screening.taxonomy_cells, fulltext_path }] : [];
  });
  await fs.mkdir(path.join(workspaceDir, "sources"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, SOURCE_EVIDENCE_CANDIDATES_PATH), `${JSON.stringify({ version: 1, candidates }, null, 2)}\n`, "utf-8");
  const selected = candidates.map((candidate) => candidate.id);
  // A reserved target that never reached full text cannot be selected here,
  // and that is a fulltext_unavailable outcome rather than a silent drop.
  await settleSelectorReservation(workspaceDir, "source_evidence", selected,
    reservedIds.filter((id) => ingested.has(id)), excluded);
  return { selected, written: [SOURCE_EVIDENCE_CANDIDATES_PATH] };
}

/** Validates semantic extraction without treating the model's assertion as a
 * fact: every packet must target an ingested source and contain a normalized
 * excerpt that is actually present in the retrieved full text. */
export async function repairSourceEvidencePackets(workspaceDir: string): Promise<{ normalized: boolean; reportPath: string }> {
  const target = path.join(workspaceDir, SOURCE_EVIDENCE_PATH);
  const reportPath = path.join(workspaceDir, "reports", "source-evidence-repair.md");
  const raw = await fs.readFile(target, "utf-8");
  const { content, normalized: fenceNormalized } = unwrapFence(raw);
  let normalized = fenceNormalized;
  try {
    const parsed = normalizeSourceEvidencePacketShape(JSON.parse(content));
    normalized ||= parsed.normalized;
    const [packets, candidatesRaw, config] = await Promise.all([
      Promise.resolve(SourceEvidencePackets.parse(parsed.value)),
      fs.readFile(path.join(workspaceDir, SOURCE_EVIDENCE_CANDIDATES_PATH), "utf-8").then((value) => JSON.parse(value) as { candidates?: Array<{ id?: string; title?: string; fulltext_path?: string }> }),
      loadProjectConfig(workspaceDir),
    ]);
    const domain = evidenceDomain(config.research.evidence_domain);
    const candidates = new Map((candidatesRaw.candidates ?? []).flatMap((candidate) => candidate.id && candidate.fulltext_path
      ? [[candidate.id, { path: candidate.fulltext_path, title: candidate.title ?? "" }] as const]
      : []));
    const seen = new Set<string>();
    for (const packet of packets.packets) {
      const candidate = candidates.get(packet.source_id);
      if (!candidate) throw new Error(`packet names source without approved ingested full text: ${packet.source_id}`);
      const rel = candidate.path;
      if (seen.has(packet.source_id)) throw new Error(`duplicate evidence packet for source ${packet.source_id}`);
      seen.add(packet.source_id);
      const fulltext = normalize(await fs.readFile(path.join(workspaceDir, rel), "utf-8"));
      for (const claim of packet.claims) {
        const excerpt = normalize(claim.supporting_excerpt);
        const wordCount = excerpt ? excerpt.split(" ").length : 0;
        if (wordCount < 4) {
          throw new Error(`packet ${packet.source_id} excerpt has ${wordCount} normalized words; use an exact contiguous excerpt of at least 4 words from ${rel}`);
        }
        if (!fulltext.includes(excerpt)) {
          throw new Error(`packet ${packet.source_id} excerpt is not found in ${rel}; copy an exact contiguous excerpt without paraphrasing`);
        }
        if (!isClaimBearingEvidenceExcerpt(claim.supporting_excerpt, candidate.title)) {
          throw new Error(`packet ${packet.source_id} excerpt is bibliographic/provider metadata rather than claim-bearing evidence; select substantive source prose from ${rel}`);
        }
        // Discipline-specific requirements come from the project's declared
        // evidence domain. The default domain adds none: a survey of an
        // unrelated field must not be asked for self-improvement metadata it
        // has no honest value for. See evidence-domains.ts.
        const domainRejection = domain.claimRejection(claim, packet.recommended_depth);
        if (domainRejection) {
          throw new Error(`packet ${packet.source_id} [${domain.id} v${domain.version}] contains ${domainRejection}`);
        }
      }
      const minimum = packet.recommended_depth === "A" ? config.research.semantic_screen.min_supported_claims_for_a : config.research.semantic_screen.min_supported_claims_for_b;
      if (packet.claims.length < minimum) throw new Error(`packet ${packet.source_id} has ${packet.claims.length} supported claims; ${minimum} required for ${packet.recommended_depth}`);
    }
    if (normalized) {
      await fs.writeFile(`${target}.pre-normalization.md`, raw, "utf-8");
      await fs.writeFile(target, `${JSON.stringify(packets, null, 2)}\n`, "utf-8");
    }
    // Deliberately NOT written here: evidence/validated-source-evidence.json.
    // This is a repair pass over one model-authored artifact, run as a
    // validator on a stage that declares neither the semantic screen nor the
    // previous history as inputs. It used to write the cumulative record
    // anyway, catch the missing screen as ENOENT, and still report a pass —
    // which is how an uncertified history reached the drafting stages.
    // Certification is its own stage with its own declared inputs; see
    // evidence-certification.ts.
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, [
      "# Source-evidence contract repair", "",
      "- Status: pass",
      `- Valid source packets: ${packets.packets.length}`,
      `- Envelope normalized: ${normalized ? "yes" : "no"}`,
      "- Scope: this round's packets only. Cumulative certification is performed by",
      "  `longwrite research certify-source-evidence`, which is the only writer of",
      "  evidence/validated-source-evidence.json.", "",
    ].join("\n"), "utf-8");
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, ["# Source-evidence contract repair", "", "- Status: failed", `- Detail: ${detail}`, "- Required repair: create packets only for approved ingested sources and use exact excerpts from their retrieved full text.", ""].join("\n"), "utf-8");
    throw new Error(`${SOURCE_EVIDENCE_PATH}: invalid source-evidence contract; see reports/source-evidence-repair.md`);
  }
  return { normalized, reportPath: "reports/source-evidence-repair.md" };
}

/** Metadata classification is provisional in agentic mode. A/B becomes final
 * only when abstract screening, ingested full text, and validated source
 * evidence agree. C remains available for contextual use. */
/**
 * Finalize the citation depths that are safe to use as corpus evidence.  A
 * section allocation is deliberately optional: corpus gates need finalized
 * depths before an outline exists, whereas a citation plan must be derived
 * from the real outline rather than invented from the corpus alone.
 */
export async function finalizeEvidenceBackedDepth(
  workspaceDir: string,
  opts: { withCitationPlan?: boolean } = {},
): Promise<string[]> {
  const config = await loadProjectConfig(workspaceDir);
  const [metadata, history] = await Promise.all([
    readClassified(workspaceDir, METADATA_CLASSIFIED_PATH),
    readValidatedEvidenceHistory(workspaceDir),
  ]);
  // Certified history is the ONLY source of depth here.
  //
  // Two things used to leak in from the current round. First the raw PACKET,
  // whenever its source id already appeared in history — but sharing a source
  // id is not evidence that the new packet was certified, so a proposal
  // certification had just refused still set the citation depth. Then, after
  // the packet was pinned to the accepted one, the current SCREENING: and
  // depth is read from `screening.recommended_depth`, so re-screening a
  // certified B source as an A protagonist promoted it even when
  // certification rejected that very round. Packet equality is not screening
  // acceptance.
  //
  // Both halves of an entry are therefore the accepted pair, which is the
  // same pair `activeEvidence` below is filtered from. A published depth can
  // never outrun the evidence backing it, because they are one record.
  //
  // A re-screening that SHOULD change depth reaches this through
  // certification, which records the screening it accepted alongside the
  // packet. There is no second path.
  const evidence = new Map(history.entries.map((entry) => [entry.packet.source_id, entry]));
  const finalized = metadata.map((source) => {
    const validated = evidence.get(source.id);
    const screening = validated?.screening;
    const packet = validated?.packet;
    const proposed = screening?.recommended_depth;
    const validSemantic = screening?.semantic_relevance !== "low" && screening?.chapter_role !== "exclude";
    const claims = packet?.claims.length ?? 0;
    const minimumA = config.research.semantic_screen.min_supported_claims_for_a;
    const minimumB = config.research.semantic_screen.min_supported_claims_for_b;
    let citation_depth: CitationDepth = source.citation_depth;
    if (validSemantic && packet && proposed === "A" && claims >= minimumA) citation_depth = "A";
    else if (validSemantic && packet && (proposed === "A" || proposed === "B") && claims >= minimumB) citation_depth = "B";
    else if (source.citation_depth === "A" || source.citation_depth === "B") citation_depth = "C";
    return {
      ...source,
      citation_depth,
      citation_depth_rationale: citation_depth === source.citation_depth
        ? `${source.citation_depth_rationale} Semantic screen and full-text evidence packet satisfied the agentic depth contract.`
        : (citation_depth === "A" || citation_depth === "B")
          ? `${source.citation_depth_rationale} Promoted by a validated semantic screen and exact-excerpt full-text evidence packet.`
          : `${source.citation_depth_rationale} Downgraded from metadata-provisional ${source.citation_depth}: no validated semantic/full-text evidence packet met the agentic A/B contract.`,
    };
  });
  // A real citation plan names the outline's sections.  Initial evidence
  // finalization intentionally precedes outlining so corpus gates can block a
  // doomed run early; that path must not try to manufacture a plan.  The
  // compiler schedules `repair-citation-plan` after outline approval instead.
  const citationPlan = opts.withCitationPlan === false
    ? undefined
    : buildCitationPlan(finalized, await plannedSections(workspaceDir));
  const currentCoreIds = new Set(finalized.filter((source) => source.citation_depth === "A" || source.citation_depth === "B").map((source) => source.id));
  const activeEvidence = ValidatedSourceEvidenceHistory.parse({
    version: 1,
    entries: history.entries.filter((entry) => currentCoreIds.has(entry.packet.source_id)),
  });
  const report = ["# Evidence-backed depth finalization", "", `- Metadata-provisional A/B sources: ${metadata.filter((source) => source.citation_depth === "A" || source.citation_depth === "B").length}`, `- Cumulative validated packets (audit history): ${history.entries.length}`, `- Active validated packets (current A/B corpus): ${activeEvidence.entries.length}`, `- Evidence-backed final A/B sources: ${finalized.filter((source) => source.citation_depth === "A" || source.citation_depth === "B").length}`, "- Rule: A/B requires a validated semantic screen, retrieved full text, and source evidence packet; earlier validated packets remain eligible across recovery rounds, while only current A/B records are citation-ready.", ""];
  // A task workspace contains declared files, not the canonical directory
  // tree. `sources/` and `evidence/` are materialized by our inputs, but a
  // fresh initial finalization has no reason to receive `reports/`.  The
  // canonical CLI happened to have that directory from scaffold; the real
  // task boundary did not, so the final report's ENOENT made an otherwise
  // successful evidence decision look like a worker failure.  Writers own
  // their output directories as well as their files.
  await fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(workspaceDir, "sources", "classified_sources.jsonl"), toJsonl(finalized), "utf-8"),
    fs.writeFile(path.join(workspaceDir, "sources", "bibliography.bib"), writeBibtex(finalized), "utf-8"),
    ...(citationPlan === undefined
      ? []
      : [fs.writeFile(path.join(workspaceDir, "sources", "citation_plan.jsonl"), toJsonl(citationPlan), "utf-8")]),
    fs.writeFile(path.join(workspaceDir, ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH), `${JSON.stringify(activeEvidence, null, 2)}\n`, "utf-8"),
    fs.writeFile(path.join(workspaceDir, "reports", "evidence-depth-finalization.md"), report.join("\n"), "utf-8"),
  ]);
  return [
    "sources/classified_sources.jsonl",
    "sources/bibliography.bib",
    ...(citationPlan === undefined ? [] : ["sources/citation_plan.jsonl"]),
    ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH,
    "reports/evidence-depth-finalization.md",
  ];
}
