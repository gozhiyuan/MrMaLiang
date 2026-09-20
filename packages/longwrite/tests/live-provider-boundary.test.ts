import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * First boundary of the offline live-shaped acceptance fixture.
 *
 * This deliberately goes through the public `maliang` command, not an
 * in-process provider mock or the seed provider.  The preload replaces all
 * five live literature APIs and every full-text URL, so a test failure cannot
 * be hidden by a successful request to the real internet.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const maliang = path.join(repoRoot, "apps", "maliang", "dist", "cli.js");
const preload = path.join(repoRoot, "packages", "longwrite", "tests", "fixtures", "live-provider-fetch.mjs");
const root = path.join(os.tmpdir(), `maliang-live-provider-${Date.now()}`);

afterAll(async () => { if (!process.env.KEEP_WS) await fs.rm(root, { recursive: true, force: true }); });

function command(args: string[]): Buffer {
  return execFileSync(process.execPath, [maliang, ...args], {
    cwd: repoRoot,
    // NODE_OPTIONS parses whitespace before Node sees the path, so an
    // absolute filesystem path is not safe in a repository whose parent
    // directory contains a space.  A file URL is one argument and preserves
    // the intended preload exactly.
    env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    stdio: "pipe",
    timeout: 120_000,
  });
}

describe("offline live-provider boundary", () => {
  it("retrieves a multi-provider corpus through the public Maliang command without network access", async () => {
    const workspace = path.join(root, "paper");
    command([
      "init", workspace, "--template", "paper.survey",
      "--topic", "A survey of memory architectures for planning agents",
      "--research-paper-profile", "flagship_short_paper",
      "--", "--research-provider", "multi", "--research-workflow-profile", "fast",
      "--research-target-candidates", "120", "--research-query-budget", "1",
      "--research-writing-strategy", "scaffold_then_revise", "--target-length-words", "8000",
    ]);

    // This is the same public proxy an operator uses.  It invokes LongWrite's
    // real recall pipeline, provider fan-out, merge/deduplication and report
    // writing; only HTTP has been replaced by deterministic fixtures.
    command(["writing", "research", "recall", workspace, "--topic", "memory architectures planning agents", "--provider", "multi", "--target-candidates", "120", "--query-budget", "1"]);

    const records = (await fs.readFile(path.join(workspace, "writing", "sources", "deduped_sources.jsonl"), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as { source: string; url: string });
    expect(records.length).toBeGreaterThanOrEqual(120);
    expect(new Set(records.map((record) => record.source))).toEqual(new Set([
      "arxiv", "semantic_scholar", "openalex", "dblp", "crossref",
    ]));
    expect(records.every((record) => record.url.startsWith("https://fixture.paper/") || record.source === "arxiv")).toBe(true);

    // `fulltext` deliberately remains in the engine-shaped fixture below:
    // it must follow classification and semantic selection, rather than a
    // hand-arranged direct command sequence that skips those dependencies.
  }, 180_000);
});
