import fs from "node:fs/promises";
import path from "node:path";
import type { ZodTypeAny } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  SemanticCandidateSet,
  SemanticScreen,
  SourceEvidencePackets,
  ValidatedSourceEvidenceHistory,
} from "./semantic-screen.js";

/**
 * Structural contracts, published into the workspace so the engine can enforce
 * them at the producing boundary.
 *
 * `required_output_exists` only proves a file appeared. MalaClaw validates a
 * declared `schema_ref` against the produced artifact and refuses it as a
 * contract violation otherwise — which is what stops a malformed history from
 * ever becoming canonical. Generating these from the same Zod definitions the
 * scripts parse with is deliberate: a hand-maintained second copy is a
 * contract that drifts, and a drifted contract is worse than none.
 *
 * Structure is all these can check. Whether an excerpt is really in the source
 * text is certification's job; see evidence-certification.ts.
 */
export const EVIDENCE_SCHEMAS: Record<string, ZodTypeAny> = {
  "schemas/semantic-screening.schema.json": SemanticScreen,
  "schemas/semantic-screening-candidates.schema.json": SemanticCandidateSet,
  "schemas/source-packets.schema.json": SourceEvidencePackets,
  "schemas/validated-source-evidence.schema.json": ValidatedSourceEvidenceHistory,
};

/** Write (or refresh) every published schema. Idempotent and safe to re-run. */
export async function writeEvidenceSchemas(workspaceDir: string): Promise<string[]> {
  await fs.mkdir(path.join(workspaceDir, "schemas"), { recursive: true });
  const written: string[] = [];
  for (const [rel, schema] of Object.entries(EVIDENCE_SCHEMAS)) {
    const json = zodToJsonSchema(schema, { target: "jsonSchema7", $refStrategy: "none" });
    await fs.writeFile(path.join(workspaceDir, rel), `${JSON.stringify(json, null, 2)}\n`, "utf-8");
    written.push(rel);
  }
  return written;
}
