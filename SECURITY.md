# Security notes

## The message approver

`files/launcher/auto-approve-messages.mjs` runs in the background while Paseo is open. It approves exactly one kind of permission request:

- Claude Code: the tool `mcp__paseo__send_agent_prompt` (one agent sending a message to another).
- Codex: the MCP elicitation `Allow the paseo MCP server to run tool "send_agent_prompt"?` (named `paseo.send_agent_prompt` from Paseo 0.20.3 on; the server and tool are checked).

Every other request (file edits, shell commands, network access, any other tool) is left for you to answer in Paseo. The check is an exact match on the tool name or prompt text (`isPeerMessage` in the script).

Each approval is written to `<install>\home\auto-approve.log` with the agent's short id, its title and the tool name. Message text is never logged.

It connects only to the local Paseo daemon (`127.0.0.1:6769`). It holds `127.0.0.1:6770` so that only one copy runs.

To turn it off, stop the process; Paseo then asks you for each message again. What it approves follows from the peer rules: the agents may message each other freely, so they could keep each other busy. The rules forbid acknowledgement-only replies to prevent that.

## What the installer changes

- Installs Paseo into the folder you choose. The official Paseo installer removes an existing Paseo install elsewhere first; the kit asks before it continues in that case. Data folders are not deleted.
- Writes `<install>\home\config.json`: the peer rules as `daemon.appendSystemPrompt`, Paseo's MCP tools for agents, the collab-room plugin, the daemon's web UI, and Paseo's relay (on unless you turned it off earlier) so the Paseo mobile app can connect. An existing `config.json` is backed up first.
- Adds shortcuts on the desktop and in the Start menu, and points an existing "Paseo" shortcut at the launcher.

## What the plugin reads and writes

- Reads Claude Code transcripts (`%USERPROFILE%\.claude\projects`) and Codex session files (`%USERPROFILE%\.codex\sessions`) for the session badges. It reads only the entries it needs and sends nothing anywhere.
- Stores uploaded files under `<install>\home\collab-room\`.
- Cleanup removes agents with Paseo's own CLI (`paseo delete`). It never deletes Claude Code or Codex transcripts.
- When cleanup leaves a workspace with no agents, it archives that workspace (`paseo workspace archive`) to hide it; Paseo has no workspace delete.
- Handoff documents are written by the agents into the folder you choose in the dialog.
- Branch copies sessions with the official fork features (the Claude Agent SDK bundled with Paseo, and a short-lived `codex app-server` for `thread/fork`), writing the copies next to the originals, then imports them into a new workspace with Paseo's own client on the local daemon. No model is called for the copy. If a branch fails, Codex copies are archived (restorable in the Codex app) and any leftover Claude copy is named in the error.

## Reporting a problem

Open an issue. Please do not paste tokens, logs with personal paths, or transcript contents.
