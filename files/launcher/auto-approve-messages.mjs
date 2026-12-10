// Auto-approves exactly one thing: a Paseo agent sending a message to another agent (send_agent_prompt).
// Every other permission request is left untouched for the human owner.
// Each approval is recorded in <PASEO_HOME>\auto-approve.log (agent id and tool name, never message text).
//
// Preferred: one live daemon connection, made with the desktop app's own CLI client. Paseo 0.18 bundled
// the CLI into hash-named chunks, so the connect function is located by its code shape on each start.
// Fallback when that fails (a future build changed the shape): the public `paseo permit ls/allow`
// commands, run on this same Paseo.exe Node runtime the way resources\bin\paseo.cmd does. Each call
// costs about 0.25 s of CPU, hence the slower poll there.
import { execFile } from "node:child_process";
import { appendFile, readdir, readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const POLL_MS = 1500;
const CLI_POLL_MS = 5000;
const CLI_TIMEOUT_MS = 30_000;
const GIVE_UP_AFTER_UNREACHABLE_MS = 120_000;
const SINGLE_INSTANCE_PORT = 6770;

const CLAUDE_MESSAGE_TOOL = "mcp__paseo__send_agent_prompt";
const CODEX_MESSAGE_NAME = "paseo.send_agent_prompt";
const CODEX_MESSAGE_PROMPT = 'Allow the paseo MCP server to run tool "send_agent_prompt"?';

function isPeerMessage(permission) {
  if (permission.name === CLAUDE_MESSAGE_TOOL) return true;
  // Paseo 0.20.3+ names Codex MCP approvals "<server>.<tool>" and adds the parsed server and tool;
  // the `permit ls` rows of the CLI fallback may carry only the name and the prompt text.
  if (permission.name === CODEX_MESSAGE_NAME) {
    const mcp = permission.mcp;
    if (mcp) return mcp.server === "paseo" && mcp.tool === "send_agent_prompt";
    return permission.description === CODEX_MESSAGE_PROMPT;
  }
  return permission.name === "CodexMcpElicitation" && permission.description === CODEX_MESSAGE_PROMPT;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const home = process.env.PASEO_HOME;
const logFile = path.join(home, "auto-approve.log");
const resources = path.join(here, "..", "desktop", "resources");
const runner = path.join(resources, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
const cliEntry = path.join(resources, "app.asar", "node_modules", "@getpaseo", "cli", "dist", "index.js");

function log(line) {
  return appendFile(logFile, `${new Date().toISOString()} ${line}\n`).catch(() => {});
}

/** Runs one `paseo ...` command against this home and returns its stdout; rejects with the CLI's own error text. */
function paseo(args) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--disable-warning=DEP0040", runner, "node-script", cliEntry, ...args, "--home", home],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" },
        timeout: CLI_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message).toString().trim().split(/\r?\n/)[0];
          reject(new Error(detail || error.message));
        } else {
          resolve(stdout.toString());
        }
      },
    );
  });
}

