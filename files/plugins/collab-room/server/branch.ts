// "분기": copies the room's peers into a new collab room. Each session is copied by its own CLI's fork
// (Claude Agent SDK forkSession, Codex app-server thread/fork, the same calls Paseo uses for rewind),
// so the copies keep the full conversation, not a summary. The copies are imported into one new
// workspace for the same project folder. Copying calls no model; the one short note each copy gets
// (who its new peer is) is the only usage.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { RpcInput } from "@getpaseo/plugin";
import type { branchStart, branchState } from "../shared/contracts";
import { agentStatus, findTranscript, paseo, readAgentRecord, type AgentRecord } from "./cleanup";
import { doneStarting, isCleaning, isStarting, markStarting } from "./guards";

const home = () => {
  const value = process.env.PASEO_HOME;
  if (!value) throw new Error("PASEO_HOME이 없습니다.");
  return value;
};

// Paseo's own packages, from the app this daemon runs on.
const appModules = () => path.join(path.dirname(process.execPath), "resources", "app.asar", "node_modules");

// A copy is taken only while no turn is running; "closed" is an idle agent Paseo has not loaded yet.
const STILL = new Set(["idle", "closed"]);
const CODEX_FORK_TIMEOUT_MS = 60_000;

interface BranchJob {
  id: string;
  state: "running" | "done" | "failed";
  message: string;
  workspaceId: string | null;
}

const jobs = new Map<string, BranchJob>();

function publicJob(job: BranchJob | undefined) {
  return job ? { id: job.id, state: job.state, message: job.message, workspaceId: job.workspaceId } : null;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------- Session copies ----------

type TranscriptEntry = Record<string, unknown> & { type: string };

/** Copies a Claude session with the SDK, reading and writing beside the transcript Claude Code wrote. */
async function forkClaude(sessionId: string, transcript: string, title: string): Promise<string> {
  const sdkFile = path.join(appModules(), "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
  const sdk = (await import(pathToFileURL(sdkFile).href)) as {
    forkSession?: (id: string, options: { sessionStore: unknown; title?: string }) => Promise<{ sessionId: string }>;
  };
  if (typeof sdk.forkSession !== "function") throw new Error("이 Paseo의 Claude SDK에는 세션 복제 기능이 없습니다.");
  const folder = path.dirname(transcript);
  const fileOf = (id: string) => path.join(folder, `${id}.jsonl`);
  const store = {
    async load({ sessionId: id }: { sessionId: string }): Promise<TranscriptEntry[] | null> {
      let text: string;
      try {
        text = await readFile(fileOf(id), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const entries: TranscriptEntry[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const value = JSON.parse(line) as unknown;
          if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { type?: unknown }).type === "string") {
            entries.push(value as TranscriptEntry);
          }
        } catch {
          // A line that is not JSON is skipped, as the SDK's own reader does.
        }
      }
      return entries;
    },
    async append({ sessionId: id }: { sessionId: string }, entries: unknown[]): Promise<void> {
      await appendFile(fileOf(id), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "utf8");
    },
  };
  // Without a title the SDK names the copy "<first prompt> (fork)", which Paseo shows as the sender name.
  const { sessionId: copy } = await sdk.forkSession(sessionId, { sessionStore: store, title });
  return copy;
}

/** The Codex CLI the launcher puts on PATH: the newest one the Codex app installed. */
function codexExecutable(): string {
  const root = path.join(process.env.LOCALAPPDATA ?? "", "OpenAI", "Codex", "bin");
  try {
    const found = readdirSync(root)
      .map((dir) => path.join(root, dir, "codex.exe"))
      .filter((file) => existsSync(file))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (found[0]) return found[0];
  } catch {
    // No Codex app folder: fall back to PATH.
  }
  return "codex";
}

type CodexRequest = (method: string, params: unknown) => Promise<unknown>;

/** Runs `work` against a short-lived `codex app-server`. No turn runs, so no model is called. */
function withCodex<T>(work: (request: CodexRequest) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(codexExecutable(), ["app-server"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    let nextId = 1;
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const waiter of pending.values()) waiter.reject(error ?? new Error("Codex closed"));
      pending.clear();
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolve(value as T);
    };
    const timer = setTimeout(() => finish(new Error("Codex가 응답하지 않습니다.")), CODEX_FORK_TIMEOUT_MS);
    // A write to a Codex that already exited fails on stdin, not on the process; without this
    // listener that error would be unhandled and take the daemon down.
    child.stdin.on("error", (error) => finish(error));
    const request: CodexRequest = (method, params) =>
      new Promise<unknown>((ok, fail) => {
        if (settled) {
          fail(new Error("Codex closed"));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve: ok, reject: fail });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof message.id !== "number") return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => finish(new Error(`Codex가 끝나 버렸습니다 (코드 ${code}). ${stderr.trim().split(/\r?\n/).pop() ?? ""}`)));
    (async () => {
      await request("initialize", { clientInfo: { name: "collab_room", title: "Collab room", version: "1" }, capabilities: null });
      if (!settled) child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      return work(request);
    })().then(
      (value) => finish(null, value),
      (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
    );
  });
}

