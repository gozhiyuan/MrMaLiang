import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import { parseJsonl } from "./jsonl.js";
import { reserveForSelector, settleSelectorReservation } from "./reservation.js";
import type { ClassifiedSource } from "./types.js";
import { SemanticScreen, SEMANTIC_SCREEN_PATH } from "./semantic-screen.js";
import { planFulltextSelection, FulltextSelectionRevision, FulltextCheckpointInvalid, FULLTEXT_SELECTION_PATH, type FulltextScreening } from "./fulltext-selection.js";
import { acquisitionInputDigest, assertFulltextSourceId, fulltextDigest, reusableFulltext, revisionDigest,
  FULLTEXT_ACQUISITION_VERSION, type AcquisitionBinding } from "./fulltext-provenance.js";

/** Full-text ingestion for core sources (citation depth A, then B up to the
 *  cap). Strategy is HTML-first: arXiv's HTML rendering, then ar5iv, then an
 *  open-access PDF. PDF extraction uses the optional system `pdftotext`
 *  binary, so the report remains honest when a host has no extractor.
 *  Failures are per-source and never fail the stage — the report says
 *  exactly what was ingested vs skipped, so reviewers know the evidence
 *  depth instead of assuming it. */

export type FulltextFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type PdfTextExtractor = (pdf: Buffer, sourceId: string, workspaceDir: string) => Promise<string | null>;
export type FulltextOptions = {
  maxSources?: number;
  allowPdfDownload?: boolean;
  refresh?: boolean;
  requireSelectionPlan?: boolean;
};

export type FulltextResult = {
  sourceId: string;
  status: "ingested" | "skipped" | "failed";
  detail: string;
  path?: string;
  sourcePath?: string;
  sha256?: string;
  chars?: number;
  acquisition?: AcquisitionBinding;
};

const MAX_SOURCES = 6;
const MAX_CHARS = 60_000;
const TIMEOUT_MS = 30_000;
const execFileAsync = promisify(execFile);

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(nav|header|footer)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type CandidateUrl = { url: string; kind: "html" | "pdf" | "open_access" };

function candidateUrls(source: ClassifiedSource, allowPdfDownload: boolean): CandidateUrl[] {
  const arxivId = source.identifiers?.arxiv_id;
  const candidates: CandidateUrl[] = [];
  if (arxivId) {
    const bare = arxivId.replace(/v\d+$/, "");
    candidates.push(
      { url: `https://arxiv.org/html/${arxivId}`, kind: "html" },
      { url: `https://arxiv.org/html/${bare}`, kind: "html" },
      { url: `https://ar5iv.org/abs/${bare}`, kind: "html" },
      ...(allowPdfDownload ? [{ url: `https://arxiv.org/pdf/${bare}`, kind: "pdf" } satisfies CandidateUrl] : []),
    );
  }
  // Provider fields named `open_access_pdf` are frequently publisher or
  // repository landing pages. Treat them as an access lead, not as a trusted
  // PDF MIME type: the resolver below first handles a direct PDF, then an
  // HTML full-text page, then a bounded set of linked download URLs.
  if (allowPdfDownload && source.links?.open_access_pdf) candidates.push({ url: source.links.open_access_pdf, kind: "open_access" });
  return candidates;
}

type ExtractedContent = { text: string; raw: string | Buffer; extension: "html" | "pdf" };

/** Seed is a deterministic CI/demo provider, not a publication source. Give
 * it a clearly labelled local document so the same evidence-index and
 * citation-locator path can be tested without network access. Live providers
 * never take this branch: they must yield real HTML/PDF text or be reported as
 * skipped/failed. */
async function ingestSeedMetadataDocument(
  workspaceDir: string,
  source: ClassifiedSource,
): Promise<FulltextResult> {
  const rel = `fulltext/${source.id}.md`;
  const sourceRel = `sources/documents/${source.id}.seed.json`;
  const excerpt = [
    `# ${source.title}`,
    "",
    "Source: deterministic LongWrite seed corpus (development fixture; not an external publication)",
    "Format: seed-metadata",
    "",
    "---",
    "",
    "## Synthetic metadata-grounded excerpt",
    "",
    source.abstract,
    "",
    "This local fixture exists only to exercise LongWrite's evidence packet, citation locator, and dry-run contracts without asserting that the text is a retrieved paper.",
    "",
  ].join("\n");
  await fs.mkdir(path.join(workspaceDir, "sources", "documents"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, rel), excerpt, "utf-8");
  const raw = `${JSON.stringify(source, null, 2)}\n`;
  await fs.writeFile(path.join(workspaceDir, sourceRel), raw, "utf-8");
  return {
    sourceId: source.id,
    status: "ingested",
    detail: "deterministic seed metadata excerpt (development fixture; not external full text)",
    path: rel,
    sourcePath: sourceRel,
    sha256: crypto.createHash("sha256").update(raw).digest("hex"),
    chars: excerpt.length,
  };
}

