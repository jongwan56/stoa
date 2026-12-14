# Contributing to Stoa

Thank you for helping. This file covers setting up, the rules every change follows, and how a
change gets in. Report security problems privately as [SECURITY.md](SECURITY.md) describes, not in
an issue, and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## How changes reach this repository

This repository's history is a series of curated snapshots of the maintainer's working copy, not
a merge-by-merge history. Open issues and pull requests here as usual. The maintainer reviews a
pull request here and applies an accepted one to the working copy, so it reaches `main` as part of
a later snapshot rather than as your original commits, and the pull request is closed with a
reference to it. Releases are built from tags of those snapshots.

For anything larger than a fix, open an issue first so we can agree on the approach. A change to
how an agent is launched, what it sees or how its conversation works is judged by the
[Agent principle](#the-agent-principle) before anything else.

By contributing you agree that your contribution is licensed under the MIT License
([LICENSE](LICENSE)).

## Setting up

You need [mise](https://mise.jdx.dev) and git. mise installs the versions pinned in `mise.toml`
(Bun, Node and Rust; `rust-toolchain.toml` pins the same Rust).

```sh
mise install
mise run setup     # bun install --frozen-lockfile, and git hooks from .githooks/
mise run doctor    # read-only check of tools, hooks, dependencies, browser and Docker
mise tasks         # every task
```

The hooks format staged files on commit and, before a push, confirm that the pushed commits
passed `mise run verify` (from the local result cache, so a verified change pushes at once).

Optional, only for what you touch:

- **Docker**, for changes to container build boundaries (`Dockerfile`, workspace manifests,
  lockfiles) and for the Windows Desktop cross-build.
- **A Chromium for headless browser checks** of Web changes; `mise run doctor` says whether one is
  found. See [Local browser QA](docs/operations/local-browser-qa.md).
- **Xcode or the Windows toolchain** for the Desktop app, and **JDK 21 with the Android SDK** (or
  the `ops/android-build.Dockerfile` image) for the Android app; see
  [Building your own apps](docs/operations/building-apps.md).

## Running Stoa while you work

```sh
mise run dev          # Server (cargo run -p stoa-server -- serve) and the Web dev server
mise run playground   # a disposable Server, Web and development Daemon for browser work
```

To try real terminals and agents in a browser without touching an installed Daemon, use
`stoa daemon dev` as [Local browser QA](docs/operations/local-browser-qa.md) describes. After
changing the protocol, regenerate its schema and TypeScript with `mise run protocol:generate`.

## Checking a change

```sh
mise run verify --fast   # while editing: the checks that take seconds
mise run verify          # before you submit: everything your change calls for
```

`verify` compares your work (commits, staged and unstaged edits, untracked files) with
`origin/main` and picks the checks that cover it; `--base <ref>` compares with another ref, such as
`upstream/main` in a fork. `--list` shows the plan without running it, and it tells you when a
slow check applies (`--slow` runs them). Passing results are cached by file contents and tool
versions, so unchanged checks pass at once after a rebase. `mise run verify -- --help` lists the
options; `mise run check` and `mise run test` run every check and test. CI runs the same checks.

- While editing, run the test that exercises the change, or `mise run verify --fast`.
- Add a test only when breaking the changed behavior would leave every existing check passing, and
  extend an existing test before writing a new one.
- For a user-visible Web change, look at the affected states and interactions in a headless
  browser; a focused browser test or a Web fixture can provide that evidence.

## Working rules

### The Agent principle

Inside a session, using an agent through Stoa must be no different from using its CLI directly on
the same Host ([Product scope](docs/product.md)). Stoa does not add instructions, tools or messages
to an agent, does not imitate features the agent lacks, keeps what belongs to the agent in the
agent's own place, and does not decide for the user. Check any change to an agent's launch,
features, conversation, settings or what it can see against the principle's intent, not its
wording. Where code breaks it, fix that code where the cause is; never make up for it elsewhere.

### Fail loudly

Let unexpected states fail loudly. Do not add fallbacks, defaults or compatibility paths for cases
the code does not have, and remove what a change replaces in the same change. The exception is a
documented wire compatibility window between the Server, the Daemon and the native apps, since
those update separately. Do not leave a comment in place of the work: do it, or say in the pull
request that it is unfinished.

### Stop a defect's kind at the highest layer

When you fix a defect, stop its kind at the highest layer that can: the structure or types first,
then a lint, then a test. Do it in the same change, fix every existing occurrence, and delete any
prose rule the check replaces.

### Documents describe the current system

Documents describe the system as it is and how to operate it; the [README](README.md) indexes
them. Update a document in the change that alters what it describes, and keep history (why
something changed, what it used to do) in the commit message. Documentation is in English.

### Both languages

Stoa's interface speaks English and Korean. Every user-visible sentence lives in the catalogs, in
both languages, and the tests check that each catalog has the same sentences in every language:

- Web: `apps/web/src/i18n/resources/<language>/*.json`
- Agent Pane: `packages/agent-core/src/i18n/resources/<language>.json`
- Server and Daemon: `crates/text/resources/<language>/*.json`
- The Desktop and Android shells' own text follows each platform's resources, such as the Android
  app's `strings.xml`

[Languages](docs/architecture/languages.md) explains which language each reader gets and how text
travels between processes. Web UI follows [DESIGN.md](DESIGN.md), whose UI vocabulary sets the
product's words in both languages; a test checks the catalogs against it.

## Commits and pull requests

- Keep each commit one coherent, reviewable change that passes `mise run verify`.
- Write the subject as an imperative sentence about the behavior, in sentence case, without a
  prefix or a trailing period, such as `Refuse an appLinkOrigin host the Web's URL parser reads
  differently`. In the body, say what was wrong or missing and why the change is right, wrapped at
  about 72 columns.
- In the pull request, say how you checked the change and, for a user-visible change, show it.
- Do not change release versions, distribution identity (`distribution/`) or signing material in a
  pull request; the maintainer does that when releasing.
