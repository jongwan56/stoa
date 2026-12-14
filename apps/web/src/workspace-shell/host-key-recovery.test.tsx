// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, api } from "../api";
import * as enrollment from "../e2e/enrollment";
import { keyStore } from "../e2e/key-store";
import {
  connectControl,
  FakeSocket,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P1,
  required,
  stubBrowser,
  stubServer,
  T1,
  terminalPane,
  until,
  W1,
} from "./test-harness";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tab = fixtureTab(T1, W1, [terminalPane(P1)], "Recovered Tab");
const snapshot = (name: string, sequence = 1) =>
  fixtureSnapshot([fixtureWorkspace(W1, name, [tab])], [tab], sequence);

test("the first bootstrap can omit an encrypted Workspace during a 503 and reopen it after retry", async () => {
  stubBrowser();
  stubServer({ snapshot: snapshot("After key retry") });
  const read = required(vi.mocked(keyStore.relayHost).getMockImplementation());
  let visibleKey = false;
  let allowRetry = false;
  vi.mocked(keyStore.relayHost).mockImplementation((id, host) =>
    visibleKey ? read(id, host) : Promise.resolve(undefined),
  );
  vi.mocked(enrollment.syncHostKeys).mockImplementation(async () => {
    if (!allowRetry) throw new ApiError("temporarily unavailable", 503);
    visibleKey = true;
    return "ready";
  });
  const bootstrap = vi.spyOn(api, "bootstrap");
  const view = await mountApp();
  try {
    await until(() => view.container.textContent?.includes("Host 키 확인 중") === true);
    expect(view.container.textContent).not.toContain("After key retry");
    allowRetry = true;
    await until(() => view.container.textContent?.includes("After key retry") === true);
    expect(view.container.textContent).toContain("Recovered Tab");
    expect(bootstrap.mock.calls.length).toBeGreaterThanOrEqual(2);
  } finally {
    await view.unmount();
  }
});

test("a key notification repairs Workspaces encrypted under the next generation when the Host is already ready", async () => {
  stubBrowser();
  const server = stubServer({ snapshot: snapshot("Generation one") });
  const read = required(vi.mocked(keyStore.relayHost).getMockImplementation());
  let allowNewKey = false;
  let newKey = false;
  vi.mocked(keyStore.relayHost).mockImplementation(async (id, host) => {
    const result = await read(id, host);
    const previous = result?.keys[1];
    return result && newKey && previous
      ? { ...result, keys: { ...result.keys, 2: previous } }
      : result;
  });
  vi.mocked(enrollment.syncHostKeys).mockImplementation(async () => {
    if (server.snapshotGeneration === 2) {
      if (!allowNewKey) throw new ApiError("temporarily unavailable", 503);
      newKey = true;
    }
    return "ready";
  });
  const view = await mountApp();
  try {
    await until(() =>
      FakeSocket.instances.some((socket) => new URL(String(socket.url)).pathname === "/ws/client"),
    );
    const control = await connectControl();
    await until(() => view.container.textContent?.includes("Generation one") === true);
    server.snapshotGeneration = 2;
    server.snapshot = snapshot("Generation two", 2);
    control.receive({ type: "snapshotRequired", sequence: 2 });
    await until(() => view.container.textContent?.includes("Generation one") === false);
    expect(view.container.textContent).not.toContain("Generation two");
    allowNewKey = true;
    control.receive({ type: "hostKeysChanged", daemonId: required(server.snapshot.daemons[0]).id });
    await until(() => view.container.textContent?.includes("Generation two") === true);
    expect(view.container.textContent).toContain("Recovered Tab");
  } finally {
    await view.unmount();
  }
});
