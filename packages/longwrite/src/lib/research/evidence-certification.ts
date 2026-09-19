import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { loadProjectConfig } from "../project-config.js";
import { evidenceDomain, type EvidenceDomain } from "./evidence-domains.js";
import {
  ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH,
  SEMANTIC_SCREEN_PATH,
  SOURCE_EVIDENCE_CANDIDATES_PATH,
  SOURCE_EVIDENCE_PATH,
  SemanticScreen,
  SourceEvidencePackets,
  VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH,
  type EvidenceCertificationPolicy,
  ValidatedSourceEvidenceHistory,
  type ValidatedSourceEvidenceEntry,
  isClaimBearingEvidenceExcerpt,
  normalizeEvidenceText,
  readValidatedEvidenceHistory,
} from "./semantic-screen.js";

/**
 * Deterministic certification of model-authored evidence.
 *
 * The model writes ONE artifact: `evidence/source-packets.json`. It proposes
 * evidence; it never certifies it. This module is the only writer of the
 * durable cumulative record, and it re-derives every acceptance decision from
 * the retrieved full text rather than trusting the extraction stage's own
 * validator run.
 *
 * Why this exists as a separate stage: the previous design let the extraction
 * stage's validator write the cumulative history as a side effect of a
 * *repair* pass. That validator read artifacts the stage never declared
 * (semantic screening, previous history), swallowed their absence as ENOENT,
 * and still wrote a "pass" report. A stage can only be held to a contract it
 * declares, so certification gets its own stage with its inputs named.
 */

export const SOURCE_EVIDENCE_CERTIFICATION_REPORT = "reports/source-evidence-certification.md";
export const SOURCE_EVIDENCE_CERTIFICATION_STATUS = "reports/source-evidence-certification.json";

export type CertificationStatus = "certified" | "insufficient_evidence";

export type CertificationResult = {
  status: CertificationStatus;
  /** Packets certified from this round's `evidence/source-packets.json`. */
  certifiedThisRound: number;
  /** Packets this round proposed that certification refused, with reasons. */
  rejectedThisRound: Array<{ source_id: string; reason: string }>;
  /** Entries carried forward from earlier rounds. */
  carriedForward: number;
  /** Carried entries whose full text changed but whose excerpts still match. */
  refreshed: number;
  /** Carried entries re-verified because the certification policy changed. */
  recertifiedUnderNewPolicy: number;
  /** Carried entries dropped because their source text no longer supports them. */
  invalidated: Array<{ source_id: string; reason: string }>;
  /** Pre-provenance entries retained without re-verification (legacy runs). */
  unverifiedLegacy: number;
  total: number;
  written: string[];
};

async function sha256(absolutePath: string): Promise<string> {
  return crypto.createHash("sha256").update(await fs.readFile(absolutePath)).digest("hex");
}

/**
 * Check one packet's claims against one concrete full text.
 *
 * Returns the first reason the packet cannot be certified, or undefined. This
 * is the single definition of "supported by the retrieved text" — the
 * extraction validator and this certifier must never be able to disagree.
 */
export function packetRejectionReason(
  packet: {
    source_id: string;
    recommended_depth: "A" | "B" | "C";
    claims: Array<{ supporting_excerpt: string; later_use?: string; cross_task_transfer?: string; meta_improvement?: string }>;
  },
  normalizedFulltext: string,
  sourceTitle: string,
  minimums: { a: number; b: number },
  fulltextLabel: string,
  domain: EvidenceDomain,
): string | undefined {
  for (const claim of packet.claims) {
    const excerpt = normalizeEvidenceText(claim.supporting_excerpt);
    const wordCount = excerpt ? excerpt.split(" ").length : 0;
    if (wordCount < 4) {
      return `excerpt has ${wordCount} normalized words; an exact contiguous excerpt of at least 4 words from ${fulltextLabel} is required`;
    }
    if (!normalizedFulltext.includes(excerpt)) {
      return `excerpt is not present in ${fulltextLabel}; excerpts must be copied exactly, without paraphrasing`;
    }
    if (!isClaimBearingEvidenceExcerpt(claim.supporting_excerpt, sourceTitle)) {
      return `excerpt is bibliographic/provider metadata rather than claim-bearing evidence from ${fulltextLabel}`;
    }
    const domainRejection = domain.claimRejection(claim, packet.recommended_depth);
    if (domainRejection) return `[${domain.id} v${domain.version}] ${domainRejection}`;
  }
  // Domain claim rejections are raised per claim above, so that a claim-level
  // reason names the first offending claim rather than the packet as a whole.
  // Only the depth minimum is left to check.
  const minimum = packet.recommended_depth === "A" ? minimums.a : packet.recommended_depth === "B" ? minimums.b : 1;
  if (packet.claims.length < minimum) {
    return `${packet.claims.length} supported claims; ${minimum} required for depth ${packet.recommended_depth}`;
  }
  return undefined;
}

