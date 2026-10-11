#!/usr/bin/env node
/**
 * The acceptance matrix is intentionally a named runner rather than an
 * informal collection of green test files.  The release check remains broad;
 * this runner makes the agreed operational risks visible and repeatable.
 *
 * Every run writes a candidate ledger: the exact source content of both
 * repositories, the compiled builds the scenarios executed, the digest of the
 * supported workflow, and each scenario's per-test outcome.  A result belongs
 * to that candidate only.  The ledger is invalidated, not merely annotated,
 * if source or compiled output changes while scenarios are running.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const malaClaw = path.resolve(root, "..", "MalaClaw");
const scopePath = path.join(root, "qualification", "candidate-scope.json");
const longwriteTests = path.join(root, "packages", "longwrite", "tests");
const engineTests = path.join(malaClaw, "tests");

/**
 * `path: "public"` scenarios exercise the engine the candidate actually runs.
 * `path: "internal"` scenarios exercise the transactional foundation, which the
 * candidate scope retains but does not activate: they are executed and
 * recorded, but never count as evidence for a requirement.
 */
const scenarios = [
  { id: "configuration", repo: "longwrite", level: "boundary", path: "public", requirements: ["P4"],
    label: "configuration: quick/standard/thorough, stale generation, invalid ceilings", files: [
      "brief-fidelity.test.ts", "derived-defaults.test.ts", "paper-brief.test.ts", "sync-and-metrics.test.ts",
      "paper-policy-acceptance.test.ts", "execution-consistency.test.ts",
    ] },
  { id: "module-catalog", repo: "longwrite", level: "boundary", path: "public", requirements: [],
    label: "compiled contracts: module catalog, operation effect envelopes, frozen IR goldens", files: [
      "modules.test.ts", "operation-contracts.test.ts", "compiled-golden.test.ts",
    ] },
  { id: "evidence", repo: "longwrite", level: "boundary", path: "public", requirements: ["P1", "P2"],
    label: "evidence: reservations, rotation, rejected revisions, policy changes, legacy history", files: [
      "release-matrix.test.ts", "evidence-trust.test.ts", "evidence-certification.test.ts", "normalization-commit.test.ts",
      "selector-reservation.test.ts", "reservation-capacity.test.ts", "claim-binding.test.ts",
    ] },
  { id: "source-acquisition", repo: "longwrite", level: "boundary", path: "public", requirements: ["E1", "E4", "P2"],
    label: "source acquisition: committed selection, per-source receipts, drift and stale-receipt refusal", files: [
      "fulltext-selection.test.ts", "fulltext-checkpoints.test.ts", "fulltext-items.test.ts",
    ] },
  { id: "source-acquisition-kill", repo: "longwrite", level: "production", path: "public", requirements: ["E1", "E3", "E4", "E5", "E6", "E7"],
    label: "source acquisition: real kill after one source commits, public recover/resume without refetch", files: [
      "fulltext-item-restart.test.ts",
    ] },
  { id: "recovery", repo: "longwrite", level: "boundary", path: "public", requirements: ["E7"],
    label: "recovery: provider failure, cached full text, malformed model output", files: [
      "fulltext.test.ts", "search-plan.test.ts", "semantic-screen.test.ts", "script-failure.test.ts",
    ] },
  { id: "engine-state", repo: "longwrite", level: "production", path: "public", requirements: ["E7"],
    label: "engine state: observation/verifications, restart, approval", files: [
      "engine-state-boundary.test.ts", "workspace-lifecycle.test.ts", "cross-repo-corrective-canary.test.ts",
    ] },
  { id: "repair", repo: "longwrite", level: "boundary", path: "public", requirements: ["E7"],
    label: "repair: outline reopening and stalled corrective rounds", files: [
      "recovery-repair.test.ts", "outline-review.test.ts", "gate-routing.test.ts",
    ] },
  { id: "release", repo: "longwrite", level: "boundary", path: "public", requirements: ["P3", "P4", "P5", "P6", "E8"],
    label: "release: missing artifacts, independently buildable bundle, separate quality assessment", files: [
      "publication.test.ts", "latex.test.ts", "latex-compile.test.ts", "visual-review.test.ts", "run-evaluation.test.ts",
    ] },
  { id: "paper-complete", repo: "longwrite", level: "paper", path: "public", requirements: ["E8", "P1", "P3", "P4", "P5"],
    label: "complete offline non-seed papers, including the exact candidate brief: research to clean-directory package with repair", files: [
      "live-provider-boundary.test.ts",
    ] },
  { id: "engine-recovery", repo: "engine", level: "production", path: "public", requirements: ["E1", "E3", "E4", "E5", "E6", "E7"],
    label: "engine: interruption, resume, recovery plan", files: [
      "flow-fault-matrix.test.ts", "contract-engine-recovery.test.ts", "contract-engine-resume.test.ts", "recovery-plan.test.ts",
      "orphan-recovery-kill.test.ts",
    ] },
  { id: "engine-lifecycle-kill", repo: "engine", level: "production", path: "public", requirements: ["E1", "E3", "E4", "E5", "E7", "E8"],
    label: "engine: real kill at every lifecycle boundary and its interactions (changed inputs, budget, judgment context, usage, reopen identity)", files: [
      "lifecycle-kill-matrix.test.ts", "committed-continuation.test.ts",
    ] },
  { id: "engine-ownership", repo: "engine", level: "boundary", path: "public", requirements: ["E2", "E3"],
    label: "engine: leases, superseded owners, cancellation fencing", files: [
      "contract-lease-safety.test.ts", "cancellation-watch.test.ts",
    ] },
  { id: "engine-persistence", repo: "engine", level: "boundary", path: "public", requirements: ["E1"],
    label: "engine: file persistence and flow context", files: [
      "flow-persistence.test.ts", "flow-context.test.ts", "flow-state.test.ts",
    ] },
  { id: "engine-external", repo: "engine", level: "production", path: "public", requirements: ["E5"],
    label: "engine: remote jobs and uncertain-dispatch reconciliation", files: [
      "remote-job-runtime.test.ts", "remote-reconciliation.test.ts",
    ] },
  { id: "engine-accounting", repo: "engine", level: "boundary", path: "public", requirements: ["E5", "E6", "E7"],
    label: "engine: unknown usage, attempt counts and operator reconciliation across restart and retry", files: [
      "usage-accounting.test.ts", "attempt-reconciliation.test.ts",
    ] },
  { id: "engine-failure-routes", repo: "engine", level: "production", path: "public", requirements: ["E2", "E5", "E6", "E7"],
    label: "engine: rate-limit backoff, ineffective strategy, approval binding, worker process boundary", files: [
      "flow-engine.test.ts", "contract-engine-standard.test.ts", "approval-revision-binding.test.ts", "worker-process-boundary.test.ts",
    ] },
  { id: "engine-failure", repo: "engine", level: "boundary", path: "public", requirements: ["E7"],
    label: "engine: failure protocol classification", files: [
      "failure-protocol.test.ts",
    ] },
  { id: "engine-isolation", repo: "engine", level: "boundary", path: "public", requirements: [],
    label: "engine: task workspaces, snapshots, human review, checked modules", files: [
      "contract-task-workspace.test.ts", "contract-engine-snapshot.test.ts", "flow-human-review.test.ts",
      "checked-modules.test.ts", "checked-example.test.ts",
    ] },
  { id: "transactional-foundation", repo: "engine", level: "boundary", path: "internal", requirements: [],
    label: "internal transactional foundation (not activated by this candidate)", files: [
      "execution-store.test.ts", "transactional-execution-services.test.ts", "transactional-approvals.test.ts",
      "transactional-attempts.test.ts", "artifact-acceptance.test.ts", "artifact-inputs.test.ts",
      "accepted-contract-cycle.test.ts", "durable-budgets.test.ts",
    ] },
];

