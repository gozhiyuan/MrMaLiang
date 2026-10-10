import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { FulltextSelectionRevision, FulltextCheckpointInvalid, FULLTEXT_SELECTION_PATH } from "./fulltext-selection.js";
import { AcquisitionBinding, acquisitionInputDigest, assertFulltextSourceId, revisionDigest, reusableFulltext } from "./fulltext-provenance.js";
import { settleSelectorReservation } from "./reservation.js";
import { parseJsonl } from "./jsonl.js";
import type { ClassifiedSource } from "./types.js";
import { acquireFulltextSource, type FulltextFetch, type PdfTextExtractor } from "./fulltext.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const FULLTEXT_ITEMS_PATH = "fulltext/acquisition-items.json";
export const FulltextAcquisitionItems = z.object({
  version: z.literal(1), selection: FulltextSelectionRevision,
  catalog_sha256: digest, allow_pdf_download: z.boolean(),
  items: z.array(z.object({ id: sourceId, input_sha256: digest }).strict()),
}).strict();
export type FulltextAcquisitionItems = z.infer<typeof FulltextAcquisitionItems>;
export const FulltextItemReceipt = z.object({
  version: z.literal(1), plan_sha256: digest, source_id: sourceId, input_sha256: digest,
  result: z.object({ sourceId, status: z.enum(["ingested", "skipped", "failed"]), detail: z.string(),
    path: z.string().optional(), sourcePath: z.string().optional(), sha256: digest.optional(),
    chars: z.number().int().nonnegative().optional(), acquisition: AcquisitionBinding.optional(),
  }).strict(),
}).strict();
export type FulltextItemReceipt = z.infer<typeof FulltextItemReceipt>;

export function buildFulltextAcquisitionItems(sources: readonly ClassifiedSource[],
  selection: FulltextSelectionRevision, allowPdfDownload: boolean): FulltextAcquisitionItems {
  const byId = new Map(sources.map(source => [source.id, source]));
  if (byId.size !== sources.length) throw new Error("Duplicate fulltext source identity");
  return FulltextAcquisitionItems.parse({ version: 1, selection, catalog_sha256: revisionDigest(sources),
    allow_pdf_download: allowPdfDownload, items: selection.selected.map(id => {
      const source = byId.get(id);
      if (!source) throw new Error(`Fulltext selection references missing source ${id}`);
      return { id, input_sha256: acquisitionInputDigest(source, allowPdfDownload) };
    }) });
}

/** Read-only plan validation. Item workers never reconcile or settle a shared
 * target ledger; that belongs to the planning/finalization units. */
export async function readFulltextAcquisitionItems(workspaceDir: string) {
  let queue: FulltextAcquisitionItems, selection: FulltextSelectionRevision, sources: ClassifiedSource[];
  try {
    queue = FulltextAcquisitionItems.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, FULLTEXT_ITEMS_PATH), "utf8")));
    selection = FulltextSelectionRevision.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, FULLTEXT_SELECTION_PATH), "utf8")));
    sources = parseJsonl<ClassifiedSource>(await fs.readFile(path.join(workspaceDir, "sources/classified_sources.jsonl"), "utf8"));
  } catch {
    throw new FulltextCheckpointInvalid("Fulltext planning inputs are missing, unreadable or invalid; replan and commit before acquisition");
  }
  if (revisionDigest(selection) !== revisionDigest(queue.selection)
    || revisionDigest(queue) !== revisionDigest(buildFulltextAcquisitionItems(sources, selection, queue.allow_pdf_download)))
    throw new FulltextCheckpointInvalid("Fulltext acquisition items are stale or inconsistent; replan before provider dispatch");
  return { queue, sources };
}

/** Produces one source's isolated effects. The engine must accept its receipt
 * and bodies together. A receipt is neither evidence approval nor usage proof. */
