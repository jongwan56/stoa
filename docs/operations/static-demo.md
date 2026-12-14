# Static demo

A Web build for looking around Stoa in a browser with no Server, Daemon or account. It uses the
real Web's shell and Pane components, and fixtures answer in place of a Host. The result is one
directory of static files that any static host, such as GitHub Pages, can serve. To try Stoa with
real agents and terminals on your own computer, use `stoa try` ([Daemon and Host](../architecture/daemon.md)).

## Building

```sh
mise run web:demo                          # apps/web/dist-demo, served at /
STOA_DEMO_BASE=/stoa/ mise run web:demo    # under a sub-path, such as https://<owner>.github.io/stoa/
```

`STOA_DEMO_BASE` is a path that starts and ends with `/` and becomes Vite's `base`. While editing,
`bun run --filter @stoa/web dev:demo` serves the same demo from the Vite dev server.

## Publishing

Upload the files of `apps/web/dist-demo` as they are; the host needs no configuration.

- The build also writes `404.html`, a copy of `index.html`, so the Settings address
  (`<base>settings`) can be reloaded or opened directly. GitHub Pages and most static hosts answer
  an unknown path with that file.
- The demo requests nothing but its own files under its base, so it needs no CSP or external
  domain allowance, and it leaves other sites on the same origin (other GitHub Pages project
  sites) alone. The build rewrites `site.webmanifest`'s root addresses (ID, start, scope, icons)
  under the base.
- To look at it locally, use a static server that serves the directory under the base path.

The `Demo` workflow (`.github/workflows/demo-pages.yml`) publishes it to the repository's GitHub
Pages site on every push to `main`, and on manual dispatch. It builds with `STOA_DEMO_BASE` set to
`/<repository>/`, the address of a project site (`/` for an `<owner>.github.io` repository), and
deploys with the official Pages actions. It runs only in a public repository that is not a fork,
whose Pages source is GitHub Actions.

## What it shows

One Host, `workstation.example`, with three Workspaces (`todo-api`, `web-dashboard`, `docs-site`).

| Pane | State |
| --- | --- |
| Claude Code `Add rate limiting to the public API` | A finished conversation: file reads and writes, an edit with a diff, shell commands, a Markdown answer with a table and code |
| Codex `Upgrade date-fns to version 4` | Waiting on a question |
| Codex `Add a dark theme to the dashboard` | Running: a task list and edits |
| Claude Code `Draft release notes for 2.4` | A conversation already read |
| Three terminals | Fixed output (test results, a dev server log, `ls`) |
| Git | A graph with branches, tags and merges, and a changed file's diff |

The sample content is in English and only what may be published (`*.example` addresses, generic
project names, no people's names). The interface language and theme follow the browser or Settings,
as in the app.

## Behavior

- **Works in the page**: moving between Workspaces, Tabs and Panes, switching Tabs, splitting,
  closing, undoing, moving, resizing and reordering, creating Workspaces and Tabs, theme, language
  and terminal settings, navigating and searching a conversation. State lives only in the page, so
  a reload starts over.
- **Briefly staged**: a message sent to an Agent Pane is recorded and the agent answers that this is
  a demo; answering a question does the same. Stopping the agent cancels that answer. Each Agent
  Pane's session (its conversation, whether it runs, its open question and the answer still to
  come) outlives the Pane's connection, as a Host's does, so moving a Pane or undoing its close
  keeps it. A command typed into a terminal shows a line saying it does not run.
- **Answered with a demo notice**: what needs a Host or Server, such as a new Agent, opening a file,
  branching or rewinding a chat, editing a title, Git fetch, pull and push, the assistant, sharing
  and device management, shows the `demo` catalog's notice where that feature shows its error.

## Structure

The demo's code is only in `apps/web/src/demo`, and the production entry (`src/main.tsx`) does not
import it. Its words are in the `demo` catalog (`src/i18n/resources/<language>/demo.json`), which
only `src/demo/demo-text.ts` reads; the production catalogs leave it out. `vite.demo.config.ts` builds the same `index.html` with its entry replaced by
`src/demo/main.tsx`. The demo starts the real shell (`WorkspaceShell`) with `connect={false}` and
answers in place of the Host and Server here:

| Place | What the demo supplies |
| --- | --- |
| `PaneSourcesContext` (`workspace-shell/pane-sources.ts`) | The Agent Pane's `connectSocket`, the Git Pane's `load` and the terminal's `TerminalSource` |
| `WorkspaceShell`'s `mutationServer` | `demo-server.ts`, which applies layout mutations to a projection in the page |
| `window.fetch`, `WebSocket` and `EventSource` | Empty answers to the Server requests the shell reads by itself, and the demo notice for the rest (`demo-network.ts`) |

Agent Panes use the development fixture Host (`AgentFixtureSocket` in `components/agent-fixture.tsx`)
with the demo's conversations.

## Checks

`bun test tooling/demo` (verify's `web-demo`) builds the demo under a sub-path, serves it from a
static server and checks in headless Chromium the Pane contents, the staged message, the terminal
notice, stopping an answer, the branch notice, splitting, the Settings address, the page's language
and the Korean phone layout, and that the manifest's addresses stay under the base. The browser must
send no request outside the demo's files (no Server API, socket or other site). The same file builds
production with source maps and checks that it contains nothing from `src/demo`, the Agent fixture
modules or the `demo` catalog. `src/demo/demo-sources.test.ts` checks that an Agent Pane's session
outlives its connection.