async function fetchText(fetchImpl: FulltextFetch, url: string): Promise<ExtractedContent | null> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const body = await response.text();
    const text = htmlToText(body);
    // Under ~2k chars is an abs page or an error shell, not a paper.
    return text.length >= 2_000 ? { text, raw: body, extension: "html" } : null;
  } catch {
    return null;
  }
}

async function extractPdfWithPdftotext(pdf: Buffer, sourceId: string, workspaceDir: string): Promise<string | null> {
  const safeId = sourceId.replace(/[^A-Za-z0-9._-]/g, "_");
  const tempPath = path.join(workspaceDir, "fulltext", `.extract-${safeId}-${Date.now()}.pdf`);
  try {
    await fs.writeFile(tempPath, pdf);
    const { stdout } = await execFileAsync("pdftotext", ["-layout", tempPath, "-"], {
      maxBuffer: MAX_CHARS * 4,
      timeout: TIMEOUT_MS,
    });
    const text = stdout.trim();
    return text.length >= 2_000 ? text : null;
  } catch {
    return null;
  } finally {
    await fs.rm(tempPath, { force: true });
  }
}

async function fetchPdfText(
  fetchImpl: FulltextFetch,
  extractor: PdfTextExtractor,
  url: string,
  sourceId: string,
  workspaceDir: string,
): Promise<ExtractedContent | null> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const raw = Buffer.from(await response.arrayBuffer());
    const text = await extractor(raw, sourceId, workspaceDir);
    return text ? { text, raw, extension: "pdf" } : null;
  } catch {
    return null;
  }
}

function linkedDownloadUrls(html: string, baseUrl: string): string[] {
  const seen = new Set<string>();
  for (const match of html.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)) {
    try {
      const url = new URL(match[1]!, baseUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      if (!/(\.pdf(?:$|[?#])|\/download(?:$|[/?#])|article\/download|attachment)/i.test(url.pathname + url.search)) continue;
      seen.add(url.toString());
    } catch {
      // An invalid link on a landing page is not an ingestion failure.
    }
  }
  return [...seen].slice(0, 3);
}

async function fetchOpenAccessText(
  fetchImpl: FulltextFetch,
  extractor: PdfTextExtractor,
  url: string,
  sourceId: string,
  workspaceDir: string,
): Promise<{ extracted: ExtractedContent; resolvedUrl: string } | null> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const raw = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") ?? "";
    // Some repositories omit a useful MIME type; try the extractor first
    // unless the response positively identifies itself as HTML/text.
    if (/pdf/i.test(contentType) || raw.subarray(0, 4).toString("ascii") === "%PDF" || !/(html|text\/)/i.test(contentType)) {
      const text = await extractor(raw, sourceId, workspaceDir);
      if (text) return { extracted: { text, raw, extension: "pdf" }, resolvedUrl: url };
    }
    const html = raw.toString("utf-8");
    const text = htmlToText(html);
    if (text.length >= 2_000) return { extracted: { text, raw: html, extension: "html" }, resolvedUrl: url };
    for (const downloadUrl of linkedDownloadUrls(html, url)) {
      const downloaded = await fetchPdfText(fetchImpl, extractor, downloadUrl, sourceId, workspaceDir);
      if (downloaded) return { extracted: downloaded, resolvedUrl: downloadUrl };
    }
    return null;
  } catch {
    return null;
  }
}

async function prepareFulltextSelection(workspaceDir: string, opts: FulltextOptions) {
  const raw = await fs.readFile(path.join(workspaceDir, "sources", "classified_sources.jsonl"), "utf-8");
  const sources = parseJsonl<ClassifiedSource>(raw);
  for (const source of sources) assertFulltextSourceId(source.id);
  // Before ranking, and before a byte is fetched.
  const { reservedIds, excluded } = await reserveForSelector(
    workspaceDir, "fulltext_ingest", opts.maxSources ?? MAX_SOURCES);
  // Agentic semantic screening is optional. When present and already
  // validated, it decides *which* bounded sources deserve deep reading;
  // access rank still breaks ties so the retrieval budget is not spent on
  // unreadable publisher landing pages when an equivalent candidate is open.
  let screenings = new Map<string, FulltextScreening>();
  try {
    const screen = SemanticScreen.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, SEMANTIC_SCREEN_PATH), "utf-8")));
    screenings = new Map(screen.screenings.map((item) => [item.source_id, item]));
  } catch {
    // Stable V2 and pre-screen workspaces retain the original metadata order.
  }
  const selection = planFulltextSelection({
    sources, reservedIds, excluded, screenings, capacity: opts.maxSources ?? MAX_SOURCES,
  });
  const selectionRevision = FulltextSelectionRevision.parse({ version: 1, ...selection,
    input_sha256: revisionDigest({ sources, reservedIds, excluded,
      screenings: [...screenings].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      capacity: selection.capacity, allowPdfDownload: opts.allowPdfDownload !== false,
      acquisition_version: FULLTEXT_ACQUISITION_VERSION }) });
  return { sources, reservedIds, excluded, selection, selectionRevision };
}