/** Copies a Codex thread with Codex's own thread/fork. */
function forkCodex(threadId: string): Promise<string> {
  return withCodex(async (request) => {
    const result = (await request("thread/fork", { threadId, excludeTurns: true })) as { thread?: { id?: string } };
    const id = result.thread?.id;
    if (!id) throw new Error("Codex가 복제한 대화의 id를 주지 않았습니다.");
    return id;
  });
}

/** Moves copies of a failed branch to Codex's archive (restorable in the Codex app). */
function archiveCodexThreads(threadIds: string[]): Promise<void> {
  return withCodex(async (request) => {
    for (const threadId of threadIds) await request("thread/archive", { threadId });
  });
}

// ---------- Paseo daemon ----------

interface DaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  importAgent(input: Record<string, unknown>): Promise<unknown>;
  fetchWorkspaces(): Promise<unknown>;
  setAgentModel(id: string, model: string | null): Promise<unknown>;
  setAgentMode(id: string, mode: string): Promise<unknown>;
  setAgentThinkingOption(id: string, option: string | null): Promise<unknown>;
  updateAgent(id: string, updates: { name?: string; labels?: Record<string, string> }): Promise<unknown>;
  setWorkspaceTitle(id: string, title: string | null): Promise<unknown>;
  sendAgentMessage(id: string, text: string): Promise<unknown>;
  archiveAgent(id: string): Promise<unknown>;
  archiveWorkspace(id: string): Promise<unknown>;
}

function daemonAddress(): string {
  try {
    const config = JSON.parse(readFileSync(path.join(home(), "config.json"), "utf8")) as { daemon?: { listen?: unknown } };
    const listen = config.daemon?.listen;
    if (typeof listen === "string" && /^[\w.-]+:\d+$/.test(listen)) return listen;
  } catch {
    // Default address below.
  }
  return "127.0.0.1:6769";
}

/** Import with a workspace is in Paseo's protocol but not its CLI, so this uses Paseo's own client. */
async function connectDaemon(): Promise<DaemonClient> {
  const file = path.join(appModules(), "@getpaseo", "client", "dist", "node", "index.js");
  const mod = (await import(pathToFileURL(file).href)) as {
    createHostClient?: (connection: string, config: Record<string, unknown>) => DaemonClient;
  };
  if (typeof mod.createHostClient !== "function") throw new Error("이 Paseo의 클라이언트를 찾지 못했습니다.");
  const client = mod.createHostClient(daemonAddress(), { clientId: `collab-room-branch-${Date.now().toString(36)}`, clientType: "cli", connectTimeoutMs: 15_000 });
  await client.connect();
  return client;
}

/** Model, mode and thinking level as `paseo inspect` shows them; a copy is set to match. */
async function settingsOf(id: string): Promise<{ model: string | null; mode: string | null; thinking: string | null }> {
  try {
    const value = JSON.parse(await paseo(["inspect", id, "--json"])) as Record<string, unknown>;
    const pick = (...names: string[]) => {
      for (const name of names) if (typeof value[name] === "string" && (value[name] as string).trim()) return value[name] as string;
      return null;
    };
    return { model: pick("model", "Model"), mode: pick("mode", "Mode"), thinking: pick("thinking", "Thinking") };
  } catch {
    return { model: null, mode: null, thinking: null };
  }
}

