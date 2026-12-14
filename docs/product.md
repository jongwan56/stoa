# Product scope

## Purpose

Stoa lets you use the coding agents and Terminals running on your own Host from several devices
through one GUI. An agent is the agent CLI installed on the Host (Claude Code, Codex and others), as
it is; Stoa gathers its sessions on one screen so you can watch and drive them from any device. Next
to them, in the same Workspace, it puts the other screens you need when working on a Host, such as
Terminal and Git. The few people who share a Host see that Host's work together. Stoa puts
simplicity, speed and consistency ahead of the breadth of a general collaboration product.

## Agent principle

An agent belongs to the people who made it. Stoa is one more screen onto the agent, and what Stoa
builds lies outside the session: putting many sessions on one screen and making them usable from many
devices. Inside a session, using an agent through Stoa must be the same as using that agent's CLI
directly on the same Host.

1. **Do not change the agent.** Stoa runs an agent with the same executable, settings, instructions
   and environment as its CLI would have. Stoa adds no instructions, tools or messages to the agent.
2. **Use the agent's features.** Where the agent has a feature, Stoa uses the agent's own; Stoa does
   not imitate a feature the agent itself lacks. When the integration protocol does not expose a
   feature the CLI has, Stoa may connect to it directly, as long as that neither bypasses nor
   disturbs the agent's normal behavior.
3. **Keep the agent's things in the agent's place.** The source of a conversation is the session
   record the agent wrote, and the screen draws from it. What the agent has a place for goes in that
   place, so the CLI shows the same thing. Losing whatever Stoa keeps of its own must lose nothing.
4. **Do not decide for the person.** The agent's questions and approval requests go to the person.
   What the screen cannot draw is not hidden; the screen says that it cannot draw it.
5. **Keep up with the agent.** Stoa targets the latest stable release of each agent CLI and helps
   people stay up to date. When an agent changes, Stoa changes with it. Stoa does not add
   compatibility paths for older CLI versions. Where Stoa has yet to support a new feature, it
   makes that limitation clear.

Features outside the session are Stoa's own, and this principle does not govern them. They still do
not reach into the session.

Judge any change that reaches an agent by this principle first, by its intent rather than its
wording. Where code breaks it, fix the code where the cause is; never make up for it somewhere else.

## Supported platforms

The clients are browsers, the macOS and Windows Desktop app and the Android app. All of them show the
same hosted Web build that the Server serves. The installed apps are thin shells that render the Web
and add only what a browser cannot provide reliably:

- Desktop: app shortcuts and window integration, native notifications, direct Terminal and Agent
  connections to a Daemon on the same computer, opening that computer's Host files and saving
  downloads
- Android: Push notifications, App Links, system Back, keyboard haptics and the download manager

The boundary and the bridge are described in [native shells](architecture/native-shells.md).

The Daemon runs on macOS, Windows and Linux. One Server can register several Daemons (Hosts), and a
Workspace belongs to exactly one Host. The apps can switch between several Servers. Anyone can run a
Server ([self-hosted Server](operations/self-hosted-server.md)); the distribution's service Server
distributes the apps and the Daemon and relays Android Push for the Servers that use it.
`stoa try` runs a Server and a Daemon together on one computer to try Stoa without installing
anything ([Daemon](architecture/daemon.md)).

## Access control

The Server's operator decides who may add a new Host (by default, a device already on that Server
approves it). Instead of accounts and passwords, a person registers a device through a Host's
invitation, and a device sees only the Hosts it is allowed. The Web and the installed apps use the
registered device's session; a Daemon uses the machine credential it received at registration. A
remembered device that uses an existing Host approves issuing that Host a new credential
([authentication](architecture/authentication.md)). The devices of one person form one group, and
the person has one display name, so a device shows as "Name's device". The name proves nothing about
who someone is; invitations decide who counts as the same person.

