import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { decodeWorkerFailure } from "malaclaw/dist/lib/workflow/failure-protocol.js";
import { scriptFailureLine } from "../src/lib/script-failure.js";
import { CapacityInfeasible, ReservationViolation } from "../src/lib/research/reservation.js";
import { TargetRecord, writeTargets } from "../src/lib/research/targets.js";
import { FulltextCheckpointInvalid } from "../src/lib/research/fulltext-selection.js";

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL("../../../apps/maliang/dist/cli.js", import.meta.url));
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("MalaClaw failure wire boundary", () => {
  it("does not retry a stale checkpoint as though it were a provider outage", () => {
    expect(decodeWorkerFailure(scriptFailureLine(new FulltextCheckpointInvalid("Stale source receipt"))!))
      .toMatchObject({ code: "fulltext_checkpoint_invalid", retryable: false, failure_class: "deterministic_contract" });
  });
  it("reports reservation violations as nonretryable application failures", () => {
    expect(decodeWorkerFailure(scriptFailureLine(new ReservationViolation("fulltext_ingest", ["missing"]))!))
      .toMatchObject({ code: "selection_reservation_violation", failure_class: "deterministic_contract", retryable: false });
  });
  it("requires an explicit capacity decision rather than a provider retry", () => {
    expect(decodeWorkerFailure(scriptFailureLine(new CapacityInfeasible("fulltext_ingest", 2, 1))!))
      .toMatchObject({ code: "selection_capacity_infeasible", failure_class: "operator_state", retryable: false });
  });
  it("does not guess classifications for arbitrary exceptions", () => {
    expect(scriptFailureLine(new Error("provider failed"))).toBeUndefined();
  });
  it("public maliang CLI carries the failure through its component proxy", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "maliang-script-failure-"));
    roots.push(root);
    const workspace = path.join(root, "paper");
    await execFileAsync(process.execPath, [cli, "init", workspace, "--template", "paper.survey",
      "--topic", "Reservation accounting fixture"], { timeout: 30_000 });
    const writing = path.join(workspace, "writing");
    await fs.mkdir(path.join(writing, "sources"), { recursive: true });
    // No retrieval endpoints: even a regression cannot contact a real provider.
    await fs.writeFile(path.join(writing, "sources", "classified_sources.jsonl"),
      JSON.stringify({ id: "ordinary", source: "arxiv", title: "Fixture", citation_depth: "C",
        quality_score: 1, identifiers: {}, links: {} }) + "\n");
    await writeTargets(writing, [TargetRecord.parse({ target_key: "landmark:missing", source_id: "missing",
      status: "identity_verified", reserved: true })]);
    let stderr = "";
    try {
      await execFileAsync(process.execPath, [cli, "writing", "research", "fulltext", workspace], {
        timeout: 30_000, env: { ...process.env, MALACLAW_UNIT_KEY: "fulltext_ingest" },
      });
      throw new Error("expected the public command to reject missing reserved inputs");
    } catch (error) {
      expect((error as { code?: unknown }).code).toBe(1);
      stderr = (error as { stderr: string }).stderr;
    }
    expect(decodeWorkerFailure(stderr)).toMatchObject({
      code: "selection_reservation_violation", retryable: false,
    });
    await expect(fs.access(path.join(writing, "fulltext", "manifest.json"))).rejects.toThrow();
  }, 40_000);
});
