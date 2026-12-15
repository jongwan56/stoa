# Self-hosted Server

A self-hosted Server keeps its people's Hosts, devices and Workspaces itself and runs the published
image instead of building it. The distribution's service Server (`serviceOrigin` in the
[distribution config](../../distribution/README.md)) still distributes the apps and the Daemon and
relays Push for it. It registers no Hosts of its own.

## Image

The `Server image` workflow (`.github/workflows/server-image.yml`) publishes
`ghcr.io/<owner>/stoa-server:<version>`, where `<owner>` owns the release repository
(`releaseRepository` in the [distribution config](../../distribution/README.md)). One tag names a
linux/amd64 and a linux/arm64 image, so `docker pull` takes the Server's own architecture. Each is
built on a native GitHub-hosted runner (`ubuntu-24.04` and `ubuntu-24.04-arm`) and pushed by digest,
and a last job tags both under the version. Buildx keeps each platform's intermediate layers in the
`server-amd64` and `server-arm64` Actions caches for later releases.

It runs for every annotated `server-v*` tag pushed to the release repository. To publish an existing
tag again, run it by hand on the tag's ref, so the run uses that tag's own workflow and scripts:

```sh
gh workflow run server-image.yml --repo <release repository> --ref server-v<version>
gh run list --workflow server-image.yml --repo <release repository> --limit 1
gh run watch <run-id> --repo <release repository> --exit-status
```

- The workflow runs only in the release repository and accepts only an annotated `server-v*` tag on
  its `main` whose commit passed CI when it was pushed there; a tag pushed before CI finished needs
  the run repeated once CI passed. It builds the Dockerfile's `runtime` target with that version and commit, checks that
  the tag names both platforms, and the step summary names the pushed digest.
- Before building, it stops unless the third-party sources the tag pins are published, since the
  image's Web build points to them ([third-party notices](third-party-notices.md#corresponding-sources)).
  The image keeps the Server's notices in `/usr/share/doc/stoa-server/` and the Web build's in
  `/opt/stoa/web/third-party/`.
- Each platform's image and the tag's multi-platform index carry a GitHub build provenance
  attestation, pushed to the registry beside them, tying the image to the workflow run and commit
  that built it. Check one before running it:

  ```sh
  gh attestation verify oci://ghcr.io/<owner>/stoa-server:<version> --repo <release repository>
  ```

- The package is public, so a Server pulls it without credentials.
- Before tagging, write changes and migration and rollback instructions in
  `docs/releases/server-v<version>.md`. The workflow publishes these with the image digest
  in a GitHub Release. CI checks the previous stable Server and Daemon wire samples, protocol
  major, CLI names and SQLite migrations. Patch builds start the old, new and old Server in
  sequence on one disposable volume on each platform before publishing the version tag.

## Running it

- One instance: the database is SQLite on the Server's volume at `/var/lib/stoa` (user 10001) and
  connections live in memory, so an old and a new instance never run together. A rollout briefly
  disconnects Daemons and clients, which reconnect.
- HTTPS in front, with WebSockets, the Agent completion feed and downloads unbuffered and allowed
  an hour, and requests up to 30 MB. The proxy must pass the client address in `X-Forwarded-For`
  so invitation code throttling and the registration limits see each client. The Server takes
  that header from any loopback or private peer, so only the proxy may reach the Server's listen
  address: a client that reaches it directly from a private network could name any address and
  escape those limits.