export async function ingestFulltextItem(workspaceDir: string, id: string,
  fetchImpl: FulltextFetch = fetch, extractor?: PdfTextExtractor, refresh = false): Promise<FulltextItemReceipt> {
  assertFulltextSourceId(id);
  const { queue, sources } = await readFulltextAcquisitionItems(workspaceDir);
  const item = queue.items.find(item => item.id === id);
  if (!item) throw new FulltextCheckpointInvalid(`Source ${id} is not in the committed fulltext selection`);
  const receiptPath = path.join(workspaceDir, `fulltext/items/${id}.json`);
  let cached: FulltextItemReceipt | undefined;
  try {
    const parsed = FulltextItemReceipt.parse(JSON.parse(await fs.readFile(receiptPath, "utf8")));
    if (parsed.source_id === id && parsed.result.sourceId === id && parsed.input_sha256 === item.input_sha256) cached = parsed;
  } catch { /* A legacy or incomplete result is not accepted cache evidence. */ }
  let prior = cached?.result;
  if (!prior && !refresh) {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(workspaceDir, "fulltext/manifest.json"), "utf8"));
      prior = FulltextItemReceipt.shape.result.parse(manifest.results?.find((result: { sourceId?: string }) => result.sourceId === id));
    } catch { /* Existing batch cache needs the same byte/identity checks below. */ }
  }
  const result = await acquireFulltextSource(workspaceDir, sources.find(source => source.id === id)!, fetchImpl, extractor,
    { allowPdfDownload: queue.allow_pdf_download, refresh }, prior);
  const receipt = FulltextItemReceipt.parse({ version: 1, source_id: id, input_sha256: item.input_sha256,
    plan_sha256: revisionDigest(queue), result });
  await fs.mkdir(path.dirname(receiptPath), { recursive: true });
  await fs.writeFile(receiptPath, JSON.stringify(receipt, null, 2), "utf8");
  return receipt;
}

/** Shared projection runs only after every source receipt has been accepted.
 * Missing/stale results cannot masquerade as an empty successful batch. */
export async function finalizeFulltextItems(workspaceDir: string): Promise<FulltextItemReceipt[]> {
  const { queue, sources } = await readFulltextAcquisitionItems(workspaceDir);
  const receipts: FulltextItemReceipt[] = [];
  for (const item of queue.items) {
    let receipt: FulltextItemReceipt;
    try {
      receipt = FulltextItemReceipt.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, `fulltext/items/${item.id}.json`), "utf8")));
    } catch { throw new FulltextCheckpointInvalid(`Missing or invalid fulltext receipt for ${item.id}; recover this item before finalizing`); }
    if (receipt.source_id !== item.id || receipt.result.sourceId !== item.id
      || receipt.plan_sha256 !== revisionDigest(queue) || receipt.input_sha256 !== item.input_sha256)
      throw new FulltextCheckpointInvalid(`Stale or mismatched fulltext receipt for ${item.id}; recover this item before finalizing`);
    if (receipt.result.status === "failed") throw new FulltextCheckpointInvalid(`Fulltext source ${item.id} still requires recovery; refusing finalization`);
    if (receipt.result.status === "ingested" && !await reusableFulltext(workspaceDir,
      sources.find(source => source.id === item.id)!, queue.allow_pdf_download, receipt.result))
      throw new FulltextCheckpointInvalid(`Fulltext bytes do not match the accepted receipt for ${item.id}`);
    receipts.push(receipt);
  }
  const results = receipts.map(receipt => receipt.result);
  await fs.writeFile(path.join(workspaceDir, "fulltext/manifest.json"), JSON.stringify({ version: 1,
    generated_at: new Date().toISOString(), selection: queue.selection, results }, null, 2), "utf8");
  await fs.mkdir(path.join(workspaceDir, "reports"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "reports/fulltext.md"), ["# Full-Text Ingestion Report", "",
    `Eligible sources: ${queue.items.length} (cap ${queue.selection.capacity}).`,
    ...results.map(result => `- [${result.status}] ${result.sourceId}: ${result.detail}`), "",
    "Acquisition is not evidence certification. Claims still require validated source evidence.", ""].join("\n"), "utf8");
  await settleSelectorReservation(workspaceDir, "fulltext_ingest", queue.selection.selected,
    queue.selection.reserved, queue.selection.excluded);
  return receipts;
}
