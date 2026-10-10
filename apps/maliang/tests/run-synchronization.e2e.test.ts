import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { afterAll, describe, expect, it } from "vitest";

/**
 * `maliang run` must never execute a configuration it could not confirm.
 *
 * Through the public CLI, because that is where the consequence lives: the
 * guard runs inside the LongWrite subprocess, and what an operator sees is
 * whether the engine started. Each case here was reproduced as a run that
 * reached MalaClaw with the PREVIOUS generated configuration after `check`
 * had already rejected the brief.
 *
 * The decisive assertion is not the exit code — it is the absence of
 * "Validating MalaClaw workflow" from the output, which is the first thing
 * printed once execution begins.
 */

// Each case starts three real CLIs (init, sync and run). Five seconds is a
// unit-test default, not a reliable integration deadline under parallel load.
// Bound the children too: spawnSync prevents Vitest interrupting a hung CLI.
const SUBPROCESS_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 3 * SUBPROCESS_TIMEOUT_MS + 10_000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = path.join(root, "apps", "maliang", "dist", "cli.js");
const run = (args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" });

const temporaryRoot = path.join(os.tmpdir(), `maliang-run-sync-e2e-${Date.now()}`);
afterAll(async () => { await fs.rm(temporaryRoot, { recursive: true, force: true }); });

/** A seed workspace: the supported offline rehearsal, initialized and synced. */
async function rehearsal(name: string): Promise<string> {
  const dir = path.join(temporaryRoot, name);
  await fs.mkdir(temporaryRoot, { recursive: true });
  const init = run(["init", dir, "--template", "paper.survey", "--topic", "Offline review rehearsal", "--", "--research-provider", "seed"]);
  expect(init.status, `init failed: ${init.stderr}`).toBe(0);
  const sync = run(["sync", dir]);
  expect(sync.status, `sync failed: ${sync.stderr}`).toBe(0);
  return dir;
}

async function editBrief(dir: string, mutate: (brief: Record<string, any>) => void): Promise<void> {
  const file = path.join(dir, "writing", "project-brief.yaml");
  const brief = parse(await fs.readFile(file, "utf8")) as Record<string, any>;
  mutate(brief);
  await fs.writeFile(file, stringify(brief), "utf8");
}

describe("maliang run refuses a workspace it cannot confirm", () => {
  it("does not start the engine when the generated configuration cannot be produced", async () => {
    const dir = await rehearsal("contradictory-publication");
    // Individually valid numbers that contradict each other once merged, so
    // the brief parses, the workflow compiles, and only `longwrite.yaml`
    // generation fails. The manifest is unaffected by these settings, so a
    // manifest-only comparison saw no drift at all.
    await editBrief(dir, (brief) => {
      brief.advanced = { ...(brief.advanced ?? {}), publication: { min_pages: 40, page_limit: 20 } };
    });

    const result = run(["run", dir, "--runtime", "dry-run"]);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain("Validating MalaClaw workflow");
  }, TEST_TIMEOUT_MS);

  it("does not start the engine when the brief cannot be parsed", async () => {
    const dir = await rehearsal("unparseable-brief");
    await fs.writeFile(path.join(dir, "writing", "project-brief.yaml"), "topic: [unterminated\n", "utf8");

    const result = run(["run", dir, "--runtime", "dry-run"]);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain("Validating MalaClaw workflow");
  }, TEST_TIMEOUT_MS);

  it("still starts the engine for a synchronized seed rehearsal", async () => {
    // The guard against a fix that simply refuses everything: `init` prints
    // this dry-run command as the next step, so it has to work.
    const dir = await rehearsal("synchronized");

    const result = run(["run", dir, "--runtime", "dry-run"]);

    expect(`${result.stdout}${result.stderr}`).toContain("Validating MalaClaw workflow");
  }, TEST_TIMEOUT_MS);
});
