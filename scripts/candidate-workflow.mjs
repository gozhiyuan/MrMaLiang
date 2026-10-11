#!/usr/bin/env node
/**
 * Materialize the qualified candidate's workflow exactly as a user would get
 * it: initialize a survey workspace, replace its brief with the candidate
 * brief (keeping only per-paper fields), and regenerate through the public
 * `writing sync`. Prints the compiled workflow's shape digest and bounds.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const maliang = path.join(root, "apps", "maliang", "dist", "cli.js");
const shape = await import(pathToFileURL(path.join(root, "packages", "longwrite", "dist", "lib", "qualification", "workflow-shape.js")).href);

/** Write the candidate brief into a workspace, keeping its per-paper fields. */
export function applyCandidateBrief(workspace, candidateBriefPath = path.join(root, "qualification", "candidate-brief.yaml")) {
  const briefPath = path.join(workspace, "writing", "project-brief.yaml");
  const current = parse(fs.readFileSync(briefPath, "utf8"));
  const candidate = parse(fs.readFileSync(candidateBriefPath, "utf8"));
  const brief = { ...candidate, topic: current.topic, project_id: current.project_id,
    scope: current.scope, length: current.length, materials: current.materials, authors: current.authors };
  fs.writeFileSync(briefPath, stringify(brief));
}

export function candidateWorkflow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-workflow-"));
  try {
    const workspace = path.join(dir, "candidate");
    execFileSync(process.execPath, [maliang, "init", workspace, "--template", "paper.survey", "--topic", "Qualification topic"], { stdio: "pipe" });
    applyCandidateBrief(workspace);
    execFileSync(process.execPath, [maliang, "writing", "sync", workspace], { stdio: "pipe" });
    const manifest = parse(fs.readFileSync(path.join(workspace, "writing", "malaclaw.yaml"), "utf8"));
    return { digest: shape.workflowShapeDigest(manifest), bounds: shape.workflowBounds(manifest),
      stageCount: (manifest.workflow?.stages ?? []).length };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(candidateWorkflow(), null, 2)}\n`);
}
