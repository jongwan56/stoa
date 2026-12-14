import {
  type Check,
  checks,
  globalTriggers,
  type Lane,
  referenceReadmes,
  unchecked,
} from "./checks";

export interface PlanOptions {
  /** Only the checks that take seconds. */
  fast?: boolean;
  /** Also the slow checks the change calls for. */
  slow?: boolean;
  /** As if every file changed. */
  all?: boolean;
  /** Host platform used to evaluate platform-scoped checks (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Only the checks of this lane, so separate machines can share one plan. */
  lane?: Lane;
}

export interface Plan {
  run: Check[];
  /** Checks the change calls for that the options or platform left out. */
  leftOut: Check[];
  /** Changed files no check covers. */
  uncovered: string[];
}

const globs = new Map<string, Bun.Glob>();

/** Whether a repository path matches a pattern. */
export function matches(pattern: string, file: string): boolean {
  let glob = globs.get(pattern);
  if (!glob) {
    glob = new Bun.Glob(pattern);
    globs.set(pattern, glob);
  }
  return glob.match(file);
}

const matchesAny = (patterns: readonly string[], file: string) =>
  patterns.some((pattern) => matches(pattern, file));

export function platformSupported(
  check: Check,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return !check.platforms || check.platforms.includes(platform);
}

/** The checks a set of changed files calls for, split by what the options run. */
export function plan(changed: string[], options: PlanOptions = {}, from: Check[] = checks): Plan {
  const platform = options.platform ?? process.platform;
  const inputs = changed.filter((file) => !referenceReadmes.has(file));
  const checkAll = options.all === true || inputs.some((file) => matchesAny(globalTriggers, file));
  const affected = from.filter(
    (check) => checkAll || inputs.some((file) => matchesAny(check.inputs, file)),
  );
  const fullWebImage = affected.some((check) => check.id === "web-image-tests");
  const called = (
    fullWebImage ? affected.filter((check) => check.id !== "web-image-deps") : affected
  ).filter((check) => !options.lane || check.lane === options.lane);
  const runs = (check: Check) =>
    platformSupported(check, platform) &&
    (check.cost === "fast" ||
      (check.cost === "test" && !options.fast) ||
      (check.cost === "slow" && options.slow === true && !options.fast));
  const uncovered = changed.filter(
    (file) =>
      !matchesAny(unchecked, file) &&
      !matchesAny(globalTriggers, file) &&
      !from.some((check) => matchesAny(check.inputs, file)),
  );
  return {
    run: called.filter(runs),
    leftOut: called.filter((check) => !runs(check)),
    uncovered,
  };
}
