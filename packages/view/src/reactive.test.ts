import { batch, computed, effect, onCleanup, root, scope, signal, untrack } from "./reactive";

test("an effect reruns when a signal it read changes, and not for equal writes", () => {
  const count = signal(1);
  const seen: number[] = [];
  effect(() => {
    seen.push(count());
  });
  count.set(2);
  count.set(2);
  count.update((value) => value + 1);
  expect(seen).toEqual([1, 2, 3]);
});

test("a derived value computes lazily and only when a source really changed", () => {
  const first = signal("a");
  const second = signal("b");
  let runs = 0;
  const joined = computed(() => {
    runs++;
    return first() + second();
  });
  expect(runs).toBe(0);
  expect(joined()).toBe("ab");
  expect(joined()).toBe("ab");
  expect(runs).toBe(1);
  first.set("x");
  expect(runs).toBe(1);
  expect(joined()).toBe("xb");
  expect(runs).toBe(2);
});

test("an effect behind an unchanged derived value does not rerun", () => {
  const count = signal(1);
  const parity = computed(() => count() % 2);
  const seen: number[] = [];
  effect(() => {
    seen.push(parity());
  });
  count.set(3);
  count.set(4);
  expect(seen).toEqual([1, 0]);
});

test("a diamond runs its effect once per write with consistent values", () => {
  const base = signal(1);
  const left = computed(() => base() + 1);
  const right = computed(() => base() * 10);
  const seen: string[] = [];
  effect(() => {
    seen.push(`${left()}/${right()}`);
  });
  base.set(2);
  expect(seen).toEqual(["2/10", "3/20"]);
});

test("a batch applies its writes as one change", () => {
  const first = signal(1);
  const second = signal(1);
  const seen: number[] = [];
  effect(() => {
    seen.push(first() + second());
  });
  batch(() => {
    first.set(2);
    second.set(3);
  });
  expect(seen).toEqual([2, 5]);
});

test("an effect stops following a branch it no longer reads", () => {
  const useA = signal(true);
  const a = signal("a");
  const b = signal("b");
  const seen: string[] = [];
  effect(() => {
    seen.push(useA() ? a() : b());
  });
  useA.set(false);
  a.set("a2");
  b.set("b2");
  expect(seen).toEqual(["a", "b", "b2"]);
});

test("cleanups run before a rerun and on disposal, and nested effects go with their run", () => {
  const outer = signal(0);
  const inner = signal(0);
  const log: string[] = [];
  const dispose = root((dispose) => {
    effect(() => {
      const run = outer();
      onCleanup(() => log.push(`cleanup outer ${run}`));
      effect(() => {
        log.push(`inner ${run}:${inner()}`);
      });
    });
    return dispose;
  });
  inner.set(1);
  outer.set(1);
  inner.set(2);
  dispose();
  inner.set(3);
  expect(log).toEqual([
    "inner 0:0",
    "inner 0:1",
    "cleanup outer 0",
    "inner 1:1",
    "inner 1:2",
    "cleanup outer 1",
  ]);
});

test("a child scope disposes on its own and with its parent", () => {
  const log: string[] = [];
  const disposeRoot = root((dispose) => {
    scope((disposeChild) => {
      onCleanup(() => log.push("child"));
      disposeChild();
    });
    scope(() => onCleanup(() => log.push("second child")));
    return dispose;
  });
  expect(log).toEqual(["child"]);
  disposeRoot();
  expect(log).toEqual(["child", "second child"]);
});

test("untrack reads without subscribing", () => {
  const tracked = signal(0);
  const ignored = signal(0);
  let runs = 0;
  effect(() => {
    tracked();
    untrack(() => ignored());
    runs++;
  });
  ignored.set(1);
  expect(runs).toBe(1);
  tracked.set(1);
  expect(runs).toBe(2);
});

test("a derived value rethrows its error until a source changes", () => {
  const fail = signal(true);
  const value = computed(() => {
    if (fail()) throw new Error("broken");
    return "fine";
  });
  expect(() => value()).toThrow("broken");
  fail.set(false);
  expect(value()).toBe("fine");
});

test("an effect that writes another signal settles in the same flush", () => {
  const source = signal(1);
  const doubled = signal(0);
  const seen: number[] = [];
  effect(() => doubled.set(source() * 2));
  effect(() => {
    seen.push(doubled());
  });
  source.set(5);
  expect(seen).toEqual([2, 10]);
});

describe("catchError", () => {
  test("takes errors thrown while rendering and by later effect runs", async () => {
    const { catchError, effect, root, signal } = await import("./reactive");
    const errors: unknown[] = [];
    const value = signal(1);
    root(() => {
      catchError(
        () => {
          effect(() => {
            if (value() === 2) throw new Error("two");
          });
        },
        (error) => errors.push((error as Error).message),
      );
    });
    expect(errors).toEqual([]);
    value.set(2);
    expect(errors).toEqual(["two"]);
    const synchronous: unknown[] = [];
    root(() =>
      catchError(
        () => {
          throw new Error("now");
        },
        (error) => synchronous.push((error as Error).message),
      ),
    );
    expect(synchronous).toEqual(["now"]);
  });
});
