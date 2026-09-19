import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Who owns which file, and what happens when that is violated.
 *
 * `syncWorkspace` rewrote `project_brief.md` unconditionally. Anything an
 * author put there was gone on the next sync, with no warning and no way to
 * tell it had happened. Meanwhile nothing distinguished a generated file
 * from a hand-written one, so an edit to `longwrite.yaml` might survive
 * until the next regeneration and then vanish.
 *
 * The rule now: `project-brief.yaml` is the author's and is never written by
 * sync. Everything sync produces carries a provenance header naming the
 * source it was generated from and a digest of its own body. A body that no
 * longer matches its digest was edited by hand, and sync stops and asks
 * instead of overwriting it.
 */

export const GENERATED_MARKER = "longwrite:generated";

export type GeneratedFile = {
  /** Workspace-relative path. */
  path: string;
  /** Comment syntax for this file type. */
  comment: "#" | "<!--";
};

export const GENERATED_FILES: GeneratedFile[] = [
  { path: "longwrite.yaml", comment: "#" },
  { path: "malaclaw.yaml", comment: "#" },
  { path: "project_brief.md", comment: "<!--" },
];

function digestBody(body: string): string {
  return crypto.createHash("sha256").update(body).digest("hex").slice(0, 16);
}

function header(file: GeneratedFile, bodyDigest: string): string {
  const lines = [
    `${GENERATED_MARKER} v1`,
    `source: project-brief.yaml`,
    `body-sha256: ${bodyDigest}`,
    `Do not edit. Edit project-brief.yaml and run \`longwrite sync\`.`,
  ];
  if (file.comment === "#") return `${lines.map((line) => `# ${line}`).join("\n")}\n`;
  return `<!-- ${lines.join("\n     ")} -->\n`;
}

/** Split a generated file into its provenance header and its body. */
export function splitGenerated(file: GeneratedFile, raw: string): { bodyDigest?: string; body: string } {
  if (file.comment === "#") {
    const lines = raw.split("\n");
    if (!lines[0]?.startsWith(`# ${GENERATED_MARKER}`)) return { body: raw };
    const end = lines.findIndex((line, index) => index > 0 && !line.startsWith("# "));
    const headerLines = lines.slice(0, end < 0 ? lines.length : end);
    const digest = headerLines.find((line) => line.includes("body-sha256:"))?.split("body-sha256:")[1]?.trim();
    return { ...(digest ? { bodyDigest: digest } : {}), body: lines.slice(end < 0 ? lines.length : end).join("\n").replace(/^\n/, "") };
  }
  const match = raw.match(/^<!--([\s\S]*?)-->\n?/);
  if (!match || !match[1]?.includes(GENERATED_MARKER)) return { body: raw };
  const digest = match[1].split("body-sha256:")[1]?.split("\n")[0]?.trim();
  return { ...(digest ? { bodyDigest: digest } : {}), body: raw.slice(match[0].length) };
}

export type OwnershipConflict = {
  path: string;
  reason: "edited_by_hand" | "not_generated";
  message: string;
  action: string;
};

/**
 * Would regenerating this file destroy something the system did not write?
 *
 * That question, and not "does the file have a header", is the whole rule.
 * A file whose content already equals what regeneration would produce has
 * nothing to lose, whoever wrote it — a sibling tool that generates the same
 * configuration, or a first sync over a scaffold. Treating those as
 * conflicts produced false alarms on exactly the workflows that were
 * behaving correctly, and a warning people learn to force past is worse than
 * no warning at all.
 */
export async function findOwnershipConflict(
  workspaceDir: string,
  file: GeneratedFile,
  expectedBody: string,
): Promise<OwnershipConflict | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(workspaceDir, file.path), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { bodyDigest, body } = splitGenerated(file, raw);
  // Converging on the same bytes: writing it changes nothing.
  if (body === expectedBody) return undefined;
  if (bodyDigest === undefined) {
    return {
      path: file.path, reason: "not_generated",
      message: `${file.path} has no generation provenance and differs from what the brief compiles to, so it may contain hand-written content.`,
      action: "Move anything you want to keep into project-brief.yaml (notes: for prose), then re-run with --force-regenerate.",
    };
  }
  if (digestBody(body) !== bodyDigest) {
    return {
      path: file.path, reason: "edited_by_hand",
      message: `${file.path} was edited after it was generated; regenerating would discard those edits.`,
      action: "Move the change into project-brief.yaml (or its advanced: block), then re-run `maliang sync`. Use --force-regenerate to discard the edits.",
    };
  }
  return undefined;
}

