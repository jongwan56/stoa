# Git Pane

A Git Pane shows a Host repository's commit graph, changed files and patches, and runs Fetch, Pull
and Push only when someone presses them. The Host's filesystem is the authority on history and
diffs. The Pane's content (`{ "type": "git", "path": … }`) is sealed to the Host's key like any
other Pane content, so the Server keeps only the Pane's Host and kind. No AI provider is involved.

## Opening one

- In a Stoa Terminal, `stoa git` in a repository or any directory below it turns the current
  Terminal Pane into a Git Pane. The CLI sends the Pane ID and current directory to the Daemon over
  the local control socket. The Daemon resolves the working tree root with
  `git rev-parse --show-toplevel` and asks the Server to switch the Pane
  (`POST /api/daemons/{daemonId}/git-panes`); the Server closes the original PTY. A linked worktree
  keeps that worktree's path and branch. Outside Stoa or outside a repository the command fails and
  nothing changes.
- The new-Pane menu's Git item opens a Git Pane beside the source Pane without typing anything into
  a Terminal. The Web asks the Daemon (sealed `preparePane`) for the repository containing the
  source Pane's working directory, an Agent's cwd or the Terminal's current directory. Outside a
  repository no Pane is created and the error is shown.

Web, Desktop and Android use the same hosted Web screen; there is no Git-specific native bridge.

## Screen

- The toolbar has Fetch, Pull, Push and Refresh Git. The ref list is split into Branches, Remotes
  and Tags; Filter branches and tags narrows it, and choosing an entry scrolls to its commit.
- The graph under All commits holds local and remote branches and tags (and HEAD) in topological
  order, marking HEAD, branches and tags. It loads 200 commits, then 200 more each time the list is
  scrolled near its end, up to 5,000.
- Choosing a commit shows its changed files and a patch per file below. A merge is compared with its
  first parent and a root commit with the empty tree. Patches show old and new line numbers and mark
  added and removed lines.
- Local changes lists Staged and Unstaged separately; a file in both reads each diff separately.
  Untracked text files preview as added lines. Binaries read "Binary file", symlinks and other
  non-regular files are not previewed, and files over 1 MiB or pointing outside the repository are
  refused.
- The Pane reloads when shown again, when the window gains focus and from Refresh Git, but not
  while a transfer runs.
- `/?gitFixtures` is a development-only screen for the graph and diffs. Check a real `stoa git`
  switch against a temporary Server and Daemon ([local browser QA](../operations/local-browser-qa.md)).

## Queries and limits

The Web sends a sealed `gitQuery` Host RPC (`POST /api/daemons/{daemonId}/rpc`) with the Pane ID,
the repository path from the Pane's content and a typed query. The Server checks that the Pane is a
Git Pane on that Host and relays the request to the Daemon, which must be Ready. For read-only
queries the Server waits 20 seconds for the answer.

- The Daemon runs `git --no-pager -C <path> -c color.ui=false -c core.quotepath=true` without a
  shell. Diffs add `--no-ext-diff --no-textconv`, so the repository's pager, external diff and
  textconv settings never run.
- Interactive authentication is off (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=Never`, SSH
  `BatchMode=yes`); only noninteractive credentials already set up on the Host work. Routing
  variables such as `GIT_DIR`, inherited by a CLI started inside a worktree, are removed.
- Records and file lists are read with NUL separators. A commit is accepted only as a full
  hexadecimal object ID (40 or 64 characters). A file diff's path is passed as a `:(literal)`
  pathspec and must appear in the requested revision's change list.
- A Git command may run 8 seconds with 2 MiB of stdout and 64 KiB of stderr. One query may take 20
  seconds. A Daemon runs at most four queries at once and answers a fifth with an error at once.
- Oversized output and failed queries show as errors and never change the repository.

## Fetch, Pull and Push

Transfers run only when pressed; neither the Web nor the Server retries them.

- Before running, the Daemon checks that HEAD and the branch still match the snapshot the screen
  was drawn from.
- Fetch runs `git fetch --all --no-prune --no-recurse-submodules` against every configured remote and does not
  prune. Without a remote the button is disabled.
- Pull runs against the current branch's upstream with `--ff-only --no-rebase --no-autostash`
  (`pull.rebase=false`, `merge.autoStash=false`) and refuses while there are local changes.
- Push names the upstream remote and `HEAD:<upstream branch>` explicitly, with
  `--no-force --no-mirror` and `push.followTags=false`.
- Pull and Push need a local branch with commits and an upstream; Pull is also disabled while the
  working tree has changes. A disabled toolbar button says why in its Hint.
- A Daemon runs one transfer at a time and answers another with an error at once. It keeps the
  outcome of the last 256 operation IDs, so the same request never runs twice. An outcome is kept
  as success or a sentence key and values (Git's own output as is) and rendered on each answer, so a
  device that asks again with the same ID reads it in its own language. The same ID with a
  different operation is refused.
- A transfer command may run for 120 seconds. The Daemon allows up to 180 seconds including the
  repository checks that precede it. A timeout returns the Daemon's Git timeout error.
- The Web marks only transfer requests with the HTTP header `X-Stoa-Git-Transfer: 1`. For a
  `gitQuery` with that header, the Server adds its usual 20-second reply allowance to the Daemon's
  operation limit. The Pane waits for the original sealed success or error. Losing the Host
  connection ends the wait immediately, and a silent Host fails at the deadline. All requests
  share the existing limit of 256 pending sealed RPCs.
- The Server forwards the same sealed request to every Daemon version.
