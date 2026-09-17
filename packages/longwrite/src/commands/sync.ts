import path from "node:path";
import { syncWorkspace } from "../lib/sync.js";

export async function runSync(
  workspaceDir: string,
  options: { force?: boolean } = {},
): Promise<void> {
  const resolved = path.resolve(workspaceDir);
  const result = await syncWorkspace(resolved, options);

  // A conflict means NOTHING was written. Reporting it as a partial success
  // would be the same silent-overwrite failure in a friendlier voice.
  if (result.conflicts.length > 0) {
    console.error(`Refusing to regenerate ${resolved}: a generated file was edited by hand.\n`);
    for (const conflict of result.conflicts) {
      console.error(`  ${conflict.path}: ${conflict.message}`);
      console.error(`    ${conflict.action}\n`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Synced LongWrite derived files in ${resolved}`);
  for (const file of result.written) console.log(`  + ${file}`);
  if (result.plan) {
    console.log("\nRun `maliang plan <workspace>` for what this configuration will produce.");
  }
}
