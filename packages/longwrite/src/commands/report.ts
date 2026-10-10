import path from "node:path";
import { writeReviewPacket } from "../lib/ops/packet.js";
import { writeScheduleReport } from "../lib/ops/schedule.js";
import { writeDailyDigest } from "../lib/ops/status.js";
import fs from "node:fs/promises";
import { evaluatePaperRun, PaperQualityReview } from "../lib/ops/run-evaluation.js";

export async function runReportEvaluation(workspaceDir: string, options: { qualityReview?: string } = {}): Promise<void> {
  const review = options.qualityReview
    ? PaperQualityReview.parse(JSON.parse(await fs.readFile(path.resolve(options.qualityReview), "utf8")))
    : undefined;
  const result = await evaluatePaperRun(workspaceDir, review);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.verdict !== "reviewed_candidate") process.exitCode = 1;
}

export async function runReportDaily(workspaceDir: string): Promise<void> {
  const written = await writeDailyDigest(workspaceDir);
  console.log(`Wrote daily digest for ${path.resolve(workspaceDir)}`);
  console.log(`  + ${written}`);
}

export async function runReportSchedule(workspaceDir: string): Promise<void> {
  const written = await writeScheduleReport(workspaceDir);
  console.log(`Wrote schedule helper for ${path.resolve(workspaceDir)}`);
  console.log(`  + ${written}`);
}

export async function runReportPacket(workspaceDir: string): Promise<void> {
  const written = await writeReviewPacket(workspaceDir);
  console.log(`Wrote human review packet for ${path.resolve(workspaceDir)}`);
  console.log(`  + ${written}`);
}