export type GenerationDrift = {
  path: string;
  status: "missing" | "stale" | "edited_by_hand" | "not_generated" | "unreadable";
  message: string;
  action: string;
};

/**
 * Whether the generated files on disk are the ones this brief compiles to.
 *
 * Deliberately NOT `findOwnershipConflicts`. That answers a different
 * question — "would regenerating destroy someone's work?" — and it is right to
 * stay silent about a file that is merely absent or merely out of date,
 * because `sync` is about to write it.
 *
 * `check` is asked something else: will `run` execute what this brief says?
 * `run` executes `malaclaw.yaml` from disk. A manifest that is missing,
 * unparseable, or simply older than the brief is invisible to an ownership
 * check and fatal to that question, which is how "Ready to run" came to be
 * printed for a workspace whose execution config still carried the previous
 * topic and the previous budget.
 */
export async function findGenerationDrift(
  workspaceDir: string,
  expected: Partial<Record<string, string>>,
): Promise<GenerationDrift[]> {
  const drift: GenerationDrift[] = [];
  for (const file of GENERATED_FILES) {
    const expectedBody = expected[file.path];
    if (expectedBody === undefined) continue;

    let raw: string;
    try {
      raw = await fs.readFile(path.join(workspaceDir, file.path), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      drift.push({
        path: file.path, status: "missing",
        message: `${file.path} does not exist, so there is nothing for this workspace to run.`,
        action: "Run `maliang sync <workspace>` to generate it from project-brief.yaml.",
      });
      continue;
    }

    const { bodyDigest, body } = splitGenerated(file, raw);
    if (body === expectedBody) continue;
    if (bodyDigest === undefined) {
      drift.push({
        path: file.path, status: "not_generated",
        message: `${file.path} has no generation provenance and differs from what the brief compiles to, so it may contain hand-written content.`,
        action: "Move anything you want to keep into project-brief.yaml, then re-run `maliang sync --force-regenerate`.",
      });
      continue;
    }
    if (digestBody(body) !== bodyDigest) {
      drift.push({
        path: file.path, status: "edited_by_hand",
        message: `${file.path} was edited after it was generated; running would execute those edits rather than the brief.`,
        action: "Move the change into project-brief.yaml (or its advanced: block), then re-run `maliang sync`.",
      });
      continue;
    }
    // Intact, generated, and no longer what the brief produces: the brief was
    // edited and never synced.
    drift.push({
      path: file.path, status: "stale",
      message: `${file.path} is older than project-brief.yaml; it was generated from an earlier version of the brief, so running would execute the previous configuration.`,
      action: "Run `maliang sync <workspace>` to regenerate it, then check again.",
    });
  }
  return drift;
}

/** Check every generated file whose regenerated body is known. */
export async function findOwnershipConflicts(
  workspaceDir: string,
  expected: Partial<Record<string, string>>,
): Promise<OwnershipConflict[]> {
  const conflicts: OwnershipConflict[] = [];
  for (const file of GENERATED_FILES) {
    const body = expected[file.path];
    if (body === undefined) continue;
    const conflict = await findOwnershipConflict(workspaceDir, file, body);
    if (conflict) conflicts.push(conflict);
  }
  return conflicts;
}

/** Write a generated file with its provenance header. */
export async function writeGenerated(workspaceDir: string, file: GeneratedFile, body: string): Promise<void> {
  const target = path.join(workspaceDir, file.path);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${header(file, digestBody(body))}${body}`, "utf-8");
}

/** Read a generated file's body, ignoring its provenance header. */
export async function readGeneratedBody(workspaceDir: string, file: GeneratedFile): Promise<string | undefined> {
  try {
    return splitGenerated(file, await fs.readFile(path.join(workspaceDir, file.path), "utf-8")).body;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
