import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createTaskWorkspace, destroyTaskWorkspace } from "malaclaw/dist/lib/workflow/task-workspace.js";
import { commitEffects, diffTaskWorkspace, validateDiff } from "malaclaw/dist/lib/workflow/effects.js";
import { planFulltextAcquisition, ingestFulltext } from "../src/lib/research/fulltext.js";
import { ingestFulltextItem, finalizeFulltextItems } from "../src/lib/research/fulltext-items.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
const html = `<html><body>${"<p>Full scientific paper content and evaluation methodology.</p>".repeat(100)}</body></html>`;
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-items-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "sources"));
  const sources = ["alpha", "beta"].map((id, i) => ({ id, title: id, authors: ["A"], year: 2026,
    venue: "arXiv", url: "https://example.test", abstract: "paper", source: "arxiv", topics: [],
    quality_score: 0.9, score_rationale: "fixture", citation_depth: "A",
    identifiers: { arxiv_id: `2601.0000${i + 1}` } }));
  await fs.writeFile(path.join(root, "sources/classified_sources.jsonl"), sources.map(source => JSON.stringify(source)).join("\n") + "\n");
  await planFulltextAcquisition(root, { maxSources: 2, allowPdfDownload: false });
  return root;
}
const unit = (id: string) => ({ unitKey: id, reads: ["sources/classified_sources.jsonl", "fulltext/selection-plan.json",
  "fulltext/acquisition-items.json", `fulltext/items/${id}.json`, `fulltext/${id}.md`, `sources/documents/${id}.html`],
  writes: [`fulltext/items/${id}.json`, `fulltext/${id}.md`, `sources/documents/${id}.html`], owns: [] });

it("preserves a committed source across another item's interruption without shared ledger/manifest writes", async () => {
  const root = await setup();
  const first = await createTaskWorkspace(root, unit("alpha"), { invocationId: "first", snapshotId: "plan" });
  try {
    expect((await ingestFulltextItem(first.root, "alpha", async () => new Response(html))).result.status).toBe("ingested");
    const diff = await diffTaskWorkspace(first, unit("alpha"));
    expect(validateDiff(diff, unit("alpha"))).toBeNull();
    await commitEffects(root, first, diff);
  } finally { await destroyTaskWorkspace(first); }
  const second = await createTaskWorkspace(root, unit("beta"), { invocationId: "interrupted", snapshotId: "plan" });
  try {
    expect((await ingestFulltextItem(second.root, "beta", async () => { throw new Error("outage"); })).result.status).toBe("failed");
    expect(validateDiff(await diffTaskWorkspace(second, unit("beta")), unit("beta"))).toBeNull();
    // Lost worker effects: deliberately no commit.
  } finally { await destroyTaskWorkspace(second); }
  const resumed = await createTaskWorkspace(root, unit("alpha"), { invocationId: "resume", snapshotId: "plan" });
  try {
    let calls = 0;
    const receipt = await ingestFulltextItem(resumed.root, "alpha", async () => { calls++; throw new Error("offline"); });
    expect(calls).toBe(0);
    expect(receipt.result.status).toBe("ingested");
  } finally { await destroyTaskWorkspace(resumed); }
  await expect(fs.stat(path.join(root, "fulltext/items/beta.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.stat(path.join(root, "fulltext/manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["catalog", "queue", "unselected"])("refuses %s drift before acquisition", async fault => {
  const root = await setup();
  if (fault === "catalog") await fs.appendFile(path.join(root, "sources/classified_sources.jsonl"), "{}\n");
  if (fault === "queue") {
    const target = path.join(root, "fulltext/acquisition-items.json");
    const queue = JSON.parse(await fs.readFile(target, "utf8"));
    queue.items.reverse();
    await fs.writeFile(target, JSON.stringify(queue));
  }
  let calls = 0;
  await expect(ingestFulltextItem(root, fault === "unselected" ? "other" : "alpha", async () => {
    calls++; return new Response(html);
  })).rejects.toThrow();
  expect(calls).toBe(0);
});

it("refuses a duplicated selection even when both plan projections were altered consistently", async () => {
  const root = await setup();
  const target = path.join(root, "fulltext/selection-plan.json");
  const selection = JSON.parse(await fs.readFile(target, "utf8"));
  selection.selected = ["alpha", "alpha"];
  await fs.writeFile(target, JSON.stringify(selection));
  const queuePath = path.join(root, "fulltext/acquisition-items.json");
  const queue = JSON.parse(await fs.readFile(queuePath, "utf8"));
  queue.selection = selection;
  queue.items = [queue.items[0], queue.items[0]];
  await fs.writeFile(queuePath, JSON.stringify(queue));
  let calls = 0;
  await expect(ingestFulltextItem(root, "alpha", async () => { calls++; return new Response(html); })).rejects.toThrow(/invalid/);
  expect(calls).toBe(0);
});

it.each(["missing", "failed", "stale", "bytes"])("refuses %s item completion before publishing a shared manifest", async fault => {
  const root = await setup();
  await ingestFulltextItem(root, "alpha", async () => new Response(html));
  if (fault !== "missing") await ingestFulltextItem(root, "beta", async () => {
    if (fault === "failed") throw new Error("outage");
    return new Response(html);
  });
  if (fault === "stale") {
    const target = path.join(root, "fulltext/items/beta.json");
    const receipt = JSON.parse(await fs.readFile(target, "utf8"));
    receipt.plan_sha256 = "0".repeat(64);
    await fs.writeFile(target, JSON.stringify(receipt));
  }
  if (fault === "bytes") await fs.writeFile(path.join(root, "fulltext/beta.md"), "altered body");
  await expect(finalizeFulltextItems(root)).rejects.toThrow();
  await expect(fs.stat(path.join(root, "fulltext/manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("publishes a complete manifest only after validating every revision-bound item", async () => {
  const root = await setup();
  await ingestFulltextItem(root, "alpha", async () => new Response(html));
  await ingestFulltextItem(root, "beta", async () => new Response(html));
  const receipts = await finalizeFulltextItems(root);
  const manifest = JSON.parse(await fs.readFile(path.join(root, "fulltext/manifest.json"), "utf8"));
  expect(manifest.results).toEqual(receipts.map(receipt => receipt.result));
  expect(manifest.selection.selected).toEqual(["alpha", "beta"]);
});

it("imports a byte-verified prior batch cache without repeating provider acquisition", async () => {
  const root = await setup();
  await ingestFulltext(root, async () => new Response(html), undefined, { maxSources: 2, allowPdfDownload: false });
  let calls = 0;
  const receipt = await ingestFulltextItem(root, "alpha", async () => { calls++; throw new Error("outage"); });
  expect(calls).toBe(0);
  expect(receipt.result.status).toBe("ingested");
});
