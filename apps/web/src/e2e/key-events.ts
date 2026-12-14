type Observer = (daemonId: string | null) => void;

const observers = new Set<Observer>();
const durableObservers = new Set<() => void>();

export function onHostKeysChanged(observer: Observer) {
  observers.add(observer);
  return () => observers.delete(observer);
}

/** A null ID means the existing control connection was re-established. */
export function hostKeysChanged(daemonId: string | null) {
  for (const observer of observers) observer(daemonId);
}

export function onEnrollmentWork(observer: () => void) {
  durableObservers.add(observer);
  return () => durableObservers.delete(observer);
}

export function enrollmentWorkAvailable() {
  for (const observer of durableObservers) observer();
}

/** A trigger while a request is in flight is remembered. Idle work never has a timer. */
export function eventWork(run: () => Promise<void>, retry: (error: unknown) => boolean) {
  let running = false;
  let pending = false;
  let stopped = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function drain() {
    running = true;
    try {
      while (!stopped && pending) {
        pending = false;
        try {
          await run();
          failures = 0;
        } catch (error) {
          if (!stopped && !pending && retry(error)) {
            const delay = Math.min(30_000, 500 * 2 ** Math.min(failures++, 6));
            timer = setTimeout(() => {
              timer = undefined;
              trigger();
            }, delay);
          }
        }
      }
    } finally {
      running = false;
    }
  }

  function trigger() {
    if (stopped) return;
    clearTimeout(timer);
    timer = undefined;
    pending = true;
    if (!running) void drain();
  }
  return {
    trigger,
    dispose() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
