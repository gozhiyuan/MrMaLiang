import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ClassifiedSource } from "./types.js";

// Increment when acquisition/extraction semantics change. This is not an
// evidence certificate: it only binds retrieved bytes to acquisition inputs.
export const FULLTEXT_ACQUISITION_VERSION = 1;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const AcquisitionBinding = z.object({
  version: z.literal(1), input_sha256: hash, text_sha256: hash,
}).strict();
export type AcquisitionBinding = z.infer<typeof AcquisitionBinding>;

export function fulltextDigest(bytes: string | Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Canonical JSON avoids invalidating bindings solely on object key order. */
export function revisionDigest(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item)
      .filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, child]) => [key, canonical(child)]));
    return item;
  };
  return fulltextDigest(JSON.stringify(canonical(value)));
}

export function assertFulltextSourceId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
    throw new Error(`Unsafe fulltext source id: ${id}`);
}

export function acquisitionInputDigest(source: ClassifiedSource, allowPdfDownload: boolean): string {
  assertFulltextSourceId(source.id);
  return revisionDigest({ version: FULLTEXT_ACQUISITION_VERSION, allowPdfDownload,
    id: source.id, source: source.source, title: source.title, url: source.url,
    identifiers: source.identifiers ?? {}, links: source.links ?? {},
    // Seed bytes derive from the full metadata record; live ranking and
    // certification fields do not alter a retrieval's identity.
    seed: source.source === "seed" ? source : undefined });
}

/** Only exact application-owned paths are read; manifest paths aren't grants.
 * Legacy entries without bindings are conservatively reacquired. */
export async function reusableFulltext(workspaceDir: string, source: ClassifiedSource,
  allowPdfDownload: boolean, cached: { path?: string; sourcePath?: string; sha256?: string; acquisition?: unknown }): Promise<boolean> {
  const parsed = AcquisitionBinding.safeParse(cached.acquisition);
  if (!parsed.success || parsed.data.input_sha256 !== acquisitionInputDigest(source, allowPdfDownload)
    || cached.path !== `fulltext/${source.id}.md`
    || !["html", "pdf", "seed.json"].some(extension => cached.sourcePath === `sources/documents/${source.id}.${extension}`)
    || !hash.safeParse(cached.sha256).success) return false;
  try {
    const readRegular = async (relative: string): Promise<Buffer> => {
      const target = path.join(workspaceDir, relative);
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Not a regular cache file");
      const base = await fs.realpath(workspaceDir);
      const real = await fs.realpath(target);
      if (!real.startsWith(`${base}${path.sep}`)) throw new Error("Cache escapes workspace");
      return fs.readFile(target);
    };
    const [text, raw] = await Promise.all([readRegular(cached.path), readRegular(cached.sourcePath!)]);
    return fulltextDigest(text) === parsed.data.text_sha256 && fulltextDigest(raw) === cached.sha256;
  } catch { return false; }
}
