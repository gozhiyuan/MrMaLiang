import { expect, it } from "vitest";
import { withFulltextCheckpoints } from "../src/workflow/fulltext-checkpoints.js";

const acquisition = (id: string) => ({ id, owner: "source-curator", when: "needs_sources == 1",
  runtime: "script", outputs: ["fulltext/manifest.json"],
  command: { cmd: "node", args: ["cli.js", "research", "fulltext", ".", "--max-sources", "10", "--no-pdf-download", "--refresh"] } });

it("places a separately committed planner before initial, loop and foreach acquisitions", () => {
  const result = withFulltextCheckpoints({ stages: [acquisition("initial"),
    { id: "repair", type: "loop", stages: [acquisition("recovery")] },
    { id: "items", type: "foreach", steps: [acquisition("item")] }] });
  const stages = result.stages as Array<Record<string, any>>;
  for (const pair of [stages.slice(0, 3), stages[3].stages]) {
    expect(pair).toHaveLength(3);
    expect(pair[0].id).toBe(`${pair[2].id}_selection_plan`);
    expect(pair[0].when).toBe(pair[1].when);
    expect(pair[0].command.args).toContain("fulltext-plan");
    expect(pair[0].command.args).not.toContain("--refresh");
    expect(pair[0].command.args).toContain("--no-pdf-download");
    expect(pair[0].outputs).toEqual(["fulltext/selection-plan.json", "fulltext/acquisition-items.json"]);
    expect(pair[1].foreach).toBe("fulltext/acquisition-items.items");
    expect(pair[1].steps[0].command.args).toContain("fulltext-item");
    expect(pair[1].steps[0].command.args).toContain("{{item.id}}");
    expect(pair[2].command.args).toContain("fulltext-finalize");
  }
  expect(stages[4].steps).toHaveLength(2);
  expect(stages[4].steps[1].command.args).toContain("--require-selection-plan");
});

it("leaves unrelated operations unchanged", () => {
  const stage = { id: "draft", runtime: "codex", outputs: ["paper.md"] };
  expect(withFulltextCheckpoints({ stages: [stage] })).toEqual({ stages: [stage] });
});