/** One source's effects only: no selector, shared manifest or target-ledger
 * mutation. The caller supplies the source from a validated committed plan. */
export async function acquireFulltextSource(workspaceDir: string, source: ClassifiedSource,
  fetchImpl: FulltextFetch = fetch, pdfExtractor: PdfTextExtractor = extractPdfWithPdftotext,
  opts: FulltextOptions = {}, cached?: FulltextResult): Promise<FulltextResult> {
  assertFulltextSourceId(source.id);
  await fs.mkdir(path.join(workspaceDir, "fulltext"), { recursive: true });
  if (!opts.refresh && cached?.status === "ingested" && cached.path && cached.sourcePath
    && await reusableFulltext(workspaceDir, source, opts.allowPdfDownload !== false, cached))
    return { ...cached, detail: `cached: ${cached.detail}` };
  if (source.source === "seed") {
    const seeded = await ingestSeedMetadataDocument(workspaceDir, source);
    seeded.acquisition = { version: 1,
      input_sha256: acquisitionInputDigest(source, opts.allowPdfDownload !== false),
      text_sha256: fulltextDigest(await fs.readFile(path.join(workspaceDir, seeded.path!))) };
    return seeded;
  }
  const urls = candidateUrls(source, opts.allowPdfDownload !== false);
  if (urls.length === 0) return { sourceId: source.id, status: "skipped", detail: "no arXiv id or open-access PDF link" };
  for (const candidate of urls) {
    const resolved = candidate.kind === "open_access"
      ? await fetchOpenAccessText(fetchImpl, pdfExtractor, candidate.url, source.id, workspaceDir) : null;
    const extracted = resolved?.extracted ?? (candidate.kind === "html"
      ? await fetchText(fetchImpl, candidate.url)
      : candidate.kind === "pdf" ? await fetchPdfText(fetchImpl, pdfExtractor, candidate.url, source.id, workspaceDir) : null);
    if (!extracted) continue;
    const resolvedUrl = resolved?.resolvedUrl ?? candidate.url;
    const rel = `fulltext/${source.id}.md`;
    const clipped = extracted.text.slice(0, MAX_CHARS);
    const sourceRel = `sources/documents/${source.id}.${extracted.extension}`;
    await fs.mkdir(path.join(workspaceDir, "sources", "documents"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, sourceRel), extracted.raw);
    await fs.writeFile(path.join(workspaceDir, rel),
      `# ${source.title}\n\nSource: ${resolvedUrl}\nFormat: ${extracted.extension}\nRetrieved: ${new Date().toISOString()}\n\n---\n\n${clipped}\n`, "utf8");
    return { sourceId: source.id, status: "ingested", detail: resolvedUrl, path: rel, sourcePath: sourceRel,
      sha256: fulltextDigest(extracted.raw), chars: clipped.length,
      acquisition: { version: 1, input_sha256: acquisitionInputDigest(source, opts.allowPdfDownload !== false),
        text_sha256: fulltextDigest(await fs.readFile(path.join(workspaceDir, rel))) } };
  }
  return { sourceId: source.id, status: "failed", detail: `no readable HTML/PDF at ${urls.map(candidate => candidate.url).join(", ")}` };
}