const usage = "Usage: acceptance-matrix.mjs [--engine-only] [--scenario <id>]... [--ledger-dir <dir>]";
const options = { engineOnly: false, only: [], ledgerDir: path.join(root, "qualification", "ledgers") };
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--engine-only") options.engineOnly = true;
  else if (arg === "--scenario" && process.argv[i + 1]) options.only.push(process.argv[++i]);
  else if (arg === "--ledger-dir" && process.argv[i + 1]) options.ledgerDir = path.resolve(process.argv[++i]);
  else throw new Error(usage);
}
const unknown = options.only.filter(id => !scenarios.some(s => s.id === id));
if (unknown.length) throw new Error(`Unknown scenario(s): ${unknown.join(", ")}\n${usage}`);
const selected = scenarios.filter(s =>
  (options.only.length === 0 || options.only.includes(s.id)) && (!options.engineOnly || s.repo === "engine"));
const needsLongwrite = selected.some(s => s.repo === "longwrite");

// A filter naming a missing file matches nothing, and the engine's test script
// passes with no tests. Refuse before anything can be reported green.
for (const s of selected) {
  const dir = s.repo === "engine" ? engineTests : longwriteTests;
  const missing = s.files.filter(file => !fs.existsSync(path.join(dir, file)));
  if (missing.length) throw new Error(`Scenario ${s.id} names missing test files: ${missing.join(", ")}`);
}

