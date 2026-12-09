# Paseo Collab Kit

[English](README.md) | 한국어

[Paseo](https://github.com/getpaseo/paseo)에서 한 프로젝트의 Claude Code 에이전트와 Codex 에이전트를 짝지어, 두 대화를 **협업방** 한 화면에서 보며 일을 맡기는 Windows용 설정 키트입니다. 사용자는 두 에이전트에게 함께 지시하고, 두 에이전트는 Paseo의 메시지 도구로 서로 이야기합니다.

개인 프로젝트이며, Windows 11 PC 한 대와 Paseo 0.20.2에서 확인했습니다.

## 기능

- **협업방 패널.** 내 메시지, 두 에이전트의 답변, 에이전트끼리 주고받은 메시지, 작업 내역, 승인 요청을 시간순으로 한 화면에 보여 줍니다. 기본은 요약 보기이고, "전체 보기"를 누르면 모두 펼쳐집니다. 둘 다에게 또는 한쪽에만(`@claude`, `@codex`) 보낼 수 있습니다. Enter는 전송, Shift+Enter는 줄바꿈입니다.
- **협업 규칙.** 각 에이전트에게 짧은 시스템 프롬프트(`files/peer-rules.txt`)를 붙입니다. 두 에이전트는 대등하고, 작업마다 담당과 검토자를 하나씩 정하고, 메시지에 태그를 달고, 인사성 답장은 하지 않으며(무한 대화 방지), 되돌릴 수 없는 일은 사용자에게 먼저 묻습니다.
- **메시지 자동 승인기.** Paseo는 에이전트가 다른 에이전트에게 메시지를 보낼 때마다 승인을 묻습니다. 작은 백그라운드 스크립트가 이 요청 하나만 승인하고 다른 것은 건드리지 않습니다([SECURITY.md](SECURITY.md) 참고).
- **첨부, PC와 휴대폰.** PC에서는 파일 선택, 끌어다 놓기, 붙여넣기로 첨부합니다. Android(Paseo 모바일 앱)에서는 기본 파일 선택 창, 파일당 1GB까지 나눠 올리기, PC 파일 검색 후 첨부, 휴대폰으로 저장(앱을 백그라운드로 보내도 이어 받기)을 지원합니다.
- **정리.** 고른 에이전트를 Paseo 목록에서 지웁니다. Claude Code와 Codex의 원본 대화 기록은 PC에 남아 각 앱에서 이어 쓸 수 있습니다. 지우기 전에 에이전트들이 협업방에서 한 일을 인수인계 문서로 남기게 할 수도 있습니다. 중간에 끊겨도 재시작 뒤 이어서 진행합니다.
- **인수인계.** 세션은 그대로 두고 인수인계 문서만 쓰게 합니다.
- **세션 표시.** 가져온 세션은 "가져옴", 나중에 Claude나 Codex 앱에서 이어 쓴 세션은 "앱에서 이어 씀"으로 표시합니다. PC의 대화 기록 파일만 읽으며 토큰을 쓰지 않습니다.
- **PDF 보기.** Paseo가 바이너리로만 보여 주는 PDF를 PC와 휴대폰에서 페이지 그림으로 보여 줍니다.
- **실행기.** `Paseo-Collab.exe`가 이 설치 전용 데이터 폴더와 최신 Claude·Codex CLI 경로로 Paseo를 엽니다(두 앱은 업데이트마다 CLI 폴더가 바뀝니다).

## 필요한 것

- Windows 10 또는 11, 64비트.
- 로그인된 Claude Code: Claude 데스크톱 앱의 Code 탭 또는 Claude Code CLI.
- 선택: 로그인된 Codex(데스크톱 앱 또는 CLI). 없으면 Claude만으로 협업방을 씁니다.
- 각 에이전트는 사용자 본인의 Claude·Codex 계정과 사용 한도를 씁니다.

## 설치

1. 이 저장소를 내려받아(Code → Download ZIP) 압축을 풉니다.
2. `Install.cmd`를 더블클릭합니다.

설치 프로그램이 하는 일:

- Paseo 공식 GitHub 배포처에서 설치 파일을 내려받고, 실행 전에 크기와 SHA-512를 배포처의 `latest.yml` 값과 비교합니다.
- 고른 폴더(기본 `D:\Apps\Paseo-Collab`, D: 드라이브가 없으면 `%LOCALAPPDATA%\Paseo-Collab`)에 별도 데이터 폴더와 함께 Paseo를 설치합니다.
- 협업 파일과 플러그인을 복사하고, Windows에 들어 있는 .NET Framework 컴파일러로 실행기를 C# 소스에서 만들고, Paseo 설정(협업 규칙, 플러그인, 웹 화면)을 씁니다.
- 바탕 화면과 시작 메뉴에 "Paseo Collab" 바로 가기를 만듭니다.

나중에 다시 실행하면 데이터는 그대로 두고 설정만 새로 고칩니다. 옵션: `-InstallDir <경로>`, `-Codex on|off`, `-SkipPaseoInstall`, `-NoShortcuts`, `-VerifyOnly`(Paseo 설치 파일만 내려받아 확인하고 설치는 하지 않음).

## 사용

1. **Paseo Collab**을 엽니다.
2. Paseo에서 프로젝트 폴더를 연 뒤 협업방을 엽니다(Ctrl+K → "협업방"). "에이전트 준비"를 누르면 그 워크스페이스의 Claude·Codex 에이전트를 만듭니다.
3. 협업방에서 작업을 지시합니다. 두 에이전트가 함께 보고, 협업 규칙에 따라 나눠 맡은 뒤 끝나면 보고합니다.

2단계는 터미널에서 `files/New-Collab.ps1 -Project <폴더>`로도 할 수 있습니다.

자세한 설명서: [한국어 PDF](docs/manual.ko.pdf) · [English PDF](docs/manual.en.pdf) (같은 폴더에 HTML 원본)

## 참고

- Paseo는 업데이트가 잦습니다. 설치 프로그램은 이 키트를 확인한 Paseo 버전으로 고정되어 있으며, 더 새로운 Paseo에서는 플러그인이 기대하는 동작이 바뀔 수 있습니다.
- Paseo, Anthropic, OpenAI와 관련 없는 개인 프로젝트입니다.

## 라이선스

[MIT](LICENSE)
