# Architecture overview

Stoa consists of a Server, a Daemon installed on each Host, and one Web build. Browsers, the Desktop
app and the Android app all show the same Web that the Server serves.

```text
Browser · Desktop (Tauri) · Android (Capacitor)
        │ HTTPS · WSS  (STOA_PUBLIC_URL)
HTTPS proxy ──► stoa-server (Docker Compose) ── SQLite (/var/lib/stoa)
        ▲ outbound WSS (Daemon credential)
`stoa` on each Host:  Daemon ─┬─ Agent Host (agent CLI processes)
                              └─ Terminal Host (PTY)
```

The Server stores the sealed values of Host names, Workspace and Tab names, Pane settings and closed
items. The Web and the Daemon open what they need with the keys of the Hosts they are allowed, and the
Server synchronizes the structure and who may access what ([end-to-end encryption](e2e.md)).

## Components

| Path | Output | Owns |
| --- | --- | --- |
| `apps/server` | `stoa-server` | Device invitation, registration and sessions; Daemon registration and credentials; the HTTP API and control WebSockets; the central SQLite and its migrations; validating, sequencing, replaying and snapshotting mutations; the mirror of Daemon runtime state; the Terminal, Agent and download relays; sending Push; serving the Web assets |
| `apps/daemon` | `stoa` | The Daemon, Agent Host and Terminal Host and the `stoa` CLI: the outbound connection to the Server, Pane runtimes, the Agent runtime that interprets provider protocols (`agent_runtime`), PTYs, the local SQLite and local endpoints ([Daemon](daemon.md)); `stoa try` runs a Server in the same process |
| `apps/web` | `@stoa/web` | The shared state projection and mutations, the Workspace, Tab and Pane UI, the Terminal renderer and route choice, the Agent Pane chrome and the Agent Pane screen (`src/agent`: the Pane root and its view components), the base view components (`src/ui`), the native bridge adapters, and the separately built [static demo](../operations/static-demo.md) (`src/demo`) |
| `apps/desktop` | `stoa-desktop` | The macOS and Windows Tauri shell ([native shells](native-shells.md)) |
| `apps/android` | `@stoa/android` | The Capacitor shell ([native shells](native-shells.md)) |
| `crates/domain` | `stoa-domain` | IDs, `Workspace`, `Tab`, `Pane`, `PaneContent`, the layout and their invariants ([domain model](../domain-model.md)) |
| `crates/protocol` | `stoa-protocol` | The JSON messages of every channel, sealed values and tags, the Terminal and tunnel binary frames, capability names, route ticket hashes and the schema export |
| `crates/transport` | `stoa-transport` | Route registration and bounded, non-replaying streams shared by the Server and the Daemon |
| `crates/text` | `stoa-text` | The Server's and the Daemon's sentences in each supported language ([languages](languages.md)) |
| `crates/telemetry` | `stoa-telemetry` | OpenTelemetry export shared by the Server and the Daemon ([telemetry](../operations/telemetry.md)) |
| `crates/distribution` | `stoa-distribution` | The distribution's identifiers and release keys as Rust constants ([distribution config](../../distribution/README.md)) |
| `tests/integration` | `stoa-integration-tests` | Tests that run the real Server and Daemon together over loopback sockets; not product runtime |
| `packages/agent-core` | `@stoa/agent-core` | The Agent core: the logic and syntax highlighting of the conversation, composer and file screens, and the Pane connection that ties them to a Pane (conversation controller, client, Pane placement, Markdown parser) |
| `packages/agent-protocol` | `@stoa/agent-protocol` | The message schemas and data types the Agent runtime and the Agent Pane share |
| `packages/view` | `@stoa/view` | Stoa's view runtime: signals, derived values, effects and their scopes, and a JSX runtime that builds DOM directly and updates it through accessors (`Show`, `For`, `Portal`, context) |
| `distribution` | | The [distribution config](../../distribution/README.md): which identifiers and keys a build uses |
| `third_party` | | Third-party license texts and notices the repository holds, and each release's generated notices ([third-party notices](../operations/third-party-notices.md)) |
| `schemas/protocol`, `tooling/protocol-codegen` | | The protocol schemas and the generated TypeScript and validators ([protocol codegen](protocol-codegen.md)) |

