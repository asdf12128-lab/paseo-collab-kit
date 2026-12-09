# Shared environment for this Paseo Collab install. Dot-source it; do not run it directly.
$PaseoRoot = $PSScriptRoot

function Find-OnPath([string]$Exe) {
    $found = Get-Command $Exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { Get-Item $found.Source }
}

# The Codex and Claude apps keep their CLI under a folder that changes on every update,
# so look up the current one on each launch instead of storing a path.
$codexExe = Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $codexExe) { $codexExe = Find-OnPath 'codex.exe' }
# The Claude app is an MSIX package, so its AppData path only exists from inside the app.
# Check the real on-disk locations too, so this also works from a normal terminal or Explorer.
$claudeExe = @(
    "$env:LOCALAPPDATA\Claude-Data\*\claude-code\*\*\claude.exe",
    "$env:LOCALAPPDATA\Packages\Claude_*\LocalCache\Roaming\Claude\claude-code\*\*\claude.exe",
    "$env:APPDATA\Claude\claude-code\*\*\claude.exe"
) | ForEach-Object { Get-ChildItem $_ -ErrorAction SilentlyContinue } |
    Sort-Object { try { [version]$_.Directory.Parent.Name } catch { [version]'0.0' } } -Descending | Select-Object -First 1
if (-not $claudeExe) { $claudeExe = Find-OnPath 'claude.exe' }
if (-not $claudeExe) { $claudeExe = Get-Item "$env:USERPROFILE\.local\bin\claude.exe" -ErrorAction SilentlyContinue }
if (-not $claudeExe) { throw 'claude.exe not found. Open the Code tab in the Claude desktop app once, or install the Claude Code CLI.' }

# Codex is optional. collab.json says whether the collab room pairs Claude with Codex.
$CollabCodex = $false
$collabFile = Join-Path $PaseoRoot 'collab.json'
if (Test-Path $collabFile) {
    $CollabCodex = [bool](Get-Content $collabFile -Raw -Encoding UTF8 | ConvertFrom-Json).codex
}
if ($CollabCodex -and -not $codexExe) { throw 'collab.json turns Codex on, but codex.exe was not found. Install Codex or set "codex": false.' }

$env:PASEO_HOME = "$PaseoRoot\home"
$env:CODEX_HOME = "$env:USERPROFILE\.codex"
# The desktop app bundles the CLI, so scripts always match the daemon's version after an app update.
$pathParts = @("$PaseoRoot\desktop\resources\bin")
if ($codexExe) { $pathParts += $codexExe.DirectoryName }
$pathParts += $claudeExe.DirectoryName
$env:PATH = (($pathParts + $env:PATH) -join ';')

# When launched from inside a Claude Code session, do not leak that session's identity to the agents.
$inherited = @(Get-ChildItem Env: | Where-Object { $_.Name -eq 'CLAUDECODE' -or $_.Name -like 'CLAUDE_CODE_*' } | ForEach-Object { $_.Name })
foreach ($name in $inherited) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
