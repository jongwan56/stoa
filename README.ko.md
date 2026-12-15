<p align="center">
  <img src="design-system/stoa/brand/mark.svg" alt="" width="96" height="96">
</p>

# Stoa

[English](README.md) · 한국어

Stoa는 내 컴퓨터(Host)에서 돌아가는 coding agent CLI와 터미널을 하나의 GUI에 모아, 브라우저, macOS·Windows
Desktop 앱, Android 앱 등 어느 기기에서나 이어 쓰게 합니다. Claude Code, Codex, Copilot, Antigravity와 ACP
에이전트는 터미널에서 실행할 때와 똑같이 Host에서 실행됩니다. Stoa는 그 세션들을 워크스페이스, 탭, 패널에
터미널, Git, 파일과 함께 배치하고 모든 기기에 실시간으로 동기화합니다.

Stoa는 개인이나 한 컴퓨터의 전체 접근 권한을 이미 공유하는 팀을 위한 도구입니다.
Host에 초대된 사람은 그 Host의 모든 워크스페이스에 접근하고 Daemon을 실행하는 사용자 권한으로
명령을 실행할 수 있습니다.

**Agent 원칙.** 에이전트는 그것을 만든 쪽의 것입니다. 세션 안에서 Stoa로 에이전트를 쓰는 것은 같은 Host에서
그 CLI를 직접 쓰는 것과 다르지 않아야 합니다. 같은 실행 파일, 설정, 지침과 환경으로 실행하고, 에이전트 자신의
기능과 세션 기록을 쓰며, 질문과 승인은 사용자에게 갑니다. Stoa가 하는 일은 세션 바깥에 있습니다. 여러 세션을
한 화면에 놓고 여러 기기에서 쓰게 하는 일입니다([제품 범위](docs/product.md)).

작업 내용은 내 기기와 Host 사이에서 [종단간 암호화](docs/security.md)됩니다. Server는 내용을 읽지 못한 채
전달합니다. 다만 Host 웹 미리보기, 디스크에 저장하는 파일 다운로드, 작업(job) webhook 세 기능은 읽을 수 있는
내용이 Server를 거치며, 화면에 그렇게 표시됩니다. Server는 구조, 크기와 시점처럼 전달과 접근 관리에 필요한
정보도 보고, 새 Host가 승인을 기다리는 동안에는 그 컴퓨터의 hostname도 봅니다. Host의 표시 이름은 암호화됩니다.
Server가 보는 것은 [보안 모델](docs/security.md)에 정리되어 있습니다.

## 둘러보기