Under `tooling/`, `agent` holds the Agent packages' Web build settings and the Agent core boundary
check, `agent-ui-browser` the headless-browser tests of the Agent fixture, `brand` the brand asset
generator, `playground` the disposable local stack of `mise run playground`, and `verify` the checks
behind `mise run verify`. `scripts/` holds the release and build drivers, and `ops/` the build images
(Linux and Windows Daemon, Windows Desktop, Android). The Cargo workspace holds three Rust apps, six
crates and the integration test crate; the Bun workspace holds `web`, `desktop`, `android` and the
three packages. A build tool's workspace has nothing to do with the product's `Workspace`.

The Daemon runs agents and the Agent core and the Agent Pane screen draw them. The Agent runtime is
the Agent engine, not a replaceable provider layer. The domain does not interpret a work Pane's
target; it carries it as opaque JSON (`PaneContent::Work { target }`). A Root Agent whose provider
chooses its native ID after the first prompt, as Claude Code does, has `stoa-pending:<paneId>`
(`PENDING_PROVIDER_SESSION_PREFIX`) as its session ID until then.

The one `stoa` binary runs as the Daemon (`stoa daemon run`), the Agent Host (`stoa agent-host run`)
and the Terminal Host (`stoa terminal-host run`). The three have different lifetimes and replacement
paths: an upgrade replaces the Daemon, while the Agent Hosts and the Terminal Host keep running from
copies of the binary and are replaced on their own terms. Restarting or upgrading the Daemon therefore
keeps running turns and shells ([Daemon](daemon.md)).

## Dependency direction

```text
text ◄── protocol ◄── transport
domain ◄──┘   ▲          ▲
   ▲          │          │
   └──── server ◄── daemon        desktop ──► domain · protocol
integration-tests ──dev-dependency──► server · daemon (test-support)

protocol ──export──► schemas/protocol ──generate──► apps/web/src/generated
agent-protocol ◄── agent-core ◄── web (src/agent)
```

- `domain` depends on no other Stoa crate and uses only `serde`, `serde_json`, `thiserror` and
  `uuid`. It knows nothing of networks, HTTP, SQLite, Tokio, UI or provider SDKs. `schemars` exists
  only behind the `schema` feature.
- `protocol` depends on `domain` and `text`, and `transport` on `protocol`. Neither knows Axum, a
  WebSocket implementation or storage.
- `server` and `daemon` use `domain`, `protocol`, `transport`, `text`, `telemetry` and
  `distribution`. The Daemon also depends on the Server, which `stoa try` runs in its own process;
  the Server never depends on the Daemon. Tests that run both against each other live in
  `stoa-integration-tests`, which uses them only as dev-dependencies; the Daemon's `test-support`
  feature (`runtime::test_support`), off by default, provides its fixtures. Release and Host source
  builds never enable it.
- `stoa-desktop` uses `domain` and `protocol`. It is left out of the workspace-wide checks
  (`mise run check`, `test`, `lint`) and checked by `bun run --filter @stoa/desktop check`.
- Domain aggregates (`Workspace`, `Tab`, `Pane`, `PaneContent`) go onto the wire as they are
  (`BootstrapSnapshot`, `AggregateValue`, `MetadataWork`), so changing their shape is a protocol
  change: regenerate the schemas and check compatibility with older Web and Daemon builds.
- The Server stores sealed Pane content, change batches and receipts as JSON in SQLite TEXT columns.
  Removing a variant or a required field makes existing rows unreadable.
- The Web consumes only the generated protocol types and validators. HTTP API request and response
  bodies also use TypeScript generated from the protocol types (`v3-http-api`)
  ([protocol codegen](protocol-codegen.md)). Only the roots in
  `crates/protocol/src/bin/export-schema.rs` are generated.
- `agent-core` never imports the Web (`bun run agent:check` checks it). What only the Web has
  (opening external links, provider marks) the Web's Agent Pane root hands to `agent-core`'s Stoa
  modules.
- The native shells neither duplicate the Web UI nor own product state of their own.