/**
 * The part of the contract that does not depend on the retrieved text.
 *
 * Domain-required claim fields and the A/B claim minimums are properties of
 * the packet alone, so a carried entry can still be re-judged against a
 * changed policy when its cached full text has been pruned. Certifying such
 * an entry unchecked is what let a tightened domain inherit evidence it would
 * have refused.
 */
export function policyRejectionReason(
  packet: {
    recommended_depth: "A" | "B" | "C";
    claims: Array<{ later_use?: string; cross_task_transfer?: string; meta_improvement?: string }>;
  },
  minimums: { a: number; b: number },
  domain: EvidenceDomain,
): string | undefined {
  for (const claim of packet.claims) {
    const domainRejection = domain.claimRejection(claim, packet.recommended_depth);
    if (domainRejection) return `[${domain.id} v${domain.version}] ${domainRejection}`;
  }
  const minimum = packet.recommended_depth === "A" ? minimums.a : packet.recommended_depth === "B" ? minimums.b : 1;
  if (packet.claims.length < minimum) {
    return `${packet.claims.length} supported claims; ${minimum} required for depth ${packet.recommended_depth}`;
  }
  return undefined;
}

/** Read a required certification input, failing with the artifact named. */
async function readRequired(workspaceDir: string, rel: string): Promise<string> {
  try {
    return await fs.readFile(path.join(workspaceDir, rel), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${rel} is required to certify source evidence but is missing; certification cannot pass without it`);
    }
    throw error;
  }
}

/**
 * Certify this round's packets and merge them into the durable history.
 *
 * Failure semantics: nothing is written unless every check passes, so a failed
 * certification leaves the previous validated history exactly as it was. An
 * empty result is not a failure — it is an honest `insufficient_evidence`
 * status, because the alternative is pressuring the extractor to invent
 * claims so a gate stops complaining.
 */
export async function certifyValidatedEvidence(workspaceDir: string): Promise<CertificationResult> {
  const config = await loadProjectConfig(workspaceDir);
  const minimums = {
    a: config.research.semantic_screen.min_supported_claims_for_a,
    b: config.research.semantic_screen.min_supported_claims_for_b,
  };
  const domain = evidenceDomain(config.research.evidence_domain);

  const [packetsRaw, candidatesRaw, screenRaw] = await Promise.all([
    readRequired(workspaceDir, SOURCE_EVIDENCE_PATH),
    readRequired(workspaceDir, SOURCE_EVIDENCE_CANDIDATES_PATH),
    // Declared as a required input and read as one. The previous
    // implementation caught this file's absence and still reported a pass.
    readRequired(workspaceDir, SEMANTIC_SCREEN_PATH),
  ]);

  const packets = SourceEvidencePackets.parse(JSON.parse(packetsRaw));
  const screen = SemanticScreen.parse(JSON.parse(screenRaw));
  const candidatesDoc = JSON.parse(candidatesRaw) as { candidates?: Array<{ id?: string; title?: string; fulltext_path?: string }> };
  const candidates = new Map((candidatesDoc.candidates ?? []).flatMap((candidate) =>
    candidate.id && candidate.fulltext_path
      ? [[candidate.id, { path: candidate.fulltext_path, title: candidate.title ?? "" }] as const]
      : []));
  const screeningById = new Map(screen.screenings.map((item) => [item.source_id, item]));

  // A malformed history is a hard stop, never an empty start: silently
  // restarting from zero is how a recovery round erases validated work.
  const history = await readValidatedEvidenceHistory(workspaceDir);

  const certifiedAt = new Date().toISOString();
  // The acceptance contract this round judges by. Stamped onto every entry it
  // certifies so a later round can tell whether the rules have moved, instead
  // of inferring "still valid" from an unchanged file hash.
  const policy: EvidenceCertificationPolicy = {
    domain_id: domain.id,
    domain_version: domain.version,
    min_supported_claims_for_a: minimums.a,
    min_supported_claims_for_b: minimums.b,
  };
  const certifiedUnderCurrentPolicy = (recorded: EvidenceCertificationPolicy | undefined): boolean =>
    recorded !== undefined
    && recorded.domain_id === policy.domain_id
    && recorded.domain_version === policy.domain_version
    && recorded.min_supported_claims_for_a === policy.min_supported_claims_for_a
    && recorded.min_supported_claims_for_b === policy.min_supported_claims_for_b;
  const describePolicy = (recorded: EvidenceCertificationPolicy | undefined): string =>
    recorded === undefined
      ? "an unrecorded policy (pre-policy run)"
      : `${recorded.domain_id} v${recorded.domain_version} (A>=${recorded.min_supported_claims_for_a}, B>=${recorded.min_supported_claims_for_b})`;

  const merged = new Map<string, ValidatedSourceEvidenceEntry>();
  const invalidated: CertificationResult["invalidated"] = [];
  let refreshed = 0;
  let recertifiedUnderNewPolicy = 0;
  let unverifiedLegacy = 0;

  // 1. Carry earlier rounds forward, re-verifying anything whose source text
  //    has changed underneath it. Evidence is only as good as the text it
  //    was read from.
  for (const entry of history.entries) {
    const recordedPath = entry.provenance?.fulltext_path ?? candidates.get(entry.packet.source_id)?.path;
    if (!recordedPath) {
      // No text to re-read: a pre-provenance entry whose source is no longer
      // in the bounded workset. That is a reason this entry cannot be
      // re-verified against its excerpts — it is NOT a reason to stop asking
      // whether the packet satisfies the contract in force now. The claim
      // fields a domain requires, and the minimum a depth needs, are
      // properties of the packet alone, so a tightened policy still applies.
      //
      // The sibling branch below (text recorded but missing) already did this
      // check; skipping it here let the oldest, least verifiable entries be
      // the only ones exempt from current policy.
      if (!certifiedUnderCurrentPolicy(entry.provenance?.policy)) {
        const policyReason = policyRejectionReason(entry.packet, minimums, domain);
        if (policyReason) {
          invalidated.push({
            source_id: entry.packet.source_id,
            reason: `certified under ${describePolicy(entry.provenance?.policy)} with no recorded full text to re-verify, and it does not satisfy the current ${describePolicy(policy)}: ${policyReason}`,
          });
          continue;
        }
      }
      unverifiedLegacy += 1;
      merged.set(entry.packet.source_id, entry);
      continue;
    }
    let digest: string;
    let text: string;
    try {
      const absolute = path.join(workspaceDir, recordedPath);
      [digest, text] = await Promise.all([sha256(absolute), fs.readFile(absolute, "utf-8")]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // The retrieved file is gone (a pruned workspace, a rotated cache).
      // The evidence was certified once against real text; keep it and say so
      // rather than deleting an earlier round's validated work.
      //
      // The text is unavailable, but the packet is not: domain-required claim
      // fields and the depth minimums can still be re-judged. Under a changed
      // policy that check is the only thing standing between a tightened
      // contract and evidence it would have refused, so it runs here too.
      if (!certifiedUnderCurrentPolicy(entry.provenance?.policy)) {
        const policyReason = policyRejectionReason(entry.packet, minimums, domain);
        if (policyReason) {
          invalidated.push({
            source_id: entry.packet.source_id,
            reason: `certified under ${describePolicy(entry.provenance?.policy)}, and its full text is no longer present to re-verify against the current ${describePolicy(policy)}: ${policyReason}`,
          });
          continue;
        }
      }
      unverifiedLegacy += entry.provenance ? 0 : 1;
      merged.set(entry.packet.source_id, entry);
      continue;
    }
    // Both halves of "still certified" must hold: the same text, AND the same
    // contract judging it. Comparing only the digest is what carried entries
    // across a policy change unexamined.
    const textUnchanged = entry.provenance !== undefined && entry.provenance.fulltext_sha256 === digest;
    const policyUnchanged = certifiedUnderCurrentPolicy(entry.provenance?.policy);
    if (textUnchanged && policyUnchanged) {
      merged.set(entry.packet.source_id, entry);
      continue;
    }
    const title = candidates.get(entry.packet.source_id)?.title ?? "";
    const reason = packetRejectionReason(entry.packet, normalizeEvidenceText(text), title, minimums, recordedPath, domain);
    if (reason) {
      invalidated.push({
        source_id: entry.packet.source_id,
        reason: textUnchanged
          ? `certified under ${describePolicy(entry.provenance?.policy)} and does not satisfy the current ${describePolicy(policy)}: ${reason}`
          : `source text changed and no longer supports the packet: ${reason}`,
      });
      continue;
    }
    if (entry.provenance && !textUnchanged) refreshed += 1;
    if (textUnchanged && !policyUnchanged) recertifiedUnderNewPolicy += 1;
    merged.set(entry.packet.source_id, {
      ...entry,
      provenance: { fulltext_path: recordedPath, fulltext_sha256: digest, certified_at: certifiedAt, policy },
    });
  }

  // 2. Certify this round. Every packet is re-read against the retrieved text
  //    here; the extraction stage's own validator result is not evidence.
  const rejectedThisRound: CertificationResult["rejectedThisRound"] = [];
  let certifiedThisRound = 0;
  const seen = new Set<string>();
  for (const packet of packets.packets) {
    if (seen.has(packet.source_id)) {
      rejectedThisRound.push({ source_id: packet.source_id, reason: "duplicate packet for the same source in one round" });
      continue;
    }
    seen.add(packet.source_id);
    const candidate = candidates.get(packet.source_id);
    if (!candidate) {
      rejectedThisRound.push({ source_id: packet.source_id, reason: `not an approved candidate with ingested full text in ${SOURCE_EVIDENCE_CANDIDATES_PATH}` });
      continue;
    }
    const screening = screeningById.get(packet.source_id);
    if (!screening) {
      rejectedThisRound.push({ source_id: packet.source_id, reason: `no semantic screening in ${SEMANTIC_SCREEN_PATH} to record alongside the evidence` });
      continue;
    }
    const absolute = path.join(workspaceDir, candidate.path);
    let digest: string;
    let text: string;
    try {
      [digest, text] = await Promise.all([sha256(absolute), fs.readFile(absolute, "utf-8")]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      rejectedThisRound.push({ source_id: packet.source_id, reason: `declared full text ${candidate.path} is not present in the workspace` });
      continue;
    }
    const reason = packetRejectionReason(packet, normalizeEvidenceText(text), candidate.title, minimums, candidate.path, domain);
    if (reason) {
      rejectedThisRound.push({ source_id: packet.source_id, reason });
      continue;
    }
    certifiedThisRound += 1;
    merged.set(packet.source_id, {
      screening,
      packet,
      provenance: { fulltext_path: candidate.path, fulltext_sha256: digest, certified_at: certifiedAt, policy },
    });
  }

  const carriedForward = merged.size - certifiedThisRound;
  // Parse before writing: a structurally invalid history must never become
  // canonical, and the previous file must survive the attempt.
  const artifact = ValidatedSourceEvidenceHistory.parse({ version: 1, entries: [...merged.values()] });
  const status: CertificationStatus = artifact.entries.length === 0 ? "insufficient_evidence" : "certified";

  await Promise.all([
    fs.mkdir(path.join(workspaceDir, "evidence"), { recursive: true }),
    fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true }),
  ]);
  const target = path.join(workspaceDir, VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH);
  const staging = `${target}.certifying`;
  await fs.writeFile(staging, `${JSON.stringify(artifact, null, 2)}\n`, "utf-8");
  await fs.rename(staging, target);

  const summary = {
    version: 1,
    status,
    certified_this_round: certifiedThisRound,
    carried_forward: carriedForward,
    refreshed_after_source_change: refreshed,
    recertified_after_policy_change: recertifiedUnderNewPolicy,
    certification_policy: policy,
    unverified_legacy_entries: unverifiedLegacy,
    rejected_this_round: rejectedThisRound,
    invalidated_by_source_change: invalidated,
    total_validated_sources: artifact.entries.length,
    evidence_domain: { id: domain.id, version: domain.version },
    certified_at: certifiedAt,
  };
  await fs.writeFile(path.join(workspaceDir, SOURCE_EVIDENCE_CERTIFICATION_STATUS), `${JSON.stringify(summary, null, 2)}\n`, "utf-8");

  const lines = [
    "# Source-evidence certification", "",
    `- Status: ${status}`,
    `- Certified this round: ${certifiedThisRound}`,
    `- Carried forward from earlier rounds: ${carriedForward}`,
    `- Re-verified after the source text changed: ${refreshed}`,
    `- Re-verified after the certification policy changed: ${recertifiedUnderNewPolicy}`,
    `- Retained without provenance (pre-certification runs): ${unverifiedLegacy}`,
    `- Total validated sources: ${artifact.entries.length}`,
    `- Evidence domain: ${domain.id} v${domain.version} (${domain.title})`,
    "",
  ];
  if (rejectedThisRound.length > 0) {
    lines.push("## Refused this round", "");
    for (const item of rejectedThisRound) lines.push(`- ${item.source_id}: ${item.reason}`);
    lines.push("");
  }
  if (invalidated.length > 0) {
    lines.push("## Invalidated because the underlying source changed", "");
    for (const item of invalidated) lines.push(`- ${item.source_id}: ${item.reason}`);
    lines.push("");
  }
  if (status === "insufficient_evidence") {
    lines.push(
      "## Insufficient evidence", "",
      "No source has a validated evidence packet. This is a truthful outcome, not a",
      "failure to fix by loosening the contract: the corpus recovery loop should run,",
      "and if it cannot find supportable sources the run must stop before drafting",
      "rather than cite sources nothing was read from.", "",
    );
  }
  await fs.writeFile(path.join(workspaceDir, SOURCE_EVIDENCE_CERTIFICATION_REPORT), lines.join("\n"), "utf-8");

  return {
    status,
    certifiedThisRound,
    rejectedThisRound,
    carriedForward,
    refreshed,
    recertifiedUnderNewPolicy,
    invalidated,
    unverifiedLegacy,
    total: artifact.entries.length,
    written: [VALIDATED_SOURCE_EVIDENCE_HISTORY_PATH, SOURCE_EVIDENCE_CERTIFICATION_STATUS, SOURCE_EVIDENCE_CERTIFICATION_REPORT],
  };
}

/**
 * The explicit stop before drafting.
 *
 * Certification stays advisory so the bounded recovery loop gets its rounds.
 * This gate is where "we never found supportable evidence" becomes a refusal
 * to continue, with the reason named.
 */
export async function assertEvidenceSufficiency(workspaceDir: string): Promise<{ total: number; reportPath: string }> {
  const history = await readValidatedEvidenceHistory(workspaceDir);
  const reportPath = "reports/evidence-sufficiency.md";
  const active = await fs.readFile(path.join(workspaceDir, ACTIVE_VALIDATED_SOURCE_EVIDENCE_PATH), "utf-8")
    .then((value) => ValidatedSourceEvidenceHistory.parse(JSON.parse(value)).entries.length)
    .catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return 0; throw error; });
  await fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true });
  const ok = active > 0;
  await fs.writeFile(path.join(workspaceDir, reportPath), [
    "# Evidence sufficiency", "",
    `- Status: ${ok ? "pass" : "insufficient_evidence"}`,
    `- Citable validated sources: ${active}`,
    `- Cumulative validated sources (including archived): ${history.entries.length}`,
    "",
    ...(ok ? [] : [
      "No citable source carries a validated evidence packet after bounded recovery.",
      "Drafting is refused: a manuscript written here would cite sources no claim was",
      "read from. Supported next actions: widen the search plan or taxonomy, allow more",
      "full-text retrieval, lower the paper's evidence-depth target, or supply references",
      "directly. Do not relax the excerpt contract to get past this gate.", "",
    ]),
  ].join("\n"), "utf-8");
  if (!ok) {
    throw new Error("insufficient_evidence: no citable source has a validated evidence packet; see reports/evidence-sufficiency.md");
  }
  return { total: active, reportPath };
}
