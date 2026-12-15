import { effect, onCleanup, signal } from "@stoa/view";
import { recordTelemetry, type TelemetryPlatform } from "./telemetry";

// Sample away from the one-second rotation period. A continuous animation frame loop would
// itself keep WebKit painting, even when the compositor should be turning the ring alone.
const SAMPLE_MS = 317;
const STALL_MS = 1_000;

// The SDK starts after first paint. A ring mounted before then joins when the probe starts.
const probe = signal<{
  watch: (element: Element, animation: Animation) => void;
  identitiesUpdated: () => void;
} | null>(null);

export function identitiesUpdated() {
  probe.peek()?.identitiesUpdated();
}

export function trackSidebarSpinner(element: Element, animation: Animation) {
  effect(() => probe()?.watch(element, animation));
}

interface Sample {
  time: Animation["currentTime"];
  transform: string;
  timeChanged: number;
  transformChanged: number;
}

export function observeSidebarSpinners(platform: TelemetryPlatform) {
  if (platform !== "macos") return;
  const rings = new Map<Element, Animation>();
  const visible = new Map<Element, Sample | null>();
  let identityAt: number | undefined;
  let timer: number | undefined;
  let frame: number | undefined;
  let requested = 0;
  let lastTick = 0;
  let lastReport = 0;
  let stalledAt: number | undefined;

  function report(event: string, now: number, durationMs: number, values: Record<string, number>) {
    recordTelemetry(event, {
      durationMs,
      values: {
        atMs: now,
        count: visible.size,
        active: Number(document.hasFocus()),
        ...(identityAt === undefined ? {} : { ageMs: now - identityAt }),
        ...values,
      },
    });
    lastReport = now;
  }

  function gap(event: string, now: number, duration: number, values: Record<string, number>) {
    if (stalledAt !== undefined) return;
    stalledAt = now - duration;
    report(event, now, duration, values);
  }

  function checkClocks(now: number, frameWaitMs: number) {
    const timerGapMs = now - lastTick;
    const elapsed = Math.max(timerGapMs, frameWaitMs);
    if (elapsed >= STALL_MS) {
      gap(
        timerGapMs >= STALL_MS ? "client.spinner_timer_gap" : "client.spinner_frame_gap",
        now,
        elapsed,
        {
          intervalMs: timerGapMs,
          waitMs: frameWaitMs,
        },
      );
    }
  }

  function sampleFrame() {
    frame = undefined;
    const now = performance.now();
    const frameWaitMs = now - requested;
    checkClocks(now, frameWaitMs);
    // Either callback may run first after a blocked main thread. Consume that gap once.
    if (now - lastTick >= STALL_MS) lastTick = now;
    let moving = true;
    for (const [element, previous] of visible) {
      const spin = rings.get(element);
      if (!spin) continue;
      const time = spin.currentTime;
      const transform = getComputedStyle(element).transform;
      const timeChanged = previous && time === previous.time ? previous.timeChanged : now;
      const transformChanged =
        previous && transform === previous.transform ? previous.transformChanged : now;
      visible.set(element, { time, transform, timeChanged, transformChanged });
      const animationStillMs = now - timeChanged;
      const transformStillMs = now - transformChanged;
      const duration = Math.max(animationStillMs, transformStillMs);
      if (duration >= STALL_MS) {
        moving = false;
        const event =
          animationStillMs < STALL_MS
            ? "client.spinner_transform_still"
            : spin.playState === "paused"
              ? "client.spinner_paused"
              : "client.spinner_clock_still";
        gap(event, now, duration, {
          waitMs: frameWaitMs,
          idleMs: animationStillMs,
          elapsedMs: transformStillMs,
        });
      }
    }
    if (moving && stalledAt !== undefined) {
      report("client.spinner_resumed", now, now - stalledAt, { waitMs: frameWaitMs });
      stalledAt = undefined;
    } else if (moving && now - lastReport >= 60_000) {
      report("client.spinner_sample", now, now - lastReport, { waitMs: frameWaitMs });
    }
  }

  function tick() {
    const now = performance.now();
    checkClocks(now, frame === undefined ? 0 : now - requested);
    lastTick = now;
    if (frame === undefined) {
      requested = now;
      frame = requestAnimationFrame(sampleFrame);
    }
  }

  function updateSampling() {
    if (visible.size && document.visibilityState === "visible") {
      if (timer !== undefined) return;
      lastReport = lastTick = performance.now();
      timer = window.setInterval(tick, SAMPLE_MS);
      tick();
    } else {
      window.clearInterval(timer);
      timer = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      stalledAt = undefined;
      for (const element of visible.keys()) visible.set(element, null);
    }
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting && rings.has(entry.target)) {
        if (!visible.has(entry.target)) visible.set(entry.target, null);
      } else visible.delete(entry.target);
    }
    updateSampling();
  });
  probe.set({
    watch(element, animation) {
      rings.set(element, animation);
      observer.observe(element);
      onCleanup(() => {
        observer.unobserve(element);
        rings.delete(element);
        if (visible.delete(element)) updateSampling();
      });
    },
    identitiesUpdated() {
      identityAt = performance.now();
    },
  });
  document.addEventListener("visibilitychange", updateSampling);
  return () => {
    probe.set(null);
    observer.disconnect();
    document.removeEventListener("visibilitychange", updateSampling);
    visible.clear();
    updateSampling();
  };
}