## Technology

| Area | Choice |
| --- | --- |
| Server | Rust, Tokio, Axum, tower-http |
| Daemon | Rust, Tokio, `portable-pty` (PTY and ConPTY), `vt100` (Terminal state), `webrtc` |
| Persistent storage | SQLite through SQLx (no ORM) |
| Serialization | Serde, JSON |
| Protocol type generation | Schemars → JSON Schema 2020-12 → json-schema-to-typescript, Ajv standalone validators |
| Web | TypeScript and Vite. From the root (`src/main.tsx`) through the shell, every Pane and screen (the Agent Pane included) and the base components (`src/ui`), everything is drawn with Stoa's view runtime (`@stoa/view`: signals and JSX that builds DOM). No UI framework |
| Web UI foundation | Tailwind CSS 4 and Lucide icons (`lucide`). The base components use their own layer stack and floating-ui placement. List reordering and Pane dragging are Stoa's own pointer, touch and keyboard handling |
| Terminal renderer | `@xterm/xterm` 6 with the fit, search, unicode11 and web-links addons |
| Agent | The Agent Host runs the provider CLIs; the Daemon's Agent runtime interprets their protocols. The Agent Pane is drawn with the view runtime like any other Pane |
| Desktop and Android shells | Tauri 2, Capacitor 8 |
| JavaScript tools | Bun workspace (package manager, lockfile, scripts), Biome |
| Rust tools | `rust-toolchain.toml` 1.97.1, rustfmt, Clippy |
| Tool versions and tasks | mise (`mise.toml`) |
| Server deployment | One Docker image, one Compose service, an HTTPS proxy in front |

- Long-running production processes are Rust. The running Server and Daemon need neither Node.js nor
  Bun. The Daemon targets macOS arm64 and x64, Linux x64 and arm64, and Windows x64.
- `mise.toml` pins Node.js only to run the Web tests (Vitest). Biome formats and lints JavaScript,
  TypeScript, JSON and CSS, generated files excepted.
- The UI's base components are one set in `apps/web/src/ui/`. The stack in `ui/layer.ts` handles
  Escape, outside presses, Back and focus for popups (on touch, an outside press closes on the mouse
  press the tap produces, so that press does not reach what lies below), and `ui/presence.ts` keeps a
  closing popup until its exit animation ends, through `data-open`, `data-closed`,
  `data-starting-style` and `data-ending-style`. It does not wait for animations that never end (a
  spinner inside), and a closing popup takes no presses or focus. User control rules follow
  [DESIGN.md](../../DESIGN.md).
- The Agent Pane is a view too. The shell places `components/agent-surface` where an Agent Pane goes
  and `components/agent-work-surface` where a work Pane goes, like any other Pane surface, and Panes
  of hidden Tabs learn it from the surface's `surfaceActive()`. JSX is built by the view runtime
  through the tsconfig and Vite settings (`jsxImportSource: "@stoa/view"`).

### SQLite

- The Server and the Daemon have different schemas and lifetimes, so each owns its own
  `apps/server/migrations/` and `apps/daemon/migrations/`. Their schemas and repositories are not
  shared through a common crate.
- `sqlx::migrate!()` embeds the migrations in the executable, and they run right after the pool
  opens. Each directory's `0001_release_baseline.sql` creates the whole schema, and later changes add
  migrations with higher numbers. The Server handles requests only after migrating. When an existing
  Server database has migrations to apply, the Server first writes a copy beside it with
  `VACUUM INTO`, as `pre-migration/stoa-<last version>-to-<next version>-<unix time>.db`, and keeps
  only the most recent one. The copy takes that name only once it is complete (`copying.partial`
  while it is written), and the Server does not start if it cannot make the copy, so a failed
  migration can be undone by restoring it. Migrations are forward-only and applied migrations keep
  their checksums; the `migrations` check (`tooling/verify/migrations.ts`) enforces this. The only
  exception replaces all of a directory's migrations with a single `0001_*.sql` whose first line is
  `-- baseline: <reason>`; an existing database then opens only after its schema and
  `_sqlx_migrations` were rewritten to match the baseline.
