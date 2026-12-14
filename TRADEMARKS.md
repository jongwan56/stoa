# Name and logo

Stoa's source code is licensed under the MIT License ([LICENSE](LICENSE)). The license grants
copyright permissions; it grants no rights to use the Stoa name or logo (the colonnade mark in
`design-system/stoa/brand/` and the icons generated from it) as a trademark. The name and logo
identify the official builds: the releases published from this repository with the official
distribution identity, and the services those builds use.

## What you may do

- Say that your work is based on, compatible with or a fork of Stoa, and refer to the project by
  name in articles, talks, package listings and documentation.
- Build and run Stoa for yourself or your organization, including a self-hosted Server running the
  published image, and call it Stoa.
- Use the logo to link to this project.

## Forks and your own builds

A build you distribute to others, modified or not, uses its own distribution identity and does
not present itself as official. The [distribution config](distribution/README.md) holds every
value that identifies a build, so a fork changes them in one place:

| Identity | Field in your distribution config |
| --- | --- |
| Application ID of the Android and Desktop apps, and the Daemon's service labels | `appId` |
| The Server the Android app verifies App Links for | `appLinkOrigin` |
| Android signing certificates | `androidSigningCertificates` |
| Daemon release signing key | `daemonReleasePublicKey` |
| macOS signing team and Desktop updater key | `desktopSigningTeam`, `desktopUpdaterPublicKey` |
| Where releases are published | `releaseRepository` |
| The service Server for Push relay and release downloads | `serviceOrigin` |

Use your own Firebase project for Android Push as well
([Building your own apps](docs/operations/building-apps.md)). The official keys verify only the
official releases, and the official service Server can deliver Push only to the official app.

A build you distribute must also:

- make clear wherever it is offered (an app store, a release page, a download site) that it is not
  the official build, for example by giving it a name of its own, such as "Foo, built on Stoa";
- not suggest that the Stoa project makes, endorses or supports it;
- keep the MIT copyright and license notice and the third-party notices
  ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Other marks

Stoa shows the logos of some agents to identify which agent a session runs: Antigravity (Google),
Claude (Anthropic), Codex (OpenAI) and Grok (xAI), in `apps/web/src/assets/provider-logos/`. The
marks are their owners' trademarks, are not covered by Stoa's license and imply no endorsement of
Stoa by their owners. The artwork is LobeHub Icons', copied unchanged under the MIT License
(`sources.json` there records each file, `third_party/lobe-icons/LICENSE` the license). Other
agents get generic icons or initials.

If you are unsure whether a use is fine, open an issue and ask.
