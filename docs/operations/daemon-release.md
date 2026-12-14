# Daemon release

The Daemon is published as prebuilt executables for each supported platform, with Ed25519-signed
manifests, on a GitHub release of the release repository (`releaseRepository` in the
[distribution config](../../distribution/README.md)). The official Server's release collector keeps
them and serves them to everyone ([release downloads](../architecture/version-notices.md#release-downloads));
an installed Daemon downloads its upgrade from its own Server, checks the signature and replaces
itself. Replacement and how Agent and Terminal Hosts are kept follow
[Daemon upgrade](../architecture/daemon.md#upgrade).

## Scope

- Pushing an annotated `daemon-vMAJOR.MINOR.PATCH` tag to the release repository releases it: the
  `Daemon release` workflow builds every platform from the tag and publishes the signed release.
- A `daemon-v*` tag deploys no Server or Web.
- Servers upgrade installed Daemons themselves ([reaching installed Daemons](#reaching-installed-daemons)).
  An agent upgrades or restarts an installed Daemon only when the user asks for it explicitly.

## Versions

- The `daemon-vMAJOR.MINOR.PATCH` tag sets the Daemon version, which the release build injects as
  `STOA_RELEASE_VERSION`. A Daemon release changes neither `[workspace.package] version` in the root
  `Cargo.toml` nor `Cargo.lock`.
- A new release takes the next patch after the highest `daemon-v*` tag of the release repository:

  ```sh
  git ls-remote --tags https://github.com/<release repository> 'refs/tags/daemon-v*'
  ```

- Server/Web (`server-v*`), Desktop and Android have versions of their own and are not bumped with it.
- A change to what the Agent Host does raises `GENERATION` in `apps/daemon/src/agent_host.rs` in the
  same change, and `COMPATIBLE_GENERATION` only when the Daemon can no longer work with the previous
  Host. A change to the Terminal Host raises `GENERATION` in `apps/daemon/src/terminal_host.rs`, and
  its `COMPATIBLE_GENERATION` likewise only when the Daemon can no longer speak to the previous one.
  The Daemon compares Hosts by generation, not version, and the `host_fingerprint` test fails when a
  Host's inputs change while its generation stays ([compatibility and replacement](../architecture/daemon.md#compatibility-and-replacement)).
- The release builds with the exact `tools.rust` version in the tagged commit's `mise.toml`.

## Releasing

Releases come only from the release repository. The `Daemon release` workflow
(`.github/workflows/daemon-release.yml`) builds a stable tag only there, for an annotated tag on
its `main` whose CI passed there (`scripts/release_inputs.py check`), so anyone can tie each file
to a public commit.

1. When Windows-only code changed, lint it before integrating. CI lints it on Linux for every change
   to the Daemon, and the release lints the tag again. It needs Docker.

   ```sh
   mise run daemon:windows-lint
   ```

   `scripts/lint-daemon-windows.sh` runs `cargo clippy --all-targets -- -D warnings` on the Daemon
   for `x86_64-pc-windows-gnu` in the `ops/daemon-windows-lint.Dockerfile` image. Zig is only the C
   cross compiler and nothing is linked, so this does not replace running on Windows. Like the
   Desktop cross-build, it sends the container only the files Git tracks or would track
   (`scripts/source-files.sh`).
2. Put the change on `main` of the release repository, wait for its CI, then tag that commit and
   push only the tag:

   ```sh
   git tag -a daemon-v<version> <full-commit> -m "Stoa Daemon <version>"
   git push origin refs/tags/daemon-v<version>
   ```

3. The tag starts the workflow, on GitHub-hosted runners:
   - `gate` checks the tag, that CI passed on the push of its commit to `main`, where CI runs
     every check of `mise run verify`, that the version is above every other `daemon-v*` tag, and
     that the third-party sources the commit pins are published, since the Web build's notices
     point to them ([third-party notices](third-party-notices.md#corresponding-sources)).
   - `build-macos` builds macOS ARM64 and x64 (`scripts/release-daemon-macos.sh`); `build-linux`
     lints the Windows code and builds Linux ARM64 and x64 and Windows x64 in ARM64 Docker
     (`scripts/build-daemon-containers.sh`): Windows with cargo-xwin, Linux linked against Debian
     bookworm glibc; `build-web` builds the Web that `stoa try` serves from the same commit and
     packs it reproducibly as `stoa-web.tar.gz` (`scripts/release-daemon-web.sh`,
     `scripts/pack-web.py`).
   - `publish`, in the `daemon-release` Environment, writes each platform's archive and a manifest
     naming the tag, commit, target, SHA-256 and size, plus `stoa-web-<version>.tar.gz` and
     `web.json`, and signs the manifests with the Environment's key
     (`scripts/release-daemon.py sign`). It attests the archives' build provenance, then
     publishes them in a draft that it downloads and compares before publishing it
     (`scripts/release-daemon.py publish`). A failed tag is never moved and a draft never
     overwritten.
4. Wait for the workflow:

   ```sh
   gh run list --repo <release repository> --workflow daemon-release.yml --branch daemon-v<version>
   gh run watch --repo <release repository> <run-id> --exit-status
   gh attestation verify <archive> --repo <release repository>
   ```

On a Mac, `scripts/release-daemon.sh <version> "$(mktemp -d)"` builds the same five executables
and Web build from a checkout of the tag with the same scripts, without publishing anything. The
Mac's Cargo cache defaults to `~/Library/Caches/stoa-daemon-release` and is rotated between builds
above 12 GiB. The per-platform Cargo target caches in Docker are rotated above 4 GiB each
(`STOA_DAEMON_TARGET_MAX_MIB`), and they share one Cargo home volume, `stoa-cargo-home`.

Every release build sources `scripts/release-paths.sh`, which remaps the builder's home, Cargo and
rustup homes, target directory and checkout to fixed names, and stops the release when a built
executable still names the home, the Cargo or rustup home, the target directory or the
checkout, in single-byte or UTF-16LE text, or cannot be read. It follows symlinks to the files
they name and fails on one that names nothing. The Desktop and Server image builds do the same.

The workflow signs with `STOA_RELEASE_SIGNING_KEY` of the `daemon-release` Environment, and checks
every signature against the public key Servers and Daemons trust, as the tagged commit has it
(`distribution/daemon-release-public-key.pem`), before publishing. To restore a lost secret, restore
that key.

## Checking the release

- The stable release has, for each of `macos-arm64`, `macos-x64`, `linux-arm64`, `linux-x64` and
  `windows-x64`, `stoa-daemon-<version>-<platform>.tar.gz`, its `.sha256`, `<platform>.json` and
  `<platform>.json.sig`, plus `stoa-web-<version>.tar.gz`, its `.sha256`, `web.json` and
  `web.json.sig`.
- The executable prints its third-party notices with `stoa licenses`, and the Web archive holds
  its own under `third-party/`.
- Download them into a temporary folder and verify each manifest against the tag's
  `distribution/daemon-release-public-key.pem` with `openssl pkeyutl -verify -rawin -pubin`, after
  base64-decoding the signature. Compare archive sizes and digests with the signed manifests, and
  check one platform's executable.
- The release collector takes a release only when all five platforms have their archive, checksum,
  manifest and signature.

## Installing

Every platform downloads its archive from [the Server's download path](../architecture/daemon.md#installation-and-per-user-services)
(`/downloads/daemon/<platform>`); no repository access is needed. Unpack it and run
`./stoa daemon install --server <URL>`, or `.\stoa.exe daemon install --server <URL>` on Windows.
Linux needs glibc 2.36 or newer. On a Mac without a code-signing certificate the install creates
"Stoa Local Code Signing" in the login keychain, and macOS may ask for the login password, so that
the permissions given to Stoa survive updates ([macOS permissions](../architecture/daemon.md#macos-permissions)).

Running `daemon install` again with the same Server URL on an installed Host keeps the Daemon ID,
its credential and the Hosts. On a Host at work, follow [protecting a working Host](#protecting-a-working-host).

## Reaching installed Daemons

The Server upgrades them, so nobody is asked to restart a Daemon after a release. The release
collector records a new release within two minutes, and the Server, which watches the collector's
directory, at once starts an upgrade that keeps the Hosts on each Daemon that is behind, as
[Server-started maintenance](../architecture/daemon.md#server-initiated-maintenance) describes.

The Server's log, from `docker logs` of its container, shows it:

- `Automatic Daemon upgrade started` (`daemon_id`, `version`), then `Daemon control registered` for
  the same `daemon_id` with the new `version` and a new `runtime_id`, then `Daemon control ready`
  mean it arrived. The Web's Host settings show the maintenance's progress and result.
- With no start line, check that Daemon's connection: an offline Daemon is upgraded once it is
  connected and ready again.
- On the Host, `stoa daemon status` shows the connection, Agent recovery and Agent Host generation.
- In the telemetry collector, an upgraded Daemon sends logs, events and metrics as
  `service.name=stoa-daemon` with the new `service.version` and its `stoa.daemon.id`. The Agent Host
  reports as `stoa-agent-host` with its generation (`stoa.agent_host.generation`), and its warnings
  appear only there, since a service's stderr is discarded ([Daemon telemetry](../architecture/daemon.md#telemetry)).

When the Agent Host generation rises, a Daemon installed as a service starts a new Host in a free
slot. Sessions of a compatible previous Host drain: their idle timeout drops to three minutes (a
Claude session that received another session's message hands over warm after five quiet minutes),
and a session moves to the new Host at once when a person types, preloads or changes settings while
it is idle (just-in-time handover). ACP sessions that cannot be reopened and temporary Side
conversations stay on the previous Host. Host settings and `hosts[].waiting` in `/api/versions` show
how many Panes remain; the mark at the top of a Pane replaces just that Pane, and
`stoa daemon restart --agent-hosts` replaces only the Agent Hosts
([Agent Host handover](../architecture/daemon.md#agent-host-handover)).

Before raising the compatible generation, make sure the work on that Host is done: a new Daemon does
not attach to sessions of a running previous Host. Once that work has ended, replacing the Host with
`stoa daemon restart --agent-hosts` from outside it reopens the saved native sessions when their
Panes next connect. ACP sessions, which cannot resume, and temporary Side conversations cannot move
to the new Host. Replace the Terminal Host with `stoa daemon restart --terminal-host` (keeping the
Agent Hosts) or [restart all Hosts](../architecture/daemon.md#restarting-the-terminal-host-or-all-hosts).
Restarting an installed Host directly needs the user's explicit approval.

## Explicit upgrade and restart

Upgrade or restart an installed Daemon directly only when the user asks explicitly, never for
browser QA ([local browser QA](local-browser-qa.md)). Preparation, result statuses and when it counts
as ready follow [Upgrade](../architecture/daemon.md#upgrade).

```sh
stoa daemon upgrade --check --json            # read-only check
stoa daemon upgrade --version <x.y.z> --json  # only when the Server offers exactly that version
stoa daemon restart                           # the Daemon only, keeping the Hosts
stoa daemon restart --agent-hosts             # replace the Agent Hosts, keep the Terminal Host
stoa daemon restart --terminal-host           # replace the Terminal Host, keep the Agent Hosts
stoa daemon restart --all-hosts               # restart the Agent and Terminal Hosts too, ending work
stoa daemon status
```

- Check [protecting a working Host](#protecting-a-working-host) before running any of them.
- `upgraded`: a new PID of the new version and commit confirmed it is ready. `checked`: `--check`,
  or already the newest.
- `pending` (nonzero exit): the new Daemon is healthy locally, but its connection to the Server or
  Agent recovery did not finish within five minutes. It is not rolled back. Check
  `stoa daemon status`, `<state>/status.json` and `<state>/agent-recovery.json`, and do not restart a
  Daemon that is recovering sessions again and again ([connection recovery](connection-recovery.md)).
- `deferred`: handed to the Windows helper, not finished. Confirm the new version's connection with
  `stoa daemon status`.
- `rolledBack` or `failed`: the previous binary is back, or the installation was not changed. Check
  the release asset, signature, checksum or executability the error names.
- Never run the hidden command the Daemon runs itself (`apply-upgrade`).

### Protecting a working Host

An agent follows these when it upgrades or restarts at the user's request. The Server's automatic
upgrade keeps the Hosts and does not wait for them.

- `stoa daemon upgrade` and `stoa daemon restart` replace only the Daemon binary and process and keep
  the Agent and Terminal Hosts. Still, first read the authoritative status of every Agent provider
  and Agent Host, and run only when, apart from the initiator turn that asked for this, there are no
  active turns, no pending approvals or questions and no provider-owned background work (such as
  running subagents). An open idle session is not active work.
- Leave out the initiator turn only when the exact provider thread or session ID in metadata owned by
  that process matches one reported active turn. Never infer it from the working directory, recent
  times or there being only one active turn.
- Missing, failed, contradictory or stale status is unknown: do not run without the user's explicit
  approval. A service manager's active or fork counts, OS child counts, Pane counts or the presence
  of a session list are no evidence. The running Agent and Terminal counts in the Web's Host
  settings leave out pending approvals, questions and background work.
- `--all-hosts` (restarting all Hosts in the app) restarts the Agent and Terminal Hosts first and
  ends running Agent turns, the initiator's included, and PTYs beyond recovery. It has no initiator
  exception; run it only when the user has explicitly approved that scope.
- Upgrade and Daemon-only restart refuse when they cannot confirm that the Agent and Terminal Hosts
  run under the service manager, because racing a Host that is only registered as a service, or
  left as a Daemon child, can lose sessions. Then do not restart Hosts on your own: report the state
  and get an explicit decision on Host maintenance.
