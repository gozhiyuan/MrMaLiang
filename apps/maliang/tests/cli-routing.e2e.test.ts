import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterAll, describe, expect, it } from "vitest";

/** A synchronous child blocks this worker's event loop, so vitest's own
 * timeout cannot interrupt it. Without a timeout of its own, a child that
 * never exits hangs the entire run instead of failing one test. */
const SUBPROCESS_TIMEOUT_MS = 300_000;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = path.join(root, "apps", "maliang", "dist", "cli.js");
const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" });

const temporaryRoot = path.join(os.tmpdir(), `maliang-cli-routing-e2e-${Date.now()}`);
afterAll(async () => { await fs.rm(temporaryRoot, { recursive: true, force: true }); });

describe("maliang command surface", () => {
  it("shows the research axes in the template catalog", () => {
    const result = run(["template", "list"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("paper.survey\tsurvey/literature|repository/none/-");
    expect(result.stdout).toContain("paper.empirical\tempirical/literature|repository/run/agentic|prescribed");
    expect(result.stdout).toContain("paper.empirical-import\tempirical/literature|repository/import/-");
    expect(result.stdout).not.toContain("paper.repository-empirical");
  });

  it("rejects an unknown convenience verb without forwarding", () => {
    const r = run(["reserch", "prepare", "x"]);
    expect(r.status).not.toBe(0);
    const combined = `${r.stderr}${r.stdout}`;
    expect(combined).toMatch(/[Uu]nknown command/);
    // Distinguishes our resolveInvocation error from commander's own
    // "unknown command" message, which shares the same substring.
    expect(combined).toContain("Run: maliang --help");
  });

  it("keeps native experiment subcommands (validate) as native", () => {
    const r = run(["experiment", "validate", "/nonexistent-workspace"]);
    // Native path throws "has no LongExperiment component" or a read error — NOT
    // the proxy's unknown-command error.
    expect(`${r.stderr}${r.stdout}`).not.toMatch(/Unknown command/);
  });

  it("forwards 'writing mode list' to LongWrite", async () => {
    const workspace = path.join(temporaryRoot, "writing-only");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(
      path.join(workspace, "maliang.yaml"),
      [
        "version: 1",
        "project:",
        "  id: writing-only",
        "  template: paper.survey",
        "research:",
        "  paperKind: survey",
        "  evidenceProfile: literature",
        "  experimentSource: none",
        "components:",
        "  writing:",
        "    workspace: writing",
        "handoff:",
        "  mode: none",
        "  state: not_required",
        "",
      ].join("\n"),
      "utf8",
    );

    const r = spawnSync(process.execPath, [cli, "writing", "mode", "list"], { cwd: workspace, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" });
    const combined = `${r.stderr}${r.stdout}`;
    expect(combined).not.toMatch(/Unknown command/);
    expect(r.status).toBe(0);
    // LongWrite's `mode list` prints tab-separated bundled mode ids.
    expect(r.stdout).toMatch(/\t/);
  });

  it("names the actual resolved component in the forwarding notice when --component overrides it", async () => {
    const workspace = path.join(temporaryRoot, "component-override");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(
      path.join(workspace, "maliang.yaml"),
      [
        "version: 1",
        "project:",
        "  id: component-override",
        "  template: experiment.standalone",
        "components:",
        "  experiment:",
        "    workspace: experiment",
        "handoff:",
        "  mode: none",
        "  state: not_required",
        "",
      ].join("\n"),
      "utf8",
    );

    const r = spawnSync(process.execPath, [cli, "sync", workspace, "--component", "experiment"], { cwd: root, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" });
    // The child longexperiment call may exit nonzero on a bare workspace;
    // only the forwarding notice (printed before the child runs) is asserted.
    expect(r.stderr).toContain("to experiment (longexperiment)");
  });

  it("renders registry-backed namespace help and propagates a real component failure", async () => {
    const help = run(["writing", "--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("sync");
    expect(help.stdout).toContain("research prepare");

    const workspace = path.join(temporaryRoot, "failing-writing");
    await fs.mkdir(path.join(workspace, "writing"), { recursive: true });
    await fs.writeFile(path.join(workspace, "maliang.yaml"), [
      "version: 1", "project:", "  id: failing-writing", "  template: paper.survey", "research:", "  paperKind: survey", "  evidenceProfile: literature", "  experimentSource: none", "components:", "  writing:", "    workspace: writing", "handoff:", "  mode: none", "  state: not_required", "",
    ].join("\n"));
    const failure = run(["writing", "validate", "config", workspace]);
    expect(failure.status).toBe(1);
  });

  it("materializes the long-agentic-survey blueprint through maliang init", async () => {
    const workspace = path.join(temporaryRoot, "blueprint-survey");
    const result = run(["init", workspace, "--blueprint", "long-agentic-survey"]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const config = parse(await fs.readFile(path.join(workspace, "writing", "longwrite.yaml"), "utf8")) as any;
    expect(config.research.topic).toBe("Long-horizon memory and planning in LLM agents");
    expect(config.writing.target_length_words).toBe(24_000);
    expect(config.publication.presentation.citation_style).toBe("author_year");
    // The flagship sets no artifact quota: a count target makes the planner
    // manufacture corpus bookkeeping to satisfy it. Relevance is gated instead
    // by source binding and the required insight statement on each artifact
    // the planner does select.
    expect(config.figures.quality_gates).toMatchObject({
      min_figures: 0, min_tables: 0, min_comparative_tables: 0, min_verified_metadata_plots: 0,
      require_insight_statements: true,
    });
    // Run counters are operational telemetry and stay out of the manuscript.
    expect(config.publication.presentation.show_production_statistics).toBe(false);
  });

  it("forwards --reset to the component flow rather than swallowing it", async () => {
    const workspace = path.join(temporaryRoot, "reset-passthrough");
    const init = run(["init", workspace, "--template", "experiment.standalone", "--hypothesis", "Reset passthrough reaches the component runtime"]);
    expect(init.status, `${init.stdout}${init.stderr}`).toBe(0);

    // `maliang run` dispatches to `malaclaw` by name, so a stub earlier on PATH
    // records the argv the component actually receives.
    const stubDir = path.join(temporaryRoot, "reset-stub");
    await fs.mkdir(stubDir, { recursive: true });
    const log = path.join(stubDir, "calls.log");
    await fs.writeFile(path.join(stubDir, "malaclaw"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`, { mode: 0o755 });
    const stubbed = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ""}` },
      timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL",
    });

    const reset = stubbed(["run", workspace, "--runtime", "script", "--reset"]);
    expect(reset.status, `${reset.stdout}${reset.stderr}`).toBe(0);
    expect(await fs.readFile(log, "utf8")).toContain("flow run --runtime script --reset");

    await fs.rm(log);
    const plain = stubbed(["run", workspace, "--runtime", "script"]);
    expect(plain.status, `${plain.stdout}${plain.stderr}`).toBe(0);
    // Absent the flag, a resumable flow must not be reset out from under it.
    expect(await fs.readFile(log, "utf8")).not.toContain("--reset");

    await fs.rm(log);
    const simulated = stubbed(["run", workspace, "--runtime", "codex", "--simulate"]);
    expect(simulated.status, `${simulated.stdout}${simulated.stderr}`).toBe(0);
    expect(await fs.readFile(log, "utf8")).toContain("flow run --runtime codex --simulate");
  });

  it("does not expose incubating experiment protocols as flagship blueprints", () => {
    const result = run(["init", path.join(temporaryRoot, "retired-blueprint"), "--blueprint", "nanochat-ablation"]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("Unknown release-ready flagship blueprint: nanochat-ablation");
  });

  it("rejects a workspace whose research axes no longer match its template", async () => {
    const workspace = path.join(temporaryRoot, "tampered-axes");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, "maliang.yaml"), [
      "version: 1", "project:", "  id: tampered-axes", "  template: paper.survey",
      "research:", "  paperKind: empirical", "  evidenceProfile: literature", "  experimentSource: import",
      "components:", "  writing:", "    workspace: writing", "handoff:", "  mode: import_existing", "  state: awaiting_import", "",
    ].join("\n"));
    const result = run(["status", workspace]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/research axes do not match template|handoff mode does not match template/);
  });

  it("materializes the autonomous self-play empirical axes and guarded components", async () => {
    const workspace = path.join(temporaryRoot, "self-play-empirical");
    const result = run(["init", workspace, "--blueprint", "self-play-autonomous-empirical-paper"]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const project = parse(await fs.readFile(path.join(workspace, "maliang.yaml"), "utf8")) as any;
    expect(project.research).toEqual({ paperKind: "empirical", evidenceProfile: "literature", experimentSource: "run", experimentAuthoring: "agentic" });
    expect(project.components).toEqual({ experiment: { workspace: "experiment" }, writing: { workspace: "writing" } });
    const experiment = parse(await fs.readFile(path.join(workspace, "experiment", "experiment.yaml"), "utf8")) as any;
    expect(experiment.authoring).toMatchObject({ mode: "agentic", max_revision_rounds: 3 });
    expect(experiment).toMatchObject({
      pilot: "survey_pilot_study",
      runner: { kind: "modal", adapter_command: "uv run --project templates/adapters/modal python templates/adapters/modal/agentic_adapter.py" },
      execution: { authorization: { mode: "unattended", lease_path: ".longexperiment/authorization.json" } },
    });
    await expect(fs.access(path.join(workspace, "experiment", "templates", "adapters", "modal", "agentic_adapter.py"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(workspace, "experiment", "templates", "adapters", "modal", "remote_runner.py"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(workspace, "experiment", "templates", "adapters", "modal", "uv.lock"))).resolves.toBeUndefined();
    const manifest = await fs.readFile(path.join(workspace, "experiment", "malaclaw.yaml"), "utf8");
    expect(manifest).toContain("LONGEXPERIMENT_REMOTE_PHASE='candidate_test'");
    expect(manifest).toContain("LONGEXPERIMENT_REMOTE_PHASE='candidate_smoke'");
    expect(experiment.outputs.longwrite_workspace).toBe("../writing");
    const writing = parse(await fs.readFile(path.join(workspace, "writing", "longwrite.yaml"), "utf8")) as any;
    expect(writing.research).toMatchObject({ paper_kind: "empirical", paper_profile: "flagship_long_paper" });
  });

  it("materializes a prescribed integrated paper without pretending its runner is configured", async () => {
    const workspace = path.join(temporaryRoot, "prescribed-empirical");
    const result = run(["init", workspace, "--template", "paper.empirical", "--experiment-authoring", "prescribed", "--topic", "A declared benchmark protocol", "--hypothesis", "The treatment improves the fixed score."]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const project = parse(await fs.readFile(path.join(workspace, "maliang.yaml"), "utf8")) as any;
    expect(project.research).toEqual({ paperKind: "empirical", evidenceProfile: "literature", experimentSource: "run", experimentAuthoring: "prescribed" });
    const experiment = parse(await fs.readFile(path.join(workspace, "experiment", "experiment.yaml"), "utf8")) as any;
    expect(experiment.authoring.mode).toBe("prescribed");
    expect(experiment.runner).toEqual({ kind: "command", input_files: [] });
  });

  it("treats a repository supplied to paper.survey only as code evidence", async () => {
    const repository = path.join(temporaryRoot, "survey-repository");
    await fs.mkdir(repository, { recursive: true });
    expect(spawnSync("git", ["init"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    expect(spawnSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    expect(spawnSync("git", ["config", "user.name", "MrMaLiang Test"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    await fs.writeFile(path.join(repository, "README.md"), "# Survey target\n", "utf8");
    expect(spawnSync("git", ["add", "README.md"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    expect(spawnSync("git", ["commit", "-m", "fixture"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    const workspace = path.join(temporaryRoot, "repository-survey-inferred");
    const result = run(["init", workspace, "--template", "paper.survey", "--topic", "Repository architecture", "--repository", repository, "--reference-link", "https://example.org/original-paper"]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const project = parse(await fs.readFile(path.join(workspace, "maliang.yaml"), "utf8")) as any;
    expect(project.research).toEqual({ paperKind: "survey", evidenceProfile: "repository", experimentSource: "none" });
    expect(project.components.experiment).toBeUndefined();
    const writing = parse(await fs.readFile(path.join(workspace, "writing", "longwrite.yaml"), "utf8")) as any;
    expect(writing.research.paper_profile).toBe("flagship_long_github_paper");
    expect(writing.writing.reference_links).toContain("https://example.org/original-paper");
  });

  it("infers a repository survey from bounded GitHub discovery without requiring an explicit repository", async () => {
    const workspace = path.join(temporaryRoot, "repository-discovery-inferred");
    const result = run([
      "init", workspace, "--template", "paper.survey", "--topic", "Agent memory repositories",
      "--discover-repositories", "--repository-query-budget", "2", "--repository-max-candidates", "12",
      "--repository-max-readmes", "4", "--repository-max-selected", "2", "--repository-language", "Python",
    ]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const project = parse(await fs.readFile(path.join(workspace, "maliang.yaml"), "utf8")) as any;
    expect(project.research).toEqual({ paperKind: "survey", evidenceProfile: "repository", experimentSource: "none" });
    const writing = parse(await fs.readFile(path.join(workspace, "writing", "longwrite.yaml"), "utf8")) as any;
    expect(writing.research).toMatchObject({
      paper_profile: "flagship_long_github_paper", codebases: [],
      codebase_discovery: { enabled: true, query_budget: 2, max_candidates: 12, max_readme_fetches: 4, max_selected: 2, languages: ["Python"] },
    });
    expect(writing.research.experiment.enabled).toBe(false);
  });

  it("accepts the short survey flagship preset through the public init command", async () => {
    const workspace = path.join(temporaryRoot, "short-survey");
    const result = run([
      "init", workspace, "--template", "paper.survey", "--topic", "Focused agent harness survey",
      "--research-paper-profile", "flagship_short_paper", "--", "--author", "Test Author",
      "--email", "test@example.invalid", "--research-provider", "multi", "--research-workflow-profile", "deep",
      "--research-writing-strategy", "llm_sections", "--target-length-words", "8000",
    ]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const writing = parse(await fs.readFile(path.join(workspace, "writing", "longwrite.yaml"), "utf8")) as any;
    expect(writing.project).toMatchObject({ id: "short-survey", name: "short-survey", authors: [{ name: "Test Author", email: "test@example.invalid" }] });
    expect(writing.research).toMatchObject({ paper_profile: "flagship_short_paper", provider: "multi", workflow_profile: "deep" });
    expect(writing.writing.target_length_words).toBe(8000);
  });

  it("rejects experiment-only options for a survey", () => {
    const workspace = path.join(temporaryRoot, "invalid-survey-experiment");
    const result = run(["init", workspace, "--template", "paper.survey", "--topic", "No execution", "--experiment-authoring", "agentic"]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("only valid for paper.empirical");
  });

  it("binds repository empirical writing and trials to the same immutable revision", async () => {
    const repository = path.join(temporaryRoot, "local-model-repository");
    await fs.mkdir(repository, { recursive: true });
    expect(spawnSync("git", ["init"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    expect(spawnSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    expect(spawnSync("git", ["config", "user.name", "MrMaLiang Test"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    await fs.writeFile(path.join(repository, "README.md"), "# Pinned model repository\n", "utf8");
    expect(spawnSync("git", ["add", "README.md"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    expect(spawnSync("git", ["commit", "-m", "fixture"], { cwd: repository, timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).status).toBe(0);
    const revision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS, killSignal: "SIGKILL" }).stdout.trim();

    const workspace = path.join(temporaryRoot, "repository-empirical");
    const result = run(["init", workspace, "--blueprint", "nanochat-agentic-empirical-paper", "--repository", repository]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const experiment = parse(await fs.readFile(path.join(workspace, "experiment", "experiment.yaml"), "utf8")) as any;
    const writing = parse(await fs.readFile(path.join(workspace, "writing", "longwrite.yaml"), "utf8")) as any;
    expect(experiment.inputs.code[0].revision).toBe(revision);
    expect(writing.research.codebases[0].ref).toBe(revision);
    expect(writing.research.experiment).toMatchObject({ codebase_id: experiment.inputs.code[0].id, input_id: experiment.inputs.code[0].id });
  });
});
