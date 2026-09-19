import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runInit } from "../src/commands/init.js";
import { checkWorkspace } from "../src/commands/plan.js";
import { syncWorkspace } from "../src/lib/sync.js";
import { BRIEF_PATH } from "../src/lib/brief/schema.js";
import { assertWorkspaceSynchronized } from "../src/commands/run.js";

/**
 * "Ready to run" must describe the thing that will run.
 *
 * `check` recompiled a DESIRED workflow in memory and audited that, while
 * `run` executes `malaclaw.yaml` from disk. Nothing compared the two. The
 * manifest was also absent from the bodies the ownership check receives, so
 * it was skipped rather than checked — `findOwnershipConflicts` ignores any
 * file it was given no expected body for.
 *
 * Two consequences, both reproduced here: a manifest can be corrupt and still
 * be approved, and a brief can be edited without syncing while `check` keeps
 * describing the edit as though it were in force. Budget edits make that
 * consequential rather than cosmetic — a lowered ceiling that never reached
 * the manifest launches the old, higher one.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

/** A real initialized, synced, brief-driven workspace. */
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-consistency-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  await syncWorkspace(dir, {});
  return dir;
}

async function editBrief(dir: string, mutate: (brief: Record<string, any>) => void): Promise<void> {
  const file = path.join(dir, BRIEF_PATH);
  const brief = parseYaml(await fs.readFile(file, "utf-8")) as Record<string, any>;
  mutate(brief);
  await fs.writeFile(file, stringifyYaml(brief), "utf-8");
}

describe("R9 — check validates the artifacts run will execute", () => {
  it("approves a freshly synced workspace", async () => {
    const dir = await workspace();

    const result = await checkWorkspace(dir);

    // The guard against a fix that simply always fails.
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("refuses a manifest that is not valid YAML", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, "malaclaw.yaml"), "this: [is not: valid: yaml\n", "utf-8");

    const result = await checkWorkspace(dir);

    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/malaclaw\.yaml/);
  });

  it("refuses a manifest that has been deleted", async () => {
    const dir = await workspace();
    await fs.rm(path.join(dir, "malaclaw.yaml"));

    const result = await checkWorkspace(dir);

    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/malaclaw\.yaml/);
  });

  it("refuses when the brief's topic has changed without a sync", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => { brief.topic = "Retrieval-augmented planning"; });

    const result = await checkWorkspace(dir);

    // `check` used to report ok: true while the on-disk execution config
    // still carried the old topic.
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/malaclaw\.yaml|out of date|stale|sync/i);
  });

  it("refuses when a lowered budget has not reached the manifest", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => { brief.budget = { ...(brief.budget ?? {}), max_recorded_tokens: 100_000 }; });

    const result = await checkWorkspace(dir);

    // The consequential case: approving here launches the previous, higher
    // budget, and the author believes they capped it.
    expect(result.ok).toBe(false);
  });

  it("refuses to run a workspace whose manifest is not what the brief compiles to", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => { brief.budget = { ...(brief.budget ?? {}), max_recorded_tokens: 100_000 }; });

    // The consequence `check` exists to prevent must also be prevented at the
    // point of spending: a lowered ceiling that never reached the manifest
    // must not launch the previous, higher one. This rejects before any
    // MalaClaw process is started.
    await expect(assertWorkspaceSynchronized(dir))
      .rejects.toThrow(/sync|older than|malaclaw\.yaml/i);
  });

  it("lets a synchronized workspace through the same gate", async () => {
    const dir = await workspace();

    await expect(assertWorkspaceSynchronized(dir)).resolves.toBeUndefined();
  });

  it("approves again once the edit has been synced", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => { brief.budget = { ...(brief.budget ?? {}), max_recorded_tokens: 100_000 }; });
    await syncWorkspace(dir, {});

    const result = await checkWorkspace(dir);

    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    // And the lowered ceiling is what the manifest actually carries.
    const manifest = parseYaml(await fs.readFile(path.join(dir, "malaclaw.yaml"), "utf-8")) as any;
    expect(manifest.workflow.run_limits.max_recorded_tokens).toBe(100_000);
  });
});

describe("F9 — synchronization is not the same question as real-paper eligibility", () => {
  /** A seed workspace: an explicit offline rehearsal of the control plane. */
  async function seedWorkspace(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-seed-"));
    dirs.push(dir);
    await runInit(dir, {
      mode: "auto_research_agentic", topic: "Offline review rehearsal",
      researchProvider: "seed", taxonomy: ["memory architecture"],
    });
    await syncWorkspace(dir, {});
    return dir;
  }

  it("lets a synchronized seed rehearsal through the run guard", async () => {
    const dir = await seedWorkspace();

    // `init` prints the dry-run rehearsal as the next step, so the supported
    // offline workflow must actually work. Seed being ineligible as a real
    // paper is not a claim that its generated files are out of date, and the
    // guard's "run sync" remediation cannot fix it.
    await expect(assertWorkspaceSynchronized(dir)).resolves.toBeUndefined();
  });

  it("still reports the seed workspace as ineligible for a real paper", async () => {
    const dir = await seedWorkspace();

    const result = await checkWorkspace(dir);

    // The eligibility judgement is correct and must not be weakened to let
    // the rehearsal run.
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toMatch(/seed|rehearsal/i);
  });

  it("still blocks a seed rehearsal whose manifest is out of date", async () => {
    // The negative control: exempting seed from eligibility must not exempt
    // it from generation consistency.
    const dir = await seedWorkspace();
    await editBrief(dir, (brief) => { brief.budget = { ...(brief.budget ?? {}), max_recorded_tokens: 100_000 }; });

    await expect(assertWorkspaceSynchronized(dir))
      .rejects.toThrow(/sync|older than|malaclaw\.yaml/i);
  });
});

