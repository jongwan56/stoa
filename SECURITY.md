# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting: on this
repository's **Security** tab, choose **Report a vulnerability**
([direct link](../../security/advisories/new)). Do not open a public issue, pull request or
discussion for a vulnerability.

Include what an attacker can do, the affected component and version, and the steps or a proof of
concept that shows it. We will acknowledge the report in the advisory, keep you informed while we
work on a fix, and credit you in the published advisory unless you prefer otherwise. Please give
us a reasonable time to release a fix before you disclose the issue.

## Supported versions

Each component is released on its own and only its latest release receives security fixes:

| Component | Releases |
| --- | --- |
| Server and Web | `server-v*` (container image `ghcr.io/<owner>/stoa-server`) |
| Daemon (`stoa`) | `daemon-v*` |
| Desktop app | `desktop-v*` |
| Android app | `android-v*` |

Fixes ship as new releases. A self-hosted Server is updated by its operator. A Server upgrades its
connected Daemons automatically to the newest release it offers, which on a self-hosted Server comes
from the Server its `STOA_RELEASES_URL` names; a Server without it offers no releases, and its Hosts
receive no updates ([Self-hosted Server](docs/operations/self-hosted-server.md)). The Desktop and
Android apps offer their updates themselves
([Version notices and updates](docs/architecture/version-notices.md)).

## Scope

In scope is the code in this repository and the official builds made from it:

- The Server: access control, invitations and device sessions, Host registration and approval,
  rate limits, the Push relay, release downloads, and the relays between devices and Hosts.
- The end-to-end encryption between devices and Hosts, measured against the threat model in
  [Security model](docs/security.md): anything that lets the Server, its storage or logs, or a
  network observer read or forge protected content.
- The Daemon and its Hosts: local endpoints, the `stoa` CLI, how agents and terminals are started,
  files and downloads, jobs and webhooks, installation and self-update.
- The Web app, the Desktop and Android shells and their native bridges, and Agent Pane share
  links.
- Release integrity: signature and checksum verification of Daemon, Desktop and Android updates.

Out of scope:

- What the [Security model](docs/security.md) states the design does not protect against, such as
  a Server operator who changes the Web it serves, and the features it marks as not end-to-end
  encrypted (Host web preview, file downloads saved to disk, job webhooks), as long as they behave
  as documented and are marked in the interface.
- The coding agents themselves (Claude Code, Codex and others): report their vulnerabilities to
  their makers, unless Stoa launches or exposes them in a way their CLI does not.
- A Server that someone else operates: report its configuration problems to its operator.
- Vulnerabilities in third-party dependencies that Stoa does not make reachable; report them
  upstream. Tell us if Stoa is affected.
- Denial of service by volume, social engineering, and findings from automated scanners without a
  demonstrated impact.
