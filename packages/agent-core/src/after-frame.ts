type Cancel = () => void;
export type ScheduleAfterFrame = (callback: () => void) => Cancel;

const scheduleAfterFrame: ScheduleAfterFrame = (task) => {
  if (typeof window === "undefined" || !window.requestAnimationFrame) {
    let active = true;
    queueMicrotask(() => {
      if (active) task();
    });
    return () => {
      active = false;
    };
  }

  let timer: number | undefined;
  const frame = window.requestAnimationFrame(() => {
    timer = window.setTimeout(task, 0);
  });
  return () => {
    window.cancelAnimationFrame(frame);
    if (timer !== undefined) window.clearTimeout(timer);
  };
};

export function publishAfterFrame<Value>(
  publish: (value: Value) => void,
  schedule: ScheduleAfterFrame = scheduleAfterFrame,
) {
  let pending: { value: Value; release?: Cancel } | undefined;

  function take() {
    const next = pending;
    pending = undefined;
    next?.release?.();
    return next;
  }

  return {
    stage(value: Value) {
      if (pending) {
        pending.value = value;
        return;
      }
      const current: { value: Value; release?: Cancel } = { value };
      pending = current;
      current.release = schedule(() => {
        if (pending !== current) return;
        pending = undefined;
        publish(current.value);
      });
    },
    flush() {
      const current = take();
      if (current) publish(current.value);
    },
    cancel() {
      take();
    },
  };
}