function sh(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${result.stderr}`);
  return result.stdout;
}

function run(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/**
 * Content identity of a checkout: every tracked or untracked, non-ignored file.
 * Equal digests mean the same source ran, whether or not it was committed.
 */
function sourceIdentity(repo) {
  const head = sh(repo, "git", ["rev-parse", "HEAD"]).trim();
  const dirtyPaths = sh(repo, "git", ["status", "--porcelain=v1", "--untracked-files=all"])
    .split("\n").filter(Boolean).map(line => line.slice(3));
  const files = sh(repo, "git", ["ls-files", "-z", "-co", "--exclude-standard"]).split("\0").filter(Boolean).sort();
  const hash = crypto.createHash("sha256");
  for (const file of [...new Set(files)]) {
    const target = path.join(repo, file);
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    hash.update(`${file}\0`);
    hash.update(stat.isSymbolicLink() ? `link:${fs.readlinkSync(target)}` : fs.readFileSync(target));
    hash.update("\0");
  }
  return { head, clean: dirtyPaths.length === 0, dirtyPaths, contentDigest: hash.digest("hex") };
}

function treeDigest(dir) {
  const files = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile()) files.push(target);
    }
  };
  walk(dir);
  files.sort();
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(path.relative(dir, file).split(path.sep).join("/"));
    hash.update(fs.readFileSync(file));
  }
  return hash.digest("hex");
}

const longwriteDists = ["packages/research-protocol/dist", "packages/longexperiment/dist", "packages/longwrite/dist", "apps/maliang/dist"];

async function buildIdentity() {
  const info = JSON.parse(fs.readFileSync(path.join(malaClaw, "dist", "build-info.json"), "utf8"));
  const { computeRuntimeDigest } = await import(pathToFileURL(path.join(malaClaw, "dist", "lib", "build-identity.js")).href);
  const recomputed = await computeRuntimeDigest(path.join(malaClaw, "dist", "lib"));
  if (recomputed !== info.runtimeDigest) {
    throw new Error(`MalaClaw dist/lib does not match its build-info (${info.runtimeDigest.slice(0, 12)} vs ${recomputed.slice(0, 12)}); rebuild before qualifying.`);
  }
  const identity = { malaclaw: { version: info.version, irVersion: info.irVersion, runtimeDigest: info.runtimeDigest, distDigest: treeDigest(path.join(malaClaw, "dist")) } };
  if (needsLongwrite) {
    identity.mrmaliang = Object.fromEntries(longwriteDists.map(dir => [dir, treeDigest(path.join(root, dir))]));
  }
  return identity;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

async function workflowIdentity(scope) {
  // The workflow a user gets from the candidate brief through the public
  // sync — the same one the complete offline paper fixture executes.
  const { candidateWorkflow } = await import(pathToFileURL(path.join(root, "scripts", "candidate-workflow.mjs")).href);
  const workflow = candidateWorkflow();
  const ceilings = scope.approvedCeilings ?? {};
  const exceeded = [
    ...workflow.bounds.loops.filter(loop => loop.max_rounds > (ceilings.maxLoopRounds ?? Infinity))
      .map(loop => `${loop.id} allows ${loop.max_rounds} rounds (ceiling ${ceilings.maxLoopRounds})`),
    ...Object.entries(ceilings.runLimits ?? {}).filter(([key, max]) => !(Number(workflow.bounds.run_limits[key]) <= max))
      .map(([key, max]) => `run_limits.${key} is ${workflow.bounds.run_limits[key] ?? "unset"} (ceiling ${max})`),
  ];
  return { template: scope.profile.template, brief: scope.profile.brief, runtime: scope.profile.runtime,
    digest: workflow.digest, stageCount: workflow.stageCount, bounds: workflow.bounds, ceilingViolations: exceeded };
}

function summarizeReport(reportPath) {
  if (!fs.existsSync(reportPath)) return { reportMissing: true, passed: 0, failed: 0, skipped: 0, skippedTests: [], files: [] };
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const tests = report.testResults.flatMap(file => file.assertionResults.map(t => ({ file: path.basename(file.name), name: t.fullName, status: t.status })));
  const skipped = tests.filter(t => !["passed", "failed"].includes(t.status));
  return {
    passed: tests.filter(t => t.status === "passed").length,
    failed: tests.filter(t => t.status === "failed").length,
    skipped: skipped.length,
    skippedTests: skipped.map(t => `${t.file}: ${t.name}`),
    files: [...new Set(tests.map(t => t.file))].sort(),
  };
}

function runScenario(s, reportDir) {
  const reportPath = path.join(reportDir, `${s.id}.json`);
  const reporterArgs = ["--reporter=default", "--reporter=json", `--outputFile.json=${reportPath}`];
  process.stdout.write(`\n== [${s.id}] ${s.label} ==\n`);
  const started = Date.now();
  const exitCode = s.repo === "engine"
    ? run(malaClaw, "npm", ["test", "--", ...s.files, ...reporterArgs])
    : run(root, "npm", ["run", "test", "--workspace=@mr-maliang/longwrite", "--", ...s.files, ...reporterArgs]);
  const summary = summarizeReport(reportPath);
  const notExecuted = s.files.filter(file => !summary.files.includes(file));
  let outcome;
  if (exitCode !== 0 || summary.failed > 0 || summary.reportMissing) outcome = "failed";
  else if (summary.passed === 0 || notExecuted.length) outcome = "not-executed";
  else if (summary.skipped > 0) outcome = "passed-with-skips";
  else outcome = "passed";
  return { id: s.id, repo: s.repo, level: s.level, path: s.path, requirements: s.requirements, files: s.files,
    outcome, exitCode, durationMs: Date.now() - started, notExecuted, ...summary };
}

/** A failure route is evidenced only when every test it names ran and passed. */
function failureRouteStatus(scope, results) {
  return (scope.failureRoutes ?? []).map(route => {
    const missing = route.tests.filter(ref => {
      const [repo, file] = ref.split(":");
      return !results.some(r => r.repo === repo && r.path === "public" && r.outcome === "passed" && r.files.includes(file) && !r.notExecuted.includes(file));
    });
    return { ...route, status: missing.length ? "not-evidenced" : "evidenced", missing };
  });
}

/** Only fully passing public-path scenarios are evidence for a requirement. */
function requirementStatus(scope, results) {
  return scope.requirements.map(req => {
    const mapped = scenarios.filter(s => s.path === "public" && s.requirements.includes(req.id));
    const ran = results.filter(r => r.path === "public" && r.requirements.includes(req.id));
    let status;
    if (mapped.length === 0) status = "gap";
    else if (ran.length === 0) status = "not-run";
    else if (ran.some(r => r.outcome === "failed")) status = "failed";
    else if (ran.some(r => r.outcome === "passed")) status = ran.every(r => r.outcome === "passed") ? "evidenced" : "partially-evidenced";
    else status = "not-evidenced";
    // A reproduced, open defect outranks any green scenario mapped to it.
    const defects = (scope.knownDefects ?? []).filter(d => d.requirements.includes(req.id)).map(d => d.id);
    if (defects.length) status = "known-defect";
    return { ...req, status, knownDefects: defects, scenarios: ran.map(r => `${r.id}:${r.outcome}`), unrunScenarios: mapped.filter(s => !ran.some(r => r.id === s.id)).map(s => s.id) };
  });
}

// One qualification at a time: a second run would rebuild dist underneath us.
fs.mkdirSync(options.ledgerDir, { recursive: true });
const lockPath = path.join(options.ledgerDir, ".matrix.lock");
let lock;
try { lock = fs.openSync(lockPath, "wx"); } catch (error) {
  if (error.code !== "EEXIST") throw error;
  throw new Error(`Another acceptance run holds ${lockPath} (${fs.readFileSync(lockPath, "utf8").trim()}). Remove it only after confirming that run has exited.`);
}
fs.writeSync(lock, `pid ${process.pid} started ${new Date().toISOString()}\n`);
let exitCode = 1;
try {
  const scope = JSON.parse(fs.readFileSync(scopePath, "utf8"));

  // Child-process crash tests execute the production adapter, and cross-repo
  // tests import production dist files. Build once, then never qualify a
  // build other than the one identified below.
  if (run(malaClaw, "npm", ["run", "build"]) !== 0) throw new Error("MalaClaw build failed");
  if (needsLongwrite && run(root, "npm", ["run", "build"]) !== 0) throw new Error("MrMaLiang build failed");

  const sources = () => ({ malaclaw: sourceIdentity(malaClaw), ...(needsLongwrite ? { mrmaliang: sourceIdentity(root) } : {}) });
  const startedAt = new Date().toISOString();
  const candidate = {
    scope: scope.id,
    sources: sources(),
    builds: await buildIdentity(),
    workflow: needsLongwrite ? await workflowIdentity(scope) : null,
    environment: { node: process.version, platform: process.platform, arch: process.arch, osRelease: os.release(),
      npm: sh(root, "npm", ["--version"]).trim(), latexmk: spawnSync("latexmk", ["-version"]).status === 0 },
  };
  candidate.id = crypto.createHash("sha256").update(JSON.stringify(canonical({
    sources: Object.fromEntries(Object.entries(candidate.sources).map(([k, v]) => [k, v.contentDigest])),
    builds: candidate.builds, workflow: candidate.workflow?.digest ?? null, scope: scope.id,
  }))).digest("hex").slice(0, 16);

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "acceptance-matrix-"));
  const results = [];
  let invalidation = null;
  for (const s of selected) {
    results.push(runScenario(s, reportDir));
    const nowSources = sources();
    const nowBuilds = await buildIdentity().catch(error => ({ error: error.message }));
    const changed = [
      ...Object.keys(nowSources).filter(k => nowSources[k].contentDigest !== candidate.sources[k].contentDigest).map(k => `${k} source`),
      ...(JSON.stringify(nowBuilds) !== JSON.stringify(candidate.builds) ? ["compiled output"] : []),
    ];
    if (changed.length) {
      invalidation = { afterScenario: s.id, changed };
      break;
    }
  }

  const failed = results.filter(r => r.outcome === "failed" || r.outcome === "not-executed");
  const ledger = {
    ledgerVersion: 1,
    candidate,
    startedAt,
    finishedAt: new Date().toISOString(),
    selection: { engineOnly: options.engineOnly, scenarios: selected.map(s => s.id), complete: selected.length === scenarios.length },
    valid: invalidation === null,
    invalidation,
    verdict: invalidation ? "invalid" : failed.length ? "failed" :
      candidate.workflow?.ceilingViolations?.length ? "failed" :
      // A complete qualification must evidence every declared requirement; a
      // gap is not a pass merely because nothing mapped to it failed.
      selected.length === scenarios.length && requirementStatus(scope, results).some(r => r.status !== "evidenced") ? "failed" : (scope.knownDefects ?? []).length ? "blocked-by-known-defects" : failureRouteStatus(scope, results).some(r => r.status !== "evidenced") && selected.length === scenarios.length ? "failed" : selected.length === scenarios.length ? "passed" : "passed-partial-selection",
    exclusions: scope.exclusions,
    knownDefects: scope.knownDefects ?? [],
    frozen: scope.frozen,
    requirements: requirementStatus(scope, results),
    failureRoutes: failureRouteStatus(scope, results),
    scenarios: results,
  };
  const ledgerPath = path.join(options.ledgerDir, `${candidate.id}-${startedAt.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.rmSync(reportDir, { recursive: true, force: true });

  process.stdout.write(`\n== Candidate ${candidate.id} (${scope.id}) ==\n`);
  for (const [name, src] of Object.entries(candidate.sources)) {
    process.stdout.write(`${name}: ${src.head.slice(0, 12)}${src.clean ? "" : ` + ${src.dirtyPaths.length} uncommitted path(s)`} content ${src.contentDigest.slice(0, 12)}\n`);
  }
  process.stdout.write(`malaclaw runtime ${candidate.builds.malaclaw.runtimeDigest.slice(0, 12)}${candidate.workflow ? `; workflow ${candidate.workflow.digest.slice(0, 12)} (${candidate.workflow.stageCount} stages)` : ""}\n`);
  for (const violation of candidate.workflow?.ceilingViolations ?? []) process.stdout.write(`CEILING EXCEEDED: ${violation}\n`);
  for (const r of results) {
    process.stdout.write(`  ${r.outcome.padEnd(18)} ${r.id} [${r.path}/${r.level}] ${r.passed} passed, ${r.skipped} skipped, ${r.failed} failed${r.notExecuted.length ? `; not executed: ${r.notExecuted.join(", ")}` : ""}\n`);
  }
  process.stdout.write("Requirements (public path only):\n");
  for (const req of ledger.requirements) process.stdout.write(`  ${req.status.padEnd(20)} ${req.id} ${req.text}\n`);
  if (invalidation) process.stdout.write(`\nINVALID: ${invalidation.changed.join(" and ")} changed after scenario ${invalidation.afterScenario}.\n`);
  process.stdout.write(`\nVerdict: ${ledger.verdict}. Ledger: ${path.relative(process.cwd(), ledgerPath)}\n`);
  process.stdout.write("Failure routes:\n");
  for (const route of ledger.failureRoutes) process.stdout.write(`  ${route.status.padEnd(20)} ${route.failure}${route.missing.length ? ` (missing: ${route.missing.join(", ")})` : ""}\n`);
  for (const d of ledger.knownDefects) process.stdout.write(`Known defect ${d.id} (${d.requirements.join(", ")}): ${d.summary}\n`);
  exitCode = ledger.verdict === "passed" || ledger.verdict === "passed-partial-selection" ? 0 : 1;
} finally {
  fs.closeSync(lock);
  fs.rmSync(lockPath, { force: true });
}
process.exit(exitCode);
