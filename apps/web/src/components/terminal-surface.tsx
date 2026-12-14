import {
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { ChevronDown, ChevronUp, ClipboardPaste, Copy, Search, X } from "@/ui/icons";
import { Input } from "@/ui/input";
import {
  ContextMenu,
  ContextMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/ui/menu";
import { surfaceActive } from "@/ui/surface";
import { agentPaneCommands } from "../agent-pane-commands";
import { api } from "../api";
import { compactLayout } from "../compact-layout";
import { invalidateRelayHostKey, loadRelayHostKey } from "../e2e/enrollment";
import {
  TerminalAdmissionFailure,
  type TerminalHostKey,
  terminalStream,
} from "../e2e/terminal-stream";
import type {
  TerminalRouteDescriptor,
  TerminalRouteRequest,
} from "../generated/v3-http-api.schema";
import { hostReady, onHostReady, requireHost } from "../host-operations";
import { cn } from "../lib/utils";
import { backTargetVisible, nativeBack } from "../native-back";
import { type NativeTerminalStream, openNativeTerminal } from "../native-bridge";
import { reloadRequired, serverFetch } from "../protocol-guard";
import { recordTelemetry } from "../telemetry";
import {
  controlTerminalKeyboard,
  encodeTerminalKey,
  type TerminalKeyOperation,
} from "../terminal-keyboard";
import { openTerminalLink, TerminalLinkMenuItems } from "../terminal-links";
import {
  type decodeTerminalFrame,
  decodeTerminalSnapshot,
  encodeTerminalFrame,
  TERMINAL_NIL_ID,
  TerminalFrameKind,
  terminalInputChunks,
} from "../terminal-protocol";
import { openRelayTerminal, type RelayTerminalStream } from "../terminal-relay";
import {
  canPromoteDirectRoute,
  restoredViewportLine,
  scrollbackOffsetFromBottom,
  type TerminalRouteName,
} from "../terminal-route";
import { coarsePointer } from "../touch-input";
import { TerminalKeyboard } from "./terminal-keyboard";
import "@xterm/xterm/css/xterm.css";
import { registerInventory } from "@/memory-inventory";

/** The terminals this page shows, for the memory inventory. */
const liveTerminals = new Set<Terminal>();
registerInventory("terminal.instances", () => liveTerminals.size);
// Each buffer line holds a cell per column; the scrollback is most of a terminal's memory.
registerInventory("terminal.lines", () => {
  let lines = 0;
  for (const terminal of liveTerminals) lines += terminal.buffer.normal.length;
  return lines;
});
registerInventory("terminal.cells", () => {
  let cells = 0;
  for (const terminal of liveTerminals) cells += terminal.buffer.normal.length * terminal.cols;
  return cells;
});

type SurfaceStatus = "connecting" | "live" | "reconnecting" | "exited" | "unavailable";

/** The most input a Terminal holds for a route that is briefly gone. */

/** Desktop shows Stoa's own context menus; browsers keep their native menu. */
function appContextMenusEnabled(root: HTMLElement = document.documentElement) {
  return root.dataset.client === "desktop";
}

const xtermClass =
  "terminal-xterm size-full [&_.xterm]:h-full [&_.xterm]:px-4 [&_.xterm]:py-2 [&_.xterm-viewport]:overflow-y-hidden [&_.xterm-viewport]:[scrollbar-width:none] [&_.xterm-viewport::-webkit-scrollbar]:hidden";

/** A Terminal the page answers itself, in place of a Host's PTY (`PaneSources.terminal`). */
export interface TerminalSource {
  /** What the Terminal shows when it opens. */
  output: string;
  /** Takes what the person types; `write` puts the answer on the Terminal. */
  input(data: string, write: (output: string) => void): void;
}

/**
 * A Terminal Pane: the Host's PTY in xterm.js over the fastest route that answers, with output
 * search, clipboard actions and, on touch screens, the Terminal keyboard.
 */
export function TerminalSurface(props: {
  paneId: string;
  daemonId: MaybeAccessor<string>;
  /** False for the Panes of a split Tab other than the focused one; they fold their touch rows. */
  focused?: MaybeAccessor<boolean>;
  onConnectionChange?: (ready: boolean) => void;
  /** Shows this instead of the Host's PTY. */
  source?: TerminalSource;
}): Child {
  const { paneId } = props;
  const active = surfaceActive();
  const isActive = () => untrack(active);
  const focused = () => read(props.focused ?? true);
  let host: HTMLDivElement | undefined;
  let restart = () => {};
  let refreshVisibility = () => {};
  const status = signal<SurfaceStatus>("connecting");
  const live = computed(() => status() === "live");
  const canRestart = computed(() => status() === "exited" || status() === "unavailable");
  effect(() => {
    const ready = live();
    untrack(() => props.onConnectionChange?.(ready));
  });
  onCleanup(() => props.onConnectionChange?.(false));
  const remoteCopy = signal<{ text: string; error?: string } | null>(null);
  const detail = signal(text("terminal.status.connecting"));
  // Touch screens wide enough for the desktop layout keep the keyboard of compact screens.
  const keyboardAvailable = computed(() => compactLayout() || coarsePointer());
  const desktopContextMenu = appContextMenusEnabled();
  const mobileClient = document.documentElement.dataset.client === "android";
  const keyboardOpen = signal(false);
  const searchOpen = signal(false);
  nativeBack({
    enabled: () => active() && searchOpen(),
    priority: 10,
    available: () => backTargetVisible(host ?? null),
    dismiss: () => searchOpen.set(false),
  });
  // The Pane header's search action and the compact Pane menu open the same search bar.
  agentPaneCommands(paneId, (command) => {
    if (command === "search") searchOpen.set(true);
  });
  const searchQuery = signal("");
  let searchControl: {
    next: (query: string) => void;
    previous: (query: string) => void;
  } | null = null;
  // The link under the pointer, and the one a context menu opened on.
  type TerminalLink = { daemonId: string; uri: string };
  let pointedLink: TerminalLink | null = null;
  const menuLink = signal<TerminalLink | null>(null);
  let clipboardControl: {
    copy: () => void;
    paste: () => void;
  } | null = null;
  const virtualKeyboard = computed(
    () => active() && focused() && keyboardAvailable() && keyboardOpen(),
  );
  let inputControl: {
    virtual: (enabled: boolean) => void;
    focus: () => void;
    key: (operation: TerminalKeyOperation) => void;
  } | null = null;
  effect(() => {
    active();
    untrack(() => refreshVisibility());
  });
  effect(() => {
    const virtual = virtualKeyboard();
    untrack(() => inputControl?.virtual(virtual));
  });
  effect(() => {
    if (!active() || !focused() || !keyboardAvailable()) keyboardOpen.set(false);
  });
  const changeKeyboard = (open: boolean, native = false) => {
    // Restore native input synchronously inside the tap; mobile focus requires user activation.
    inputControl?.virtual(open);
    keyboardOpen.set(open);
    if (native) inputControl?.focus();
  };

  // The terminal and its routes live as long as the Pane shows this Host's PTY; they start once
  // the host element is in the document, where xterm can measure its cells.
  effect(() => {
    const daemonId = read(props.daemonId);
    let stop: (() => void) | undefined;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled && host) stop = untrack(() => start(host as HTMLDivElement, daemonId));
    });
    onCleanup(() => {
      cancelled = true;
      stop?.();
    });
  });

  function start(element: HTMLDivElement, daemonId: string): () => void {
    const surface = element;
    const { source } = props;
    const mountedAt = performance.now();
    let activeRoute: TerminalRouteName = "relay";
    const setRoute = (route: TerminalRouteName) => {
      if (route !== activeRoute)
        recordTelemetry("terminal.route", { tags: { route, pane: paneId } });
      activeRoute = route;
      element.dataset.route = route;
    };
    const rootStyle = getComputedStyle(document.documentElement);
    const terminalTheme = () => {
      const style = getComputedStyle(surface);
      return {
        background: style.getPropertyValue("--terminal").trim(),
        foreground: style.getPropertyValue("--terminal-foreground").trim(),
        cursor: style.getPropertyValue("--terminal-cursor").trim(),
        cursorAccent: style.getPropertyValue("--terminal-cursor-accent").trim(),
        selectionBackground: style.getPropertyValue("--terminal-selection").trim(),
        black: style.getPropertyValue("--terminal-black").trim(),
        red: style.getPropertyValue("--terminal-red").trim(),
        green: style.getPropertyValue("--terminal-green").trim(),
        yellow: style.getPropertyValue("--terminal-yellow").trim(),
        blue: style.getPropertyValue("--terminal-blue").trim(),
        magenta: style.getPropertyValue("--terminal-magenta").trim(),
        cyan: style.getPropertyValue("--terminal-cyan").trim(),
        white: style.getPropertyValue("--terminal-white").trim(),
        brightBlack: style.getPropertyValue("--terminal-bright-black").trim(),
        brightRed: style.getPropertyValue("--terminal-bright-red").trim(),
        brightGreen: style.getPropertyValue("--terminal-bright-green").trim(),
        brightYellow: style.getPropertyValue("--terminal-bright-yellow").trim(),
        brightBlue: style.getPropertyValue("--terminal-bright-blue").trim(),
        brightMagenta: style.getPropertyValue("--terminal-bright-magenta").trim(),
        brightCyan: style.getPropertyValue("--terminal-bright-cyan").trim(),
        brightWhite: style.getPropertyValue("--terminal-bright-white").trim(),
      };
    };
    const pointAt = (uri: string) => {
      pointedLink = { daemonId, uri };
    };
    const leaveLink = () => {
      pointedLink = null;
    };
    const terminal = new Terminal({
      allowProposedApi: true,
      // Hyperlinks programs write (OSC 8) open as the Terminal's own links do; their other
      // schemes reach `openTerminalLink`, which opens only web, mail and Host file addresses.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (_event, uri) => openTerminalLink(daemonId, uri, paneId),
        hover: (_event, uri) => pointAt(uri),
        leave: leaveLink,
      },
      cursorBlink: true,
      fontFamily: rootStyle.getPropertyValue("--terminal-font-family").trim(),
      fontSize: Number.parseFloat(rootStyle.getPropertyValue("--terminal-font-size")) || 14,
      scrollback: 5_000,
      theme: terminalTheme(),
    });
    liveTerminals.add(terminal);
    // Xterm parses writes asynchronously. Queue eligibility alongside each write so
    // recovery snapshots and replay can never change the system clipboard.
    let clipboardOutput = false;
    let replayThrough = 0;
    const writeOutput = (bytes: Uint8Array, eligible: boolean, done?: () => void) => {
      terminal.write("", () => {
        clipboardOutput = eligible;
      });
      terminal.write(bytes, done);
    };
    terminal.parser.registerOscHandler(52, (data) => {
      if (!clipboardOutput || !isActive() || document.visibilityState !== "visible") return true;
      const separator = data.indexOf(";");
      if (separator < 0 || !["", "c"].includes(data.slice(0, separator))) return true;
      const encoded = data.slice(separator + 1);
      if (encoded === "?" || encoded.length > 1_398_104) return true;
      try {
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        if (bytes.length > 1024 * 1024) return true;
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const request = { text };
        remoteCopy.set(request);
        void (async () => {
          try {
            await navigator.clipboard.writeText(text);
            if (remoteCopy.peek() === request) remoteCopy.set(null);
          } catch {
            // Keep the request for a user-activated retry.
          }
        })();
      } catch {
        /* Ignore malformed clipboard requests. */
      }
      return true;
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(new Unicode11Addon());
    const search = new SearchAddon();
    terminal.loadAddon(search);
    terminal.loadAddon(
      new WebLinksAddon((_event, uri) => openTerminalLink(daemonId, uri, paneId), {
        hover: (_event, uri) => pointAt(uri),
        leave: leaveLink,
      }),
    );
    terminal.unicode.activeVersion = "11";
    terminal.open(element);
    const controlKeyboard = controlTerminalKeyboard(terminal.textarea);
    controlKeyboard(virtualKeyboard.peek());
    inputControl = {
      virtual: controlKeyboard,
      focus: () => terminal.focus(),
      key: (operation) => {
        if (!isActive() || !virtualKeyboard.peek() || status.peek() !== "live") return;
        const data = encodeTerminalKey(operation, terminal.modes.applicationCursorKeysMode);
        if (!data) return;
        claimSize();
        terminal.input(data, true);
      },
    };
    const copySelection = () => {
      const selection = terminal.getSelection();
      if (selection) void navigator.clipboard.writeText(selection);
    };
    const pasteClipboard = () => {
      void navigator.clipboard.readText().then((text) => {
        if (text && isActive() && status.peek() === "live") terminal.paste(text);
      });
    };
    clipboardControl = {
      copy: copySelection,
      paste: pasteClipboard,
    };
    searchControl = {
      next: (query) => void search.findNext(query, { incremental: true }),
      previous: (query) => void search.findPrevious(query, { incremental: true }),
    };
    terminal.attachCustomKeyEventHandler?.((event) => {
      if (event.type !== "keydown") return true;
      const primary = event.metaKey || event.ctrlKey;
      if (primary && event.key.toLowerCase() === "f") {
        searchOpen.set(true);
        return false;
      }
      if (primary && event.key.toLowerCase() === "c" && terminal.hasSelection()) {
        copySelection();
        return false;
      }
      return true;
    });

    type WireAttachment = ReturnType<typeof newWire>;
    let activeWire: WireAttachment | undefined;
    let hostKey: TerminalHostKey | undefined;
    let connecting = false;
    /** What to do once this Host's keys are ready again, while a rotation, an unreadable key or
     * a Host not yet ready holds the Terminal back. */
    let afterKeyChange: (() => void) | undefined;
    /** Ready notices seen for this Host. A refusal can arrive after the notice that ends it, so an
     * attempt notes the count it started at and goes again at once if a notice came since. */
    let readyNotices = 0;
    const stopKeyWatch = onHostReady((ready) => {
      if (ready !== daemonId) return;
      readyNotices += 1;
      const next = afterKeyChange;
      afterKeyChange = undefined;
      next?.();
    });
    /** A Host key read that failed waits for a ready notice, but its request may have failed
     * with nothing about the keys changing: the network returning, or the person coming back to
     * the window, reads it again too. */
    let keyReadFailed = false;
    /** A return that came while a key read was still running, which that read may predate. */
    let returnedDuringRead = false;
    const readKeyAgain = () => {
      if (document.visibilityState === "hidden") return;
      if (connecting) returnedDuringRead = true;
      if (!keyReadFailed) return;
      keyReadFailed = false;
      if (afterKeyChange === connect) afterKeyChange = undefined;
      connect();
    };
    window.addEventListener("online", readKeyAgain);
    window.addEventListener("focus", readKeyAgain);
    document.addEventListener("visibilitychange", readKeyAgain);
    function afterReady(since: number, run: () => void) {
      if (readyNotices > since) run();
      else afterKeyChange = run;
    }
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let generationId = TERMINAL_NIL_ID;
    let outputSequence = 0;
    let receivedSequence = 0;
    let inputSequence = 0;
    let claimed = false;
    let socket: WebSocket | RTCDataChannel | null = null;
    let relayStream: RelayTerminalStream | null = null;
    let loopbackSocket: WebSocket | null = null;
    let webRtcPeer: RTCPeerConnection | null = null;
    let webRtcChannel: RTCDataChannel | null = null;
    let nativeStream: NativeTerminalStream | null = null;
    let nativeConnecting = false;
    let webRtcHeartbeatTimer: number | null = null;
    let disposed = false;
    let loopbackConnecting = false;
    let webRtcAttempt: AbortController | null = null;
    let lastWebRtcAck = 0;
    let firstLive = false;
    let reconnectStarted: number | null = null;
    let snapshotStarted: number | null = null;
    let pendingInputAt: number | null = null;
    let lastInputSample = 0;
    let outputWindowStart: number | null = null;
    let outputBytes = 0;
    let outputFrames = 0;
    let outputMaxWriteMs = 0;
    /** Output throughput and worst parser latency per 10-second window with output. */
    const flushOutputWindow = () => {
      if (outputWindowStart === null || outputFrames === 0) return;
      recordTelemetry("terminal.output", {
        durationMs: performance.now() - outputWindowStart,
        values: { bytes: outputBytes, frames: outputFrames, maxWriteMs: outputMaxWriteMs },
        tags: { route: activeRoute, pane: paneId },
      });
      outputWindowStart = null;
      outputBytes = 0;
      outputFrames = 0;
      outputMaxWriteMs = 0;
    };
    let onMessage: ((frame: ReturnType<typeof decodeTerminalFrame>) => void) | undefined;
    let snapshot:
      | {
          generationId: string;
          sequence: number;
          expectedLength: number;
          bytes: Uint8Array;
          received: number;
        }
      | undefined;

    function markReconnecting(reason: string) {
      reconnectStarted ??= performance.now();
      pendingInputAt = null;
      status.set("reconnecting");
      recordTelemetry("terminal.reconnecting", {
        tags: { reason, route: activeRoute, pane: paneId },
      });
    }

    function markLive(reason: string) {
      const now = performance.now();
      if (!firstLive) {
        firstLive = true;
        recordTelemetry("terminal.ready", {
          durationMs: now - mountedAt,
          tags: { reason, route: activeRoute, pane: paneId },
        });
      }
      if (reconnectStarted !== null) {
        recordTelemetry("terminal.recovered", {
          durationMs: now - reconnectStarted,
          tags: { reason, route: activeRoute, pane: paneId },
        });
        reconnectStarted = null;
      }
      status.set("live");
      detail.set("");
    }

    function newWire(key: TerminalHostKey) {
      const id = crypto.randomUUID();
      const codec = terminalStream(key, paneId, id);
      return {
        id,
        codec,
        readySince: readyNotices,
        offer: () =>
          codec.attach({
            kind: TerminalFrameKind.attach,
            paneId,
            attachmentId: id,
            generationId,
            sequence: outputSequence,
            rows: terminal.rows,
            cols: terminal.cols,
          }),
      };
    }

    function relayFailure(wire: WireAttachment, error: unknown) {
      if (disposed || activeWire !== wire) return;
      wire.codec.reset();
      if (
        error instanceof TerminalAdmissionFailure &&
        (error.code === "key_generation_stale" || error.code === "key_rotating")
      ) {
        hostKey = undefined;
        invalidateRelayHostKey(daemonId);
        markReconnecting(error.code);
        detail.set(
          error.code === "key_rotating"
            ? text("terminal.status.hostKeyRotating")
            : text("terminal.status.hostKeyChecking"),
        );
        // A stale generation's successor is readable now; a rotation ends with a key notice.
        if (error.code === "key_generation_stale") reconnectActiveRoute();
        else afterReady(wire.readySince, reconnectActiveRoute);
      } else if (error instanceof TerminalAdmissionFailure) {
        status.set("unavailable");
        detail.set(text("terminal.status.unavailable"));
      } else {
        reconnectActiveRoute();
      }
    }

    function receive(
      wire: WireAttachment,
      data: unknown,
      accepted: (frame: ReturnType<typeof decodeTerminalFrame>) => boolean,
      rejected: () => void,
    ) {
      if (!(data instanceof ArrayBuffer)) return;
      void wire.codec
        .open(data)
        .then((frame) => {
          if (!disposed && frame && accepted(frame)) onMessage?.(frame);
        })
        .catch((error: unknown) => {
          if (activeWire === wire) relayFailure(wire, error);
          else rejected();
        });
    }

    function send(kind: number, options: { payload?: Uint8Array; claim?: boolean } = {}) {
      if (!hostReady(daemonId)) return;
      const requiresGeneration =
        kind === TerminalFrameKind.input ||
        kind === TerminalFrameKind.resizeClaim ||
        kind === TerminalFrameKind.resizeUpdate;
      if (!isActive() && requiresGeneration) return;
      if (kind === TerminalFrameKind.input && (reloadRequired() || !live())) return;
      if (requiresGeneration && generationId === TERMINAL_NIL_ID) return;
      const relayReady = activeRoute === "relay" && relayStream?.ready() === true;
      const directReady =
        socket !== null &&
        (socket instanceof WebSocket
          ? socket.readyState === WebSocket.OPEN
          : socket.readyState === "open");
      const wire = activeWire;
      if (!wire || (!nativeStream && !relayReady && !directReady)) return;
      // An input larger than one frame (a big paste) goes out as consecutive operations on the
      // same route. Each has its own operation ID, so the Daemon's dedupe keeps every piece.
      const payloads =
        kind === TerminalFrameKind.input
          ? terminalInputChunks(options.payload ?? new Uint8Array())
          : [options.payload];
      for (const payload of payloads) {
        inputSequence += 1;
        const frame = {
          kind,
          paneId,
          attachmentId: wire.id,
          generationId,
          operationId: kind === TerminalFrameKind.input ? crypto.randomUUID() : TERMINAL_NIL_ID,
          sequence: kind === TerminalFrameKind.input ? inputSequence : outputSequence,
          rows: terminal.rows,
          cols: terminal.cols,
          payload,
        };
        const ipc = nativeStream;
        const direct = socket;
        const relay = relayReady ? relayStream : null;
        void wire.codec
          .send(frame, (bytes) => {
            if (activeWire !== wire || disposed) return;
            if (ipc && nativeStream === ipc) return ipc.send(bytes);
            if (relay && relayStream === relay) relay.send(bytes);
            else if (direct && socket === direct) direct.send(bytes);
          })
          .catch((error: unknown) => relayFailure(wire, error));
      }
      if (options.claim) claimed = true;
    }

    function fitVisible() {
      if (!isActive() || surface.clientWidth === 0 || surface.clientHeight === 0) return;
      const offset = scrollbackOffsetFromBottom(
        terminal.buffer.active.viewportY,
        terminal.buffer.active.baseY,
      );
      fit.fit();
      if (offset > 0)
        terminal.scrollToLine(restoredViewportLine(terminal.buffer.active.baseY, offset));
    }
    refreshVisibility = () => {
      if (!isActive()) claimed = false;
      else fitVisible();
    };

    function claimSize() {
      if (!isActive()) return;
      fitVisible();
      send(TerminalFrameKind.resizeClaim, { claim: true });
    }

    function connect() {
      if (disposed || connecting || relayStream) return;
      if (!hostReady(daemonId)) {
        afterKeyChange = connect;
        return;
      }
      if (!hostKey) {
        connecting = true;
        returnedDuringRead = false;
        const since = readyNotices;
        let failed = false;
        void loadRelayHostKey(daemonId)
          .then((key) => {
            hostKey = key;
          })
          .catch((error: unknown) => {
            if (disposed) return;
            failed = true;
            detail.set(
              error instanceof Error ? error.message : text("terminal.status.hostKeyChecking"),
            );
          })
          .finally(() => {
            connecting = false;
            // Decided only now that `connect` can run again, even for a notice that came during
            // the read.
            if (hostKey) {
              keyReadFailed = false;
              connect();
            } else if (failed) {
              keyReadFailed = true;
              if (returnedDuringRead) readKeyAgain();
              else afterReady(since, connect);
            }
          });
        return;
      }
      const wire = newWire(hostKey);
      activeWire = wire;
      status.set(outputSequence > 0 ? "reconnecting" : "connecting");
      detail.set(
        outputSequence > 0
          ? text("terminal.status.reconnecting")
          : text("terminal.status.connecting"),
      );
      setRoute("relay");
      onMessage = (frame) => {
        try {
          if (frame.kind === TerminalFrameKind.attached) {
            replayThrough = frame.sequence;
            if (generationId !== TERMINAL_NIL_ID && frame.generationId !== generationId) {
              terminal.reset();
              outputSequence = 0;
              receivedSequence = 0;
            }
            generationId = frame.generationId;
            if (frame.sequence === outputSequence) {
              markLive("attached");
            } else {
              markReconnecting("attachedSequenceMismatch");
              detail.set(text("terminal.status.restoringState"));
            }
          } else if (frame.kind === TerminalFrameKind.output) {
            if (frame.generationId !== generationId) return;
            if (frame.sequence <= receivedSequence) return;
            if (receivedSequence > 0 && frame.sequence !== receivedSequence + 1) {
              recordTelemetry("terminal.sequence_gap", {
                values: { expected: receivedSequence + 1, received: frame.sequence },
                tags: { route: activeRoute, pane: paneId },
              });
              markReconnecting("sequenceGap");
              detail.set(text("terminal.status.resyncing"));
              reconnectActiveRoute();
              return;
            }
            receivedSequence = frame.sequence;
            generationId = frame.generationId;
            const receivedAt = performance.now();
            if (outputWindowStart !== null && receivedAt - outputWindowStart >= 10_000)
              flushOutputWindow();
            outputWindowStart ??= receivedAt;
            outputBytes += frame.payload.byteLength;
            outputFrames += 1;
            writeOutput(frame.payload, frame.sequence > replayThrough, () => {
              outputMaxWriteMs = Math.max(outputMaxWriteMs, performance.now() - receivedAt);
              outputSequence = Math.max(outputSequence, frame.sequence);
              if (pendingInputAt !== null) {
                recordTelemetry("terminal.input_echo", {
                  durationMs: performance.now() - pendingInputAt,
                  tags: { route: activeRoute, pane: paneId },
                });
                pendingInputAt = null;
              }
              markLive("output");
            });
          } else if (frame.kind === TerminalFrameKind.snapshotStart) {
            if (frame.auxiliary > 256 * 1024) throw new Error("Terminal snapshot is too large");
            snapshot = {
              generationId: frame.generationId,
              sequence: frame.sequence,
              expectedLength: frame.auxiliary,
              bytes: new Uint8Array(frame.auxiliary),
              received: 0,
            };
            snapshotStarted = performance.now();
            markReconnecting("snapshot");
            detail.set(text("terminal.status.restoringScreen"));
          } else if (frame.kind === TerminalFrameKind.snapshotChunk) {
            if (!snapshot || frame.generationId !== snapshot.generationId)
              throw new Error("Terminal snapshot chunk has no start frame");
            if (frame.auxiliary + frame.payload.byteLength > snapshot.expectedLength)
              throw new Error("Terminal snapshot chunk is out of bounds");
            snapshot.bytes.set(frame.payload, frame.auxiliary);
            snapshot.received += frame.payload.byteLength;
          } else if (frame.kind === TerminalFrameKind.snapshotEnd) {
            if (!snapshot || snapshot.received !== snapshot.expectedLength)
              throw new Error("Terminal snapshot is incomplete");
            const completed = snapshot;
            snapshot = undefined;
            const decoded = decodeTerminalSnapshot(completed.bytes);
            const scrollOffset = scrollbackOffsetFromBottom(
              terminal.buffer.active.viewportY,
              terminal.buffer.active.baseY,
            );
            terminal.resize(decoded.cols, decoded.rows);
            terminal.reset();
            const reset = new Uint8Array([0x1b, 0x63]);
            terminal.write(reset);
            const restored = () => {
              generationId = completed.generationId;
              receivedSequence = completed.sequence;
              outputSequence = completed.sequence;
              if (scrollOffset > 0) {
                terminal.scrollToLine(
                  restoredViewportLine(terminal.buffer.active.baseY, scrollOffset),
                );
              }
              fitVisible();
              if (claimed) send(TerminalFrameKind.resizeUpdate);
              recordTelemetry("terminal.snapshot", {
                ...(snapshotStarted === null
                  ? {}
                  : { durationMs: performance.now() - snapshotStarted }),
                values: { bytes: completed.expectedLength },
                tags: { route: activeRoute, pane: paneId },
              });
              snapshotStarted = null;
              markLive("snapshot");
            };
            writeOutput(decoded.rawTail, false);
            writeOutput(decoded.state, false, restored);
          } else if (frame.kind === TerminalFrameKind.exit) {
            recordTelemetry("terminal.exit", {
              values: { code: frame.auxiliary },
              tags: { pane: paneId },
            });
            status.set("exited");
            detail.set(
              frame.auxiliary === 4_294_967_295
                ? text("terminal.status.exited")
                : text("terminal.status.exitedWithCode", { code: frame.auxiliary }),
            );
          } else if (frame.kind === TerminalFrameKind.error) {
            recordTelemetry("terminal.error", { tags: { route: activeRoute, pane: paneId } });
            const code = decoder.decode(frame.payload);
            if (code === "invalidStreamFrame") {
              reconnectActiveRoute();
              return;
            }
            status.set("unavailable");
            detail.set(text("terminal.status.unrecoverable"));
          } else if (frame.kind === TerminalFrameKind.ack) {
            lastWebRtcAck = performance.now();
          }
        } catch {
          status.set("unavailable");
          detail.set(text("terminal.status.invalidData"));
        }
      };
      relayStream = openRelayTerminal({
        paneId,
        attachmentId: wire.id,
        attachFrame: wire.offer,
        onOpen: () => {
          if (disposed || activeRoute !== "relay") return;
          fitVisible();
          void tryLoopback();
          void tryWebRtc();
        },
        onFrame: (data) => {
          if (activeWire === wire)
            receive(
              wire,
              data,
              () => activeWire === wire,
              () => {},
            );
        },
        onDisconnect: (attachmentClosed) => {
          if (disposed || activeWire !== wire) return;
          wire.codec.reset();
          receivedSequence = outputSequence;
          snapshot = undefined;
          recordTelemetry("terminal.disconnect", { tags: { route: activeRoute, pane: paneId } });
          cancelWebRtc("relayDisconnect");
          if (attachmentClosed) {
            reconnectActiveRoute();
            return;
          }
          if (firstLive) {
            markReconnecting("relayDisconnect");
            detail.set(text("terminal.status.reconnecting"));
          } else {
            status.set("connecting");
            detail.set(text("terminal.status.connecting"));
          }
        },
      });
      // Native IPC does not depend on the central relay. Start it immediately so an installed
      // client can attach locally while the relay WebSocket remains available as a fallback.
      void tryNative();
    }

    async function tryNative() {
      if (disposed || nativeConnecting || nativeStream || !hostKey) return;
      nativeConnecting = true;
      const wire = newWire(hostKey);
      const attachFrame = wire.offer();
      try {
        let candidate: NativeTerminalStream | null | undefined;
        const early: ArrayBuffer[] = [];
        const onFrame = (data: ArrayBuffer) =>
          receive(
            wire,
            data,
            (frame) => {
              if (frame.kind === TerminalFrameKind.attached && nativeStream !== candidate) {
                if (!canPromoteDirectRoute(activeRoute) || !candidate) {
                  void candidate?.close();
                  return false;
                }
                const previous = socket;
                activeWire?.codec.reset();
                activeWire = wire;
                nativeStream = candidate;
                socket = null;
                relayStream?.close();
                relayStream = null;
                setRoute("native");
                cancelWebRtc("native");
                previous?.close();
              }
              return nativeStream === candidate && activeWire === wire;
            },
            () => {
              void candidate?.close();
            },
          );
        candidate = await openNativeTerminal(
          { daemonId, paneId, attachmentId: wire.id, attachFrame },
          (bytes) => {
            const data = new Uint8Array(bytes).buffer;
            if (candidate === undefined) early.push(data);
            else onFrame(data);
          },
          () => {
            wire.codec.reset();
            if (disposed || nativeStream !== candidate || activeWire !== wire) return;
            recordTelemetry("terminal.disconnect", { tags: { route: "native", pane: paneId } });
            markReconnecting("nativeDisconnect");
            nativeStream = null;
            setRoute("relay");
            receivedSequence = outputSequence;
            connect();
          },
        );
        if (disposed) void candidate?.close();
        else for (const data of early) onFrame(data);
      } catch {
        // Relay remains active when the shell or local Daemon IPC is unavailable.
      } finally {
        nativeConnecting = false;
      }
    }

    function cancelWebRtc(reason: string) {
      const attempt = webRtcAttempt;
      if (!attempt) return;
      webRtcAttempt = null;
      attempt.abort();
      webRtcPeer?.close();
      webRtcPeer = null;
      webRtcChannel = null;
      recordTelemetry("terminal.webrtc_cancelled", {
        tags: { pane: paneId, reason, phase: surface.dataset.routeAttempt ?? "unknown" },
      });
    }

    async function completeIceGathering(peer: RTCPeerConnection, signal: AbortSignal) {
      if (signal.aborted) return "cancelled";
      if (peer.iceGatheringState === "complete") return "complete";
      return new Promise<string>((resolve) => {
        const finish = (result: string) => {
          window.clearTimeout(timer);
          peer.removeEventListener("icegatheringstatechange", changed);
          signal.removeEventListener("abort", aborted);
          resolve(result);
        };
        const changed = () => {
          if (peer.iceGatheringState === "complete") finish("complete");
        };
        const aborted = () => finish("cancelled");
        const timer = window.setTimeout(() => finish("timeout"), 2500);
        peer.addEventListener("icegatheringstatechange", changed);
        signal.addEventListener("abort", aborted, { once: true });
      });
    }

    async function tryWebRtc() {
      if (
        disposed ||
        activeRoute !== "relay" ||
        webRtcAttempt ||
        webRtcChannel?.readyState === "open" ||
        !hostKey
      )
        return;
      if (typeof RTCPeerConnection === "undefined") return;
      const attempt = new AbortController();
      const wire = newWire(hostKey);
      webRtcAttempt = attempt;
      try {
        surface.dataset.routeAttempt = "webrtc-gathering";
        const peer = new RTCPeerConnection({
          iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
        });
        webRtcPeer = peer;
        const direct = peer.createDataChannel("stoa-terminal-v1", { ordered: true });
        webRtcChannel = direct;
        direct.binaryType = "arraybuffer";
        direct.addEventListener("open", () => {
          if (attempt.signal.aborted) return;
          surface.dataset.routeAttempt = "webrtc-open";
          direct.send(wire.offer());
        });
        direct.addEventListener("message", (event) => {
          if (attempt.signal.aborted) return;
          receive(
            wire,
            event.data,
            (frame) => {
              if (frame.kind === TerminalFrameKind.attached && socket !== direct) {
                if (!canPromoteDirectRoute(activeRoute)) {
                  direct.close();
                  peer.close();
                  return false;
                }
                const previous = socket;
                activeWire?.codec.reset();
                activeWire = wire;
                webRtcAttempt = null;
                socket = direct;
                lastWebRtcAck = performance.now();
                relayStream?.close();
                relayStream = null;
                setRoute("webrtc");
                previous?.close();
              }
              return socket === direct && activeWire === wire;
            },
            () => {
              if (webRtcAttempt === attempt) cancelWebRtc("attachRejected");
            },
          );
        });
        direct.addEventListener("close", () => {
          if (webRtcAttempt === attempt) cancelWebRtc("channelClosed");
          if (disposed || socket !== direct) return;
          fallbackFromWebRtc(direct, "webrtcClose");
        });
        const offer = await peer.createOffer();
        if (attempt.signal.aborted) return;
        await peer.setLocalDescription(offer);
        const started = performance.now();
        const result = await completeIceGathering(peer, attempt.signal);
        recordTelemetry("terminal.ice_gather", {
          durationMs: performance.now() - started,
          tags: { pane: paneId, route: "webrtc", result },
        });
        if (attempt.signal.aborted) return;
        if (!peer.localDescription) {
          cancelWebRtc("noOffer");
          return;
        }
        surface.dataset.routeAttempt = "webrtc-signaling";
        const answer = await api.terminalWebRtc(
          daemonId,
          paneId,
          wire.id,
          JSON.stringify(peer.localDescription),
          attempt.signal,
        );
        if (attempt.signal.aborted) return;
        await peer.setRemoteDescription(JSON.parse(answer));
        if (!attempt.signal.aborted) surface.dataset.routeAttempt = "webrtc-connecting";
      } catch (error) {
        if (webRtcAttempt !== attempt) return;
        surface.dataset.routeAttempt = `webrtc-failed-${
          error instanceof DOMException ? error.name : "unknown"
        }`;
        cancelWebRtc("error");
      }
    }

    function fallbackFromWebRtc(direct: RTCDataChannel, reason: string) {
      if (disposed || socket !== direct) return;
      recordTelemetry("terminal.disconnect", { tags: { route: "webrtc", reason, pane: paneId } });
      markReconnecting(reason);
      activeWire?.codec.reset();
      socket = null;
      direct.close();
      webRtcPeer?.close();
      setRoute("relay");
      receivedSequence = outputSequence;
      connect();
    }

    async function tryLoopback() {
      if (
        disposed ||
        !hostKey ||
        loopbackConnecting ||
        loopbackSocket?.readyState === WebSocket.OPEN
      )
        return;
      const wire = newWire(hostKey);
      loopbackConnecting = true;
      try {
        await requireHost(daemonId);
        const response = await serverFetch(`/api/terminal-routes/${encodeURIComponent(paneId)}`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ attachmentId: wire.id } satisfies TerminalRouteRequest),
        });
        if (!response.ok) return;
        const descriptor = (await response.json()) as TerminalRouteDescriptor;
        if (!descriptor.loopback || descriptor.loopback.expiresAt <= Date.now() / 1000) return;
        const health = new URL(descriptor.loopback.url);
        health.protocol = "http:";
        health.pathname = "/healthz";
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 2_000);
        try {
          // biome-ignore lint/style/noRestrictedGlobals: the Host's loopback relay, not the Stoa API.
          await fetch(health, {
            mode: "cors",
            signal: controller.signal,
            targetAddressSpace: "local",
          } as RequestInit);
        } finally {
          window.clearTimeout(timeout);
        }
        if (disposed || activeRoute !== "relay") return;
        const direct = new WebSocket(descriptor.loopback.url);
        loopbackSocket = direct;
        direct.binaryType = "arraybuffer";
        direct.addEventListener("open", () => {
          direct.send(
            encodeTerminalFrame({
              kind: TerminalFrameKind.routeAuth,
              paneId,
              attachmentId: wire.id,
              payload: encoder.encode(descriptor.loopback?.ticket ?? ""),
            }),
          );
          direct.send(wire.offer());
        });
        direct.addEventListener("message", (event) => {
          receive(
            wire,
            event.data,
            (frame) => {
              if (frame.kind === TerminalFrameKind.attached && socket !== direct) {
                if (!canPromoteDirectRoute(activeRoute)) {
                  direct.close();
                  return false;
                }
                const previous = socket;
                activeWire?.codec.reset();
                activeWire = wire;
                socket = direct;
                relayStream?.close();
                relayStream = null;
                setRoute("loopback");
                cancelWebRtc("loopback");
                previous?.close();
              }
              return socket === direct && activeWire === wire;
            },
            () => direct.close(),
          );
        });
        direct.addEventListener("close", () => {
          if (disposed || socket !== direct) return;
          recordTelemetry("terminal.disconnect", { tags: { route: "loopback", pane: paneId } });
          markReconnecting("loopbackDisconnect");
          activeWire?.codec.reset();
          socket = null;
          setRoute("relay");
          receivedSequence = outputSequence;
          connect();
        });
      } catch {
        // Relay remains authoritative while loopback permission or connection is unavailable.
      } finally {
        loopbackConnecting = false;
      }
    }

    function reconnectActiveRoute() {
      activeWire?.codec.reset();
      receivedSequence = outputSequence;
      snapshot = undefined;
      if (activeRoute === "relay") {
        relayStream?.close();
        relayStream = null;
        connect();
      } else if (nativeStream) {
        const previous = nativeStream;
        nativeStream = null;
        void previous.close();
        setRoute("relay");
        connect();
      } else {
        socket?.close();
      }
    }

    restart = () => {
      if (reloadRequired()) return;
      recordTelemetry("terminal.restart", { tags: { route: activeRoute, pane: paneId } });
      terminal.reset();
      generationId = TERMINAL_NIL_ID;
      outputSequence = 0;
      receivedSequence = 0;
      status.set("connecting");
      detail.set(text("terminal.status.starting"));
      if (activeRoute === "relay") {
        relayStream?.close();
        relayStream = null;
        connect();
      } else if (nativeStream) {
        const previous = nativeStream;
        nativeStream = null;
        void previous.close();
        setRoute("relay");
        connect();
      } else {
        socket?.close();
      }
    };

    const dataDisposable = terminal.onData((data) => {
      if (source) {
        source.input(data, (output) => terminal.write(output));
        return;
      }
      const now = performance.now();
      if (pendingInputAt === null && now - lastInputSample >= 1_000) {
        pendingInputAt = now;
        lastInputSample = now;
      }
      send(TerminalFrameKind.input, { payload: encoder.encode(data) });
    });
    webRtcHeartbeatTimer = window.setInterval(() => {
      const direct = webRtcChannel;
      if (!direct || socket !== direct || direct.readyState !== "open") return;
      const now = performance.now();
      if (lastWebRtcAck > 0 && now - lastWebRtcAck > 7_000) {
        fallbackFromWebRtc(direct, "webrtcHeartbeat");
        return;
      }
      if (lastWebRtcAck === 0) lastWebRtcAck = now;
      send(TerminalFrameKind.ack);
    }, 2_500);
    const focusListener = () => claimSize();
    element.addEventListener("pointerdown", focusListener);
    element.addEventListener("focusin", focusListener);
    const observer = new ResizeObserver(() => {
      if (!isActive()) return;
      fitVisible();
      if (claimed) send(TerminalFrameKind.resizeUpdate);
    });
    observer.observe(element);
    const themeObserver = new MutationObserver(() => {
      terminal.options.theme = terminalTheme();
      const style = getComputedStyle(document.documentElement);
      terminal.options.fontFamily = style.getPropertyValue("--terminal-font-family").trim();
      terminal.options.fontSize = Number.parseFloat(style.getPropertyValue("--terminal-font-size"));
      fitVisible();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-terminal-theme", "style"],
    });
    // xterm measures its cell once per font change. When the Terminal opens before its web font
    // has loaded, that measurement uses the fallback face and spreads the glyphs apart, so measure
    // again once the face is ready. Setting the same family is ignored, hence the round trip.
    const remeasure = () => {
      if (disposed) return;
      const family = terminal.options.fontFamily;
      if (family) {
        terminal.options.fontFamily = "monospace";
        terminal.options.fontFamily = family;
      }
      fitVisible();
    };
    const fonts = document.fonts;
    void fonts
      ?.load?.(`${terminal.options.fontSize ?? 14}px ${terminal.options.fontFamily ?? "monospace"}`)
      .then(remeasure, remeasure);
    // Later loads (a changed Terminal font) remeasure only when one of the Terminal's own faces
    // arrives; the UI font loads its subsets throughout the session.
    const onFontsLoaded = (event: Event) => {
      const family = (terminal.options.fontFamily ?? "").toLowerCase();
      const faces = (event as FontFaceSetLoadEvent).fontfaces ?? [];
      if (faces.some((face) => family.includes(face.family.replace(/["']/g, "").toLowerCase())))
        remeasure();
    };
    fonts?.addEventListener?.("loadingdone", onFontsLoaded);
    if (source) writeOutput(encoder.encode(source.output), false, () => markLive("source"));
    else connect();

    return () => {
      disposed = true;
      cancelWebRtc("disposed");
      flushOutputWindow();
      if (webRtcHeartbeatTimer !== null) window.clearInterval(webRtcHeartbeatTimer);
      observer.disconnect();
      themeObserver.disconnect();
      stopKeyWatch();
      window.removeEventListener("online", readKeyAgain);
      window.removeEventListener("focus", readKeyAgain);
      document.removeEventListener("visibilitychange", readKeyAgain);
      activeWire?.codec.reset();
      fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
      element.removeEventListener("pointerdown", focusListener);
      element.removeEventListener("focusin", focusListener);
      dataDisposable.dispose();
      relayStream?.close();
      loopbackSocket?.close();
      webRtcChannel?.close();
      webRtcPeer?.close();
      void nativeStream?.close();
      liveTerminals.delete(terminal);
      pointedLink = null;
      terminal.dispose();
      controlKeyboard(false);
      inputControl = null;
      clipboardControl = null;
      searchControl = null;
      restart = () => undefined;
      refreshVisibility = () => undefined;
    };
  }

  const copyRemote = () => {
    const request = remoteCopy.peek();
    if (!request) return;
    void (async () => {
      try {
        await navigator.clipboard.writeText(request.text);
        if (remoteCopy.peek() === request) remoteCopy.set(null);
      } catch {
        if (remoteCopy.peek() === request)
          remoteCopy.set({
            ...request,
            error: text("terminal.clipboard.denied"),
          });
      }
    })();
  };

  const clipboardActions = mobileClient
    ? () => [
        <Button
          type="button"
          variant="ghost"
          aria-label={text("terminal.clipboard.copy")}
          size="lg"
          class="gap-2 px-3 text-caption"
          onClick={() => clipboardControl?.copy()}
        >
          <Copy /> {text("terminal.clipboard.copy")}
        </Button>,
        <Button
          type="button"
          variant="ghost"
          aria-label={text("terminal.clipboard.paste")}
          size="lg"
          class="gap-2 px-3 text-caption"
          onClick={() => clipboardControl?.paste()}
        >
          <ClipboardPaste /> {text("terminal.clipboard.paste")}
        </Button>,
      ]
    : undefined;

  const bindHost = (element: HTMLDivElement) => {
    host = element;
  };

  return (
    <div class="terminal-surface relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <Show when={() => remoteCopy() !== null && active()}>
        <div
          role="status"
          class="flex flex-wrap items-center gap-2 border-b bg-popover px-3 py-2 text-ui"
        >
          <span class="min-w-0 flex-1">
            {() => remoteCopy()?.error ?? text("terminal.clipboard.remoteCopy")}
          </span>
          <Button size="sm" onClick={copyRemote}>
            <Copy class="size-4" />
            {text("terminal.clipboard.copy")}
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={text("terminal.clipboard.dismissRequest")}
            onClick={() => remoteCopy.set(null)}
          >
            <X class="size-4" />
          </Button>
        </div>
      </Show>
      <div class="relative min-h-0 flex-1 overflow-hidden">
        {desktopContextMenu ? (
          <ContextMenu>
            <ContextMenuTrigger>
              {(trigger) => (
                <div
                  ref={(element) => {
                    bindHost(element);
                    trigger.ref(element);
                  }}
                  data-app-context-menu={trigger["data-app-context-menu"]}
                  class={xtermClass}
                  onContextMenuCapture={() => menuLink.set(pointedLink)}
                />
              )}
            </ContextMenuTrigger>
            <DropdownMenuContent class="w-auto min-w-36">
              <Show when={menuLink}>
                {(link) => [
                  <TerminalLinkMenuItems
                    daemonId={link().daemonId}
                    uri={link().uri}
                    paneId={paneId}
                  />,
                  <DropdownMenuSeparator />,
                ]}
              </Show>
              <DropdownMenuItem onClick={() => clipboardControl?.copy()}>
                <Copy /> {text("terminal.clipboard.copy")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => clipboardControl?.paste()}>
                <ClipboardPaste /> {text("terminal.clipboard.paste")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </ContextMenu>
        ) : (
          <div ref={bindHost} class={xtermClass} />
        )}
        <Show when={searchOpen}>
          <form
            class="absolute top-2 right-2 left-2 z-[3] flex items-center gap-1 rounded-2xl bg-popover p-1 shadow-layer-popover @min-[521px]:left-auto"
            onSubmit={(event) => {
              event.preventDefault();
              searchControl?.next(searchQuery.peek());
            }}
          >
            <Search class="ml-1 size-4 text-muted-foreground" />
            <Input
              ref={(input) => queueMicrotask(() => input.isConnected && input.focus())}
              aria-label={text("terminal.search.field")}
              class="h-8 min-w-0 flex-1 border-0 bg-transparent shadow-none @min-[521px]:w-52"
              value={searchQuery}
              onInput={(event) => {
                const value = event.currentTarget.value;
                searchQuery.set(value);
                searchControl?.next(value);
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={text("terminal.search.previous")}
              onClick={() => searchControl?.previous(searchQuery.peek())}
            >
              <ChevronUp />
            </Button>
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              aria-label={text("terminal.search.next")}
            >
              <ChevronDown />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={text("terminal.search.close")}
              onClick={() => searchOpen.set(false)}
            >
              <X />
            </Button>
          </form>
        </Show>
        <Show when={() => !live()}>
          <div
            class={() =>
              cn(
                "terminal-state absolute inset-0 grid place-items-center bg-[var(--terminal)] p-4 text-center font-[family-name:var(--terminal-font-family)] text-[length:var(--terminal-font-size,14px)] leading-[var(--terminal-line-height)] text-[var(--terminal-muted)]",
                status() === "reconnecting" &&
                  "pointer-events-none inset-auto right-3 bottom-3 left-3 block rounded-xl border bg-[var(--terminal)] px-3 py-2 text-caption",
                canRestart() &&
                  "inset-auto right-3 bottom-3 left-3 block rounded-xl bg-[var(--terminal)] bg-linear-to-r from-warning-surface to-warning-surface px-3 py-2 text-caption text-[var(--terminal-foreground)]",
              )
            }
            role="status"
            aria-atomic="true"
          >
            <span>{detail}</span>
            <Show when={canRestart}>
              <Button
                variant="outline"
                class="ml-3 border-[color-mix(in_oklch,var(--terminal-foreground)_22%,transparent)] bg-[color-mix(in_oklch,var(--terminal-foreground)_8%,transparent)] px-2 py-1 text-[var(--terminal-foreground)] hover:bg-[color-mix(in_oklch,var(--terminal-foreground)_14%,transparent)] hover:text-[var(--terminal-foreground)]"
                type="button"
                onClick={() => restart()}
              >
                {text("terminal.restart")}
              </Button>
            </Show>
          </div>
        </Show>
      </div>
      {/* The Android app's clipboard actions share the Terminal keyboard's row. In a split Tab
          only the focused Pane keeps these rows; the others fold them (styles.css). */}
      <Show when={() => active() && (keyboardAvailable() || mobileClient)}>
        <div class="terminal-accessories flex flex-none flex-col">
          <Show
            when={keyboardAvailable}
            fallback={
              <div class="flex items-center gap-1 border-t border-border bg-surface px-2 py-1">
                {clipboardActions?.()}
              </div>
            }
          >
            <TerminalKeyboard
              open={virtualKeyboard}
              disabled={() => status() !== "live"}
              actions={clipboardActions}
              onOpenChange={changeKeyboard}
              onKey={(operation) => inputControl?.key(operation)}
            />
          </Show>
        </div>
      </Show>
    </div>
  );
}