/** Separate declared task operation: commit this artifact before acquisition.
 * No provider call occurs here. The engine, not this function, owns commit. */
export async function planFulltextAcquisition(workspaceDir: string, opts: FulltextOptions = {}): Promise<FulltextSelectionRevision> {
  const { selectionRevision, sources } = await prepareFulltextSelection(workspaceDir, opts);
  const { buildFulltextAcquisitionItems, FULLTEXT_ITEMS_PATH } = await import("./fulltext-items.js");
  await fs.mkdir(path.join(workspaceDir, "fulltext"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, FULLTEXT_SELECTION_PATH), JSON.stringify(selectionRevision, null, 2), "utf8");
  await fs.writeFile(path.join(workspaceDir, FULLTEXT_ITEMS_PATH),
    JSON.stringify(buildFulltextAcquisitionItems(sources, selectionRevision, opts.allowPdfDownload !== false), null, 2), "utf8");
  return selectionRevision;
}

export async function ingestFulltext(
  workspaceDir: string,
  fetchImpl: FulltextFetch = fetch,
  pdfExtractor: PdfTextExtractor = extractPdfWithPdftotext,
  opts: FulltextOptions = {},
): Promise<{ results: FulltextResult[]; selected: string[]; written: string[] }> {
  const { sources, reservedIds, excluded, selection, selectionRevision } = await prepareFulltextSelection(workspaceDir, opts);
  if (opts.requireSelectionPlan) {
    let recorded: FulltextSelectionRevision;
    try {
      recorded = FulltextSelectionRevision.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, FULLTEXT_SELECTION_PATH), "utf8")));
    } catch {
      throw new FulltextCheckpointInvalid("Fulltext selection plan is missing or invalid; run the planning operation and commit its result before acquisition");
    }
    if (revisionDigest(recorded) !== revisionDigest(selectionRevision))
      throw new FulltextCheckpointInvalid("Fulltext selection plan is stale or inconsistent; replan and commit before acquisition");
  }
  const byId = new Map(sources.map((source) => [source.id, source]));
  const eligible = selection.selected.map((id) => byId.get(id)!);

  const results: FulltextResult[] = [];
  const written: string[] = [];
  await fs.mkdir(path.join(workspaceDir, "fulltext"), { recursive: true });
  let prior = new Map<string, FulltextResult>();
  if (!opts.refresh) {
    try {
      const previous = JSON.parse(await fs.readFile(path.join(workspaceDir, "fulltext", "manifest.json"), "utf-8")) as { results?: FulltextResult[] };
      prior = new Map((previous.results ?? []).map((result) => [result.sourceId, result]));
    } catch {
      prior = new Map();
    }
  }

  for (const source of eligible) {
    const result = await acquireFulltextSource(workspaceDir, source, fetchImpl, pdfExtractor, opts, prior.get(source.id));
    results.push(result);
    if (result.path) written.push(result.path);
    if (result.sourcePath) written.push(result.sourcePath);
  }

  const manifest = {
    version: 1,
    generated_at: new Date().toISOString(),
    selection: selectionRevision,
    results,
  };
  await fs.writeFile(path.join(workspaceDir, "fulltext", "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
  const report = [
    "# Full-Text Ingestion Report",
    "",
    `Eligible sources: ${eligible.length} (verified arXiv endpoints first, then open-access links; citation depth breaks ties; cap ${opts.maxSources ?? MAX_SOURCES}).`,
    `Ingested: ${results.filter((r) => r.status === "ingested").length} · ` +
    `skipped: ${results.filter((r) => r.status === "skipped").length} · ` +
    `failed: ${results.filter((r) => r.status === "failed").length}`,
    "",
    ...results.map((r) => `- [${r.status}] ${r.sourceId}: ${r.detail}${r.chars ? ` (${r.chars.toLocaleString("en-US")} chars)` : ""}`),
    "",
    "Drafting stages receive fulltext/*.md as optional inputs. Sections",
    "citing a source WITHOUT ingested full text are working from metadata",
    "and abstract only — the assessment stage flags this distinction.",
    "",
  ].join("\n");
  await fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "reports", "fulltext.md"), report, "utf-8");
  written.push("fulltext/manifest.json", "reports/fulltext.md");
  const selected = selection.selected;
  await settleSelectorReservation(workspaceDir, "fulltext_ingest", selected, reservedIds, excluded);
  return { results, selected, written };
}