- **설치 없이 브라우저에서:** [데모를 엽니다](https://jongwan56.github.io/stoa/). 실제 Web 앱에 예시 워크스페이스, 에이전트와 터미널을
  fixture로 채운 것입니다([정적 데모](docs/operations/static-demo.md)).
- **내 컴퓨터에서 내 에이전트로:** [Releases](https://github.com/jongwan56/stoa/releases)의 최신 `daemon-v*` 릴리스에서 내 플랫폼의
  Daemon(`stoa`)을 받아 실행합니다.

  ```sh
  ./stoa try
  ```

  한 process 안에서 `127.0.0.1`에 Server와 Daemon을 띄우고, 그 둘에 등록된 브라우저를 엽니다. Ctrl-C로 멈추면
  그 상태를 모두 지우고, 내려받아 검증한 Web build만 다음 실행을 위해 사용자 캐시에 남깁니다. 다른 곳에는
  아무것도 설치하거나 등록하지 않습니다.

## 실제로 쓰기

1. **Server를 운영합니다.** Stoa에는 공개 가입이 없습니다. 게시된 container image로 HTTPS 뒤에 자기 Server를
   띄웁니다([Self-hosted Server](docs/operations/self-hosted-server.md)).
2. **각 Host에 Daemon을 설치합니다.** Host는 에이전트와 터미널이 실행되는 컴퓨터입니다(macOS, Linux, Windows).
   Server의 Web이 **Host 추가**에서 플랫폼별 명령을 보여 줍니다. 명령은 Daemon을 Server에서 받으며,
   Server는 `STOA_RELEASES_URL`이 설정되어 있을 때 Daemon을 제공합니다(아니면 [Releases](https://github.com/jongwan56/stoa/releases)에서 받습니다).
   예를 들어 Apple silicon Mac에서는 다음과 같습니다([모든 플랫폼](docs/getting-started.md#4-install-the-daemon-on-a-host)):

   ```sh
   curl -fL https://stoa.example.com/downloads/daemon/macos-arm64 | tar -xz \
     && ./stoa daemon install --server https://stoa.example.com
   ./stoa daemon pair
   ```

3. `stoa daemon pair`가 출력하는 **초대 링크**(또는 QR code)를 첫 기기에서 엽니다. 다른 기기는
   **설정 › 나와 이 기기 › 내 기기 추가**에서 더합니다.
4. **브라우저나 앱으로 씁니다.** Desktop(macOS, Windows)과 Android 앱은 `desktop-v*`, `android-v*` 릴리스로
   게시되며, `STOA_RELEASES_URL`을 설정한 Server도 내려받기를 제공합니다. 앱은 Server의 Web을 보여 주고 native
   알림, 단축키와 Push를 더합니다.

전체 과정은 [시작하기](docs/getting-started.md)(영문)에 있습니다.

## 빌드하기

고정된 Bun, Node, Rust를 설치하는 [mise](https://mise.jdx.dev)가 필요합니다.

```sh
mise install
mise run setup                      # JavaScript 의존성과 git hook
mise run verify                     # 변경에 필요한 검사
cargo build --release -p stoa-server -p stoa-daemon
bun run build                       # Web 앱, apps/web/dist에
cargo run -p stoa-daemon -- try --web-root apps/web/dist
```

`docker build --target runtime .`은 Web을 담은 Server image를 만듭니다. 자기 Desktop이나 Android 앱을 배포하려면
[직접 앱 빌드하기](docs/operations/building-apps.md)를 봅니다.

## 기여

[CONTRIBUTING.md](CONTRIBUTING.md)를 읽어 주세요. 보안 취약점은 [SECURITY.md](SECURITY.md)에 따라 비공개로
알려 주시고, [행동 강령](CODE_OF_CONDUCT.md)을 따라 주세요.

## 라이선스

소스 코드는 MIT License([LICENSE](LICENSE))로 제공됩니다. Stoa 이름과 로고는 공식 빌드를 나타냅니다. 자신이나
소속 조직을 위해 Stoa를 빌드해 쓰면서 Stoa라고 부를 수 있지만, 다른 사람에게 배포하는 빌드에는 고유한 이름과
배포 정체성이 필요합니다([TRADEMARKS.md](TRADEMARKS.md)). 제3자 구성 요소는 각자의 라이선스를 따릅니다
([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). 각 릴리스는 포함한 구성 요소의 고지를 함께 담습니다
([제3자 고지](docs/operations/third-party-notices.md)).

## 문서

문서는 영어로 쓰며 현재 시스템을 기술합니다. 변경 경위는 git history에 있습니다.

### 제품과 디자인

- [시작하기](docs/getting-started.md)
- [제품 범위](docs/product.md)
- [도메인 모델](docs/domain-model.md)
- [핵심 사용자 흐름](docs/core-user-flows.md)
- [디자인 시스템](DESIGN.md)
- [로고와 플랫폼 아이콘](design-system/stoa/brand/README.md)

### 아키텍처

- [전체 구조](docs/architecture/overview.md)
- [보안 모델](docs/security.md)
- [Control protocol과 동기화](docs/architecture/control-protocol.md)
- [Protocol schema와 TypeScript 생성](docs/architecture/protocol-codegen.md)
- [인증](docs/architecture/authentication.md)
- [Daemon과 Host](docs/architecture/daemon.md)
- [터미널](docs/architecture/terminal.md)
- [에이전트 패널](docs/architecture/agent-pane.md)
- [Agent 전송과 첨부](docs/architecture/agent-transport.md)
- [Agent 상태와 알림](docs/architecture/agent-status-notifications.md)
- [Desktop·Android shell](docs/architecture/native-shells.md)
- [Git 패널](docs/architecture/git-pane.md)
- [Host 파일 다운로드](docs/architecture/file-downloads.md)
- [Host 웹 미리보기](docs/architecture/host-preview.md)
- [최근 닫은 항목](docs/architecture/closed-items.md)
- [검색](docs/architecture/search.md)
- [AI identity](docs/architecture/ai-identity.md)
- [에이전트 패널 공유](docs/architecture/pane-sharing.md)
- [Host 잡과 자동 실행](docs/architecture/jobs.md)
- [Stoa 비서](docs/architecture/conversation.md)
- [버전 표시와 업데이트 안내](docs/architecture/version-notices.md)
- [언어](docs/architecture/languages.md)
- [종단간 암호화](docs/architecture/e2e.md)

### 운영

- [Self-hosted Server](docs/operations/self-hosted-server.md)
- [직접 앱 빌드하기](docs/operations/building-apps.md)
- [Release collector](docs/operations/release-collector.md): 배포판의 service Server가 제공하는 릴리스 다운로드
- [Daemon 릴리스](docs/operations/daemon-release.md)
- [Android 릴리스](docs/operations/android-release.md)
- [Native 앱 전달](docs/operations/native-app-releases.md)
- [제3자 고지](docs/operations/third-party-notices.md)
- [정적 데모](docs/operations/static-demo.md): Server 없이 브라우저에서 둘러보는 Web build
- [로컬 브라우저 QA](docs/operations/local-browser-qa.md)
- [연결 복구 진단](docs/operations/connection-recovery.md)
- [Windows Desktop 진단](docs/operations/desktop-diagnostics.md)
- [Telemetry](docs/operations/telemetry.md)
