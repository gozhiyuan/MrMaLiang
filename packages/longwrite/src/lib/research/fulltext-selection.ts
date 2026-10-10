import { assertAccounting, planCapacity, type Exclusion } from "./reservation.js";
import type { ClassifiedSource } from "./types.js";
import { z } from "zod";
import { ExclusionReason } from "./targets.js";

export const FULLTEXT_SELECTION_PATH = "fulltext/selection-plan.json";
export class FulltextCheckpointInvalid extends Error {
  constructor(message: string) { super(message); this.name = "FulltextCheckpointInvalid"; }
}
export const FulltextSelectionRevision = z.object({
  version: z.literal(1),
  selected: z.array(z.string().min(1)), reserved: z.array(z.string().min(1)),
  excluded: z.array(z.object({ source_id: z.string().min(1), reason: ExclusionReason, detail: z.string() }).strict()),
  capacity: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  input_sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((plan, ctx) => {
  const selected = new Set(plan.selected);
  const reserved = new Set(plan.reserved);
  const excluded = new Set(plan.excluded.map(entry => entry.source_id));
  if (selected.size !== plan.selected.length || reserved.size !== plan.reserved.length
    || excluded.size !== plan.excluded.length) ctx.addIssue({ code: "custom", message: "Duplicate fulltext plan identity" });
  if (plan.selected.length > plan.capacity) ctx.addIssue({ code: "custom", message: "Fulltext plan exceeds capacity" });
  if (plan.reserved.some(id => !selected.has(id)) || plan.selected.some(id => excluded.has(id)))
    ctx.addIssue({ code: "custom", message: "Fulltext reservation accounting is inconsistent" });
});
export type FulltextSelectionRevision = z.infer<typeof FulltextSelectionRevision>;

export type FulltextScreening = {
  fulltext_priority: boolean;
  semantic_relevance: "high" | "medium" | "low";
  recommended_depth: "A" | "B" | "C" | "D";
};

export type FulltextSelectionPlan = {
  selected: string[];
  reserved: string[];
  excluded: Exclusion[];
  capacity: number;
};

/** Pure preflight. Reservations are obligations, depth is a preference.
 * No acquisition may start until the complete selection is accounted for.
 * Selection is not certification: fetching a D source grants no evidence rank.
 */
export function planFulltextSelection(input: {
  sources: readonly ClassifiedSource[];
  reservedIds: readonly string[];
  excluded: readonly Exclusion[];
  capacity: number;
  screenings?: ReadonlyMap<string, FulltextScreening>;
}): FulltextSelectionPlan {
  if (!Number.isSafeInteger(input.capacity) || input.capacity < 0) {
    throw new Error("fulltext_ingest capacity must be a nonnegative safe integer");
  }
  const ids = new Set<string>();
  for (const source of input.sources) {
    if (ids.has(source.id)) throw new Error(`fulltext_ingest duplicate source id: ${source.id}`);
    ids.add(source.id);
  }
  const excludedIds = new Set(input.excluded.map((entry) => entry.source_id));
  const reserved = [...new Set(input.reservedIds)].filter((id) => !excludedIds.has(id));
  planCapacity({ selector: "fulltext_ingest", reserved, capacity: input.capacity, enforce: true });
  const reservedSet = new Set(reserved);
  const depthRank = { A: 0, B: 1, C: 2, D: 3 };
  const semanticRank = (source: ClassifiedSource): number => {
    const screen = input.screenings?.get(source.id);
    if (!screen?.fulltext_priority || screen.semantic_relevance === "low") return 0;
    return (screen.semantic_relevance === "high" ? 8 : 4)
      + (screen.recommended_depth === "A" ? 2 : screen.recommended_depth === "B" ? 1 : 0);
  };
  const accessRank = (source: ClassifiedSource): number =>
    source.identifiers?.arxiv_id ? 2 : source.links?.open_access_pdf ? 1 : 0;
  const ranked = [...input.sources].filter((source) => !excludedIds.has(source.id)).sort((a, b) =>
    semanticRank(b) - semanticRank(a)
    || accessRank(b) - accessRank(a)
    || depthRank[a.citation_depth] - depthRank[b.citation_depth]
    || b.quality_score - a.quality_score
    || a.id.localeCompare(b.id));
  const ordinary = ranked.filter((source) => !reservedSet.has(source.id));
  const stronger = ordinary.filter((source) => source.citation_depth !== "D");
  const hasStronger = ranked.some((source) => source.citation_depth !== "D");
  const selected = [
    ...ranked.filter((source) => reservedSet.has(source.id)),
    ...(hasStronger ? stronger : ordinary),
  ].slice(0, input.capacity).map((source) => source.id);
  assertAccounting({
    selector: "fulltext_ingest", reservedIn: [...new Set(input.reservedIds)],
    selected, excluded: [...input.excluded],
  });
  return { selected, reserved, excluded: input.excluded.map((entry) => ({ ...entry })), capacity: input.capacity };
}
