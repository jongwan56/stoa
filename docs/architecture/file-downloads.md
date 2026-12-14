# Host file downloads and opening on this computer

File Panes and the file explorer show a Host's files. So that files without a preview, such as
videos or archives, can still be used, Stoa offers two paths:

- Every client can **download** a file. It streams to disk whatever its size and resumes after an
  interruption.
- When the Pane's Host is the **same computer** the Desktop app runs on, the file can open in its
  default app or be shown in the file manager. A Daemon inside WSL counts as another computer for
  Windows Desktop.

## Responsibilities

| Responsibility | Owner |
| --- | --- |
| Path scope checks, MIME detection, issuing one-use download tokens (`file_download_token_request`) | The Daemon's file explorer and `FileDownloads` |
| The explorer's download and show-in-file-manager menu items | The explorer component of the Agent Pane screen |
| Carrying the bytes from a token to the client | Stoa (the Pane connection's `fileDownload`, the Daemon, the Server) |
| Deciding whether the Host is this computer, naming the file manager | Stoa (Agent core's `local-files`, the Desktop app) |
| Download, open and show buttons in a file Pane's header | Stoa Pane chrome |

A Stoa Host runs no HTTP server that clients reach, and a Pane connection has no binary channel.
The Daemon checks the path and issues a token, and the bytes travel over a connection of their own.
A file-read RPC without a binary channel would lose binary content and copy the whole file into
JSON several times in memory. Streaming downloads of Host files start from file and explorer Panes,
and from an Agent Pane when a file link in the conversation points at a file Stoa cannot show. In
that case the Agent Pane connection's `downloadFile` (`{cwd, path}`) creates a download session for
that Pane directly, without a token. A link may point outside the working directory, so the Daemon
checks the path against the directory that holds the file.

The conversation's image viewer saves the original it has already loaded. For an image a user
message sent, `attachmentDownload` creates a session from the message ID and position without a
token ([sent images](agent-transport.md#attachments)). Such a session reads the bytes again from the
agent's native record, through the Agent Host, for every request.

A download to disk crosses the Server without end-to-end encryption; the download control says so
("Sent through the Server without encryption"). In-Stoa previews of a file, such as the PDF viewer,
ask for a sealed session instead: the Daemon seals the bytes in 64 KiB records (32 bytes of overhead
each) with a key that only the requesting client receives, and HTTP ranges then address the sealed
bytes.

## PDF viewer

A PDF link in the file explorer or the conversation opens the usual file Pane. When no panel can
show the file, the `FilePane.renderUnsupportedFile` extension point attaches Stoa's read-only PDF
viewer. A file counts as PDF by its MIME type or a `.pdf` extension in any case; other files show
their panel or the binary-file notice.

The viewer gets a download token through the Pane client and creates a sealed download session as
described below on remote clients. On a same-machine Desktop shell advertising `localPreviewV1`,
the viewer opens the file locally via `host_media_open` and reads slices directly from disk over
base64 Tauri IPC (`host_media_read`, chunked to 1 MiB per IPC call when PDF.js coalesces larger
ranges), bypassing the Server and E2E decryption. On remote clients,
PDF.js reads it through a range transport that fetches 256 KiB ranges with the
device cookie and opens the sealed records; whole-file prefetching is off. `Content-Disposition:
attachment` stays as it is and no Host path appears in the HTTP URL. When the file Pane's watcher
reports a new version, the viewer opens it again with a new session or handle. A failure can be
retried inside the Pane, and downloading uses the Pane's usual action.

The viewer offers page navigation and page number input, zoom (25–400%) and fit to Pane width. It
renders one page to a canvas, limited to 12 million pixels and 4,096 pixels per side. Changing pages
or closing the Pane cancels the previous render and requests and releases their resources. A
password-protected PDF shows a notice to download it and open it in a PDF app. Annotation, editing
and OCR are not offered.

PDF.js and its worker load when a PDF opens. `apps/web/pdfjs-assets.ts` serves the character maps
(CMaps), standard fonts, image decoders and ICC data of the same version under `/pdfjs/<version>/`;
no external CDN is used. Web, Desktop and Android share this Web viewer, so it needs no native bridge.
`/?agentFixtures=pdf` under `mise run web:dev` shows portrait and landscape documents, errors, other
binaries and Markdown without an account.

## Video, audio, image and PDF local preview

Browser-playable video (`.mp4`, `.m4v`, `.webm`, `.mov`), audio (`.mp3`, `.m4a`, `.wav`, `.ogg`,
`.opus`, `.aac`, `.flac`), image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.avif`, `.bmp`,
`.ico`, `.heic`, `.heif`, `.tif`, `.tiff`) and PDF (`.pdf`) files open through
`FilePane.renderUnsupportedFile`.

- **Same-machine Desktop app (`localPreviewV1`, plus `localMediaV1` for earlier media-only shells):**
  When the Pane's Host matches `localDaemonId` on a Desktop shell advertising `localPreviewV1`, the
  Web opens the file via `host_media_open {cwd?, path}` (which returns `{token, url, size}`). Paths
  are resolved with the same lexical normalization and canonical scope containment as the Daemon,
  opened without following a replacement symlink (`O_NOFOLLOW_ANY | O_NONBLOCK` on macOS,
  `FILE_FLAG_OPEN_REPARSE_POINT` + final-path verification on Windows), and bound to their opening
  size and modification time.
  - Video, audio and images stream directly over Desktop's `stoa-media` custom protocol
    (`stoa-media://localhost/<token>` on macOS, `http://stoa-media.localhost/<token>` on Windows) in
    bounded 2 MiB `206 Partial Content` slices (up to 64 MiB non-Range for images, with a sandbox
    CSP on `image/svg+xml` and an explicit 64 MB size-limit message on larger images), returning
    `410` if the file changes or shrinks, and bypassing the remote Server, OPFS copy, 20 MiB
    confirmation prompt and 500 MiB size cap.
  - PDFs are never served over the custom URI scheme; instead `PdfFilePreview` reads ranges through
    base64 Tauri IPC (`host_media_read`, chunked to 1 MiB per call on the client and capped at 2 MiB
    on Desktop), validating the handle's opening revision before and after each read.
  - Handles are released via `host_media_close` on unmount, playback/image failure or file revision
    change, capped at 32 open handles, and invalidated by navigation generation on
    `PageLoadEvent::Started`.
- **Remote clients (Web, Android, or Desktop on another Host):** Files use a sealed E2E download
  session. Images decrypt into an object URL; PDFs read 256 KiB sealed ranges; video and audio
  decrypt 2 MiB chunks (up to 2 concurrent requests, staying within the Host's 4-stream limit) in
  order into an Origin Private File System (OPFS) temporary file and play from a disk-backed object
  URL, keeping JS memory usage bounded. Media files up to 20 MiB start loading automatically; files
  between 20 MiB and 500 MiB ask before loading; files above 500 MiB (or above 100 MiB when OPFS is
  unavailable) offer a download instead. Closing the Pane or receiving a new file revision aborts
  any in-flight load, revokes the object URL and removes the temporary OPFS file; each active OPFS
  file holds a Web Lock (`navigator.locks`) so stale cleanup only removes orphaned files from closed
  or crashed tabs, never another open tab's active preview.

The Server's Content-Security-Policy allows `img-src 'self' data: blob: stoa-media: http://stoa-media.localhost;`
and `media-src 'self' blob: stoa-media: http://stoa-media.localhost;` for these sources, and inline
Download fallbacks carry the standard unencrypted-download disclosure (`UnencryptedNote`). Non-browser
formats such as `.mkv` and `.avi` remain unviewable and offer download or open-with-default-app.

## Download flow

1. A Stoa client sends `requestDownloadToken(cwd, path)` over the Pane connection. Downloads and PDF
   previews from a file Pane use the same path scope as opening the file: a relative path resolves
   against the working directory, an absolute path outside it against the root of its file system,
   and a home path against home. The Daemon checks that the path lies within the chosen scope and
   issues a token valid for 60 seconds on that Pane.
2. The client sends the token to the Stoa `fileDownload` action on the same Pane. The Daemon
   consumes the token once and creates a **download session** from the checked absolute path, name
   and MIME type plus the size and modification time. The client receives only the session ID, name
   and size (and, for a sealed session, its key and MIME type); the path never leaves the Host.
3. The client first checks `GET /api/daemons/{daemonId}/downloads/{sessionId}` with
   `Range: bytes=0-0` (200 and 206 succeed, and so does 416 for an empty file). If that fails, the
   Pane shows the reason the Server gave in a toast, so that a download manager never saves an error
   response as the file. Then it starts the real download from the same URL.
4. The Server checks only the device session cookie; a download is a navigation and has no `Origin`
   header. The session ID is not a credential. The Server sends
   `OpenFileDownload {requestId, sessionId, range}` over control to the Daemon, which must be Ready.
5. For each request the Daemon opens a new socket, `/ws/daemon/{id}/downloads/{requestId}`, with its
   current runtime authentication. The first text message is the `FileDownloadHeader`; binary
   messages of at most 256 KiB then carry the requested range. The Server refuses a socket from
   another runtime with 403 and one for a request already served with 404.
6. The Server checks that the header's range lies within the file, sets the status and
   `Content-Type`, `Content-Length`, `Content-Range`, `ETag`, `Accept-Ranges` and an RFC 6266
   `Content-Disposition`, and pipes the socket into the response body.

## Properties for large files

- **Apart from the Pane relay.** Downloads never use the shared Agent socket, so a large file cannot
  hold up other Panes or hit that socket's 5-second write timeout. A Pane on a direct route also
  receives its bytes this way.
- **Flow control end to end.** The Server reads the socket only as fast as the client reads the
  response. A slow client stalls the Daemon's file reads through TCP. Neither the Server nor the
  Daemon buffers the file in memory.
- **Resuming.** A single `Range` (`a-b`, `a-`, `-n`) is supported. Multiple ranges, other units and
  malformed headers get the whole file. `bytes=-0` and any range on an empty file get 416. A session
  lasts 24 hours from creation, so browsers and Android's `DownloadManager` resume where they
  stopped.
- **Only the same file.** A session is bound to the size and modification time first seen. Every
  request checks them again on its opened file handle; a mismatch answers `410` and deletes the
  session, so bytes of different versions never mix in one file. On Unix the file opens with
  `O_NOFOLLOW` and `O_NONBLOCK`, so a path that became a symlink or FIFO answers `410` without
  holding a stream slot. If the file shrinks during a transfer, the stream closes with an error. A
  sent-image session is bound to the SHA-256 of the bytes first read, and different bytes on a
  later read get the same `410`.
- **A truncated response is a failure.** The Server finishes a response only after sending exactly
  `Content-Length` bytes. If the socket ends early, no data arrives for 60 seconds, or the Daemon's
  credential is revoked, the Server aborts the response so the client sees a failure. There is no
  overall time or size limit.
- **Resource limits.** Each Host streams at most 4 downloads at once and the Server holds at most 64
  waiting requests. Each Host keeps at most 256 sessions, dropping expired ones first and then the
  oldest. Sessions do not survive a Daemon restart, so the download must start again from the file
  screen. The Daemon closes a stream the client has not read for 120 seconds; a paused download
  resumes later with a range request.

| Situation | HTTP |
| --- | --- |
| Daemon header `ready` (or `readySealed`) | `200`, or `206` for a range request |
| `rangeNotSatisfiable` | `416`, `Content-Range: bytes */size` |
| `notFound` (expired, Daemon restarted) | `404` |
| `changed` | `410` |
| `busy`, or too many requests waiting on the Server | `503`, `Retry-After: 5` |
| Daemon offline | `409` |
| Sending over control failed | `503` |
| Daemon did not open the socket within 20 seconds | `504` |
| No header within 20 seconds, or a range outside the file | `502` |
| No device session | `401` |

## Saving on each client

| Client | How |
| --- | --- |
| Browser, Windows Desktop | `<a download>`. The browser's or WebView2's download UI handles progress and resuming |
| macOS Desktop (`downloadV1`) | WKWebView cancels downloads that have no handler. The app accepts only downloads from the Stoa origin, saves them under Downloads with their original name, and reports the result through the `stoa-download-finished` event as a Pane toast |
| Android (`downloadV1`) | `StoaNative.download` attaches the WebView's cookies and hands the request to `DownloadManager`. Files go to the shared Downloads on Android 10 and later and to the app's own Downloads before that, with progress in a notification. URLs other than the app origin's Stoa download routes are refused and file names are sanitized |

macOS WKWebView downloads do not check the response status. If a `503` or `410` arrives between the
probe and the real request, the error body can be saved under the file's name, and progress shows
only as the file's size in Finder.

The Web drops native capabilities it does not know, so a new shell feature works only with a
Server/Web that knows its capability. Deploy that Server/Web before shipping the app
([native shells](native-shells.md)). A Daemon upgraded before the Server simply never receives
`OpenFileDownload`.

## Opening on this computer

The Desktop app reports `localDaemonId` (the ID of this computer's Daemon, read by the app) and
`fileOpenV1` in `native_environment`. Only when the Pane's Host ID matches does the Web show:

- in a file Pane's header (the Pane menu on mobile): **Download**, **Open with default app**, and
  **Show in Finder** or **Show in File Explorer**;
- in an explorer Pane's header: **Open in Finder** or **Open in File Explorer**;
- in the explorer's menu, **Reveal in Finder** or **Reveal in File Explorer**. Agent core's
  `local-files` gives the file manager's name only to Panes on this computer, and the explorer shows
  the item only when it has that name. There is no item to open a file in an editor.

Desktop's `host_file_open {cwd?, path, reveal}` is a single fixed command allowed only on the
Server page of this computer's Daemon. It expands `~` and resolves paths relative to the Pane's
directory (a relative path requires an absolute `cwd`), and opens only items that exist. A folder
opens in the file manager. The decision and the open both act on the real target after following
symlinks and, on Windows, after name normalization (`setup.exe.` → `setup.exe`). Windows network
paths (`\\server\share`, `//`, `\\?\UNC\`) are never opened, because merely accessing one sends
credentials.

**No code runs.** So that an agent's file link cannot run something by accident, an item that its
default app would execute is not opened; its location is shown in the file manager instead and the
Web is told ("Executable files aren't opened; only their location is shown."):

- Windows executables, installers, scripts and shortcuts: `exe`, `msi`, `bat`, `ps1`, `vbs`, `js`,
  `lnk`, `url` and others
- macOS app bundles, installers and scripts: `app`, `pkg`, `command`, `scpt`, `workflow`, `webloc`
  and others, and any folder with `Contents/Info.plist` whatever its name
- interpreted scripts: `sh`, `py`, `rb`, `pl`, `php` and others
- files with a Unix execute permission

The full list is in `apps/desktop/src-tauri/src/host_files.rs`.

## Android download status

The Android app stores the system download IDs in its private preferences (`downloadStatusV1`).
Every 3 seconds the Web reads their state and shows, in the download panel, waiting to start,
waiting for network, Wi-Fi or a retry, progress from the bytes received, completion and failure
codes. Reopening the app restores the list. Cancelling removes the system request and the partial
file. A failed request can be fetched again from the same URL; if its session has expired, the
download must start again from the file screen. Dismissing a completed item does not delete the
saved file. Completed and failed records are cleared after a day; active requests are kept.

An active request for the same Host, file name and ETag returns its existing state instead of
queueing a new entry. For a response without an ETag, only the same URL counts as a duplicate. An
app without `downloadStatusV1` only says the download was queued.

`download.state` and `download.delayed` are sent automatically through the usual client telemetry
path. A download counts as delayed when it is active, the screen is running, and its received bytes
have not grown for 30 seconds or more; it is recorded again if it stalls again after progressing.
While the app is closed the Web does not poll; on reopening it records the current system state.
Besides the system's waiting reason, the events carry the network type, VPN, whether the internet is
validated or metered, and background data restrictions. `download.requested`, `download.probe`,
`download.enqueued`, `download.enqueue_failed`, `download.query_failed`, `download.cancel` and
`download.retry` are collected too. File names, paths, URLs, cookies and file contents are never
included.

On the Server, `download.request` records the time to the response headers and the HTTP status, and
`download.transfer` the bytes sent, the expected length and whether the transfer completed or why it
stopped. The `daemonId` and `downloadSession` on both sides tell a system wait apart from a Server
transfer problem. The Server's completion means the response was sent; whether the device saved the
file comes from the Android state. Diagnostics travel like other client events, as OpenTelemetry log
records through the Server's `/api/otlp` relay to the collector, with the exporter's bounded queue
and retries.

**Send diagnostics** in the download panel collects the current state as `download.manual` and tries
to export it at once. It does not confirm delivery, so it never reports success.
