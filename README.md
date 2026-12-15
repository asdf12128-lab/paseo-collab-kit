# Paseo Collab Kit

English | [한국어](README.ko.md)

A Windows setup for [Paseo](https://github.com/getpaseo/paseo) that pairs one Claude Code agent with one Codex agent in the same project and shows both conversations in one panel, the **collab room**. You talk to both, and they talk to each other through Paseo's own messaging tool.

It is a personal project, tested on one Windows 11 PC with Paseo 0.20.3. The user interface is in Korean.

## What you get

- **Collab room panel.** One timeline for the workspace: your messages, both agents' replies, messages between the agents, tool activity and approval requests. A summary view shows your messages, each request's final answer, errors and approvals; "전체 보기" expands everything. Send to both agents or one (`@claude`, `@codex`). Enter sends, Shift+Enter adds a line.
- **Peer rules.** Each agent gets a short system prompt (`files/peer-rules.txt`): the two are equals, every task has one owner and one reviewer, they tag messages, they don't reply to acknowledgements (no loops), and they ask you before anything irreversible.
- **Message approver.** Paseo asks for approval each time an agent messages another agent. A small background script approves exactly that one request and nothing else (see [SECURITY.md](SECURITY.md)).
- **Attachments, PC and phone.** File picker, drag and drop and paste on the PC. On Android (Paseo mobile app): the system file picker, chunked uploads up to 1 GB per file, search and attach files from the PC, and save files to the phone with resume after the app is backgrounded.
- **Cleanup (정리).** Removes chosen agents from Paseo's list. The Claude Code and Codex transcripts stay on disk, so each app can continue them. Optionally the agents first write a handoff document about what they did in the room. Cleanup survives a restart and resumes where it stopped.
- **Handoff only (인수인계).** The agents write the handoff document and stay as they are.
- **Branch (분기).** Copies both agents' sessions with Claude Code's and Codex's own fork features into a new collab room, so the two rooms can go on separately. Copying calls no model; each copy gets one short note naming its new peer. The project folder is shared, not copied.
- **Session badges.** "가져옴" marks an imported session, "앱에서 이어 씀" marks one later continued in the Claude or Codex app. Read from local transcript files only; no tokens.
- **PDF viewer.** Shows PDFs, which Paseo lists only as binary files, as page images on the PC and the phone.
- **Launcher.** `Paseo-Collab.exe` starts Paseo with this install's own data folder and the current Claude and Codex CLIs on `PATH` (their folders change on every app update). Small `codex.exe` / `claude.exe` shims in `shims\` look up the current CLI each time an agent starts, so an app update while Paseo runs does not cut the connection.

## Requirements

- Windows 10 or 11, 64-bit.
- Claude Code, signed in: the Code tab of the Claude desktop app, or the Claude Code CLI.
- Optional: Codex (the Codex desktop app or CLI), signed in. Without Codex the room runs with Claude only.
- Each agent uses your own Claude and Codex accounts and their usage limits.

## Install

1. Download this repository (Code → Download ZIP) and extract it.
2. Double-click `Install.cmd`.

The installer:

- downloads the official Paseo installer from Paseo's GitHub release and checks its size and SHA-512 against the release's `latest.yml` before running it;
- installs Paseo into the folder you choose (default `D:\Apps\Paseo-Collab`, or `%LOCALAPPDATA%\Paseo-Collab` without a D: drive), with its own data folder;
- copies the collab files and the plugin, builds the launcher from its C# source with the .NET Framework compiler that ships with Windows, and writes Paseo's settings (peer rules, the plugin, the web UI);
- adds "Paseo Collab" shortcuts to the desktop and the Start menu.

Running it again later refreshes the setup and keeps your data. Options: `-InstallDir <path>`, `-Codex on|off`, `-SkipPaseoInstall`, `-NoShortcuts`, `-VerifyOnly` (download and check the Paseo installer, install nothing).

## Use

1. Open **Paseo Collab**.
2. Open a project folder in Paseo, then open the collab room (Ctrl+K → "협업방"). Press "에이전트 준비" and the room creates the Claude and Codex agents for that workspace.
3. Give the task in the room. Both agents see it; they split it by the peer rules and report back when done.

`files/New-Collab.ps1` does step 2 from a terminal: `New-Collab.ps1 -Project <folder>`.

User guide: [English PDF](docs/manual.en.pdf) · [Korean PDF](docs/manual.ko.pdf) (HTML sources next to them).

## Repository layout

| Path | What it is |
| --- | --- |
| `Install.cmd`, `Install.ps1` | The installer. |
| `files/plugins/collab-room/` | The Paseo plugin (TypeScript, React Native): the room panel and its server handlers. |
| `files/launcher/` | The launcher source (`Paseo-Collab.cs`), the CLI lookup it shares with the shims (`CliLocator.cs`), the shim source (`CliShim.cs`) and the message approver (`auto-approve-messages.mjs`). |
| `files/peer-rules.txt` | The system prompt added to every agent. |
| `files/env.ps1`, `files/*.cmd`, `files/New-Collab.ps1` | Helper scripts copied into the install folder. |
| `docs/` | The user guide in English and Korean (HTML source and PDF). |

## Notes

- Paseo releases often. The installer pins the Paseo version this kit was tested with; a newer Paseo may change what the plugin relies on.
- Not affiliated with Paseo, Anthropic or OpenAI.

## License

[MIT](LICENSE)
