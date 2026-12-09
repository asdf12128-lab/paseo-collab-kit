import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearCleaned, isCleaned } from "./cleanup";
import { doneStarting, isCleaning, isStarting, markStarting } from "./guards";

// New-Collab waits for each agent to answer "ready", which can take minutes, so it runs on its own.
// The room shows the agents as soon as Paseo creates them. PC and phone may both open the room while
// one start is running, and a cleanup must not run at the same time (shared guards).

// collab.json sits next to New-Collab.ps1; without it, or with "codex": false, Claude works alone.
export function handleCollabSettings(): { codex: boolean } {
  const home = process.env.PASEO_HOME;
  if (!home) return { codex: false };
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(home), "collab.json"), "utf8").replace(/^\uFEFF/, "")) as { codex?: unknown };
    return { codex: parsed.codex === true };
  } catch {
    return { codex: false };
  }
}

interface StartInput {
  project: string;
  workspaceId: string;
  task?: string;
  claudeId?: string;
  codexId?: string;
  manual?: boolean;
}

export async function handleStartCollab({ project, workspaceId, task, claudeId, codexId, manual }: StartInput): Promise<{ started: boolean; reason?: string; held?: boolean }> {
  const home = process.env.PASEO_HOME;
  if (!home) return { started: false, reason: "PASEO_HOME이 없습니다." };
  if (!existsSync(project) || !statSync(project).isDirectory()) return { started: false, reason: `폴더가 없습니다: ${project}` };
  if (claudeId && (codexId || !handleCollabSettings().codex)) return { started: false, reason: "이미 에이전트가 모두 있습니다." };
  // After a cleanup only the owner's own "에이전트 준비" starts peers again.
  if (!manual && isCleaned(workspaceId)) return { started: false, reason: "정리된 작업 공간입니다.", held: true };
  if (isCleaning(workspaceId)) return { started: false, reason: "정리하는 중입니다.", held: true };
  if (isStarting(workspaceId)) return { started: false, reason: "이미 시작하는 중입니다." };
  markStarting(workspaceId);
  if (manual) {
    try {
      await clearCleaned(workspaceId);
    } catch (error) {
      doneStarting(workspaceId);
      return { started: false, reason: `정리 표시를 지우지 못했습니다: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  const root = dirname(home);
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "New-Collab.ps1"), "-Project", project, "-WorkspaceId", workspaceId];
  let taskFile: string | null = null;
  if (task?.trim()) {
    const tmp = join(root, "tmp");
    mkdirSync(tmp, { recursive: true });
    taskFile = join(tmp, `task-${Date.now()}.txt`);
    writeFileSync(taskFile, task, "utf8");
    args.push("-TaskFile", taskFile);
  }
  if (claudeId) args.push("-ClaudeId", claudeId);
  if (codexId) args.push("-CodexId", codexId);

  let log: number;
  try {
    log = openSync(join(home, "new-collab.log"), "a");
  } catch (error) {
    doneStarting(workspaceId);
    return { started: false, reason: `로그 파일을 열지 못했습니다: ${error instanceof Error ? error.message : String(error)}` };
  }
  writeFileSync(log, `\n[${new Date().toISOString()}] start ${project} ${workspaceId}${claudeId ? " keep claude" : ""}${codexId ? " keep codex" : ""}\n`);
  // Not detached: on Windows a detached PowerShell without a console exits at once with code 0.
  const child = spawn("powershell.exe", args, { stdio: ["ignore", log, log], windowsHide: true });
  child.on("error", () => doneStarting(workspaceId));
  child.on("exit", (code) => {
    writeFileSync(log, `[${new Date().toISOString()}] exit ${code}\n`);
    closeSync(log);
    // The guard only covers a start that is still running.
    doneStarting(workspaceId);
    if (taskFile) rmSync(taskFile, { force: true });
  });
  child.unref();
  return { started: true };
}
