# Release collector

A distribution's service Server (`serviceOrigin` in the
[distribution config](../../distribution/README.md)) offers the release downloads of its apps and
Daemon, and names the newest Daemon and Android versions, from files that the release collector
keeps beside it. Every other Server lists the service Server's downloads through
`STOA_RELEASES_URL` and needs no collector ([self-hosted Server](self-hosted-server.md)).

The collector is `stoa-releases sync`, built from `crates/releases` and shipped in the Server image
at `/usr/local/bin/stoa-releases`. It reads the published GitHub releases of the repository that
publishes them (`releaseRepository`) and writes into the directory the Server reads as
`STOA_RELEASE_METADATA_DIR` (default `/var/lib/stoa-releases`). The Server only reads that directory;
no GitHub credential enters it.

## What it writes

| Path | Contents |
| --- | --- |
| `downloads/` | The newest file of each download, kept once its SHA-256 matches the release's `.sha256`, with the Desktop update packages |
| `downloads.json` | `{ checkedAt, downloads }`: each download's product, platform, version, file name, size, SHA-256 and repository; a Daemon download's signed manifest, a Desktop download's update package and its updater signature |
| `daemon.json`, `android.json` | `{ version, checkedAt }`: the version the kept downloads offer, for the Daemon only when every platform offers the same one; `null` after a failed lookup |

Give it a directory of its own. In `downloads/` it removes the release files it named
(`stoa-daemon-*`, `stoa-desktop-*`, `stoa-android-*`) once no download lists them, and its
`.staging` directory; it leaves anything else there. Each file is replaced atomically, so the Server
never reads a partial one. Which releases count and
which files they need are described under [release metadata](../architecture/version-notices.md#release-metadata)
and [release downloads](../architecture/version-notices.md#release-downloads). The Server treats
metadata older than five minutes as unavailable, which turns off version notices and automatic
Daemon upgrades, so run the collector at least every few minutes.

## Running it

```sh
stoa-releases sync --repository <owner/name> --output-dir /var/lib/stoa-releases --every 2m
```

- `--repository`: the GitHub repository that publishes the releases, exactly as GitHub names it;
  the collector refuses a name that GitHub redirects to another repository. Repeat it to offer the
  highest version any of several repositories publishes; of equal versions, the first one given
  wins. Only stable releases count, never a draft or a release GitHub marks as a prerelease.
- `--every`: run again this long after each run ends (`90s`, `2m`, `1h`; at least a minute) and
  log a failed run to standard error. Without it the command runs once and exits non-zero on
  failure, for a systemd timer or cron. A run fails when any repository's releases cannot be read
  or any file cannot be fetched or verified; it still settles everything else first and keeps the
  files it collected before, so the Server goes on offering them.
- `GITHUB_TOKEN` in the environment, optional: without it the collector reads a public repository
  anonymously, and downloads files from their public download URLs, which GitHub's API rate limit
  does not count. With it, it reads through the API with the token's rate limit, and can read a
  private repository the token may read.

A run lists the releases (one request per hundred), and downloads a file only when a newer release
carries it, within ten minutes each. A run that fetches a whole release takes minutes.

### Beside the Server, with Compose

The repository's `compose.yaml` has a `releases` service, under the `releases` profile, that runs
the collector from the same image every two minutes into the volume `stoa-releases`, which the
`server` service mounts read-only:

```sh
# .env: STOA_RELEASE_REPOSITORY=<owner/name>, and GITHUB_TOKEN if needed
docker compose --profile releases up -d
docker compose logs releases
```

With the published image, add the same service next to the Server's, with
`image: ghcr.io/<owner>/stoa-server:<version>` in place of `build` and `image`.

### With a systemd timer

Run the binary once per timer tick as an unprivileged user that owns the output directory, and
mount that directory read-only into the Server's container at `/var/lib/stoa-releases`:

```ini
# stoa-releases.service
[Service]
Type=oneshot
ExecStart=/usr/local/bin/stoa-releases sync --repository <owner/name> --output-dir /srv/stoa/releases
TimeoutStartSec=900

# stoa-releases.timer
[Timer]
OnBootSec=1min
OnUnitInactiveSec=2min
```

## Checking it

`downloads.json` lists one entry per download the releases offer, and `daemon.json` and
`android.json` name the newest versions. The Server's `GET /api/releases` lists the same downloads,
and `GET /downloads/<product>/<platform>` serves them. A file that failed to verify, or a release
still missing a platform's files, leaves the previous file offered and is logged on each run.
