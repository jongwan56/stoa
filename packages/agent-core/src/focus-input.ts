export interface FocusRetry {
  /** Puts the cursor in the editor; may do nothing while the editor is not there yet. */
  focus(): void;
  isFocused(): boolean;
  /** Waits a frame before the first try, for an editor drawn in the same task. */
  deferInitialAttempt?: boolean;
  /** How long to keep trying, in milliseconds. */
  timeoutMs?: number;
  onSuccess?(): void;
  onTimeout?(): void;
}

/**
 * Puts the cursor in an editor that may not be ready yet: tries now (or after a frame), then every
 * other frame until it takes or `timeoutMs` runs out. A Pane still opening must not take the cursor
 * back from a control the user chose, so the tries stop once the user pressed or typed and the
 * focus sits on some other element. Focus the page moved by itself while loading does not count:
 * the tries go on. Returns a function that stops them.
 */
export function focusWithRetries(request: FocusRetry): () => void {
  const deadline = Date.now() + (request.timeoutMs ?? 1500);
  const page = typeof document === "undefined" ? null : document;
  const focusedAtStart = page?.activeElement ?? null;
  let userActed = false;
  let frame: number | undefined;
  let done = false;

  const noteUser = () => {
    userActed = true;
  };
  page?.addEventListener("pointerdown", noteUser, true);
  page?.addEventListener("keydown", noteUser, true);

  const finish = () => {
    done = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    page?.removeEventListener("pointerdown", noteUser, true);
    page?.removeEventListener("keydown", noteUser, true);
  };

  /** The user acted and the focus now rests on something they chose rather than the editor. */
  const userChoseElsewhere = () => {
    if (!userActed || !page) return false;
    const current = page.activeElement;
    if (!current || current === page.body || current === focusedAtStart) return false;
    return !request.isFocused();
  };

  const later = (next: () => void) => {
    frame = requestAnimationFrame(() => {
      frame = done ? undefined : requestAnimationFrame(next);
    });
  };

  const tryOnce = () => {
    frame = undefined;
    if (done) return;
    if (userChoseElsewhere()) return finish();
    try {
      request.focus();
    } catch {
      // The editor may be between two mounts while its Pane opens; the next try finds it.
    }
    if (request.isFocused()) {
      finish();
      request.onSuccess?.();
    } else if (Date.now() >= deadline) {
      finish();
      request.onTimeout?.();
    } else {
      later(tryOnce);
    }
  };

  if (request.deferInitialAttempt) frame = requestAnimationFrame(tryOnce);
  else tryOnce();
  return finish;
}
