import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { runInit } from "../src/commands/init.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

it.skipIf(process.platform === "win32")("recovers through the public engine after a real kill without replaying a committed source", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fulltext-engine-restart-"));
  roots.push(root);
  const workspace = path.join(root, "paper");
  await runInit(workspace, { mode: "auto_research_agentic", topic: "Source checkpoint fixture", researchProvider: "multi" });
  const manifestPath = path.join(workspace, "malaclaw.yaml");
  const manifest = parse(await fs.readFile(manifestPath, "utf8"));
  const ids = ["fulltext_selection_plan", "fulltext_sources", "fulltext"];
  manifest.workflow.stages = manifest.workflow.stages.filter((stage: { id: string }) => ids.includes(stage.id));
  // The selected stages run real scripts and need no model worker.
  manifest.workflow.runtime_policy.primary = "dry-run";
  expect(manifest.workflow.stages.map((stage: { id: string }) => stage.id)).toEqual(ids);
  for (const stage of manifest.workflow.stages) {
    if (stage.command) stage.command.cmd = process.execPath;
    for (const step of stage.steps ?? []) if (step.command) step.command.cmd = process.execPath;
  }
  await fs.writeFile(manifestPath, stringify(manifest));
  const sources = ["alpha", "beta"].map((id, i) => ({ id, title: id, authors: ["A"], year: 2026,
    venue: "arXiv", url: "https://example.test", abstract: "fixture", source: "arxiv", topics: [],
    quality_score: 0.9, score_rationale: "fixture", citation_depth: "A", identifiers: { arxiv_id: `2601.0000${i + 1}` } }));
  await fs.writeFile(path.join(workspace, "sources/classified_sources.jsonl"), sources.map(source => JSON.stringify(source)).join("\n") + "\n");
  const malaclawRoot = process.env.MALACLAW_SOURCE_DIR
    ? path.resolve(process.env.MALACLAW_SOURCE_DIR)
    : fileURLToPath(new URL("../../../.dependencies/MalaClaw", import.meta.url));
  const cli = path.join(malaclawRoot, "dist", "cli.js");
  const preload = fileURLToPath(new URL("./fixtures/fulltext-item-fetch.mjs", import.meta.url));
  const log = path.join(root, "calls.log"), ready = path.join(root, "ready");
  const env = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    FULLTEXT_FIXTURE_LOG: log, FULLTEXT_FIXTURE_READY: ready, FULLTEXT_FIXTURE_PAUSE: "yes" };
  const child = spawn(process.execPath, [cli, "flow", "run"], { cwd: workspace, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", killed = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  void exited.catch(() => {});
  try {
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (await fs.stat(ready).then(() => true, () => false)) break;
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) throw new Error(`Source worker never reached kill boundary:\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const state = JSON.parse(await fs.readFile(path.join(workspace, ".malaclaw/flow/state.json"), "utf8"));
    expect(state.units["fulltext_sources.acquire[alpha]"].status).toBe("succeeded");
    // The identity the kill leaves on the lease must already be recorded.
    const lease = JSON.parse(await fs.readFile(path.join(workspace, ".malaclaw/leases/fulltext_sources.acquire[beta].json"), "utf8"));
    expect(state.units["fulltext_sources.acquire[beta]"].invocationId).toBe(lease.invocation_id);
    killed = lease.invocation_id;
  } finally {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await exited;
  }
  const run = (args: string[]) => {
    try {
      return execFileSync(process.execPath, [cli, "flow", ...args], { cwd: workspace,
        env: { ...env, FULLTEXT_FIXTURE_PAUSE: "no" }, stdio: "pipe", timeout: 30_000 });
    } catch (error) {
      const result = error as { stdout?: Buffer; stderr?: Buffer };
      const state = JSON.parse(readFileSync(path.join(workspace, ".malaclaw/flow/state.json"), "utf8"));
      const failures = Object.entries(state.units).map(([key, unit]) => `${key}: ${(unit as { lastError?: string }).lastError ?? ""}`).join("\n");
      throw new Error(`Public flow ${args.join(" ")} failed:\n${result.stdout?.toString()}\n${result.stderr?.toString()}\n${failures}`);
    }
  };
  run(["recover-orphan", "--yes"]);
  run(["resume"]);
  // The killed request may have reached the provider. Recovery stops on that
  // exact attempt and names the command an operator uses after inspecting it.
  let stop = "";
  try { run(["run"]); } catch (error) { stop = (error as Error).message; }
  expect(stop).toContain(`reconcile-attempt fulltext_sources.acquire[beta] --invocation ${killed}`);
  run(["reconcile-attempt", "fulltext_sources.acquire[beta]", "--invocation", killed, "--not-applied",
    "--reason", "fixture worker killed before its isolated workspace committed", "--yes"]);
  run(["run"]);
  const final = JSON.parse(await fs.readFile(path.join(workspace, ".malaclaw/flow/state.json"), "utf8"));
  expect(final.status).toBe("completed");
  expect(final.units["fulltext_sources.acquire[alpha]"].attempts).toBe(1);
  // The lost attempt is counted, not erased.
  expect(final.units["fulltext_sources.acquire[beta]"].attempts).toBe(2);
  const calls = (await fs.readFile(log, "utf8")).trim().split("\n");
  expect(calls.filter(id => id === "alpha")).toHaveLength(1);
  // At-least-once, not exactly-once: the uncertain request is repeated only
  // after reconciliation.
  expect(calls.filter(id => id === "beta")).toHaveLength(2);
  const acquired = JSON.parse(await fs.readFile(path.join(workspace, "fulltext/manifest.json"), "utf8"));
  expect(acquired.results.map((result: { sourceId: string }) => result.sourceId)).toEqual(["alpha", "beta"]);
}, 60_000);
