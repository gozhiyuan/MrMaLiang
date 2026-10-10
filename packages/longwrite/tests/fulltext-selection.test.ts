import { describe, expect, it } from "vitest";
import { planFulltextSelection } from "../src/lib/research/fulltext-selection.js";
import { CapacityInfeasible, ReservationViolation, type Exclusion } from "../src/lib/research/reservation.js";
import type { ClassifiedSource, CitationDepth } from "../src/lib/research/types.js";

const source = (id: string, depth: CitationDepth): ClassifiedSource => ({
  id, title: id, authors: ["A"], year: 2026, venue: "arXiv", url: "https://example.test",
  abstract: "abstract", source: "arxiv", topics: [], identifiers: { arxiv_id: "2601.00001" },
  quality_score: 0.9, score_rationale: "fixture", citation_depth: depth, citation_depth_rationale: "fixture",
});
const exclude = (id: string): Exclusion => ({
  source_id: id, reason: "outside_revised_scope", detail: "explicit revised scope",
});

describe("fulltext selection preflight", () => {
  for (const depth of ["A", "B", "C", "D"] as const) {
    for (const ordinaryDepth of ["A", "B", "C", "D"] as const) {
      it(`accounts for reserved ${depth} alongside ordinary ${ordinaryDepth} at capacity 1`, () => {
        const sources = [source("reserved", depth), source("ordinary", ordinaryDepth)];
        for (const ordered of [sources, [...sources].reverse()]) {
          expect(planFulltextSelection({ sources: ordered, reservedIds: ["reserved"],
            excluded: [], capacity: 1 }).selected).toEqual(["reserved"]);
        }
      });
    }
  }
  it("deduplicates source slots without dropping multiple target obligations", () => {
    expect(planFulltextSelection({ sources: [source("one", "D")],
      reservedIds: ["one", "one"], excluded: [], capacity: 1 }))
      .toMatchObject({ selected: ["one"], reserved: ["one"] });
  });
  it("accounts for explicit exclusions even if the source is absent", () => {
    const plan = planFulltextSelection({ sources: [source("other", "C")],
      reservedIds: ["excluded"], excluded: [exclude("excluded")], capacity: 1 });
    expect(plan.selected).toEqual(["other"]);
    expect(plan.excluded).toEqual([exclude("excluded")]);
  });
  it("rejects missing obligations rather than substituting an ordinary candidate", () => {
    expect(() => planFulltextSelection({ sources: [source("other", "A")],
      reservedIds: ["missing"], excluded: [], capacity: 1 })).toThrow(ReservationViolation);
  });
  it("rejects capacity infeasibility", () => {
    expect(() => planFulltextSelection({ sources: [source("a", "D"), source("b", "A")],
      reservedIds: ["a", "b"], excluded: [], capacity: 1 })).toThrow(CapacityInfeasible);
  });
  it.each([-1, 1.5, NaN, Infinity])("rejects invalid capacity %s", (capacity) => {
    expect(() => planFulltextSelection({ sources: [], reservedIds: [], excluded: [], capacity }))
      .toThrow(/capacity/);
  });
  it("allows zero capacity without reservations", () => {
    expect(planFulltextSelection({ sources: [source("a", "A")],
      reservedIds: [], excluded: [], capacity: 0 }).selected).toEqual([]);
  });
  it("rejects duplicate source identities instead of fetching twice", () => {
    expect(() => planFulltextSelection({ sources: [source("a", "A"), source("a", "D")],
      reservedIds: [], excluded: [], capacity: 2 })).toThrow(/duplicate source id/);
  });
  it("retains ordinary depth preferences and applies exclusions before fallback", () => {
    const sources = [source("a", "A"), source("d", "D")];
    expect(planFulltextSelection({ sources, reservedIds: [], excluded: [], capacity: 2 }).selected)
      .toEqual(["a"]);
    expect(planFulltextSelection({ sources, reservedIds: [], excluded: [exclude("a")], capacity: 2 }).selected)
      .toEqual(["d"]);
  });
  it("breaks ranking ties by identity, without mutating input order", () => {
    const sources = [source("z", "C"), source("a", "C")];
    expect(planFulltextSelection({ sources, reservedIds: [], excluded: [], capacity: 1 }).selected)
      .toEqual(["a"]);
    expect(sources.map((entry) => entry.id)).toEqual(["z", "a"]);
  });
  it("uses semantic preference for ordinary candidates without displacing obligations", () => {
    const sources = [source("reserved", "D"), source("a", "C"), source("z", "C")];
    expect(planFulltextSelection({ sources, reservedIds: ["reserved"], excluded: [], capacity: 2,
      screenings: new Map([["z", { fulltext_priority: true, semantic_relevance: "high", recommended_depth: "A" }]]),
    }).selected).toEqual(["reserved", "z"]);
  });
});
