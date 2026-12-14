# Recently closed items

Recently closed in the sidebar reopens Workspaces, Tabs and Panes that were closed on purpose.
`Cmd+Shift+T`/`Ctrl+Shift+T` on Desktop, `Cmd/Ctrl+K` then `Shift+T` in a browser, and the Tab
menu reopen the most recent one. A reopened Agent resumes the session its provider kept. Processes
that ended and commands that were running stay ended.

## Storage and search

- The Server records one entry per mutation that closes a Workspace, Tab or Pane, and for `/clear`,
  which turns an Agent into a draft. The entry's ID is the applied mutation's ID, so the Web's Undo
  restores exactly that entry after a close that ended no running work and discarded no edits. A
  retried mutation reads its existing result. Beyond the latest 2,000 entries the oldest are
  removed.
- A `closed_items` row holds the Host ID, the kind, the Pane count, the time it was closed, the
  sealed structure to restore and the sealed `closed.summary`. The summary holds what was visible
  at close: names, descriptions and places, the Tabs and Panes inside, and the paths and providers
  to search by. Titles keep their source (manual, AI, native or default).
- When the list opens, the Web reads `/api/closed-items`, opens each summary with its Host's key and
  searches on the device. Conversation search sends each Host a sealed query that the Daemon answers
  from its session records ([Search](search.md#agent-conversations)).
- `/api/daemons/{id}/closed-items` gives a Daemon its own Host's sealed summaries and structures.
  The Daemon opens the summaries and Agent identities for the Assistant's `find_panes` and
  `reopen_closed` tools and for closed-session search, and reopens an item through
  `/api/daemons/{id}/closed-items/{itemId}/restore`, the same restore a person's `closedItemRestore`
  mutation runs.
- Before closing, the Web asks the Daemon over a sealed RPC for the Panes' current directories. The
  Daemon reads them from the Agent runtime and read-only Terminal Host queries and seals them as
  `pane.recoveryCwd`. Without a directory, or with the Host offline, the item is still recorded with
  what is already known.

## Restoring and parents

Restoring copies the sealed structure inside one SQLite transaction; the Server never uses Host
keys. When done it removes the entry and publishes the new projection to the Web. A connected Daemon
receives the updated inventory, with the sealed recovery directories, and reads the same inventory
when it reconnects.

Workspaces, Tabs and Panes come back with new IDs. `recovery_origin` finds parents and Panes that
are already open so they are reused, and a Subagent's parent reference is rewritten to the restored
ID. A Pane returns to its Tab wherever the Tab is now, since a Tab can move to another Workspace;
the closed Workspace is recreated only for a Tab that has to come back with it. A parent moved to another Tab, or the same provider session open in another Pane, is a
conflict. When the original Host is gone, nothing is restored onto another Host.
