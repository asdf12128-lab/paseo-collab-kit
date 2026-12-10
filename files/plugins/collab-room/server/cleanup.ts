// Removing peers from Paseo ("정리"), optionally after they write a handoff of what they did in the room.
// Only the Paseo agent records go: the Claude and Codex transcripts stay on this PC, so each app can still
// continue them. Nothing here calls a model except the handoff prompt the owner chose to send.
import { execFile } from "node:child_process";
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import type { RpcInput } from "@getpaseo/plugin";
import type { cleanupCancel, cleanupStart, cleanupState, sessionOrigins } from "../shared/contracts";
import { doneCleaning, isCleaning, isStarting, markCleaning } from "./guards";

const home = () => {
  const value = process.env.PASEO_HOME;
  if (!value) throw new Error("PASEO_HOME이 없습니다.");
  return value;
};

// ---------- Paseo agent records ----------

export interface AgentRecord {
  id: string;
  provider: string;
  title?: string | null;
  cwd: string;
  createdAt: string;
  lastActivityAt?: string;
  updatedAt?: string;
  workspaceId?: string | null;
  persistence?: { sessionId?: string } | null;
}

// Paseo agent ids are UUIDs; anything else never reaches the CLI.
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function readAgentRecord(id: string): Promise<AgentRecord | null> {
  if (!AGENT_ID.test(id)) return null;
  const root = path.join(home(), "agents");
  // Paseo keeps records as agents/<id>.json or agents/<project>/<id>.json.
  for (const dir of ["", ...(await readdir(root).catch(() => [] as string[]))]) {
    const file = path.join(root, dir, `${id}.json`);
    if (existsSync(file)) {
      try {
        return JSON.parse(await readFile(file, "utf8")) as AgentRecord;
      } catch {
        return null;
      }
    }
  }
  return null;
}

// ---------- Transcript lookup ----------

const transcriptCache = new Map<string, string>();

