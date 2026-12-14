// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { act } from "../test-support/act";
import { PaneServers } from "./pane-servers";

const mocks = vi.hoisted(() => ({ query: vi.fn(), open: vi.fn() }));
vi.mock("../api", () => ({ sealedHostRpc: mocks.query }));
vi.mock("../host-preview", () => ({ openHostLink: mocks.open }));

test("splits share a Host watch and open only their own ports until the last Pane leaves", async () => {
  vi.useFakeTimers();
  const host = signal<string | null>(null);
  const container = document.createElement("div");
  document.body.append(container);
  mocks.query.mockResolvedValueOnce({ first: [5173], other: [8000] }).mockResolvedValue({});
  const dispose = mount(
    () => (
      <>
        <PaneServers host={host} paneId="first" />
        <PaneServers host={host} paneId="second" />
      </>
    ),
    container,
  );
  try {
    expect(mocks.query).not.toHaveBeenCalled();
    await act(() => host.set("host"));
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".pane-servers")).toHaveLength(1);
    await act(() => container.querySelector<HTMLButtonElement>(".pane-servers")?.click());
    const port = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === "localhost:5173",
    );
    expect(document.body.textContent).not.toContain("8000");
    await act(() => port?.click());
    expect(mocks.open).toHaveBeenCalledWith("host", "http://localhost:5173/", "first");
    await vi.advanceTimersByTimeAsync(10000);
    expect(container.querySelector(".pane-servers")).toBeNull();
    await act(() => host.set(null));
    await vi.advanceTimersByTimeAsync(20000);
    expect(mocks.query).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
    container.remove();
    vi.useRealTimers();
  }
});
