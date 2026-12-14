/** Preloaded by `run.ts`, which also sets the per-test timeout and starts the dev server the
 * files share (without it, each file starts its own): a server replaced when it goes away, and no
 * browser or page left open after a test, so a crash or a timeout fails only the test it happened
 * in. */
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { closeLeftovers, ensureSuite, startSuite, stopSuite } from "./harness";

beforeAll(startSuite, 180_000);
beforeEach(ensureSuite, 180_000);
afterEach(closeLeftovers);
afterAll(stopSuite);