async function workspaceTitle(client: DaemonClient, workspaceId: string): Promise<string | null> {
  try {
    const payload = (await client.fetchWorkspaces()) as Record<string, unknown>;
    const list = [payload.entries, payload.workspaces, payload].find(Array.isArray) as Record<string, unknown>[] | undefined;
    const hit = list?.find((item) => item.workspaceId === workspaceId || item.id === workspaceId);
    const title = hit?.title ?? hit?.name;
    return typeof title === "string" && title.trim() ? title.trim() : null;
  } catch {
    return null;
  }
}

// ---------- The job ----------

interface Source {
  role: "claude" | "codex";
  title: string;
  record: AgentRecord;
  /** Activity when the branch was accepted (see activityOf). */
  activity: Activity;
}

function briefFor(me: { title: string }, peer: { title: string; id: string; oldId: string } | null, cwd: string): string {
  const peerLine = peer
    ? `In this room your peer is now ${peer.title}, agent id ${peer.id}. Send peer messages only to that id from now on, never to ${peer.oldId}.`
    : "This room has no peer.";
  return [
    `[from:owner] You are ${me.title} in a new collab room. This conversation was copied into it as a branch; the original room keeps its own agents, which may keep working.`,
    peerLine,
    `The project folder \`${cwd}\` is shared with the original room and was not copied, so check the current state of files before editing.`,
    "Do not reply to this message.",
  ].join(" ");
}

/**
 * What changes when a turn runs, but not when the agent is only renamed or reconfigured: the last
 * message sent to it and the size of its transcript. Compared before and after copying.
 */
interface Activity {
  lastMessage: string;
  file: string | null;
  size: number | null;
}

async function activityOf(record: AgentRecord | null): Promise<Activity> {
  const raw = (record ?? {}) as Record<string, unknown>;
  const file = record ? await findTranscript(record) : null;
  let size: number | null = null;
  try {
    if (file) size = statSync(file).size;
  } catch {
    size = null;
  }
  return { lastMessage: String(raw.lastUserMessageAt ?? ""), file, size };
}

/** Codex compresses an idle rollout to .zst later; that changes the file, not the conversation. */
function sameActivity(before: Activity, after: Activity): boolean {
  if (before.lastMessage !== after.lastMessage || !after.file) return false;
  if (before.file === after.file) return before.size === after.size;
  return before.file?.replace(/\.zst$/, "") === after.file.replace(/\.zst$/, "");
}

/** Copies whose room was never made. Codex copies go to Codex's archive; Claude copies are only reported. */
async function discardCopies(copies: { source: Source; sessionId: string; file?: string }[]): Promise<string> {
  const codex = copies.filter((copy) => copy.source.role === "codex").map((copy) => copy.sessionId);
  let note = "";
  if (codex.length) {
    try {
      await archiveCodexThreads(codex);
    } catch (error) {
      note += ` Codex 복제본을 보관하지 못했습니다(${codex.join(", ")}): ${errorText(error)}`;
    }
  }
  const claude = copies.filter((copy) => copy.source.role === "claude");
  if (claude.length) note += ` 쓰이지 않은 Claude 복제 기록: ${claude.map((copy) => copy.file ?? copy.sessionId).join(", ")}`;
  return note;
}

