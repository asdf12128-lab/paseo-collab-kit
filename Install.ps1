# Paseo Collab installer: installs the official Paseo app and adds the collab room setup on top.
# Run Install.cmd (double-click). Running it again later only refreshes the setup and keeps all data.
param(
    [string]$InstallDir,
    [ValidateSet('ask', 'on', 'off')][string]$Codex = 'ask',
    [string]$PaseoSetup,
    [switch]$SkipPaseoInstall,
    [switch]$NoShortcuts,
    [switch]$Quiet,
    # Checks (and downloads) the Paseo installer, then stops without installing anything.
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# The collab room plugin is tested with this Paseo version. The hash comes from the release's latest.yml.
$PaseoVersion = '0.21.5'
$SetupName = "Paseo-Setup-$PaseoVersion-x64.exe"
$SetupSize = 166494035
$SetupSha512 = 'ex4YHNIBFCL4g3SjcKxFQlZNON30EtTWw+LNgF7fTtZZr7QkMf3z/tlv7fMibcvw2ybOpAuu6BWsSkczFWo9UQ=='
$SetupUrl = "https://github.com/getpaseo/paseo/releases/download/v$PaseoVersion/$SetupName"
$Kit = $PSScriptRoot
$Utf8 = New-Object Text.UTF8Encoding($false)

function Say([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Stop-Install([string]$Text) { Write-Host ''; Write-Host $Text -ForegroundColor Red; exit 1 }
function Ask([string]$Question, [string]$Default) {
    if ($Quiet) { return $Default }
    $answer = Read-Host "$Question [$Default]"
    if ($answer.Trim()) { return $answer.Trim() } else { return $Default }
}
function Ask-YesNo([string]$Question, [bool]$Default) {
    $hint = if ($Default) { 'Y' } else { 'N' }
    return (Ask "$Question (Y/N)" $hint) -match '^[Yy]'
}

if (-not [Environment]::Is64BitOperatingSystem) { Stop-Install '64비트 Windows에서만 설치할 수 있습니다.' }

# ---------------------------------------------------------------- install folder
Step '설치 폴더'
if (-not $InstallDir) {
    $default = if ((Get-PSDrive -Name D -PSProvider FileSystem -ErrorAction SilentlyContinue) -and (Test-Path 'D:\')) { 'D:\Apps\Paseo-Collab' } else { Join-Path $env:LOCALAPPDATA 'Paseo-Collab' }
    $InstallDir = Ask '설치할 폴더를 입력하세요. 그냥 Enter를 누르면 괄호 안의 폴더에 설치합니다' $default
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir.Trim('"').TrimEnd('\'))
$Desktop = Join-Path $InstallDir 'desktop'
$PaseoExe = Join-Path $Desktop 'Paseo.exe'
Say "설치 폴더: $InstallDir"
New-Item -ItemType Directory -Force $InstallDir | Out-Null

# ---------------------------------------------------------------- Claude and Codex
Step 'Claude Code와 Codex 확인'
$claudeExe = @(
    "$env:LOCALAPPDATA\Claude-Data\*\claude-code\*\*\claude.exe",
    "$env:LOCALAPPDATA\Packages\Claude_*\LocalCache\Roaming\Claude\claude-code\*\*\claude.exe",
    "$env:APPDATA\Claude\claude-code\*\*\claude.exe",
    "$env:USERPROFILE\.local\bin\claude.exe"
) | ForEach-Object { Get-ChildItem $_ -ErrorAction SilentlyContinue } | Select-Object -First 1
if (-not $claudeExe) { $claudeExe = Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
$codexExe = Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $codexExe) { $codexExe = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
# Only checks that a Codex sign-in file exists; its contents are never read.
$codexSignedIn = Test-Path (Join-Path $env:USERPROFILE '.codex\auth.json')

if ($claudeExe) { Say 'Claude Code: 찾음' }
else {
    Write-Host 'Claude Code: 찾지 못함. 설치는 계속하지만, 실행 전에 Claude 데스크톱 앱에서 Code 탭을 한 번 열어 주세요.' -ForegroundColor Yellow
}
Say ("Codex: " + $(if ($codexExe) { if ($codexSignedIn) { '찾음 (로그인됨)' } else { '찾음 (로그인 안 됨)' } } else { '없음' }))

$useCodex = switch ($Codex) {
    'on' { $true }
    'off' { $false }
    default {
        if (-not $codexExe) { $false }
        else {
            Say ''
            Say '협업방은 Claude와 Codex를 함께 띄울 수도 있고, Claude만 띄울 수도 있습니다.'
            Say 'Codex를 함께 쓰면 협업방을 열 때마다 Codex도 준비되며 ChatGPT 사용량이 조금 쓰입니다.'
            Ask-YesNo '협업방에서 Codex도 함께 쓸까요?' $codexSignedIn
        }
    }
}
if ($useCodex -and -not $codexExe) { Stop-Install 'Codex를 켜려면 먼저 Codex 앱을 설치해 주세요.' }
Say ("협업방 구성: " + $(if ($useCodex) { 'Claude + Codex' } else { 'Claude만' }))

# ---------------------------------------------------------------- running copies
$running = Get-Process Paseo -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($Desktop, [StringComparison]::OrdinalIgnoreCase) }
if ($running) {
    Write-Host ''
    Write-Host '이 폴더의 Paseo가 실행 중입니다. Paseo 창을 닫고 작업 중인 에이전트가 없는지 확인한 뒤 Enter를 누르세요.' -ForegroundColor Yellow
    if (-not $Quiet) { Read-Host | Out-Null }
    $running | ForEach-Object { $null = $_.CloseMainWindow() }
    Start-Sleep -Seconds 3
    Get-Process Paseo -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($Desktop, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force
}
$listener = Get-NetTCPConnection -LocalPort 6769 -State Listen -ErrorAction SilentlyContinue
if ($listener -and -not $running) {
    Write-Host '다른 프로그램(다른 Paseo일 수 있음)이 6769 포트를 쓰고 있습니다. 그 프로그램을 끄지 않으면 이 Paseo가 시작되지 않습니다.' -ForegroundColor Yellow
}

# ---------------------------------------------------------------- Paseo app
Step "Paseo $PaseoVersion"
$installed = $null
if (Test-Path $PaseoExe) { $installed = (Get-Item $PaseoExe).VersionInfo.ProductVersion }
if ($SkipPaseoInstall) {
    if (-not $installed) { Stop-Install "Paseo가 없습니다: $PaseoExe" }
    Say "설치 건너뜀 (현재 $installed)"
}
elseif ($installed -and ([version]($installed -replace '[^0-9.].*$', '') -ge [version]$PaseoVersion)) {
    Say "이미 설치되어 있습니다 ($installed). 앱은 그대로 두고 설정만 새로 고칩니다."
}
else {
    # electron-builder installers remove an existing Paseo install first, wherever it is.
    $other = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -like 'Paseo*' -and $_.InstallLocation -and -not $_.InstallLocation.TrimEnd('\').Equals($Desktop, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1
    if ($other) {
        Write-Host "다른 곳에 설치된 Paseo가 있습니다: $($other.InstallLocation)" -ForegroundColor Yellow
        Write-Host '계속하면 그 Paseo 앱은 제거되고 이 폴더로 옮겨집니다. (대화 기록 등 데이터 폴더는 지워지지 않습니다.)' -ForegroundColor Yellow
        if (-not (Ask-YesNo '계속할까요?' $true)) { Stop-Install '설치를 취소했습니다.' }
    }

    $setup = $PaseoSetup
    if (-not $setup -and (Test-Path (Join-Path $Kit $SetupName))) { $setup = Join-Path $Kit $SetupName }
    $downloaded = -not $setup
    if ($downloaded) {
        $dlDir = Join-Path $env:TEMP 'paseo-collab-setup'
        New-Item -ItemType Directory -Force $dlDir | Out-Null
        $setup = Join-Path $dlDir $SetupName
        if (-not (Test-Path $setup) -or (Get-Item $setup).Length -ne $SetupSize) {
            Say "공식 배포처(GitHub)에서 내려받는 중입니다. 약 160MB, 몇 분 걸릴 수 있습니다..."
            Invoke-WebRequest -Uri $SetupUrl -OutFile $setup -UseBasicParsing
        }
    }
    $file = Get-Item $setup
    $hex = (Get-FileHash $file.FullName -Algorithm SHA512).Hash
    $bytes = [byte[]]::new($hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16) }
    if ($file.Length -ne $SetupSize -or [Convert]::ToBase64String($bytes) -ne $SetupSha512) {
        # Only this installer's own download is removed; a file the user supplied is left alone.
        if ($downloaded) { Remove-Item $file.FullName -Force -ErrorAction SilentlyContinue }
        Stop-Install "설치 파일이 공식 Paseo $PaseoVersion 파일과 다릅니다: $($file.FullName)`n인터넷 연결을 확인하고 다시 실행해 주세요."
    }
    Say '설치 파일 확인 완료 (공식 파일과 같음).'
    if ($VerifyOnly) { Say "VerifyOnly: $($file.FullName)"; exit 0 }
    Say '설치하는 중...'
    $proc = Start-Process -FilePath $file.FullName -ArgumentList '/S', "/D=$Desktop" -PassThru -Wait
    if (-not (Test-Path $PaseoExe)) { Stop-Install "Paseo 설치에 실패했습니다 (종료 코드 $($proc.ExitCode))." }
    Say '설치 완료'
}

# ---------------------------------------------------------------- collab setup files
Step '협업 설정 복사'
$files = Join-Path $Kit 'files'
foreach ($name in 'env.ps1', 'New-Collab.ps1', 'Start-Paseo.cmd', 'Stop-Paseo.cmd', 'Claude-Login.cmd') {
    Copy-Item (Join-Path $files $name) (Join-Path $InstallDir $name) -Force
}
New-Item -ItemType Directory -Force (Join-Path $InstallDir 'launcher') | Out-Null
Copy-Item (Join-Path $files 'launcher\*') (Join-Path $InstallDir 'launcher') -Force
$plugin = Join-Path $InstallDir 'plugins\collab-room'
if (Test-Path $plugin) { Get-ChildItem $plugin -Exclude node_modules | Remove-Item -Recurse -Force }
New-Item -ItemType Directory -Force $plugin | Out-Null
Copy-Item (Join-Path $files 'plugins\collab-room\*') $plugin -Recurse -Force
@(Get-ChildItem $InstallDir -File) + @(Get-ChildItem (Join-Path $InstallDir 'launcher'), $plugin -Recurse -File) |
    Unblock-File -ErrorAction SilentlyContinue
Say '복사 완료'

# The launcher is built here from its source, so Windows treats it as a local program.
$launcher = Join-Path $InstallDir 'Paseo-Collab.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$built = $false
if (Test-Path $csc) {
    $cscArgs = @('/nologo', '/target:winexe', "/out:$launcher", '/r:System.Windows.Forms.dll')
    if (Test-Path "$InstallDir\launcher\paseo.ico") { $cscArgs += "/win32icon:$InstallDir\launcher\paseo.ico" }
    $out = & $csc @cscArgs "$InstallDir\launcher\Paseo-Collab.cs" "$InstallDir\launcher\CliLocator.cs" 2>&1
    $built = ($LASTEXITCODE -eq 0) -and (Test-Path $launcher)
    if (-not $built) { Say ($out | Out-String) }

    # codex.exe / claude.exe shims at a fixed path: they find the current CLI on every start, so an
    # app update while Paseo runs does not cut the connection. Optional: without them the launcher
    # still puts the CLI folders it found at start on PATH.
    $shims = Join-Path $InstallDir 'shims'
    New-Item -ItemType Directory -Force $shims | Out-Null
    Get-Process codex, claude -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($shims, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force
    $shimOut = & $csc /nologo /target:exe "/out:$shims\codex.exe" "$InstallDir\launcher\CliShim.cs" "$InstallDir\launcher\CliLocator.cs" 2>&1
    if ($LASTEXITCODE -eq 0) {
        Copy-Item "$shims\codex.exe" "$shims\claude.exe" -Force
        Say 'CLI 연결: 앱이 업데이트돼도 최신 CLI를 찾는 중계 파일을 만듦'
    }
    else { Say ($shimOut | Out-String) }
}
if (-not $built) {
    if (-not (Test-Path (Join-Path $files 'Paseo-Collab.exe'))) { Stop-Install '실행 파일(Paseo-Collab.exe)을 만들지 못했습니다.' }
    Copy-Item (Join-Path $files 'Paseo-Collab.exe') $launcher -Force
    Unblock-File $launcher -ErrorAction SilentlyContinue
    Say '실행 파일: 미리 만든 파일 사용'
}
else { Say '실행 파일: 이 PC에서 새로 만듦' }

# ---------------------------------------------------------------- Paseo settings
Step 'Paseo 설정'
$homeDir = Join-Path $InstallDir 'home'
New-Item -ItemType Directory -Force $homeDir | Out-Null
$configPath = Join-Path $homeDir 'config.json'
$config = $null
if (Test-Path $configPath) {
    Copy-Item $configPath "$configPath.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
    $config = [IO.File]::ReadAllText($configPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
}
if (-not $config) { $config = [pscustomobject]@{ version = 1 } }
function Set-Field($Object, [string]$Name, $Value) {
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value } else { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}
function Get-Section($Object, [string]$Name) {
    if (-not $Object.PSObject.Properties[$Name] -or $null -eq $Object.$Name) { Set-Field $Object $Name ([pscustomobject]@{}) }
    return $Object.$Name
}
$daemon = Get-Section $config 'daemon'
if (-not $daemon.PSObject.Properties['listen']) { Set-Field $daemon 'listen' '127.0.0.1:6769' }
$mcp = Get-Section $daemon 'mcp'
Set-Field $mcp 'enabled' $true
Set-Field $mcp 'injectIntoAgents' $true
Set-Field $daemon 'appendSystemPrompt' ([IO.File]::ReadAllText((Join-Path $files 'peer-rules.txt'), [Text.Encoding]::UTF8))
$relay = Get-Section $daemon 'relay'
if (-not $relay.PSObject.Properties['enabled']) { Set-Field $relay 'enabled' $true }
Set-Field $config 'pluginsEnabled' $true
# Start-Paseo.cmd opens the daemon's own web page.
$features = Get-Section $config 'features'
Set-Field $features 'webUi' ([pscustomobject]@{ enabled = $true })
$plugins = Get-Section $config 'plugins'
Set-Field $plugins 'collab-room' ([pscustomobject]@{ source = 'directory'; path = $plugin; enabled = $true })
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 32), $Utf8)
[IO.File]::WriteAllText((Join-Path $InstallDir 'collab.json'), "{`n  `"codex`": $(if ($useCodex) { 'true' } else { 'false' })`n}`n", $Utf8)
Say '설정 완료'

# ---------------------------------------------------------------- shortcuts
if (-not $NoShortcuts) {
    Step '바로 가기'
    $shell = New-Object -ComObject WScript.Shell
    $places = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
    foreach ($dir in $places) {
        $link = $shell.CreateShortcut((Join-Path $dir 'Paseo Collab.lnk'))
        $link.TargetPath = $launcher
        $link.WorkingDirectory = $InstallDir
        $link.IconLocation = "$PaseoExe,0"
        $link.Description = 'Paseo (collab room setup)'
        $link.Save()
        # The Paseo installer adds its own shortcut that skips this setup; point it here too.
        $plain = Join-Path $dir 'Paseo.lnk'
        if (Test-Path $plain) {
            $old = $shell.CreateShortcut($plain)
            if ($old.TargetPath -like "$Desktop\*") {
                $old.TargetPath = $launcher
                $old.WorkingDirectory = $InstallDir
                $old.Save()
            }
        }
    }
    Say '바탕 화면과 시작 메뉴에 "Paseo Collab"을 만들었습니다.'
}

Step '끝'
Say '바탕 화면의 "Paseo Collab"으로 Paseo를 여세요. (Paseo가 업데이트된 뒤에는 Install.cmd를 한 번 더 실행해 주세요.)'
Say '처음 쓰는 방법은 함께 드린 사용설명서 PDF를 보세요.'
