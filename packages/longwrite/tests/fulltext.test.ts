import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ingestFulltext, htmlToText, planFulltextAcquisition } from "../src/lib/research/fulltext.js";
import { TargetRecord, writeTargets } from "../src/lib/research/targets.js";
import { createTaskWorkspace, destroyTaskWorkspace } from "malaclaw/dist/lib/workflow/task-workspace.js";
import { commitEffects, diffTaskWorkspace, validateDiff } from "malaclaw/dist/lib/workflow/effects.js";
import { stageOperationContract } from "../src/workflow/operation-contracts.js";

const tempDirs: string[] = [];
async function makeWorkspace(sources: object[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-fulltext-"));
  tempDirs.push(dir);
  await fs.mkdir(path.join(dir, "sources"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "sources", "classified_sources.jsonl"),
    sources.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf-8",
  );
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const source = (id: string, depth: string, arxivId?: string, openAccessPdf?: string) => ({
  id, title: `Paper ${id}`, authors: ["A"], year: 2026, venue: "arXiv", url: "https://x",
  abstract: "a", source: "arxiv", topics: [], quality_score: 0.9, score_rationale: "r",
  citation_depth: depth, identifiers: arxivId ? { arxiv_id: arxivId } : {},
  ...(openAccessPdf ? { links: { open_access_pdf: openAccessPdf } } : {}),
});

const paperHtml = `<html><body><nav>skip</nav><h1>Title</h1>${"<p>Real paper prose. </p>".repeat(200)}</body></html>`;

describe("fulltext ingestion", () => {
  it("commits planning through task isolation and rematerializes it for acquisition", async () => {
    const ws = await makeWorkspace([source("planned", "A", "2601.00001v1")]);
    const contract = (operation: string) => {
      const effects = stageOperationContract({ command: { cmd: "node", args: ["cli.js", "research", operation, "."] } });
      return { unitKey: operation, reads: effects.reads ?? [], writes: [], owns: effects.owns ?? [] };
    };
    const planning = contract("fulltext-plan");
    const task = await createTaskWorkspace(ws, planning, { invocationId: "plan", snapshotId: "plan-inputs" });
    try {
      await planFulltextAcquisition(task.root);
      await expect(fs.stat(path.join(ws, "fulltext/selection-plan.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const diff = await diffTaskWorkspace(task, planning);
      expect(validateDiff(diff, planning)).toBeNull();
      await commitEffects(ws, task, diff);
    } finally { await destroyTaskWorkspace(task); }
    const acquisition = contract("fulltext");
    const next = await createTaskWorkspace(ws, acquisition, { invocationId: "fetch", snapshotId: "accepted-plan" });
    try {
      let calls = 0;
      await ingestFulltext(next.root, async () => { calls++; return new Response(paperHtml); }, undefined, { requireSelectionPlan: true });
      expect(calls).toBe(1);
      const diff = await diffTaskWorkspace(next, acquisition);
      expect(validateDiff(diff, acquisition)).toBeNull();
      await commitEffects(ws, next, diff);
    } finally { await destroyTaskWorkspace(next); }
    expect(JSON.parse(await fs.readFile(path.join(ws, "fulltext/manifest.json"), "utf8")).selection.selected).toEqual(["planned"]);
  });

  it("plans without acquisition and consumes the exact revision before fetching", async () => {
    const ws = await makeWorkspace([source("planned", "A", "2601.00001v1")]);
    const plan = await planFulltextAcquisition(ws);
    expect(plan.selected).toEqual(["planned"]);
    await expect(fs.stat(path.join(ws, "fulltext/manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
    let calls = 0;
    const result = await ingestFulltext(ws, async () => { calls++; return new Response(paperHtml); }, undefined, { requireSelectionPlan: true });
    expect(calls).toBe(1);
    expect(result.selected).toEqual(plan.selected);
  });

  it.each(["missing", "malformed", "selection", "policy", "source"])("rejects a %s plan before any provider call", async fault => {
    const ws = await makeWorkspace([source("planned", "A", "2601.00001v1")]);
    const plan = await planFulltextAcquisition(ws);
    const target = path.join(ws, "fulltext/selection-plan.json");
    if (fault === "missing") await fs.rm(target);
    if (fault === "malformed") await fs.writeFile(target, "{}");
    if (fault === "selection") await fs.writeFile(target, JSON.stringify({ ...plan, selected: [] }));
    if (fault === "source") await fs.writeFile(path.join(ws, "sources/classified_sources.jsonl"), JSON.stringify(source("planned", "A", "2601.00002v1")) + "\n");
    let calls = 0;
    await expect(ingestFulltext(ws, async () => { calls++; return new Response(paperHtml); }, undefined,
      { requireSelectionPlan: true, ...(fault === "policy" ? { allowPdfDownload: false } : {}) })).rejects.toThrow(/plan/);
    expect(calls).toBe(0);
    await expect(fs.stat(path.join(ws, "fulltext/manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reuses only revision-bound byte-verified fulltext during a provider outage", async () => {
    const ws = await makeWorkspace([source("cached", "A", "2601.00001v1")]);
    const first = await ingestFulltext(ws, async () => new Response(paperHtml));
    let calls = 0;
    const second = await ingestFulltext(ws, async () => { calls++; throw new Error("offline"); });
    expect(calls).toBe(0);
    expect(second.results[0]).toMatchObject({ status: "ingested", acquisition: first.results[0].acquisition });
    const manifest = JSON.parse(await fs.readFile(path.join(ws, "fulltext/manifest.json"), "utf8"));
    expect(manifest.selection).toMatchObject({ version: 1, selected: ["cached"], capacity: 6 });
    expect(manifest.selection.input_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes the selection revision without reacquiring unchanged source bytes after reranking", async () => {
    const item = source("cached", "A", "2601.00001v1");
    const ws = await makeWorkspace([item]);
    await ingestFulltext(ws, async () => new Response(paperHtml));
    const first = JSON.parse(await fs.readFile(path.join(ws, "fulltext/manifest.json"), "utf8"));
    await fs.writeFile(path.join(ws, "sources/classified_sources.jsonl"),
      JSON.stringify({ ...item, citation_depth: "B", quality_score: 0.8 }) + "\n");
    let calls = 0;
    await ingestFulltext(ws, async () => { calls++; throw new Error("offline"); });
    const second = JSON.parse(await fs.readFile(path.join(ws, "fulltext/manifest.json"), "utf8"));
    expect(calls).toBe(0);
    expect(second.selection.input_sha256).not.toBe(first.selection.input_sha256);
    expect(second.results[0].acquisition).toEqual(first.results[0].acquisition);
  });

  it.each(["text", "raw", "legacy", "policy", "identity"])("does not reuse a %s-stale acquisition", async (fault) => {
    const item = source("cached", "A", "2601.00001v1");
    const ws = await makeWorkspace([item]);
    await ingestFulltext(ws, async () => new Response(paperHtml));
    if (fault === "text") await fs.writeFile(path.join(ws, "fulltext/cached.md"), "corrupted");
    if (fault === "raw") await fs.writeFile(path.join(ws, "sources/documents/cached.html"), "corrupted");
    if (fault === "legacy") {
      const manifest = JSON.parse(await fs.readFile(path.join(ws, "fulltext/manifest.json"), "utf8"));
      delete manifest.results[0].acquisition;
      await fs.writeFile(path.join(ws, "fulltext/manifest.json"), JSON.stringify(manifest));
    }
    if (fault === "identity") await fs.writeFile(path.join(ws, "sources/classified_sources.jsonl"),
      JSON.stringify({ ...item, identifiers: { arxiv_id: "2601.00002v1" } }) + "\n");
    let calls = 0;
    const result = await ingestFulltext(ws, async () => { calls++; return new Response(paperHtml); }, undefined,
      fault === "policy" ? { allowPdfDownload: false } : {});
    expect(calls).toBe(1);
    expect(result.results[0].detail).not.toMatch(/^cached:/);
  });

  it("rejects source path traversal before network or artifact writes", async () => {
    const ws = await makeWorkspace([source("../outside", "A", "2601.00001v1")]);
    let calls = 0;
    await expect(ingestFulltext(ws, async () => { calls++; return new Response(paperHtml); }))
      .rejects.toThrow("Unsafe fulltext source id");
    expect(calls).toBe(0);
    await expect(fs.access(path.join(ws, "fulltext"))).rejects.toThrow();
  });

  it("never treats a manifest path as permission to read outside owned source paths", async () => {
    const ws = await makeWorkspace([source("cached", "A", "2601.00001v1")]);
    await ingestFulltext(ws, async () => new Response(paperHtml));
    const manifest = JSON.parse(await fs.readFile(path.join(ws, "fulltext/manifest.json"), "utf8"));
    manifest.results[0].sourcePath = "../private.html";
    await fs.writeFile(path.join(ws, "fulltext/manifest.json"), JSON.stringify(manifest));
    let calls = 0;
    await ingestFulltext(ws, async () => { calls++; return new Response(paperHtml); });
    expect(calls).toBe(1);
  });

  it("reserves depth-D targets before applying generic depth preferences", async () => {
    const ws = await makeWorkspace([
      source("ordinary", "A", "2601.00001v1"),
      source("reserved", "D", "2601.00002v1"),
    ]);
    await writeTargets(ws, [TargetRecord.parse({
      target_key: "landmark:reserved", source_id: "reserved",
      status: "identity_verified", reserved: true,
    })]);
    const calls: string[] = [];
    const result = await ingestFulltext(ws, async (url) => {
      calls.push(url);
      return new Response(paperHtml);
    }, undefined, { maxSources: 1 });
    expect(result.selected).toEqual(["reserved"]);
    expect(result.results[0]).toMatchObject({ sourceId: "reserved", status: "ingested" });
    expect(calls).toEqual(["https://arxiv.org/html/2601.00002v1"]);
  });

  it("rejects a missing reserved source before fetching or writing fulltext", async () => {
    const ws = await makeWorkspace([source("ordinary", "A", "2601.00001v1")]);
    await writeTargets(ws, [TargetRecord.parse({
      target_key: "landmark:missing", source_id: "missing",
      status: "identity_verified", reserved: true,
    })]);
    let calls = 0;
    await expect(ingestFulltext(ws, async () => {
      calls += 1;
      return new Response(paperHtml);
    })).rejects.toThrow(/missing/);
    expect(calls).toBe(0);
    await expect(fs.access(path.join(ws, "fulltext"))).rejects.toThrow();
  });

  it("uses one acquisition slot for two targets resolving to the same source", async () => {
    const ws = await makeWorkspace([source("shared", "D", "2601.00001v1")]);
    await writeTargets(ws, ["first", "second"].map((key) => TargetRecord.parse({
      target_key: `landmark:${key}`, source_id: "shared", status: "identity_verified", reserved: true,
    })));
    let calls = 0;
    const result = await ingestFulltext(ws, async () => {
      calls += 1;
      return new Response(paperHtml);
    }, undefined, { maxSources: 1 });
    expect(result.selected).toEqual(["shared"]);
    expect(calls).toBe(1);
    expect(JSON.parse(await fs.readFile(path.join(ws, "research", "target-ledger.json"), "utf-8")).targets)
      .toHaveLength(2);
  });

  it("creates explicitly labelled local evidence documents for the seed provider only", async () => {
    const ws = await makeWorkspace([{
      ...source("seed-demo", "A"),
      source: "seed",
      abstract: "A deterministic seed abstract about memory and planning. ".repeat(4),
    }]);
    const { results } = await ingestFulltext(ws, async () => {
      throw new Error("seed ingestion must not make network requests");
    });
    expect(results[0]).toMatchObject({ sourceId: "seed-demo", status: "ingested" });
    const text = await fs.readFile(path.join(ws, "fulltext", "seed-demo.md"), "utf-8");
    expect(text).toContain("development fixture; not an external publication");
    expect(text).toContain("Synthetic metadata-grounded excerpt");
  });

  it("ingests core sources via arXiv HTML, skips no-id, records failures", async () => {
    const ws = await makeWorkspace([
      source("core-a", "A", "2601.00001v1"),
      source("core-noid", "A"),
      source("core-dead", "B", "2601.00002v1"),
      source("shallow-d", "D", "2601.00003v1"), // ineligible depth
    ]);
    const fetchImpl = (async (url: string) => {
      if (url.includes("2601.00001")) return new Response(paperHtml, { status: 200 });
      return new Response("nope", { status: 404 });
    }) as typeof fetch;

    const { results } = await ingestFulltext(ws, fetchImpl);
    const byId = Object.fromEntries(results.map((r) => [r.sourceId, r]));
    expect(byId["core-a"].status).toBe("ingested");
    expect(byId["core-noid"].status).toBe("skipped");
    expect(byId["core-dead"].status).toBe("failed");
    expect(byId["shallow-d"]).toBeUndefined();

    const text = await fs.readFile(path.join(ws, "fulltext", "core-a.md"), "utf-8");
    expect(text).toContain("Real paper prose.");
    expect(text).not.toContain("<p>");
    const report = await fs.readFile(path.join(ws, "reports", "fulltext.md"), "utf-8");
    expect(report).toContain("Ingested: 1 · skipped: 1 · failed: 1");
    expect(report).toContain("verified arXiv endpoints first");
    const manifest = JSON.parse(await fs.readFile(path.join(ws, "fulltext", "manifest.json"), "utf-8"));
    expect(manifest.results).toHaveLength(3);
  });

  it("never throws on total failure and rejects short abs-page shells", async () => {
    const ws = await makeWorkspace([source("core-a", "A", "2601.00001v1")]);
    const fetchImpl = (async () => new Response("<html>abs page</html>", { status: 200 })) as typeof fetch;
    const { results } = await ingestFulltext(ws, fetchImpl);
    expect(results[0].status).toBe("failed");
    expect(htmlToText("<b>x</b>").length).toBeLessThan(2000);
  });

  it("uses ranked C candidates when a live-style corpus has no A/B sources", async () => {
    const ws = await makeWorkspace([
      source("candidate-c", "C", "2601.00001v1"),
      source("background-d", "D", "2601.00002v1"),
    ]);
    const fetchImpl = (async (url: string) => new Response(
      url.includes("2601.00001") ? paperHtml : "not found",
      { status: url.includes("2601.00001") ? 200 : 404 },
    )) as typeof fetch;
    const { results } = await ingestFulltext(ws, fetchImpl, undefined, { maxSources: 1 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ sourceId: "candidate-c", status: "ingested" });
  });

  it("prioritizes an accessible arXiv record over an inaccessible higher-depth record", async () => {
    const ws = await makeWorkspace([
      source("publisher-b", "A"),
      source("arxiv-c", "C", "2601.00001v1"),
    ]);
    const fetchImpl = (async (url: string) => new Response(
      url.includes("2601.00001") ? paperHtml : "not found",
      { status: url.includes("2601.00001") ? 200 : 404 },
    )) as typeof fetch;
    const { results } = await ingestFulltext(ws, fetchImpl, undefined, { maxSources: 1 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ sourceId: "arxiv-c", status: "ingested" });
  });

  it("prioritizes a verified arXiv endpoint over an open-access metadata link", async () => {
    const ws = await makeWorkspace([
      source("landing-page-b", "B", undefined, "https://publisher.example.test/article/123"),
      source("arxiv-c", "C", "2601.00001v1"),
    ]);
    const fetchImpl = (async (url: string) => new Response(
      url.includes("2601.00001") ? paperHtml : "not found",
      { status: url.includes("2601.00001") ? 200 : 404 },
    )) as typeof fetch;
    const { results } = await ingestFulltext(ws, fetchImpl, undefined, { maxSources: 1 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ sourceId: "arxiv-c", status: "ingested" });
  });

  it("uses a linked open-access PDF when HTML is unavailable and an extractor exists", async () => {
    const ws = await makeWorkspace([source("pdf-only", "A", undefined, "https://example.test/paper.pdf")]);
    const fetchImpl = (async (url: string) => new Response(new Uint8Array([1, 2, 3]), {
      status: url.endsWith(".pdf") ? 200 : 404,
    })) as typeof fetch;
    const extractor = async () => "Extracted PDF evidence. ".repeat(150);
    const { results } = await ingestFulltext(ws, fetchImpl, extractor);
    expect(results[0]).toMatchObject({ sourceId: "pdf-only", status: "ingested", detail: "https://example.test/paper.pdf" });
    await expect(fs.readFile(path.join(ws, "fulltext", "pdf-only.md"), "utf-8")).resolves.toContain("Format: pdf");
  });

  it("resolves a provider open-access landing page to its linked PDF", async () => {
    const ws = await makeWorkspace([source("landing", "C", undefined, "https://repository.example.test/record/42")]);
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/record/42")) return new Response('<html><body><a href="/record/42/download/paper.pdf">Download</a></body></html>', { status: 200, headers: { "content-type": "text/html" } });
      if (url.endsWith("/record/42/download/paper.pdf")) return new Response(new Uint8Array([37, 80, 68, 70, 45]), { status: 200, headers: { "content-type": "application/pdf" } });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const extractor = async () => "Resolved PDF full text. ".repeat(150);
    const { results } = await ingestFulltext(ws, fetchImpl, extractor);
    expect(results[0]).toMatchObject({ sourceId: "landing", status: "ingested", detail: "https://repository.example.test/record/42/download/paper.pdf" });
  });
});