describe("F9 follow-up — synchronization must be positively established", () => {
  /** Overwrite the brief with bytes, bypassing the parse/serialize round-trip. */
  async function writeRawBrief(dir: string, body: string): Promise<void> {
    await fs.writeFile(path.join(dir, BRIEF_PATH), body, "utf-8");
  }

  it("refuses to run when the brief cannot be parsed", async () => {
    const dir = await workspace();
    await writeRawBrief(dir, "version: 1\ntopic: [unterminated\n  budget: {{\n");

    // An empty synchronization list meant "nothing disagrees". It also meant
    // "nothing could be compared": when the brief does not parse there is no
    // desired generation to compare the manifest against, and the previous
    // manifest ran unchallenged.
    await expect(assertWorkspaceSynchronized(dir))
      .rejects.toThrow(/could not be (checked|established)|cannot be compared|project-brief/i);
  });

  it("refuses to run when the brief states an invalid token budget", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => { brief.budget = { ...(brief.budget ?? {}), max_recorded_tokens: -5 }; });

    await expect(assertWorkspaceSynchronized(dir)).rejects.toThrow();
  });

  it("refuses to run when an advanced override makes the configuration invalid", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => {
      brief.advanced = { ...(brief.advanced ?? {}), research: { provider: "not-a-real-provider" } };
    });

    await expect(assertWorkspaceSynchronized(dir)).rejects.toThrow();
  });

  it("does not execute the previous manifest behind a broken brief", async () => {
    // The consequence, stated directly: the manifest on disk is still valid
    // and still runnable. Being unable to check it is not permission to run it.
    const dir = await workspace();
    const manifestBefore = await fs.readFile(path.join(dir, "malaclaw.yaml"), "utf-8");
    await writeRawBrief(dir, "topic: [unterminated\n");

    await expect(assertWorkspaceSynchronized(dir)).rejects.toThrow();
    // Untouched: the guard refuses rather than regenerating or repairing.
    expect(await fs.readFile(path.join(dir, "malaclaw.yaml"), "utf-8")).toBe(manifestBefore);
  });

  it("reports the comparison as established for a workspace that is in sync", async () => {
    const dir = await workspace();

    const result = await checkWorkspace(dir);

    // Positive evidence, not merely the absence of complaints.
    expect(result.synchronization.verified).toBe(true);
    expect(result.synchronization.problems).toEqual([]);
  });

  it("refuses to run when the generated configuration cannot be produced", async () => {
    // The brief PARSES and the workflow compiles, so every earlier guard is
    // satisfied. What fails is generating `longwrite.yaml`: the merged
    // publication constraints are contradictory, and `sync` refuses them.
    // Comparing only the manifest — which these settings do not change — found
    // no drift and called that a verified match, while the configuration on
    // disk was still the previous one.
    const dir = await workspace();
    await editBrief(dir, (brief) => {
      brief.advanced = { ...(brief.advanced ?? {}), publication: { min_pages: 40, page_limit: 20 } };
    });

    await expect(assertWorkspaceSynchronized(dir)).rejects.toThrow(/could not be (generated|compared)|project-brief/i);
  });

  it("does not call synchronization verified when only part of the set was compared", async () => {
    const dir = await workspace();
    await editBrief(dir, (brief) => {
      brief.advanced = { ...(brief.advanced ?? {}), publication: { min_pages: 40, page_limit: 20 } };
    });

    const result = await checkWorkspace(dir);

    expect(result.ok).toBe(false);
    // A partial comparison is not a comparison.
    expect(result.synchronization.verified).toBe(false);
  });

  it("leaves the previous configuration in place rather than running it", async () => {
    const dir = await workspace();
    const configBefore = await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8");
    await editBrief(dir, (brief) => {
      brief.advanced = { ...(brief.advanced ?? {}), publication: { min_pages: 40, page_limit: 20 } };
    });

    await expect(assertWorkspaceSynchronized(dir)).rejects.toThrow();

    expect(await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8")).toBe(configBefore);
  });

  it("reports the comparison as not established when the brief is broken", async () => {
    const dir = await workspace();
    await writeRawBrief(dir, "topic: [unterminated\n");

    const result = await checkWorkspace(dir);

    expect(result.synchronization.verified).toBe(false);
  });
});