async function runBranch(job: BranchJob, sourceWorkspace: string, sources: Source[]): Promise<void> {
  const say = (message: string) => {
    job.message = message;
  };
  const cwd = sources[0].record.cwd;
  say("원래 대화를 복제하는 중입니다.");
  const copies: { source: Source; sessionId: string; file?: string }[] = [];
  try {
    for (const source of sources) {
      const sessionId = source.record.persistence?.sessionId;
      if (!sessionId) throw new Error(`${source.title}의 세션 id가 없습니다.`);
      if (source.role === "claude") {
        const transcript = await findTranscript(source.record);
        if (!transcript || !transcript.endsWith(".jsonl")) throw new Error(`${source.title}의 대화 기록 파일을 찾지 못했습니다.`);
        const copy = await forkClaude(sessionId, transcript, source.title);
        copies.push({ source, sessionId: copy, file: path.join(path.dirname(transcript), `${copy}.jsonl`) });
      } else {
        copies.push({ source, sessionId: await forkCodex(sessionId) });
      }
    }
    // Nothing stops a message from reaching a source agent while it is copied; if either one moved,
    // the copies may not match each other (or may hold half a turn), so this snapshot is not used.
    for (const source of sources) {
      const status = await agentStatus(source.record.id);
      if (!sameActivity(source.activity, await activityOf(await readAgentRecord(source.record.id))) || !status || !STILL.has(status)) {
        throw new Error(`복제하는 동안 ${source.title}가 일을 시작했습니다. 끝난 뒤에 다시 분기하세요.`);
      }
    }
  } catch (error) {
    throw new Error(`${errorText(error)}${await discardCopies(copies)}`);
  }

  say("새 협업방을 만드는 중입니다.");
  let client: DaemonClient;
  try {
    client = await connectDaemon();
  } catch (error) {
    throw new Error(`${errorText(error)}${await discardCopies(copies)}`);
  }
  const imported: { source: Source; id: string }[] = [];
  // A copy whose import was sent may be in Paseo even when no reply came back; those are left alone.
  const attempted = new Set<Source>();
  let workspaceId: string | null = null;
  try {
    for (const copy of copies) {
      attempted.add(copy.source);
      const result = (await client.importAgent({
        provider: copy.source.record.provider,
        sessionId: copy.sessionId,
        cwd,
        ...(workspaceId ? { workspaceId } : { newWorkspace: true }),
        labels: { "collab-branch-of": sourceWorkspace },
      })) as { agent?: { id?: string; workspaceId?: string | null }; id?: string; workspaceId?: string | null };
      const agent = result.agent ?? result;
      if (!agent.id) throw new Error("Paseo가 가져온 에이전트의 id를 주지 않았습니다.");
      imported.push({ source: copy.source, id: agent.id });
      if (!workspaceId) {
        if (!agent.workspaceId) throw new Error("Paseo가 새 작업 공간을 만들지 않았습니다.");
        workspaceId = agent.workspaceId;
        // The new room must not pair new peers of its own while this job fills it.
        markStarting(workspaceId);
        job.workspaceId = workspaceId;
      }
    }
    if (!workspaceId) throw new Error("새 작업 공간이 없습니다.");

    say("새 협업방을 맞추는 중입니다.");
    const baseTitle = (await workspaceTitle(client, sourceWorkspace)) ?? path.basename(cwd);
    await client.setWorkspaceTitle(workspaceId, `${baseTitle} · 분기`).catch(() => undefined);
    for (const { source, id } of imported) {
      await client.updateAgent(id, { name: source.title }).catch(() => undefined);
      const settings = await settingsOf(source.record.id);
      if (settings.model) await client.setAgentModel(id, settings.model).catch(() => undefined);
      if (settings.mode) await client.setAgentMode(id, settings.mode).catch(() => undefined);
      if (settings.thinking) await client.setAgentThinkingOption(id, settings.thinking).catch(() => undefined);
    }

    say("새 협업방의 에이전트에게 상대를 알리는 중입니다.");
    for (const { source, id } of imported) {
      const peer = imported.find((other) => other.id !== id);
      await client.sendAgentMessage(
        id,
        briefFor(source, peer ? { title: peer.source.title, id: peer.id, oldId: peer.source.record.id } : null, cwd),
      );
    }
    job.state = "done";
    say("새 협업방을 만들었습니다.");
  } catch (error) {
    // Undo what this job made, reversibly: archived agents and workspaces can be restored in Paseo.
    for (const { id } of imported) await client.archiveAgent(id).catch(() => undefined);
    if (workspaceId) await client.archiveWorkspace(workspaceId).catch(() => undefined);
    const unused = copies.filter((copy) => !attempted.has(copy.source));
    const unsure = copies.filter((copy) => attempted.has(copy.source) && !imported.some((item) => item.source === copy.source));
    let note = imported.length ? " 만들다 만 새 협업방은 보관했습니다." : "";
    if (unsure.length) note += ` 가져오기 결과를 알 수 없는 복제본은 그대로 두었습니다: ${unsure.map((copy) => copy.file ?? copy.sessionId).join(", ")}`;
    throw new Error(`${errorText(error)}${note}${await discardCopies(unused)}`);
  } finally {
    if (workspaceId) doneStarting(workspaceId);
    await client.close().catch(() => undefined);
  }
}