// A bound local port is released automatically however this process dies, unlike a pid file.
function holdSingleInstanceLock() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(SINGLE_INSTANCE_PORT, "127.0.0.1", () => {
      server.unref();
      resolve(true);
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Finds the CLI's connectToDaemon in its bundled chunks: the chunk that builds a client with
 * clientType "cli", its `async function W(s){try{return await I(s)}catch...}` wrapper, and the name the
 * chunk exports W under. Returns null if the shape is not found.
 */
async function findConnectToDaemon() {
  // Paseo up to 0.17 shipped the CLI unbundled with a plain module for this.
  const legacy = path.join(resources, "app.asar", "node_modules", "@getpaseo", "cli", "dist", "utils", "client.js");
  try {
    const { connectToDaemon } = await import(pathToFileURL(legacy).href);
    if (typeof connectToDaemon === "function") return connectToDaemon;
  } catch {
    // Not there: a bundled (0.18+) CLI.
  }
  const chunks = path.join(resources, "app.asar", "node_modules", "@getpaseo", "cli", "dist", "chunks");
  for (const name of await readdir(chunks)) {
    if (!name.endsWith(".js")) continue;
    const file = path.join(chunks, name);
    const text = await readFile(file, "utf8");
    if (!text.includes('clientType:"cli"')) continue;
    const exportClause = text.match(/export\s*\{([^}]*)\}\s*;?\s*$/);
    if (!exportClause) continue;
    for (const wrapper of text.matchAll(/async function (\w+)\((\w+)\)\{try\{return await (\w+)\(\2\)\}catch/g)) {
      const [, outer, , inner] = wrapper;
      const innerStart = text.search(new RegExp(`async function ${inner}\\(`));
      if (innerStart < 0 || !text.slice(innerStart, innerStart + 1500).includes('clientType:"cli"')) continue;
      const alias = exportClause[1].match(new RegExp(`(?:^|,)\\s*${outer} as (\\w+)\\s*(?:,|$)`));
      if (!alias) continue;
      const mod = await import(pathToFileURL(file).href);
      if (typeof mod[alias[1]] === "function") return mod[alias[1]];
    }
  }
  return null;
}

/** Live-connection variant: same filter, using the daemon client directly. */
async function approvePendingLive(client, inFlight) {
  const { entries } = await client.fetchAgents({ filter: { includeArchived: false } });
  for (const { agent } of entries) {
    for (const permission of agent.pendingPermissions ?? []) {
      if (!isPeerMessage(permission) || inFlight.has(permission.id)) continue;
      inFlight.add(permission.id);
      try {
        await client.respondToPermissionAndWait(agent.id, permission.id, { behavior: "allow" });
        await log(`allowed agent=${agent.id.slice(0, 7)} title=${agent.title ?? "-"} tool=${permission.name}`);
      } catch (error) {
        inFlight.delete(permission.id);
        await log(`failed agent=${agent.id.slice(0, 7)} tool=${permission.name}: ${error?.message ?? error}`);
      }
    }
  }
}

async function approvePending(inFlight) {
  const rows = JSON.parse((await paseo(["permit", "ls", "--json"])) || "[]");
  const pending = new Set(rows.map((row) => row.id));
  // Forget requests that are gone, so the set does not grow forever.
  for (const id of inFlight) if (!pending.has(id)) inFlight.delete(id);
  for (const row of rows) {
    if (!isPeerMessage(row) || inFlight.has(row.id)) continue;
    inFlight.add(row.id);
    try {
      await paseo(["permit", "allow", row.agentId, row.id]);
      await log(`allowed agent=${row.agentShortId ?? row.agentId.slice(0, 7)} tool=${row.name}`);
    } catch (error) {
      inFlight.delete(row.id);
      await log(`failed agent=${row.agentShortId ?? row.agentId.slice(0, 7)} tool=${row.name}: ${error?.message ?? error}`);
    }
  }
}

async function main() {
  if (!home) throw new Error("PASEO_HOME is not set");
  if (!(await holdSingleInstanceLock())) return;
  let connectToDaemon = await findConnectToDaemon().catch(async (error) => {
    await log(`client lookup failed: ${error?.message ?? error}`);
    return null;
  });
  await log(connectToDaemon ? "started (live connection)" : "started (CLI polling fallback)");

  const inFlight = new Set();
  const target = { kind: "instance", home };
  let client = null;
  let lastReachable = Date.now();
  let lastError = null;

  while (Date.now() - lastReachable < GIVE_UP_AFTER_UNREACHABLE_MS) {
    try {
      if (connectToDaemon) {
        client ??= await connectToDaemon({ target });
        await approvePendingLive(client, inFlight);
      } else {
        await approvePending(inFlight);
      }
      lastReachable = Date.now();
      lastError = null;
    } catch (error) {
      const message = error?.message ?? String(error);
      await client?.close?.().catch(() => {});
      client = null;
      if (connectToDaemon && error instanceof TypeError) {
        // The found client no longer has the methods used here; the public CLI still works.
        connectToDaemon = null;
        await log(`live client unusable (${message}); switching to CLI polling`);
        continue;
      }
      if (message !== lastError) await log(`connection problem: ${message}`);
      lastError = message;
    }
    await sleep(connectToDaemon ? POLL_MS : CLI_POLL_MS);
  }
  await log("stopped: daemon unreachable");
  process.exit(0);
}

main().catch(async (error) => {
  await log(`crashed: ${error?.stack ?? error}`);
  process.exit(1);
});
