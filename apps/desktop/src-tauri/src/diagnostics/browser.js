// Only numeric/boolean health signals cross this bridge. Never collect text, key values,
// selectors, URLs, coordinates, prompts, responses or the contents of the DOM.
// It runs in the main frame of every page but the bundled start page, whose host the shell puts
// in place of the quoted placeholder (`browser_script`); only a registered Server's page may report.
(() => {
  if (
    window !== window.top ||
    !["http:", "https:"].includes(location.protocol) ||
    location.hostname === "__STOA_START_PAGE_HOST__"
  ) {
    return;
  }
  const sample = {
    sequence: 0,
    visible: true,
    focused: false,
    pointerDown: 0,
    wheel: 0,
    keyDown: 0,
    click: 0,
    scroll: 0,
    prevented: 0,
    frames: 0,
    lagMs: 0,
    frameGapMs: 0,
    errors: 0,
    rejections: 0,
    bodyPointerBlocked: false,
    rootInert: false,
    modalCount: 0,
    hitInert: false,
    hitPointerBlocked: false,
    hitOverlay: false,
    pointerCaptured: false,
  };
  const increment = (key) => {
    sample[key] = (sample[key] + 1) >>> 0;
  };
  let point = null;
  let pending = false;
  let expected = performance.now() + 2000;
  let lastFrame = performance.now();
  let maxGap = 0;
  const frame = (now) => {
    increment("frames");
    if (document.visibilityState === "visible") maxGap = Math.max(maxGap, now - lastFrame);
    lastFrame = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  for (const [type, key] of [
    ["pointerdown", "pointerDown"],
    ["wheel", "wheel"],
    ["keydown", "keyDown"],
    ["click", "click"],
    ["scroll", "scroll"],
  ]) {
    window.addEventListener(
      type,
      (event) => {
        increment(key);
        if (type === "pointerdown" || type === "wheel") point = [event.clientX, event.clientY];
        queueMicrotask(() => {
          if (event.defaultPrevented) increment("prevented");
        });
      },
      { capture: true, passive: true },
    );
  }
  window.addEventListener(
    "pointermove",
    (event) => {
      point = [event.clientX, event.clientY];
    },
    { passive: true },
  );
  window.addEventListener(
    "gotpointercapture",
    () => {
      sample.pointerCaptured = true;
    },
    true,
  );
  window.addEventListener(
    "lostpointercapture",
    () => {
      sample.pointerCaptured = false;
    },
    true,
  );
  window.addEventListener("error", () => increment("errors"));
  window.addEventListener("unhandledrejection", () => increment("rejections"));
  window.addEventListener(
    "visibilitychange",
    () => {
      lastFrame = performance.now();
      maxGap = 0;
    },
    true,
  );
  const report = () => {
    const now = performance.now();
    sample.lagMs = Math.min(0xffffffff, Math.round(Math.max(0, now - expected)));
    expected = now + 2000;
    sample.frameGapMs = Math.min(0xffffffff, Math.round(maxGap));
    maxGap = 0;
    if (pending || !window.__TAURI_INTERNALS__?.invoke) return;
    sample.visible = document.visibilityState === "visible";
    sample.focused = document.hasFocus();
    const body = document.body;
    sample.bodyPointerBlocked = !!body && getComputedStyle(body).pointerEvents === "none";
    sample.rootInert =
      !!body?.inert ||
      !!document.documentElement?.inert ||
      !!document.getElementById("root")?.closest("[inert]");
    sample.modalCount = Math.min(
      65535,
      document.querySelectorAll('[aria-modal="true"],dialog[open]').length,
    );
    const hit = point ? document.elementFromPoint(...point) : null;
    sample.hitInert = !!hit?.closest("[inert]");
    sample.hitPointerBlocked = !!hit && getComputedStyle(hit).pointerEvents === "none";
    sample.hitOverlay = !!hit && ["fixed", "absolute"].includes(getComputedStyle(hit).position);
    increment("sequence");
    pending = true;
    // One in-flight call even when the native event loop stops; no unbounded IPC queue.
    window.__TAURI_INTERNALS__
      .invoke("diagnostics_heartbeat", { sample: { ...sample } })
      .catch(() => {})
      .finally(() => {
        pending = false;
      });
  };
  setInterval(report, 2000);
  setTimeout(report, 0);
})();