/**
 * Whether this install's New-Collab.ps1 pairs Codex. The kit's script reads collab.json (no file or
 * "codex": false means Claude alone); a script that does not read it always starts both.
 */
function codexPaired(): boolean {
  const root = path.dirname(home());
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, "collab.json"), "utf8").replace(/^\uFEFF/, "")) as { codex?: unknown };
    return parsed.codex === true;
  } catch {
    try {
      return !readFileSync(path.join(root, "New-Collab.ps1"), "utf8").includes("collab.json");
    } catch {
      return true;
    }
  }
}

export async function handleBranchStart({ workspaceId, claudeId, codexId }: RpcInput<typeof branchStart>) {
  const refuse = (reason: string) => ({ started: false, reason, job: publicJob(jobs.get(workspaceId)) });
  if (jobs.get(workspaceId)?.state === "running") return refuse("이미 분기하는 중입니다.");
  if (isCleaning(workspaceId)) return refuse("정리하는 중에는 분기할 수 없습니다.");
  if (isStarting(workspaceId)) return refuse("에이전트를 준비하는 중에는 분기할 수 없습니다.");
  // A room missing a peer would get a brand-new one (not a copy) in the branch, so both are required
  // wherever the room pairs both.
  if (!claudeId || (codexPaired() && !codexId)) return refuse("두 에이전트가 모두 있는 협업방만 분기할 수 있습니다.");
  const wanted = [
    { role: "claude" as const, id: claudeId },
    { role: "codex" as const, id: codexId },
  ].filter((item): item is { role: "claude" | "codex"; id: string } => Boolean(item.id));

  // Reserved before the checks below, which wait on files and the CLI: a second click must not pass too.
  // No cleanup or new pairing in the source room while its sessions are being copied.
  const previous = jobs.get(workspaceId);
  const job: BranchJob = { id: Date.now().toString(36), state: "running", message: "분기를 시작합니다.", workspaceId: null };
  jobs.set(workspaceId, job);
  markStarting(workspaceId);
  const release = (reason: string) => {
    if (previous) jobs.set(workspaceId, previous);
    else jobs.delete(workspaceId);
    doneStarting(workspaceId);
    return refuse(reason);
  };

  const sources: Source[] = [];
  for (const { role, id } of wanted) {
    const record = await readAgentRecord(id);
    // Only the built-in providers: a custom profile may use other credentials, and its copy would be
    // imported under the built-in one.
    if (!record || record.provider !== role) return release("Paseo 기본 Claude·Codex 에이전트만 분기할 수 있습니다.");
    if (record.workspaceId !== workspaceId) return release("이 협업방의 에이전트가 아닙니다.");
    const status = await agentStatus(id);
    if (!status || !STILL.has(status)) return release(`${record.title ?? role}가 일하는 중입니다. 두 에이전트가 모두 쉬고 있을 때 분기하세요.`);
    sources.push({ role, title: record.title?.trim() || `${role}-peer`, record, activity: await activityOf(record) });
  }
  if (new Set(sources.map((source) => path.resolve(source.record.cwd).toLowerCase())).size > 1) {
    return release("두 에이전트의 프로젝트 폴더가 다릅니다.");
  }

  runBranch(job, workspaceId, sources)
    .catch((error: unknown) => {
      job.state = "failed";
      job.message = `분기하지 못했습니다: ${errorText(error)}`;
    })
    .finally(() => doneStarting(workspaceId));
  return { started: true, job: publicJob(job) };
}

export function handleBranchState({ workspaceId }: RpcInput<typeof branchState>) {
  return { job: publicJob(jobs.get(workspaceId)) };
}
