import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 60_000;
// A real sign-out cannot be fixed by retrying, so one attempt per window is enough.
const RETRY_AFTER_MS = 10 * 60 * 1000;

let lastAttemptAt = 0;
let running: Promise<{ renewed: boolean }> | null = null;

async function renew(): Promise<{ renewed: boolean }> {
  if (Date.now() - lastAttemptAt < RETRY_AFTER_MS) return { renewed: false };
  lastAttemptAt = Date.now();
  // Paseo only reads Claude's token. This command makes the CLI renew it without calling a model.
  await execFileAsync("claude", ["mcp", "list"], { timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
  // Paseo keeps usage for five minutes and plugins have no refresh option; its CLI does.
  await execAsync(`paseo usage --refresh --json --home "${process.env.PASEO_HOME}"`, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
  return { renewed: true };
}

export function handleRenewClaudeLogin(): Promise<{ renewed: boolean }> {
  running ??= renew().finally(() => {
    running = null;
  });
  return running;
}
