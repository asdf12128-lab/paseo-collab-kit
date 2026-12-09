# Starts one Claude and one Codex as equal peers in the same project folder.
# When collab.json has "codex": false, starts Claude alone instead.
# Usage: <install folder>\New-Collab.ps1 -Project C:\path\to\project -Task "what to do"
# -TaskFile reads the task from a UTF-8 file instead. Without a task the peers are introduced and wait.
# The collab room passes -WorkspaceId and, when one peer already exists there, -ClaudeId or -CodexId,
# so only the missing peer is created.
param(
    [Parameter(Mandatory = $true)][string]$Project,
    [string]$Task,
    [string]$TaskFile,
    [string]$WorkspaceId,
    [string]$ClaudeId,
    [string]$CodexId,
    [string]$ClaudeModel,
    [string]$CodexModel
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\env.ps1"
if ($TaskFile) { $Task = [IO.File]::ReadAllText($TaskFile, [Text.Encoding]::UTF8) }
$hasTask = [bool]($Task -and $Task.Trim())
if ($ClaudeId -and ($CodexId -or -not $CollabCodex)) { 'All agents already exist.'; exit 0 }

$Project = (Resolve-Path $Project).Path
$PaseoHomeDir = $env:PASEO_HOME
$briefDir = "$PaseoRoot\tmp"
New-Item -ItemType Directory -Force $briefDir | Out-Null

# Claude would otherwise let the conversation grow toward its 1M window before compacting,
# re-reading all of it on every turn. An existing project setting is left alone.
$claudeSettings = Join-Path $Project '.claude\settings.json'
if (-not (Test-Path $claudeSettings)) {
    New-Item -ItemType Directory -Force (Split-Path $claudeSettings) | Out-Null
    [IO.File]::WriteAllText($claudeSettings, "{`n  `"autoCompactWindow`": 200000`n}`n", (New-Object Text.UTF8Encoding($false)))
}

if (-not (paseo daemon status --home $PaseoHomeDir | Select-String 'localDaemon: running')) {
    paseo daemon start --home $PaseoHomeDir --timeout 120
}

& "$PaseoRoot\Paseo-Collab.exe" --approver-only

# One folder can hold several workspaces, so the room's workspace wins over a folder match.
function Find-Workspace {
    $all = paseo workspace ls --home $PaseoHomeDir --json | Out-String | ConvertFrom-Json
    ($all | Where-Object { $_.cwd -eq $Project -and -not $_.background } | Select-Object -First 1).workspaceId
}
if (-not $WorkspaceId) { $WorkspaceId = Find-Workspace }

function Start-Peer([string]$Provider, [string]$Title, [string]$Model) {
    $runArgs = @('run', '--home', $PaseoHomeDir, '--provider', $Provider, '--title', $Title, '--cwd', $Project, '--no-wait', '--json')
    if ($Model) { $runArgs += @('--model', $Model) }
    # Claude runs in auto mode, as in the desktop app. Codex keeps its own default.
    if ($Provider -eq 'claude') { $runArgs += @('--mode', 'auto') }
    if ($WorkspaceId) { $runArgs += @('--workspace', $WorkspaceId) }
    $runArgs += "You are $Title. Reply with exactly the word ready and do nothing else."
    $created = & paseo @runArgs | Out-String | ConvertFrom-Json
    # In a folder with no workspace yet, the first run creates one; the second peer must join it
    # instead of creating its own, or the room sees only one of them.
    if (-not $script:WorkspaceId) {
        $script:WorkspaceId = Find-Workspace
        if (-not $script:WorkspaceId) { throw "No workspace found for $Project after starting $Title." }
    }
    paseo wait $created.agentId --home $PaseoHomeDir --timeout 300 | Out-Null
    return $created.agentId
}

function Send-Text([string]$AgentId, [string]$Text) {
    $file = Join-Path $briefDir "brief-$AgentId.txt"
    [IO.File]::WriteAllText($file, $Text, (New-Object Text.UTF8Encoding($false)))
    paseo send $AgentId --home $PaseoHomeDir --prompt-file $file --no-wait | Out-Null
    Remove-Item $file -Force
}

function Send-Brief([string]$AgentId, [string]$Me, [string]$Peer, [string]$PeerId, [string]$Opening) {
    $body = if ($hasTask) { "Task from the human owner:`n$Task" } else {
        'No task yet. The owner will message you both in the collab room. Until then do nothing: no reading, no edits, no messages to your peer, and no reply to this message.'
    }
    Send-Text $AgentId @"
You are $Me. Your peer is $Peer, agent id $PeerId. Follow the PEER COLLABORATION RULES in your system prompt.
Project folder: $Project

$body

$Opening
"@
}

# Claude alone: no peer to introduce, so only a task (if any) is passed on.
if (-not $CollabCodex) {
    $ClaudeId = Start-Peer 'claude' 'claude-peer' $ClaudeModel
    if ($hasTask) { Send-Text $ClaudeId "Task from the human owner:`n$Task" }
    [pscustomobject]@{ claude = $ClaudeId; ui = 'http://127.0.0.1:6769/' } | Format-List
    exit 0
}

$newClaude = -not $ClaudeId
$newCodex = -not $CodexId
if ($newClaude) { $ClaudeId = Start-Peer 'claude' 'claude-peer' $ClaudeModel }
if ($newCodex) { $CodexId = Start-Peer 'codex' 'codex-peer' $CodexModel }

if ($newClaude -and $newCodex) {
    # Codex gets the brief first so that Claude's opening proposal finds it already briefed.
    $codexOpening = if ($hasTask) { 'To avoid both of you starting at once, claude-peer sends the first proposal for dividing the work. Do not edit anything until you have received it. You may object or counter-propose.' } else { '' }
    $claudeOpening = if ($hasTask) { 'Send codex-peer your proposal for dividing the work now. Treat it as a proposal between equals, not an instruction.' } else { '' }
    Send-Brief $CodexId 'codex-peer' 'claude-peer' $ClaudeId $codexOpening
    Send-Brief $ClaudeId 'claude-peer' 'codex-peer' $CodexId $claudeOpening
}
else {
    # One peer was already here: brief the newcomer and tell the existing one its new peer's id.
    $newcomer = if ($newClaude) { @{ id = $ClaudeId; me = 'claude-peer'; peer = 'codex-peer'; peerId = $CodexId } } else { @{ id = $CodexId; me = 'codex-peer'; peer = 'claude-peer'; peerId = $ClaudeId } }
    $opening = if ($hasTask) { "Your peer was already working in this project. Ask it for the current state before you claim or edit anything." } else { '' }
    Send-Brief $newcomer.id $newcomer.me $newcomer.peer $newcomer.peerId $opening
    $note = "[from:owner] Your peer is now $($newcomer.me), agent id $($newcomer.id). Send peer messages to that id from now on."
    if ($hasTask) { $note += "`n`nTask from the human owner:`n$Task" } else { $note += ' Do not reply to this message.' }
    Send-Text $newcomer.peerId $note
}

[pscustomobject]@{ claude = $ClaudeId; codex = $CodexId; ui = 'http://127.0.0.1:6769/' } | Format-List