The exception is an Agent Pane share link. A member can share one Agent Pane as a read-only link or a
link that can write. Until the link expires or is revoked, whoever has it sees that one Pane in a
browser without registering a device. A guest's input through a link that can write runs on the Host
with the permissions of the person who made the link ([Agent Pane sharing](architecture/pane-sharing.md)).

Terminal and Agent streams, Host requests and responses, Assistant conversations, notification
content and file previews drawn on screen are [end-to-end encrypted](architecture/e2e.md): the Host
and the devices that received its key open them. A share recipient opens the shared Pane with the
fragment of the link they were given. The names of Hosts, Workspaces and Tabs, Pane settings and
closed items are sealed with the same Host key before the Server stores them.

Host web preview, file downloads saved to disk and job webhooks are the exceptions whose content the
Server carries in the clear. The address bar, the download menu and status panel, and the webhook
status say so.

## Features

Screens and features that do not touch an Agent session are Stoa's own: they gather in one place what
working on a Host needs.

- **Workspaces.** Workspaces, Tabs and Panes divide the work. Splits, moves, names and order sync to
  every device in real time ([domain model](domain-model.md), [core user flows](core-user-flows.md)).
- **Terminal.** Each Terminal Pane is one shell on the Host. Several devices can see and type into
  the same Terminal, and the shell survives a Daemon restart ([Terminal](architecture/terminal.md)).
- **Agents.** Claude Code, Codex, Copilot and Antigravity installed on the Host, and ACP agents the
  person adds (such as Grok). Conversation, attachments, approvals and questions, rewind, fork and
  subagents are each agent's own features, which the Agent Pane draws
  ([Agent Pane](architecture/agent-pane.md)).
- **Fork.** The agent's own fork copies its native session and continues it in a Pane beside the
  source or in a new Workspace. It copies up to a chosen turn, or everything so far including a
  running turn, which the copy continues as interrupted at that point. Claude Code, Codex and ACP
  agents whose server advertises `session/fork` (including Antigravity; per-turn on Antigravity
  1.5.28+ and from the end on agents without per-turn fork) offer fork; an agent without one has no
  fork menu.
- **Files.** A file viewer and editor and a file explorer open as Panes of their own.
- **Git.** The Git Pane shows a Host repository's history and changes ([Git Pane](architecture/git-pane.md)).
- **Host web preview.** Opens a Workspace Host's `localhost` HTTP and WebSocket development server in
  a Pane of the installed app or in a new tab of the default browser. Through an isolated,
  authenticated preview origin it also forwards calls to other hard-coded `localhost` ports to the
  same Host ([Host web preview](architecture/host-preview.md)).
- **Assistant.** Talk to Stoa's Assistant, which works across the Host's Panes, in text or by voice:
  ask about a Pane's state, open Panes, send messages and answer approvals and questions. The only
  messages that enter a session are the person's own words or sentences the person confirmed
  ([Assistant](architecture/conversation.md)).
- **What Stoa adds.** Pane layout and sync; Agent status and notifications
  ([Agent status and notifications](architecture/agent-status-notifications.md)); AI titles and
  descriptions ([AI identity](architecture/ai-identity.md)); restoring recently closed items
  ([recently closed items](architecture/closed-items.md)); turning a Terminal into an Agent or Git
  Pane with the agent command typed in it (`claude`, `codex`, `agy`) or `stoa git`; the
  `stoa agent`, `stoa pane` and `stoa job` CLI that inspect and drive the local Host's Agent Panes
  and jobs ([Host jobs](architecture/jobs.md)); Host file downloads
  ([file downloads](architecture/file-downloads.md)); Host agent settings; and Host version and
  maintenance notices ([version notices](architecture/version-notices.md)).

## Not provided

- A project concept. A Workspace is not derived from a path or a repository.
- Multiple user accounts, public sign-up and external authentication services. A share-link guest is
  not an account.
- Public sharing, and links that only particular people can open. Whoever has a share link opens it.
- Voice dictation in the Agent Pane's input, and a plugin system. The Agent screen has no setup,
  browser, diff or plugin panels either.