- Configuration:
  - `STOA_PUBLIC_URL`: the Server's own HTTPS origin.
  - `STOA_RELEASES_URL`, the distribution's service Server (`serviceOrigin` in the distribution
    config), never this Server's own origin: lists that Server's
    [release downloads](../architecture/version-notices.md#release-downloads), so its clients see
    the newest apps and Daemon, and the Server upgrades its connected Daemons to each new Daemon
    release automatically, from there. Without it the Server offers no downloads, not even the
    Daemon its Hosts install, and its Hosts receive no updates.
  - `STOA_DAEMON_AUTO_UPDATE` (default `true`): use `false` to keep notices, downloads and
    manual updates while disabling automatic Daemon upgrades and retries. Applies to mirrored
    and local releases. In Compose add `STOA_DAEMON_AUTO_UPDATE: "false"` under `environment`.
  - `STOA_PUSH_RELAY_URL`, the same origin, and `STOA_PUSH_TOKEN_KEY`: [Push](#push).
  - `STOA_BROWSER_BASE` for [Host web preview](../architecture/host-preview.md), optional. It
    needs a wildcard DNS record and a wildcard TLS certificate, which an ACME DNS-01 challenge
    issues.
  - `STOA_OTLP_ENDPOINT` and `STOA_OTLP_AUTHORIZATION` stay unset unless the Server has a
    collector of its own; it then exports no telemetry and accepts and discards its clients'
    exports.

## Compose example

A Server from the published image, behind a reverse proxy on the same machine that terminates
HTTPS for `stoa.example.com` and forwards to `127.0.0.1:57321`. Take `<owner>` from
`releaseRepository` and the service Server's origin from `serviceOrigin` in the distribution config
of the apps your people use (`distribution/official.json` for the official apps), and `<version>`
from the newest `server-v<version>` release of that repository. Put the values in `.env` beside
`compose.yaml`:

```sh
STOA_IMAGE=ghcr.io/<owner>/stoa-server:<version>
STOA_PUBLIC_URL=https://stoa.example.com
STOA_SERVICE_ORIGIN=https://service.stoa.example.org
STOA_PUSH_TOKEN_KEY=<openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n'>
```

```yaml
services:
  server:
    image: ${STOA_IMAGE:?}
    init: true
    restart: unless-stopped
    environment:
      STOA_PUBLIC_URL: ${STOA_PUBLIC_URL:?}
      STOA_RELEASES_URL: ${STOA_SERVICE_ORIGIN:?}
      STOA_PUSH_RELAY_URL: ${STOA_SERVICE_ORIGIN:?}
      STOA_PUSH_TOKEN_KEY: ${STOA_PUSH_TOKEN_KEY:?}
      RUST_LOG: info
    ports:
      - "127.0.0.1:57321:8080"
    volumes:
      - stoa-data:/var/lib/stoa
    read_only: true
    tmpfs:
      - /tmp:size=16m,mode=1777
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    stop_grace_period: 20s
    healthcheck:
      test: ["CMD", "stoa-server", "healthcheck", "--address", "127.0.0.1:8080"]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 10s

volumes:
  stoa-data:
```

```sh
docker compose up -d
docker compose logs server   # the setup code for the first Host
```

To upgrade, change `<version>` in `STOA_IMAGE` and run `docker compose up -d` again; the new image
migrates the database when it starts. The repository's own `compose.yaml` builds the image from
the checkout instead, with the same settings.

A distribution's service Server runs the same way with neither `STOA_RELEASES_URL` nor
`STOA_PUSH_RELAY_URL`: it holds the FCM account and relays Push itself
([building your own apps](building-apps.md)), and runs the [release collector](release-collector.md)
beside it to keep its downloads.

## Kubernetes

Use a single replica with a `Recreate` rollout and a PVC at `/var/lib/stoa` writable by UID
10001. Fence the old process before replacing a Pod manually. Give it a writable temporary
directory and at least 20 seconds to shut down. Use the Compose healthcheck as an exec probe
and allow time for migrations at startup. Apply the HTTPS, proxy, timeout and request size
requirements above at the Gateway. Restrict incoming traffic to that proxy. Keep the setup
code out of general log access and put secret values in a Secret.

## Back up and restore

Save the image digest, Compose file and settings, including the exact `STOA_PUBLIC_URL` and
`STOA_PUSH_TOKEN_KEY` if used. Encrypt backups and keep a copy off the Server. The single
pre-migration copy in `pre-migration/` on the same volume cannot protect against volume loss.

For the Compose example, run these commands from the project directory in a shell with
`sqlite3`. Use a new backup directory each time. Stop on any error.

```sh
umask 077
backup=$(mktemp -d "$PWD/stoa-backup.XXXXXXXX")
docker compose stop server
docker compose cp server:/var/lib/stoa/. "$backup/"
docker compose start server
test -s "$backup/stoa.db"
sqlite3 "$backup/stoa.db" 'PRAGMA integrity_check;'
```

Expect just `ok`. Keep all files together, including any SQLite WAL files. For an online
backup on a host with direct access to the mounted database, run the following instead.
Set `db` to its absolute host path. This takes a consistent snapshot including committed
WAL transactions while the Server runs.

```sh
umask 077
backup=$(mktemp -d "$PWD/stoa-backup.XXXXXXXX")
test -s "$db"
(cd "$backup" && sqlite3 "$db" '.timeout 10000' '.backup stoa.db')
sqlite3 "$backup/stoa.db" 'PRAGMA integrity_check;'
```

To restore, stop the old Server and keep its volume untouched. Use the saved settings and
image on the replacement machine. Set `backup` to the recovered directory. With the example's
`stoa-data` volume, choose a **new** Compose project name so no existing database or stale WAL
is mixed in. Run the integrity check above first. The one-off container writes as the Server user.

```sh
export COMPOSE_PROJECT_NAME=stoa-restored
test -s "$backup/stoa.db"
COPYFILE_DISABLE=1 tar -C "$backup" -cf - . | docker compose run --rm -T --no-deps --entrypoint sh server -ec \
  'cd /var/lib/stoa && test -z "$(ls -A)" && tar xf -'
```

Start with `docker compose up -d --wait server`. Keep public access restricted until you have
reviewed registrations and share links. Restoring a snapshot can reinstate revoked access and
loses changes since the backup. Confirm the healthcheck passes, `stoa daemon status` shows
connected, and a previously registered device can open an existing Workspace and read its
content. Check key generations and device grants if they changed since the snapshot. Test a
restore regularly on an isolated network without connecting live Hosts to two Servers.

Back up each Host separately, including its [config and state](../architecture/daemon.md#local-persistent-state),
working files and agent histories. Protect `host-keys.json` and `credential` like login credentials.
Restore matching keys only on the intended Host. The Server has no private Host keys.
Without recoverable Host keys, [resetting keys](#host-keys) clears that Host's Server state
after approval. Files and local agent sessions remain. Without the Server database, Host
keys alone cannot recreate Workspaces or registrations. If both are lost, start with an empty
Server and enroll Hosts and devices anew.

## Compatibility and upgrades

Server (including Web), Daemon, Desktop and Android use independent semantic versions.
Within a major line we preserve existing CLI commands, options, configuration and stored data
on upgrade. Older apps and Daemons keep working with newer Servers. Newer Daemons support
existing operations on older Servers in that line. Negotiate new capabilities before using
them. Breaking changes require a new major and a migration guide.

1. Check the Server version in Settings, save its exact image reference and read the target
   release notes for migration constraints. Back up before upgrading.
2. Set `STOA_IMAGE` in `.env` to the new image, then run `docker compose pull server` and
   `docker compose up -d --wait server`. Startup applies migrations. Connections briefly drop.
3. Run `docker compose exec -T server stoa-server healthcheck --address 127.0.0.1:8080`
   and repeat the Host and Workspace checks above.
4. Within the same major.minor line, patch releases preserve the Server schema and stored
   formats for rollback. Restore the previous image reference and repeat step 2 on the same
   volume. Also restore the previous settings. For example, a Server before 1.0.1 ignores
   `STOA_DAEMON_AUTO_UPDATE=false` and can start upgrades again.
5. Across minor lines, follow the release's downgrade instructions. Unless explicitly supported,
   stop the Server and restore the old image **and** its pre-upgrade backup as described above.
   Preserve the newer volume in case you need to recover later writes.

## People and Hosts

`STOA_HOST_REGISTRATION` decides who may register a new Host:

- `approval` (default): a remembered device already on this Server approves each new Host from the
  link the Daemon prints, or from the approval banner in the app. Nobody could approve the first
  Host of an empty Server, with neither connected Hosts nor remembered devices, so it presents the
  one-time setup code the Server writes to its log instead. Remembered devices stay when the last
  Host is removed, so the next Host waits for one of them.
- `open`: anyone who reaches the Server.
- `closed`: no new Hosts; registered ones keep working.

One client address may start ten new registrations an hour.

To enroll the first Host, read the setup code from the Server's log (`docker compose logs server`
with the repository's `compose.yaml`). The Server writes it when it starts empty and again whenever
it becomes empty, and a restart while still empty replaces it, so use the latest one. It works once
([setup code](../architecture/authentication.md#setup-code)). If the install fails before its
Host first connects, run it again with the new code the Server then prints.

```sh
stoa daemon install --server <Server URL> --setup-code <setup code>
stoa daemon pair
```

Run in a terminal without `--setup-code`, the install asks for the code. Later Hosts need no code.

The Daemon starts with no device; `stoa daemon pair` on that Host prints the invitation link for
its owner's first device, and in a terminal a QR code of it for a phone's camera. The Android
app verifies App Links only for its distribution's App Link origin, so on a phone the link opens in
the browser, whose registration page offers **Open in the Stoa app**. That hands the link to the
installed app through a verified App Link of that origin, and on a computer to the Desktop through its
URL scheme, both of the distribution the Server image was built for
([handing links to the apps](../security.md#handing-links-to-the-apps)); the app shows it in its
Server list to be added. The Daemon binary comes from the Server's download for its platform
([install](../architecture/daemon.md#installation-and-per-user-services)). On a Mac without a code-signing
certificate the install creates "Stoa Local Code Signing" in the login keychain, and macOS may ask
for the login password, so that the permissions given to Stoa last through updates
([macOS permissions](../architecture/daemon.md#macos-permissions)).

## Host keys

A Host's private keys are in its `host-keys.json`. The Server stores only the public identity key,
the key generation and the sealed envelope for each device, so a Server database backup cannot
restore a Host's private keys. A Host that lost its key file starts over with
`stoa daemon reset-keys`, is approved from a remembered device and pairs again
([key rotation and reset](../architecture/authentication.md#host-key-rotation-and-reset)).

## Push

A self-hosted Server has no FCM account of the official app's Firebase project. It sends Agent
notifications through a [Push relay](../architecture/agent-status-notifications.md#push-relay), a
Server that holds that account, and needs its own `STOA_PUSH_TOKEN_KEY` (32 random bytes,
unpadded base64url) for the tokens it stores. Notification content is
[sealed](../architecture/agent-status-notifications.md#sealed-notification-content) to the phone's key, so the
relay passes on only identifiers and ciphertext.

Set `STOA_PUSH_RELAY_URL` to the relay's origin, `serviceOrigin` for the official app. The Server
registers with it by itself: it sends the relay a one-time secret and serves the secret's hash at
`/.well-known/stoa-push-relay`, and the relay reads the hash back from the Server's public origin
before it issues a key, which the Server keeps in its database. So the Server's
`STOA_PUBLIC_URL` must be reachable from the internet over HTTPS on a public address; a Server
only on a private network cannot use a relay. When the relay stops accepting the key, the Server
registers again. Registration failures are logged and retried, from a minute up to an hour apart.

### Running a relay

A Server with the app's FCM account relays for others with `STOA_PUSH_RELAY_SERVICE=true`. It
answers registrations at `POST /api/push-relay/clients`, five per client address an hour, and lets
each registered origin send 120 messages a minute and 10,000 a day. Manage the registered Servers
with the same database:

```sh
stoa-server push-relay list
stoa-server push-relay block https://abuse.example.com
stoa-server push-relay unblock https://abuse.example.com
```

A blocked origin can neither send nor register again. The command may run beside the live Server:
it creates nothing and changes nothing in the database but the relay's clients, and refuses a
database that the Server of its own version would not run on as it is: one it has not migrated yet,
one a newer version migrated, or one with a failed or altered migration.
