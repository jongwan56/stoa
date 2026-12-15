<p align="center">
  <img src="design-system/stoa/brand/mark.svg" alt="" width="96" height="96">
</p>

# Stoa

English · [한국어](README.ko.md)

Stoa puts the coding-agent CLIs and terminals running on your computers (Hosts) into one GUI that
you can pick up from any device: a browser, the macOS and Windows Desktop app, or the Android app.
Claude Code, Codex, Copilot, Antigravity and ACP agents run on the Host exactly as they do in a
terminal; Stoa lays their sessions out in Workspaces, Tabs and Panes next to terminals, Git and
files, and keeps every device in sync.

Stoa is for individuals and trusted teams who already share full access to a computer.
Everyone invited to a Host can access all its Workspaces and run commands with the permissions
of the user running the Daemon.

**The Agent principle.** An agent belongs to the people who make it. Inside a session, using an
agent through Stoa is no different from using its CLI directly on the same Host: the same binary,
settings, instructions and environment, the agent's own features and session records, and its
questions and approvals go to you. Stoa's work is outside the session: putting many sessions on one
screen and on many devices ([Product scope](docs/product.md)).

Work content is [end-to-end encrypted](docs/security.md) between your devices and your Hosts. The
Server routes it without being able to read it, except for three features that pass readable
content through the Server and are marked in the interface: Host web previews, file downloads saved
to disk and job webhooks. The Server also sees what it needs for routing and access, such as
structure, sizes and timing, and a new Host's machine hostname while it waits for approval; the
Host's display name is sealed. The [Security model](docs/security.md) lists what the Server sees.

## Try it

- **In a browser, nothing to install:** [open the demo](https://jongwan56.github.io/stoa/), the real Web app with sample
  Workspaces, agents and terminals answered by fixtures ([Static demo](docs/operations/static-demo.md)).
- **On your own computer, with your own agents:** download the Daemon (`stoa`) for your platform
  from the latest `daemon-v*` release on [Releases](https://github.com/jongwan56/stoa/releases) and run

  ```sh
  ./stoa try
  ```

  It starts a Server and a Daemon on `127.0.0.1` in one process, opens your browser registered to
  them, and deletes their state when you press Ctrl-C. It keeps only the verified Web build it
  downloaded, in your user cache, for the next run. Nothing is installed or registered elsewhere.

## Use it

1. **Run a Server.** Stoa has no public sign-up. Run your own Server from the published container
   image behind HTTPS ([Self-hosted Server](docs/operations/self-hosted-server.md)).
2. **Install the Daemon on each Host**, the computer where your agents and terminals run (macOS,
   Linux or Windows). The Server's Web shows the command for each platform under **Add Host**; it
   downloads the Daemon from the Server, which offers it when `STOA_RELEASES_URL` is set (otherwise
   take it from [Releases](https://github.com/jongwan56/stoa/releases)). For example, on a Mac with Apple silicon
   ([every platform](docs/getting-started.md#4-install-the-daemon-on-a-host)):

   ```sh
   curl -fL https://stoa.example.com/downloads/daemon/macos-arm64 | tar -xz \
     && ./stoa daemon install --server https://stoa.example.com
   ./stoa daemon pair
   ```

3. **Open the invitation link** that `stoa daemon pair` prints (or its QR code) on your first
   device, then add your other devices from **Settings › You and this device › Add a device**.
4. **Use a browser or the apps.** The Desktop (macOS, Windows) and Android apps are published as
   `desktop-v*` and `android-v*` releases, which a Server configured with `STOA_RELEASES_URL` also
   offers for download. They show the Server's Web and add native notifications, shortcuts and Push.

The whole path is in [Getting started](docs/getting-started.md).

## Build it

You need [mise](https://mise.jdx.dev), which installs the pinned Bun, Node and Rust.

```sh
mise install
mise run setup                      # JavaScript dependencies and git hooks
mise run verify                     # the checks your change needs
cargo build --release -p stoa-server -p stoa-daemon
bun run build                       # the Web app, into apps/web/dist
cargo run -p stoa-daemon -- try --web-root apps/web/dist
```

`docker build --target runtime .` builds the Server image with the Web inside. To ship your own
Desktop or Android app, see [Building your own apps](docs/operations/building-apps.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md), and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

The source code is available under the MIT License ([LICENSE](LICENSE)). The Stoa name and logo
identify the official builds. You may build and run Stoa for yourself or your organization and call
it Stoa; a build you distribute to others needs its own name and identity
([TRADEMARKS.md](TRADEMARKS.md)).
Third-party components keep their own licenses ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md));
each release carries the notices for what it ships ([third-party notices](docs/operations/third-party-notices.md)).

## Documentation

Documents describe the current system. Its history is in git.

### Product and design

- [Getting started](docs/getting-started.md)
- [Product scope](docs/product.md)
- [Domain model](docs/domain-model.md)
- [Core user flows](docs/core-user-flows.md)
- [Design system](DESIGN.md)
- [Logo and platform icons](design-system/stoa/brand/README.md)

### Architecture

- [Overview](docs/architecture/overview.md)
- [Security model](docs/security.md)
- [Control protocol and synchronization](docs/architecture/control-protocol.md)
- [Protocol schema and TypeScript generation](docs/architecture/protocol-codegen.md)
- [Authentication](docs/architecture/authentication.md)
- [Daemon and Host](docs/architecture/daemon.md)
- [Terminal](docs/architecture/terminal.md)
- [Agent Pane](docs/architecture/agent-pane.md)
- [Agent transport and attachments](docs/architecture/agent-transport.md)
- [Agent status and notifications](docs/architecture/agent-status-notifications.md)
- [Desktop and Android shells](docs/architecture/native-shells.md)
- [Git Pane](docs/architecture/git-pane.md)
- [Host file downloads](docs/architecture/file-downloads.md)
- [Host web preview](docs/architecture/host-preview.md)
- [Recently closed items](docs/architecture/closed-items.md)
- [Search](docs/architecture/search.md)
- [AI identity](docs/architecture/ai-identity.md)
- [Agent Pane sharing](docs/architecture/pane-sharing.md)
- [Host jobs and automation](docs/architecture/jobs.md)
- [Stoa assistant](docs/architecture/conversation.md)
- [Version notices and updates](docs/architecture/version-notices.md)
- [Languages](docs/architecture/languages.md)
- [End-to-end encryption](docs/architecture/e2e.md)

### Operations

- [Self-hosted Server](docs/operations/self-hosted-server.md)
- [Building your own apps](docs/operations/building-apps.md)
- [Release collector](docs/operations/release-collector.md): the release downloads a distribution's
  service Server offers
- [Daemon release](docs/operations/daemon-release.md)
- [Android release](docs/operations/android-release.md)
- [Native app delivery](docs/operations/native-app-releases.md)
- [Third-party notices](docs/operations/third-party-notices.md)
- [Static demo](docs/operations/static-demo.md): the Web build to look around in a browser without
  a Server
- [Local browser QA](docs/operations/local-browser-qa.md)
- [Connection recovery diagnostics](docs/operations/connection-recovery.md)
- [Windows Desktop diagnostics](docs/operations/desktop-diagnostics.md)
- [Telemetry](docs/operations/telemetry.md)
