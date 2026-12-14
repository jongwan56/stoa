# Search

The sidebar's search field finds open Workspaces, Tabs and Panes, and the search field of Recently
closed finds closed items. They search different things but use the same search,
`apps/web/src/search/text-search.ts`, and show the same rows.

## Matching

- A query is split into words at spaces. Items in which every word is found come first; each word
  may be found in a different place (one in the title, one in the description).
- Items in which at least half of the words are found follow under a Some words match heading,
  fewest missing words first, so that one word remembered differently does not hide the item the
  other words point to. Items below half are not shown.
- Case, accents and full or half width are ignored.
- Hangul is compared by its letters (jamo). A syllable still being typed finds the words it can
  complete (`인글` finds `인그레스`), initial consonants alone find their word (`ㅇㄱㄹㅅ`), and a
  Hangul word is found across different spacing (`로봇청소기` finds `로봇 청소기`). A word matches
  only where a character begins.
- Each text of an item has a role. A found word scores the role's weight times where it was found
  (start of the text, start of a word, inside a word). Items with the same number of missing words
  sort by the mean of each word's best score, and ties keep their original order.

| Role | Weight | Open items | Closed items |
| --- | --- | --- | --- |
| `title` | 1 | The visible title | The title visible when it was closed |
| `alias` | 0.8 | Other names not shown (manual, native and AI titles, default name), the Pane title of a one-Pane Tab | Titles of the Tabs and Panes inside |
| `summary` | 0.5 | The AI description | The AI description at close, including those of the Tabs and Panes inside |
| `place` | 0.4 | The Workspace, or `Workspace › Tab` for a Pane | The row's second line |
| `detail` | 0.35 | Pane kind and agent name, a Terminal's directory and running command, the Git repository, a file path | Kind and agent name, working directory, repository and file paths |
| `content` | 0.25 | Passages the Host found in the [Agent conversation](#agent-conversations) | The same |

When a word is found outside the title, the row adds that text as one more line with the found part
marked. A long text shows only the stretch around the match.

## Agent conversations

Both searches also look in Agent sessions' conversations: the requests the person sent and the
agent's final answers. Tool calls, intermediate progress text and messages from Subagents are not
searched.

### What the Daemon holds

- **Open Panes.** The Daemon holds each Agent Pane's requests and final answers in memory: the
  requests of the recent conversation it received when it attached to the Pane's Agent Host and
  those sent since, and the final answers of the last turn at attach and of the turns finished
  since. A Pane keeps up to 2,000 items and 24 MiB.
- **Copies by session.** The Daemon stores that text in SQLite `conversation_texts`, keyed by agent
  and the session's native ID ([Daemon SQLite](daemon.md#sqlite)), every 3 seconds and just before a
  Pane closes. The copy outlives the Pane, so closed-item search still finds the session. Sessions
  without a native ID yet (before the first request) and Subagent Panes are not stored; once the
  ID is known, what is held is stored.
- The copy serves search only. A Pane is always drawn from the agent's own record, so losing the
  copy loses only what the search can find. When all copies exceed 64 MiB, the Daemon removes the
  least recently used sessions when it starts.
- The copy grows with the conversation that passes through the Daemon while a Pane is open. Turns
  continued outside Stoa, in the agent's CLI, come in only as far as the recent stretch received
  when that session's Pane reattaches.
- **Closed sessions without a copy.** When the Daemon searches closed items or the Assistant reads
  them, it reads its Host's closed items from the Server and, once, reads from the agent's record
  each target session (provider and native ID) that has neither a copy nor a previous read
  (`apps/daemon/src/agent/search_backfill.rs`). The search does not wait for this, so a session
  being read is found from the next search on. Sessions read are recorded in
  `conversation_backfills` and never read again, even when they had no record. One batch is read
  at a time, up to 2 MiB per session.
  - Claude Code: the user requests in the session file and the last answer text before the next
    request. Lines Claude Code or a command wrote into the conversation (meta, compaction summaries,
    lines starting with `<`) and Subagent lines are left out.
  - Codex: a short-lived app-server answers `thread/read` (`thread/items/list` for a paged thread)
    with the user messages and each turn's `final_answer` (or its last answer). The thread is not
    resumed.
  - Other agents (ACP) are not started and have no record to read, so nothing is filled; their text
    accumulates the next time a Pane holds them open.

### Requests and answers

- The Web asks once typing pauses for 200 ms. The sidebar sends a sealed `searchAgents` Host RPC,
  and closed items a `searchClosedItems` one, to the Daemon of each Workspace in the list through
  `POST /api/daemons/{id}/rpc` (`{ query }`, at most 200 characters). One request is in flight at a
  time; a query changed while it waits is asked once more after the answer.
- The Server relays the sealed request to a Ready Daemon and waits up to 20 seconds for the sealed
  answer. When the Daemon is offline or does not answer, the Web treats it as no result and the
  search goes on with the titles and descriptions it already knows.
- The Daemon first saves what it has not stored, then copies the in-memory text and the stored
  copies and searches them on a separate thread, so Pane events are never held up. For each word
  of the query (at most 8) it returns the 160 characters around the match in the most recent text
  containing that word. One word found is enough to return a passage; whether the other words are
  in a title or description is up to the Web's search.
  - `panes`: passages per open Pane (up to 200), including that session's passages from the copy.
  - `sessions`: passages per stored session (up to 1,000), sent only when the Daemon has copies.
- The sidebar answer holds only `panes`. For closed items the Daemon matches `sessions` against the
  Root Agent sessions (provider and session ID) of its Host's closed items and answers with passages
  per closed item ID; sessions not in the list are dropped.
- The Daemon finds words by the rules in [Matching](#matching) (`apps/daemon/src/agent/search.rs`).
  Both implementations are tested against the same cases in `apps/web/src/search/match-cases.json`.
- The Web adds the passages to that Pane or closed item as its `content` text and searches again,
  so ranking and display work as for any other text. The previous passages stay until the next
  answer arrives.

## Screen

- While the sidebar's search field holds a query, the results list replaces the Workspace tree. The
  tree stays mounted, so clearing the query brings it back with its folding intact. A one-Pane Tab
  is one row, as in the sidebar. Choosing a row opens that Workspace, Tab or Pane and ends the
  search.
- The closed-item list groups by the day items were closed when there is no query; with a query it
  is one ranked list without day headings, and each row shows its day.
- Both lists put items with every word found first and those with only some words under Some words
  match.
- Down arrow in the search field moves to the first row; up and down arrows move between rows, and
  up from the first row returns to the field. Enter in the field chooses the first row. Escape in
  the sidebar's search field clears the query, and in an empty field releases focus.