- Every connection enables foreign key checks, WAL and a 5-second busy timeout. The Server pool has
  at most 4 connections, the Daemon pool 1. SQLx's `sqlite` feature bundles SQLite into the
  executable.
- Queries use runtime `sqlx::query`, without compile-time macros or offline metadata. Each app's
  private modules own their row mapping.

The central SQLite stores devices and their groups, grants and invitations, Daemon records and
install sessions, Workspaces, Tabs and Panes, the change log and mutation receipts, recently closed
items, client installations, Agent completion and notification state, Host key generations and
envelopes, and maintenance operations. It stores no telemetry: the Server sends its own telemetry
to an OpenTelemetry collector and relays the Web's and the Daemon's OTLP exports as they are
([telemetry](../operations/telemetry.md)). It stores no Agent conversations, tool output, Terminal
byte streams or scrollback. The exception is a bounded preview (at most 300 characters) of a
completed reply or a question, kept sealed for notifications
([Agent status and notifications](agent-status-notifications.md)). The Daemon's SQLite is described
in [Daemon](daemon.md).

## Delivery

| Unit | Form | Delivery |
| --- | --- | --- |
| Server + Web | One Docker image | Published for each `server-v*` tag of the release repository ([self-hosted Server](../operations/self-hosted-server.md)) |
| Daemon | The `stoa` binary and a per-user service | Prebuilt, signed executables of each `daemon-v*` release, which installed Daemons download from their Server ([Daemon release](../operations/daemon-release.md)) |
| Desktop | Tauri packages | A GitHub release and downloads for each `desktop-v*` tag ([Desktop release](../operations/native-app-releases.md#desktop-release)) |
| Android | Signed APK | A GitHub release and downloads for each `android-v*` tag ([Android release](../operations/android-release.md)) |

### Server image

The `Dockerfile`'s multi-stage build makes one image.

1. The Bun stages install dependencies from the frozen lockfile (`web-deps`) and make the Vite
   production build (`web-builder`).
2. The Rust stages run `cargo build --release --locked -p stoa-server`. They copy only the Server's
   sources and the crates it uses, plus the `distribution/` config; other members get their manifest
   and an empty target, so changing the Daemon, the Desktop or the integration tests keeps the
   Server's build cache. Cargo reads every member manifest, so a new member needs its manifest and an
   empty target in this stage too.
3. The `web-validation` stage runs the Web tests on only what goes into the image (`web-image-tests`
   in CI and in verify).
4. The `runtime` stage copies only the binary and `apps/web/dist/` onto `debian:bookworm-slim` with CA
   certificates.

```text
/usr/local/bin/stoa-server   runs as `stoa`, UID/GID 10001
/opt/stoa/web/               STOA_WEB_ROOT
/var/lib/stoa/stoa.db        STOA_DATABASE_URL
```

The runtime image has no Bun, Node.js, Cargo, source tree or Daemon binary. The build identity
(`STOA_BUILD_COMMIT`, `STOA_RELEASE_VERSION`) goes into the image's environment and the Web's
`build-info.json`, not into the compile environment ([version notices](version-notices.md)).

### Compose

`compose.yaml` defines the `server` service, the `releases` service under the `releases`
profile, which only a distribution's service Server runs
([release collector](../operations/release-collector.md)), and two named volumes.

- The container listens in plain HTTP on `0.0.0.0:8080` and is published only on
  `127.0.0.1:${STOA_HOST_PORT:-57321}:8080`.
- The root filesystem is read-only, `/tmp` is a 16 MiB tmpfs and `/var/lib/stoa` is the volume
  `stoa-data`. The image sets `SQLITE_TMPDIR=/var/lib/stoa` so SQLite can journal changes to
  large draft attachments on the database volume without exhausting `/tmp`. The volume `stoa-releases`, which the `releases` service writes, is mounted
  read-only at `/var/lib/stoa-releases`. Every capability is dropped, with `no-new-privileges`, an init process,
  `restart: unless-stopped` and a 20-second stop grace period.
- The healthcheck calls `/api/healthz` every 15 seconds through `stoa-server healthcheck`, so the
  image needs neither curl nor a shell. `/api/readyz` also checks that SQLite answers.
- The environment: `STOA_PUBLIC_URL` (required), `STOA_HOST_REGISTRATION`, which decides who adds new
  Hosts ([authentication](authentication.md#daemon-registration)), `STOA_BROWSER_BASE` (optional,
  [Host web preview](host-preview.md)), `STOA_PUSH_TOKEN_KEY` with `STOA_FCM_SERVICE_ACCOUNT` or
  `STOA_PUSH_RELAY_URL`, `STOA_PUSH_RELAY_SERVICE` to send Push for other Servers
  ([Push relay](agent-status-notifications.md#push-relay)), `STOA_LOG` (→ `RUST_LOG`), and the
  OpenTelemetry collector's OTLP/HTTP base URL `STOA_OTLP_ENDPOINT` with its `Authorization` value
  `STOA_OTLP_AUTHORIZATION` (a secret; without an endpoint the Server exports no telemetry). An
  uncommitted `.env` gives the values, and `.env.example` holds generic examples. The other Server
  settings, such as `STOA_RELEASES_URL`, are in `.env.example` and the
  [self-hosted Server](../operations/self-hosted-server.md) guide.
- `STOA_PUBLIC_URL` is the basis of the exact Origin check for HTTP and WebSockets and of the Daemon
  relink approval URL. It must be HTTPS unless it is a loopback or `localhost` development address.
  Device sessions and Daemon credentials never go into environment variables
  ([authentication](authentication.md)).

### Serving the Web assets

The Web assets are not embedded in the Rust binary; the Server serves the web root directly.

- `/api/*` and `/ws/*` match first. An unknown path there is a JSON 404 and never falls back to the
  SPA.
- `ServeDir` (no directory index) handles the other paths, and a missing file falls back to
  `index.html`.
- `/assets/*` is served without the `index.html` fallback, so an asset of a previous Web is a 404
  that the page reports, never the SPA kept under that asset's URL. Only successful `/assets/*`
  responses are `public, max-age=31536000, immutable`. Every other
  response (`index.html`, `build-info.json`, the API) is `no-store`, and the conditional headers of
  non-asset requests are removed so a rolled-back entry point never gets a stale 304.
- Every response carries a CSP, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
  The CSP's `'wasm-unsafe-eval'` is needed by the libheif WebAssembly that decodes HEIC and HEIF
  images.
- Request bodies are limited to 256 KiB. `/api/mutations` takes up to two sealed values plus 64 KiB
  (`MAX_SEALED_REPLACEMENT_BYTES`), because an Agent draft's target can be 16 MiB before sealing.
- The Server makes no compressed artifacts; the proxy in front compresses responses.

In development the Vite dev server (`mise run web:dev`) proxies `/api` and `/ws` to
`STOA_DEV_SERVER_URL` (default `http://127.0.0.1:57321`) ([local browser QA](../operations/local-browser-qa.md)).

### Public ingress

An HTTPS reverse proxy terminates TLS for HTTPS and WSS and forwards to the published port. Compose
has no proxy of its own. The Server reads only `X-Forwarded-For`, and only from a loopback or private
peer, for the client address its rate limits use; the [self-hosted Server](../operations/self-hosted-server.md)
guide lists what the proxy must allow.

A proxy reload or a Server replacement can drop WebSockets; clients recover through heartbeats,
resume cursors and reconnection ([control protocol](control-protocol.md),
[connection recovery](../operations/connection-recovery.md)). The Daemon connects only through the
public WSS URL and never joins the Compose network.

## New crates and packages

Extract a new crate or package, as a small unit of responsibility, only when one of these actually
happens:

- Two or more independent components use the same implementation (`transport`).
- A separate platform implementation or dependency set must be isolated (`agent-core`).
- An independent protocol or compatibility test boundary is needed.
- A module has a different change cycle from its parent component, or a clear public API.

Line counts and directory sizes are not reasons. Central SQLite code stays in `server`, local SQLite
and PTYs in `daemon`, and client synchronization in modules of `web`. The Agent runtime owns the
provider adapters, so there are no provider crates. Web-only UI is not extracted into a package.