function claudeRoot(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

function codexRoot(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

async function findClaudeTranscript(sessionId: string): Promise<string | null> {
  const projects = path.join(claudeRoot(), "projects");
  for (const dir of await readdir(projects).catch(() => [] as string[])) {
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

export async function findCodexTranscript(sessionId: string): Promise<string | null> {
  // Codex moves archived threads to archived_sessions (flat).
  const archived = path.join(codexRoot(), "archived_sessions");
  const hit = (await readdir(archived).catch(() => [] as string[])).find((entry) => entry.includes(sessionId));
  if (hit) return path.join(archived, hit);
  // sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl[.zst], newest days first.
  const root = path.join(codexRoot(), "sessions");
  const desc = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).sort().reverse();
  for (const year of await desc(root)) {
    for (const month of await desc(path.join(root, year))) {
      for (const day of await desc(path.join(root, year, month))) {
        const dir = path.join(root, year, month, day);
        const name = (await readdir(dir).catch(() => [] as string[])).find((entry) => entry.includes(sessionId));
        if (name) return path.join(dir, name);
      }
    }
  }
  return null;
}

export async function findTranscript(record: AgentRecord): Promise<string | null> {
  const sessionId = record.persistence?.sessionId;
  if (!sessionId) return null;
  const cached = transcriptCache.get(sessionId);
  // A Codex rollout is compressed (.zst) later, which renames it; look again if the cached one is gone.
  if (cached && existsSync(cached)) return cached;
  const found = record.provider.startsWith("claude") ? await findClaudeTranscript(sessionId) : await findCodexTranscript(sessionId);
  if (found) transcriptCache.set(sessionId, found);
  return found;
}

/** Lines of a transcript, decompressing Codex's .zst files on the fly. */
function transcriptLines(file: string) {
  const raw = createReadStream(file);
  const createZstd = (zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress;
  let source: Readable = raw;
  if (file.endsWith(".zst")) {
    if (!createZstd) {
      raw.destroy();
      throw new Error("이 Node에는 zstd 해제 기능이 없습니다.");
    }
    const unzip = createZstd() as unknown as Readable;
    // pipe() does not forward read errors; hand them to the stream readline listens to.
    raw.on("error", (error) => unzip.destroy(error));
    source = raw.pipe(unzip as unknown as NodeJS.WritableStream) as unknown as Readable;
  }
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  return {
    lines,
    close: () => {
      lines.close();
      if (source !== raw) source.destroy();
      raw.destroy();
    },
  };
}

interface Entry {
  type?: string;
  timestamp?: string;
  entrypoint?: string;
  payload?: { originator?: string; timestamp?: string };
}

function parse(line: string): Entry | null {
  try {
    return JSON.parse(line) as Entry;
  } catch {
    return null;
  }
}

const CLOCK_SLACK_MS = 2 * 60 * 1000;
const OUTSIDE_GAP_MS = 5 * 60 * 1000;
// Paseo drives Claude through the Agent SDK (entrypoint "sdk-cli") and Codex as "codex_cli_rs".
const PASEO_CLAUDE_ENTRYPOINT = "sdk-cli";
const PASEO_CODEX_ORIGINATOR = "codex_cli_rs";

interface Origin {
  id: string;
  transcript: string | null;
  imported: boolean | null;
  continued: boolean | null;
}

/**
 * imported: the transcript existed before Paseo created this agent, or was started by another app.
 * continued (full scan only): someone wrote to it outside Paseo. Claude marks every entry with its
 * entrypoint; Codex does not, so a transcript that runs past Paseo's last activity counts instead.
 */
async function originOf(id: string, full: boolean): Promise<Origin> {
  const record = await readAgentRecord(id);
  const unknown: Origin = { id, transcript: null, imported: null, continued: null };
  if (!record) return unknown;
  const file = await findTranscript(record);
  if (!file) return unknown;
  const created = Date.parse(record.createdAt);
  const lastPaseo = Date.parse(record.lastActivityAt ?? record.updatedAt ?? record.createdAt);
  const isClaude = record.provider.startsWith("claude");
  const { lines, close } = transcriptLines(file);
  let imported: boolean | null = null;
  let continued: boolean | null = full ? false : null;
  let lastTime = 0;
  try {
    for await (const line of lines) {
      const entry = parse(line);
      if (!entry) continue;
      const when = Date.parse(entry.timestamp ?? entry.payload?.timestamp ?? "");
      if (Number.isFinite(when)) lastTime = when;
      if (imported === null) {
        if (isClaude) {
          if (entry.type !== "user" && entry.type !== "assistant") continue;
          imported = (Number.isFinite(when) && when < created - CLOCK_SLACK_MS) || entry.entrypoint !== PASEO_CLAUDE_ENTRYPOINT;
        } else {
          if (entry.type !== "session_meta") continue;
          imported = (Number.isFinite(when) && when < created - CLOCK_SLACK_MS) || entry.payload?.originator !== PASEO_CODEX_ORIGINATOR;
        }
        if (!full) break;
        continue;
      }
      if (isClaude && (entry.type === "user" || entry.type === "assistant") && entry.entrypoint && entry.entrypoint !== PASEO_CLAUDE_ENTRYPOINT) {
        if (Number.isFinite(when) && when >= created) {
          continued = true;
          break;
        }
      }
    }
  } finally {
    close();
  }
  if (full && !isClaude && continued === false && lastTime > lastPaseo + OUTSIDE_GAP_MS) continued = true;
  return { id, transcript: file, imported, continued };
}

export async function handleSessionOrigins({ ids, full }: RpcInput<typeof sessionOrigins>) {
  const items: Origin[] = [];
  for (const id of ids) {
    try {
      items.push(await originOf(id, Boolean(full)));
    } catch {
      items.push({ id, transcript: null, imported: null, continued: null });
    }
  }
  return { items };
}

// ---------- Room state (persisted) ----------

/** A handoff cleanup still waiting for its marker, kept on disk so it survives a daemon restart. */
interface PendingJob {
  id: string;
  workspaceId: string;
  agents: JobAgent[];
  folder: string;
  startedAt: number;
  /** Agents that already received the handoff prompt (a restart mid-send resends only to the rest). */
  sentTo: string[];
  /** Set just before a send; after a restart that agent counts as prompted (never prompted twice). */
  sendingTo?: string | null;
  /** "deleting" once the handoff is accepted; a restart then goes straight to removing the peers. */
  phase?: "waiting" | "deleting" | "kept";
  handoffFile?: string | null;
  /** The marker this job will consume when the removal succeeds. */
  marker?: string | null;
  /** "인수인계만 작성": the document is the whole job; the agents are kept. */
  keep?: boolean;
}

interface RoomState {
  cleaned: Record<string, string>;
  handoffFolder: Record<string, string>;
  pending: Record<string, PendingJob>;
  /** The owner's default handoff folder for every project (else <project>\handoffs). */
  defaultFolder?: string | null;
}

function stateFile(): string {
  return path.join(home(), "collab-room", "room-state.json");
}

function loadState(): RoomState {
  try {
    const value = JSON.parse(readFileSync(stateFile(), "utf8")) as Partial<RoomState>;
    return { cleaned: value.cleaned ?? {}, handoffFolder: value.handoffFolder ?? {}, pending: value.pending ?? {}, defaultFolder: value.defaultFolder ?? null };
  } catch {
    return { cleaned: {}, handoffFolder: {}, pending: {} };
  }
}

let stateQueue: Promise<unknown> = Promise.resolve();

/** Read-modify-write of the state file, one at a time, replacing the file atomically. */
function updateState(change: (state: RoomState) => void): Promise<void> {
  const run = stateQueue.then(async () => {
    const state = loadState();
    change(state);
    await mkdir(path.dirname(stateFile()), { recursive: true });
    const tmp = `${stateFile()}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
    await rename(tmp, stateFile());
  });
  stateQueue = run.catch(() => undefined);
  return run;
}

export function isCleaned(workspaceId: string): boolean {
  return Boolean(loadState().cleaned[workspaceId]);
}

/** Called when the owner starts agents again here: the room may auto-pair from then on. */
export function clearCleaned(workspaceId: string): Promise<void> {
  return updateState((state) => {
    delete state.cleaned[workspaceId];
  });
}

// ---------- Paseo CLI ----------

const CLI_TIMEOUT_MS = 60_000;

/** A failed CLI call. With --json the CLI prints {"error": {"code", "message"}} over several lines. */
class CliError extends Error {
  readonly code: string | null;
  constructor(output: string) {
    const text = output.trim();
    let code: string | null = null;
    let message = text.split(/\r?\n/)[0] ?? "";
    try {
      const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
      code = parsed.error?.code ?? null;
      message = parsed.error?.message ?? code ?? message;
    } catch {
      // Plain text output: keep its first line.
    }
    super(message || "Paseo 명령이 실패했습니다.");
    this.code = code;
  }
}

// The daemon runs on Paseo.exe's Node; run the bundled CLI the way resources\bin\paseo.cmd does, with
// arguments as a list and no shell in between.
export function paseo(args: string[]): Promise<string> {
  const resources = path.join(path.dirname(process.execPath), "resources");
  const runner = path.join(resources, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
  const cli = path.join(resources, "app.asar", "node_modules", "@getpaseo", "cli", "dist", "index.js");
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--disable-warning=DEP0040", runner, "node-script", cli, ...args, "--home", home()],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" }, timeout: CLI_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new CliError((stderr || stdout || error.message).toString()));
        else resolve(stdout.toString());
      },
    );
  });
}

/** The agent's status, or null when Paseo cannot say (treated as "not known to be idle"). */
export async function agentStatus(id: string): Promise<string | null> {
  try {
    const value = JSON.parse(await paseo(["inspect", id, "--json"])) as Record<string, unknown>;
    const status = String(value.status ?? value.Status ?? "").toLowerCase();
    return status || null;
  } catch {
    return null;
  }
}

/** "gone" only on Paseo's own AGENT_NOT_FOUND; a timeout or other error is "unknown". Retried a few times. */
async function agentPresence(id: string): Promise<"present" | "gone" | "unknown"> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await paseo(["inspect", id, "--json"]);
      return "present";
    } catch (error) {
      if (error instanceof CliError && error.code === "AGENT_NOT_FOUND") return "gone";
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return "unknown";
}

// Only an explicit "idle" counts; error, closed, unknown or busy all mean "wait".
const isIdle = (status: string | null) => status === "idle";
const IDLE_WAIT_MS = 10 * 60 * 1000;

// ---------- Cleanup jobs ----------

interface JobAgent {
  id: string;
  title: string;
  provider: string;
}

interface Job {
  id: string;
  workspaceId: string;
  agents: JobAgent[];
  handoff: boolean;
  folder: string | null;
  state: "writing" | "deleting" | "done" | "failed" | "cancelled";
  message: string;
  startedAt: number;
  handoffFile: string | null;
  cancelled: boolean;
  /** Marker file (full path) this job removes when it succeeds; kept on failure so it can be reused. */
  marker: string | null;
  /** Handoff only: write the document and keep the agents (no removal, no hold, no archive). */
  keep: boolean;
}

const jobs = new Map<string, Job>();

function activeJobs(): Job[] {
  return [...jobs.values()].filter((job) => job.state === "writing" || job.state === "deleting");
}
const POLL_MS = 15_000;
// No time limit: a handoff cut by a usage limit simply waits until the agents finish (or the owner
// cancels). Every few polls the peers are checked, in case they were removed elsewhere meanwhile.
const PRESENCE_EVERY_POLLS = 8;
const MARKER_NAME = /^\.handoff-done-[a-z0-9]+$/;

function publicJob(job: Job | undefined) {
  if (!job) return null;
  return { id: job.id, state: job.state, message: job.message, handoffFile: job.handoffFile, agentIds: job.agents.map((agent) => agent.id), keep: job.keep };
}

/** Each peer gets its own copy naming its role by agent id; only the lead writes the marker. */
function handoffPrompt(job: Job, marker: string, me: JobAgent): string {
  const names = job.agents.map((agent) => `${agent.title} (${agent.id})`).join(", ");
  const pair = job.agents.length > 1;
  const lead = leadOf(job);
  const isLead = me.id === lead.id;
  const ask = pair ? "이 협업방에서 둘이 한 일을 기준으로 인수인계 문서 하나를 함께 작성해 주세요." : "이 협업방에서 한 일을 기준으로 인수인계 문서 하나를 작성해 주세요.";
  return [
    job.keep
      ? `[from:owner] 인수인계 문서를 요청합니다: ${names}. 세션과 협업방은 그대로 두고, 문서만 남깁니다. ${ask}`
      : `[from:owner] 이 협업방을 정리합니다: ${names}. Paseo 목록에서만 지우고, 원본 대화 기록은 PC에 남습니다.`,
    job.keep ? "" : `지우기 전에, ${ask}`,
    "",
    `- 위치: ${job.folder} (없으면 만드세요). 이 폴더 밖의 파일은 수정하지 마세요.`,
    `- 파일 이름: 한 일을 잘 나타내는 이름을 ${pair ? "둘이 정해" : "직접 정해"} .md로 지으세요(예: 작업주제-20261204.md). 같은 이름의 파일이 있으면 다른 이름을 쓰세요.`,
    "- 내용: 목표, 한 일과 결과(검증 포함), 남은 일과 다음 단계, 주의할 점, 주요 파일 링크(프로젝트 폴더 기준 상대 경로).",
    pair
      ? isLead
        ? `- 당신(${me.id})이 작성 담당입니다. 초안을 쓰고 상대에게 검토를 요청한 뒤 반영하세요.`
        : `- 당신(${me.id})은 검토 담당입니다. 작성 담당 ${lead.title} (${lead.id})의 초안에 자기 작업 부분을 보완하고 검토 결과를 보내세요. 표시 파일은 만들지 마세요.`
      : "",
    isLead
      ? `- 모두 끝나면 마지막으로 \`${marker}\` 파일을 만들고 그 안에 인수인계 파일 이름 한 줄만 적으세요. ${job.keep ? "그 파일로 작성 완료를 확인합니다." : "그 파일이 생기면 자동으로 정리됩니다."}`
      : "",
    "- 기억과 이 협업방에서 받은 메시지로 작성하세요. 대화 기록을 읽는 Paseo 도구(get_agent_activity 등)는 매번 소유자 승인이 필요하니 쓰지 마세요.",
    job.keep
      ? "- 문서를 마친 뒤에는 새 작업을 시작하지 말고 소유자의 다음 지시를 기다리세요. 코드 수정·빌드·커밋은 하지 마세요."
      : "- 새 작업은 시작하지 말고, 코드 수정·빌드·커밋은 하지 마세요.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** waitIdle (handoff flow): each peer must be idle at the moment it is deleted, never interrupted. */
function leadOf(job: Job): JobAgent {
  return job.agents.find((agent) => agent.provider.startsWith("claude")) ?? job.agents[0];
}

/** Last step of a handoff-only job: remove its marker (finishJob then drops the pending entry). */
async function finishKept(job: Job): Promise<void> {
  let note = "";
  if (job.marker) {
    try {
      await rm(job.marker, { force: true });
    } catch {
      note = ` (완료 표시 파일은 지우지 못했습니다: ${job.marker})`;
    }
  }
  job.state = "done";
  job.message = `인수인계를 작성했습니다: ${job.handoffFile ?? ""}${note}`;
}

async function deleteAgents(job: Job, waitIdle = false): Promise<void> {
  // A cancel accepted at any point before this line wins.
  if (job.cancelled) {
    job.state = "cancelled";
    job.message = "정리를 취소했습니다.";
    return;
  }
  job.state = "deleting";
  job.message = "Paseo 목록에서 지우는 중입니다.";
  // While this runs, the cleaning guard keeps rooms from re-creating peers; the lasting hold is
  // saved below only if something was actually removed.
  const failed: string[] = [];
  let removed = 0;
  let holdSaved = false;
  // Saved on the first removal (or an uncertain one) of this run, so even a daemon restart keeps
  // rooms from re-creating a peer the owner removed.
  const saveHold = async () => {
    if (holdSaved) return;
    holdSaved = true;
    await updateState((state) => {
      state.cleaned[job.workspaceId] = new Date().toISOString();
    });
  };
  for (const agent of job.agents) {
    // Already gone (removed before a restart, or elsewhere): nothing to wait for.
    if ((await agentPresence(agent.id)) === "gone") {
      removed += 1;
      await saveHold();
      continue;
    }
    if (waitIdle) {
      const until = Date.now() + IDLE_WAIT_MS;
      while (!isIdle(await agentStatus(agent.id)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5000));
      if (!isIdle(await agentStatus(agent.id))) {
        failed.push(`${agent.title}: 작업 중이라 지우지 않았습니다.`);
        continue;
      }
    }
    let deleteError: string | null = null;
    try {
      await paseo(["delete", agent.id]);
    } catch (error) {
      deleteError = error instanceof Error ? error.message : String(error);
    }
    // Check the result either way: the CLI can report success without deleting, and a lost reply can
    // hide a delete that did happen.
    const presence = await agentPresence(agent.id);
    if (presence === "gone") removed += 1;
    else failed.push(`${agent.title}: ${presence === "present" ? deleteError ?? "Paseo에 아직 남아 있습니다." : "지워졌는지 확인하지 못했습니다."}`);
    if (presence !== "present") await saveHold();
  }
  // Paseo has no workspace delete; archiving an emptied workspace hides it from the sidebar. Only when
  // no agent record of any kind is left in it, so nothing else is tucked away with it.
  let hidden = false;
  if (removed && !failed.length && (await workspaceAgentCount(job.workspaceId)) === 0) {
    try {
      await paseo(["workspace", "archive", job.workspaceId]);
      hidden = true;
    } catch {
      // Leaving the empty workspace visible is harmless.
    }
  }
  if (failed.length) {
    job.state = "failed";
    job.message = `일부를 지우지 못했습니다. ${failed.join(" / ")}`;
  } else {
    // The handoff's marker goes only now; on failure it stays, so the document can be reused.
    let markerNote = "";
    if (job.marker) {
      try {
        await rm(job.marker, { force: true });
      } catch {
        markerNote = ` (완료 표시 파일은 지우지 못했습니다: ${job.marker})`;
      }
    }
    job.state = "done";
    const base = job.handoffFile ? `정리했습니다. 인수인계: ${job.handoffFile}` : "정리했습니다.";
    job.message = (hidden ? `${base} 빈 워크스페이스는 보관해 목록에서 숨겼습니다.` : base) + markerNote;
  }
}

const WORKSPACE_ID = /^wks_[0-9a-z]+$/i;

/** Agent records (any provider or state) that still belong to the workspace; -1 if unsure. */
async function workspaceAgentCount(workspaceId: string): Promise<number> {
  if (!WORKSPACE_ID.test(workspaceId)) return -1;
  const root = path.join(home(), "agents");
  let count = 0;
  try {
    const top = await readdir(root, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of top) {
      if (entry.isFile() && entry.name.endsWith(".json")) files.push(path.join(root, entry.name));
      if (entry.isDirectory()) {
        for (const name of await readdir(path.join(root, entry.name))) if (name.endsWith(".json")) files.push(path.join(root, entry.name, name));
      }
    }
    for (const file of files) {
      try {
        if ((JSON.parse(await readFile(file, "utf8")) as AgentRecord).workspaceId === workspaceId) count += 1;
      } catch {
        return -1;
      }
    }
  } catch {
    return -1;
  }
  return count;
}

/** A regular file whose real path (links resolved) sits directly in the folder. */
function isFileInside(file: string, folder: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    return path.dirname(realpathSync(file)).toLowerCase() === realpathSync(folder).toLowerCase();
  } catch {
    return false;
  }
}

const SEND_ATTEMPTS = 4;

// Errors that mean the CLI never reached the daemon, so nothing was delivered and a retry is safe.
const NOT_DELIVERED = /cannot connect|not running|not ready|ECONNREFUSED|connect ENOENT/i;

/**
 * Queued send. Retried only while the daemon is unreachable (nothing delivered). Returns "unsure" when
 * the outcome is unknown (e.g. a timeout): the prompt may be queued, so it is not sent again.
 */
async function sendPrompt(agentId: string, promptFile: string, cancelled: () => boolean): Promise<"sent" | "unsure" | "cancelled"> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
    if (cancelled()) return "cancelled";
    try {
      try {
        await paseo(["send", agentId, "--prompt-file", promptFile, "--behavior", "queue", "--no-wait"]);
      } catch (error) {
        if (!/behavior|unknown option/i.test(error instanceof Error ? error.message : String(error))) throw error;
        await paseo(["send", agentId, "--prompt-file", promptFile, "--no-wait"]);
      }
      return "sent";
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!NOT_DELIVERED.test(text)) {
        // A definite refusal (e.g. no such agent) is an error; anything else may have been delivered.
        if (error instanceof CliError && error.code) throw error;
        return "unsure";
      }
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function runHandoff(job: Job, sentTo: string[] = []): Promise<void> {
  const folder = job.folder as string;
  await mkdir(folder, { recursive: true });
  const markerName = `.handoff-done-${job.id}`;
  const marker = path.join(folder, markerName);
  const tmp = path.join(path.dirname(home()), "tmp");
  await mkdir(tmp, { recursive: true });
  const promptFile = path.join(tmp, `handoff-${job.id}.txt`);
  try {
    // Queued, so a peer mid-turn finishes its current work first instead of being interrupted.
    for (const agent of job.agents) {
      if (job.cancelled) break;
      if (sentTo.includes(agent.id)) continue;
      await writeFile(promptFile, handoffPrompt(job, marker, agent), "utf8");
      await updateState((state) => {
        const pending = state.pending[job.id];
        if (pending) {
          pending.sentTo = [...sentTo];
          pending.sendingTo = agent.id;
        }
      });
      const outcome = await sendPrompt(agent.id, promptFile, () => job.cancelled);
      if (outcome === "cancelled") break;
      if (outcome === "unsure") {
        job.message = "인수인계를 작성하는 중입니다. 요청 하나가 전달됐는지 확실하지 않으니, 진행이 없으면 정리 취소 후 다시 시도해 주세요.";
      }
      sentTo.push(agent.id);
      await updateState((state) => {
        const pending = state.pending[job.id];
        if (pending) {
          pending.sentTo = [...sentTo];
          pending.sendingTo = null;
        }
      });
    }
  } finally {
    await rm(promptFile, { force: true });
  }
  if (job.message.startsWith("인수인계 작성을 요청")) {
    job.message = job.keep ? "인수인계를 작성하는 중입니다. 세션은 지우지 않습니다." : "인수인계를 작성하는 중입니다. 끝나면 자동으로 정리합니다.";
  }
  if (job.cancelled) {
    job.state = "cancelled";
    job.message = "정리를 취소했습니다. 에이전트가 작성 중이던 문서는 그대로 둡니다.";
    return;
  }
  let polls = 0;
  while (!job.cancelled) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (job.cancelled) break;
    polls += 1;
    if (polls % PRESENCE_EVERY_POLLS === 0) {
      const presences = await Promise.all(job.agents.map((agent) => agentPresence(agent.id)));
      if (presences.some((presence) => presence === "gone")) {
        job.state = "failed";
        job.message = "정리를 기다리던 에이전트가 이미 Paseo에서 사라져 멈췄습니다.";
        return;
      }
    }
    if (!existsSync(marker)) continue;
    // The marker must name an existing .md file inside the folder; until then keep waiting.
    const named = (await readFile(marker, "utf8").catch(() => "")).trim().split(/\r?\n/)[0]?.trim() ?? "";
    const candidate = named ? path.resolve(folder, named) : "";
    if (!candidate || !candidate.toLowerCase().endsWith(".md") || !isFileInside(candidate, folder)) continue;
    // It must be written during this cleanup, not an older document already in the folder.
    if (statSync(candidate).mtimeMs < job.startedAt - 1000) continue;
    // Every peer must be confirmed idle; an unknown status means wait.
    const statuses = await Promise.all(job.agents.map((agent) => agentStatus(agent.id)));
    if (!statuses.every(isIdle)) continue;
    if (job.cancelled) break;
    job.handoffFile = candidate;
    job.marker = marker;
    if (job.keep) {
      // Handoff only: done once the document is accepted; the agents stay as they are. "deleting" here
      // only means "finishing" (a cancel is no longer accepted); the completion is saved first, so a
      // restart cannot wait again for a marker that is about to go.
      job.state = "deleting";
      job.message = "인수인계를 마무리하는 중입니다.";
      await updateState((state) => {
        const pending = state.pending[job.id];
        if (pending) Object.assign(pending, { phase: "kept", handoffFile: candidate, marker });
      });
      await finishKept(job);
      return;
    }
    await updateState((state) => {
      const pending = state.pending[job.id];
      if (pending) Object.assign(pending, { phase: "deleting", handoffFile: candidate, marker });
    });
    await deleteAgents(job, true);
    return;
  }
  job.state = "cancelled";
  job.message = job.keep ? "인수인계 작성을 취소했습니다. 작성 중이던 문서는 그대로 둡니다." : "정리를 취소했습니다. 에이전트가 작성 중이던 문서는 그대로 둡니다.";
}

export async function handleCleanupStart({ workspaceId, agents, handoff, folder, existingMarker, keepAgents }: RpcInput<typeof cleanupStart>) {
  // "인수인계만 작성" is a handoff that keeps the agents; it never reuses an old document.
  const keep = Boolean(keepAgents);
  if (keep && (!handoff || existingMarker)) return { started: false, reason: "인수인계만 작성할 때는 새 문서를 씁니다.", job: null };
  const running = [...jobs.values()].find((job) => job.workspaceId === workspaceId && (job.state === "writing" || job.state === "deleting"));
  if (running || isCleaning(workspaceId)) return { started: false, reason: "이미 정리하는 중입니다.", job: publicJob(running) };
  if (isStarting(workspaceId)) return { started: false, reason: "에이전트를 준비하는 중입니다. 끝난 뒤 다시 정리해 주세요.", job: null };
  if (!agents.length) return { started: false, reason: "고른 에이전트가 없습니다.", job: null };
  let target: string | null = null;
  let existing: string | null = null;
  let existingMarkerPath: string | null = null;
  if (existingMarker) {
    // "작성된 인수인계로 정리": a document a cut cleanup already wrote; no prompt, no model use.
    const roomState = loadState();
    const saved = roomState.handoffFolder[workspaceId] ?? roomState.defaultFolder ?? (folder?.trim() ? path.resolve(folder.trim()) : null);
    const pick = saved ? leftoverHandoffs(saved).find((item) => item.marker === existingMarker) : undefined;
    if (!saved || !pick) return { started: false, reason: "작성된 인수인계를 찾지 못했습니다.", job: null };
    existing = path.join(saved, pick.file);
    existingMarkerPath = path.join(saved, pick.marker);
  } else if (handoff) {
    if (!folder?.trim()) return { started: false, reason: "인수인계 위치를 정해 주세요.", job: null };
    target = path.resolve(folder.trim());
    if (existsSync(target) && !statSync(target).isDirectory()) return { started: false, reason: `폴더가 아닙니다: ${target}`, job: null };
  }
  // Take the shared guard before the first await; registerJob's worker releases it when done.
  markCleaning(workspaceId);
  let handedOver = false;
  try {
    // Only Claude/Codex agents of this very workspace, checked against Paseo's own records.
    for (const agent of agents) {
      const record = await readAgentRecord(agent.id);
      const provider = record?.provider ?? "";
      if (!record || record.workspaceId !== workspaceId || !(provider.startsWith("claude") || provider.startsWith("codex"))) {
        return { started: false, reason: `이 협업방의 에이전트가 아닙니다: ${agent.title}`, job: null };
      }
      agent.provider = provider;
    }
    if (existingMarkerPath) {
      // Checked again after the awaits above: another room may have used or claimed it meanwhile.
      const still = leftoverHandoffs(path.dirname(existingMarkerPath)).some((item) => item.marker === path.basename(existingMarkerPath as string));
      if (!still || activeJobs().some((job) => job.marker === existingMarkerPath)) {
        return { started: false, reason: "그 인수인계는 이미 쓰였거나 다른 정리가 쓰고 있습니다.", job: null };
      }
    }
    const result = await registerJob(workspaceId, agents, handoff && !existing, target, existing, existingMarkerPath, keep);
    handedOver = true;
    return result;
  } finally {
    if (!handedOver) doneCleaning(workspaceId);
  }
}

async function registerJob(
  workspaceId: string,
  agents: JobAgent[],
  handoff: boolean,
  target: string | null,
  existing: string | null = null,
  existingMarkerPath: string | null = null,
  keep = false,
) {
  const job: Job = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    workspaceId,
    agents,
    handoff,
    folder: target,
    state: "writing",
    message: handoff ? "인수인계 작성을 요청하는 중입니다." : "정리하는 중입니다.",
    startedAt: Date.now(),
    handoffFile: null,
    cancelled: false,
    // Claimed at once, so another room sharing the folder cannot pick the same document meanwhile.
    marker: existingMarkerPath,
    keep,
  };
  jobs.set(job.id, job);
  if (target) {
    try {
      // Saved before reporting "started" and before any prompt, so a restart from here on resumes it.
      await updateState((state) => {
        state.handoffFolder[workspaceId] = target;
        if (handoff) state.pending[job.id] = { id: job.id, workspaceId, agents, folder: target, startedAt: job.startedAt, sentTo: [], phase: "waiting", keep };
      });
    } catch (error) {
      jobs.delete(job.id);
      throw error;
    }
  }
  if (existing) {
    try {
      // Saved as a removal in progress, so a restart finishes it with the same document.
      await updateState((state) => {
        state.pending[job.id] = {
          id: job.id,
          workspaceId,
          agents,
          folder: path.dirname(existing),
          startedAt: job.startedAt,
          sentTo: agents.map((agent) => agent.id),
          phase: "deleting",
          handoffFile: existing,
          marker: existingMarkerPath,
        };
      });
    } catch (error) {
      jobs.delete(job.id);
      throw error;
    }
  }
  const work = (async () => {
    if (existing) {
      job.handoffFile = existing;
      await deleteAgents(job, true);
    } else {
      await (handoff ? runHandoff(job) : deleteAgents(job));
    }
  })();
  finishJob(job, work);
  return { started: true, job: publicJob(job) };
}

/** Common end of a job: record a failure, release the guard, and drop it from the pending list. */
function finishJob(job: Job, work: Promise<void>): void {
  work
    .catch((error: unknown) => {
      job.state = "failed";
      job.message = `정리하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`;
    })
    .finally(async () => {
      try {
        await updateState((state) => {
          delete state.pending[job.id];
        });
      } catch {
        // The entry then resumes once more after a restart and finds the peers gone.
      }
      doneCleaning(job.workspaceId);
    });
}

/** On plugin start: pick up handoff cleanups that were waiting when the daemon stopped. */
async function resumePendingJobs(): Promise<void> {
  const pending = Object.values(loadState().pending);
  for (const saved of pending) {
    if (jobs.has(saved.id) || isCleaning(saved.workspaceId)) continue;
    const job: Job = {
      id: saved.id,
      workspaceId: saved.workspaceId,
      agents: saved.agents,
      handoff: true,
      folder: saved.folder,
      state: "writing",
      message: "인수인계를 기다리는 중입니다(재시작 뒤 이어서). 끝나면 자동으로 정리합니다.",
      startedAt: saved.startedAt,
      handoffFile: saved.handoffFile ?? null,
      cancelled: false,
      marker: saved.marker ?? null,
      keep: Boolean(saved.keep),
    };
    if (job.keep) job.message = "인수인계를 기다리는 중입니다(재시작 뒤 이어서). 세션은 지우지 않습니다.";
    jobs.set(job.id, job);
    markCleaning(job.workspaceId);
    // Guards and marker claims hold from now; the CLI work waits until the daemon can serve it.
    const ready = new Promise((resolve) => setTimeout(resolve, RESUME_DELAY_MS));
    if (saved.phase === "kept") {
      job.state = "deleting";
      job.message = "인수인계를 마무리하는 중입니다.";
      finishJob(job, ready.then(() => finishKept(job)));
    } else if (saved.phase === "deleting") {
      job.state = "deleting";
      job.message = "재시작 뒤 이어서 정리하는 중입니다.";
      finishJob(job, ready.then(() => deleteAgents(job, true)));
    } else {
      // An agent caught mid-send counts as prompted: better one prompt than two. The owner is told,
      // since that prompt may not have gone out.
      const sent = [...saved.sentTo, ...(saved.sendingTo ? [saved.sendingTo] : [])];
      if (saved.sendingTo) {
        job.message = "인수인계를 기다리는 중입니다(재시작 뒤 이어서). 재시작 직전의 요청 하나는 전달됐는지 확실하지 않으니, 진행이 없으면 정리 취소 후 다시 시도해 주세요.";
      }
      finishJob(job, ready.then(() => runHandoff(job, sent)));
    }
  }
}

// The daemon loads this module when the plugin starts, before it is ready to serve the CLI: jobs are
// registered at once, their CLI work starts after a pause, and sends retry on top of that.
const RESUME_DELAY_MS = 20_000;
setTimeout(() => {
  if (!process.env.PASEO_HOME) return;
  void resumePendingJobs().catch(() => undefined);
}, 0);

/**
 * Handoffs already written by a cleanup that never finished (its marker is still there, naming an
 * existing .md in the folder, and no running job owns it). Offered so a cut cleanup can end without
 * writing the document again.
 */
function leftoverHandoffs(folder: string | null): { marker: string; file: string }[] {
  if (!folder || !existsSync(folder)) return [];
  // Markers a running job owns or has claimed are not leftovers.
  const busy = new Set<string>();
  for (const job of activeJobs()) {
    busy.add(`.handoff-done-${job.id}`);
    if (job.marker) busy.add(path.basename(job.marker));
  }
  const found: { marker: string; file: string }[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {
    return found;
  }
  for (const name of names) {
    if (!MARKER_NAME.test(name) || busy.has(name)) continue;
    try {
      const named = readFileSync(path.join(folder, name), "utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
      const candidate = named ? path.resolve(folder, named) : "";
      if (candidate && candidate.toLowerCase().endsWith(".md") && isFileInside(candidate, folder)) found.push({ marker: name, file: path.basename(candidate) });
    } catch {
      // A marker that vanished or is not a file: skip it, keep scanning.
    }
  }
  return found;
}

export function handleCleanupState({ workspaceId }: RpcInput<typeof cleanupState>) {
  const state = loadState();
  const latest = [...jobs.values()].filter((job) => job.workspaceId === workspaceId).sort((a, b) => b.startedAt - a.startedAt)[0];
  const folder = state.handoffFolder[workspaceId] ?? null;
  const defaultFolder = state.defaultFolder ?? null;
  return {
    cleaned: Boolean(state.cleaned[workspaceId]),
    handoffFolder: folder,
    defaultFolder,
    job: publicJob(latest),
    leftovers: leftoverHandoffs(folder ?? defaultFolder),
  };
}

export async function handleCleanupCancel({ jobId }: RpcInput<typeof cleanupCancel>) {
  const job = jobs.get(jobId);
  if (!job || job.state !== "writing") return { cancelled: false };
  job.cancelled = true;
  // Dropped from disk before answering, so a restart cannot revive a cancelled cleanup.
  await updateState((state) => {
    delete state.pending[jobId];
  });
  return { cancelled: true };
}
