/**
 * `node src/host/rollback-cli.ts [--state-dir <dir>]`: returns Neul's checkout to the last revision it started on.
 * For an update that broke startup, including a broken `cli.ts`: it loads nothing but Node built-ins, the
 * state-directory resolver and the rollback module.
 */
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { emergencyRollback } from "./rollback.ts";

try {
  const { values } = parseArgs({ options: { "state-dir": { type: "string" } } });
  const { from, to } = emergencyRollback(values["state-dir"], fileURLToPath(new URL("../../", import.meta.url)));
  console.log(`ROLLED_BACK ${from} -> ${to}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
