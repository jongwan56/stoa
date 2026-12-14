# Claude fork compatibility fixtures

Files Claude's own fork wrote from synthetic transcripts. The Daemon's fork (`claude_fork.rs`) is
checked against them, so that a copy it makes is one Claude Code would make of the same transcript.

Each directory is one case:

- `source.jsonl`: a synthetic Claude Code transcript (made-up content). The session being forked is
  the `sessionId` of its first `user` entry.
- `cases.json`: the fork requests for that source, `[{"name", "upToMessageId", "title"}]`. A `null`
  `upToMessageId` forks the whole transcript; with a `null` title Claude's fork derived a title of its
  own, which the Daemon does not write, so a comparison leaves out that `custom-title` line.
- `expected/<name>.jsonl`: the file Claude's fork wrote for that request, byte for byte. A request it
  rejected has `expected/<name>.error.txt` with the error message instead.

Uuids of copied entries and records, the fork's session id and the fork-time timestamps (`timestamp` of
the last copied message and of the trailing records, `ts` of `history-suppression`) are random or depend
on when the fixtures were generated, so a comparison must normalise them. Map copied entries back to the
source through `forkedFrom.messageUuid`.
