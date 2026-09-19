import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { engineLifecycleStatus, readEngineFlowStatus } from "../src/lifecycle.js";

/**
 * A successful return is not a finished manuscript.
 *
 * MalaClaw exits nonzero only for `failed`. Every other outcome — a run paused
 * at an outline-approval gate, an operator pause, a blocker, a cancellation —
 * returns normally. The public wrapper treated "the subprocess returned" as
 * "the writing is done" and recorded `writing: completed`, so a run waiting
 * for a human to approve an outline was reported to the operator, and to
 * release readiness, as a completed paper.
 *
 * The engine already records what actually happened. These map its vocabulary
 * onto the public one explicitly, and refuse to guess: an approval pause is
 * not an error either, so it must not become one.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

async function componentWorkspace(status?: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "maliang-lifecycle-"));
  dirs.push(dir);
  if (status !== undefined) {
    await fs.mkdir(path.join(dir, ".malaclaw", "flow"), { recursive: true });
    await fs.writeFile(path.join(dir, ".malaclaw", "flow", "state.json"),
      JSON.stringify({ version: 1, status, units: {} }), "utf-8");
  }
  return dir;
}

describe("R11 — the public lifecycle reports the engine's actual state", () => {
  it("maps a completed flow to completed", async () => {
    const dir = await componentWorkspace("completed");
    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("completed");
  });

  it("maps an approval pause to awaiting_approval, not completed", async () => {
    const dir = await componentWorkspace("paused_for_approval");

    const mapped = engineLifecycleStatus(await readEngineFlowStatus(dir));

    // The reported defect.
    expect(mapped.status).toBe("awaiting_approval");
    expect(mapped.status).not.toBe("completed");
  });

  it("maps an operator pause to awaiting_approval", async () => {
    const dir = await componentWorkspace("paused_by_operator");
    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("awaiting_approval");
  });

  it("maps a blocker to blocked", async () => {
    const dir = await componentWorkspace("paused_blocker");
    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("blocked");
  });

  it("maps a cancellation to blocked rather than completed", async () => {
    const dir = await componentWorkspace("cancelled");
    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("blocked");
  });

  it("maps a failed flow to blocked", async () => {
    const dir = await componentWorkspace("failed");
    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("blocked");
  });

  it("does not call a still-running flow completed", async () => {
    // The CLI returned while the engine says work is in flight: an orphaned
    // scheduler. Claiming completion here is how a half-written manuscript
    // becomes release-ready.
    const dir = await componentWorkspace("running");
    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("blocked");
  });

  it("refuses to claim completion when there is no engine state at all", async () => {
    const dir = await componentWorkspace();

    const mapped = engineLifecycleStatus(await readEngineFlowStatus(dir));

    expect(mapped.status).toBe("blocked");
    expect(mapped.detail).toMatch(/state|status/i);
  });

  it("refuses to claim completion from unreadable engine state", async () => {
    const dir = await componentWorkspace();
    await fs.mkdir(path.join(dir, ".malaclaw", "flow"), { recursive: true });
    await fs.writeFile(path.join(dir, ".malaclaw", "flow", "state.json"), "{not json", "utf-8");

    expect(engineLifecycleStatus(await readEngineFlowStatus(dir)).status).toBe("blocked");
  });

  it("names the engine status in the recorded detail", async () => {
    const dir = await componentWorkspace("paused_for_approval");

    const mapped = engineLifecycleStatus(await readEngineFlowStatus(dir));

    // An operator reading the lifecycle should not have to open flow state to
    // learn why the phase is not complete.
    expect(mapped.detail).toContain("paused_for_approval");
  });
});
