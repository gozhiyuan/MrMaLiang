import type { RawSource } from "./types.js";
import { ArxivProvider } from "./arxiv.js";
import { CrossrefProvider } from "./crossref.js";
import { DblpProvider } from "./dblp.js";
import { OpenAlexProvider } from "./openalex.js";
import { SemanticScholarProvider } from "./semantic-scholar.js";
import { generateSeedSources } from "./seed.js";

export type ResearchProviderId = "seed" | "arxiv" | "semantic_scholar" | "dblp" | "crossref" | "openalex" | "multi";

export type ResearchProvider = {
  id: ResearchProviderId;
  search(topic: string, limit: number): Promise<RawSource[]>;
};

export type ProviderProgress = {
  provider: ResearchProviderId;
  topic: string;
  outcome: "succeeded" | "failed";
  sources?: number;
  error?: string;
};

export type ProviderOptions = {
  /** Per-provider request deadline. Individual providers receive this as an
   * AbortSignal timeout; the multi adapter also records every settlement. */
  timeoutMs?: number;
  onProgress?: (progress: ProviderProgress) => void;
};

export const seedProvider: ResearchProvider = {
  id: "seed",
  async search(topic, limit) {
    return generateSeedSources(topic, limit);
  },
};

/** Fan out to every keyless live provider and concatenate within ONE caller
 * limit. The pipeline dedupes downstream, so overlap across providers is the
 * point: the same paper found via arXiv + DBLP + Crossref merges into one
 * record carrying every identifier. Individual provider failures are tolerated
 * as long as at least one succeeds.
 *
 * `limit` is a corpus budget, not a per-provider suggestion. Sending it to
 * every provider turned a 60-source brief into up to 300 raw records before
 * deduplication. Reserve a deterministic share for each provider and truncate
 * even a non-conforming provider response so the adapter itself preserves the
 * advertised ceiling. A failed provider leaves its share unused; silently
 * re-spending it at another provider would make partial-outage behavior depend
 * on response timing and weaken the same cap. */
export function multiProvider(
  providers: ResearchProvider[] = [
    new ArxivProvider(),
    new SemanticScholarProvider(),
    new OpenAlexProvider(),
    new DblpProvider(),
    new CrossrefProvider(),
  ],
  onProgress?: ProviderOptions["onProgress"],
): ResearchProvider {
  return {
    id: "multi",
    async search(topic, limit) {
      const bounded = Math.max(0, Math.floor(limit));
      const base = providers.length === 0 ? 0 : Math.floor(bounded / providers.length);
      const remainder = providers.length === 0 ? 0 : bounded % providers.length;
      const requests = providers.flatMap((provider, index) => {
        const quota = base + (index < remainder ? 1 : 0);
        // A zero allotment is not a permission to make a request and discard
        // its answer: some providers charge or rate-limit every request.
        return quota > 0 ? [{ provider, quota }] : [];
      });
      const settled = await Promise.allSettled(requests.map(({ provider, quota }) =>
        provider.search(topic, quota).then((sources) => sources.slice(0, quota))));
      settled.forEach((result, i) => {
        const provider = requests[i]!.provider;
        if (result.status === "fulfilled") {
          onProgress?.({ provider: provider.id, topic, outcome: "succeeded", sources: result.value.length });
        } else {
          onProgress?.({ provider: provider.id, topic, outcome: "failed", error: String(result.reason) });
        }
      });
      const sources = settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
      if (sources.length === 0) {
        const reasons = settled
          .map((result, i) => (result.status === "rejected" ? `${requests[i]!.provider.id}: ${String(result.reason)}` : null))
          .filter(Boolean)
          .join("; ");
        throw new Error(`All multi-providers failed: ${reasons}`);
      }
      return sources;
    },
  };
}

export function providerById(id: ResearchProviderId, options: ProviderOptions = {}): ResearchProvider {
  const timeoutMs = options.timeoutMs;
  if (id === "seed") return seedProvider;
  if (id === "arxiv") return new ArxivProvider(fetch, timeoutMs);
  if (id === "semantic_scholar") return new SemanticScholarProvider(fetch, timeoutMs);
  if (id === "dblp") return new DblpProvider(fetch, timeoutMs);
  if (id === "crossref") return new CrossrefProvider(fetch, timeoutMs);
  if (id === "openalex") return new OpenAlexProvider(fetch, timeoutMs);
  if (id === "multi") return multiProvider([
    new ArxivProvider(fetch, timeoutMs),
    new SemanticScholarProvider(fetch, timeoutMs),
    new OpenAlexProvider(fetch, timeoutMs),
    new DblpProvider(fetch, timeoutMs),
    new CrossrefProvider(fetch, timeoutMs),
  ], options.onProgress);
  throw new Error(`Provider "${id}" is not registered`);
}
