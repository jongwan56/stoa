import { followTurn, type TurnChange } from "@stoa/agent-core/live-turn";
import {
  agentFixture,
  FIXTURE_PANE,
  fixtureServer,
  paneModelFixture,
} from "@stoa/agent-core/pane-fixtures";
import {
  createPaneModel,
  livePaneModels,
  type PaneModel,
  type TimelinePage,
} from "@stoa/agent-core/pane-model";
import { promptKey } from "@stoa/agent-core/pane-snapshot";
import { type AgentServices, findServices, getServices } from "@stoa/agent-core/services";
import { fixtureTime, rowIds, rows } from "@stoa/agent-core/transcript-fixtures";
import type { TodoEntry } from "@stoa/agent-core/transcript-types";
import { effect, root } from "@stoa/view/reactive";
import { afterEach, describe, expect, test } from "vitest";

const pane = FIXTURE_PANE;
const models: PaneModel[] = [];
afterEach(() => {
  for (const model of models.splice(0)) model.dispose();
});

function open(...args: Parameters<typeof paneModelFixture>) {
  const model = paneModelFixture(...args);
  models.push(model);
  return model;
}

/** Every value `read` takes while `run` changes the model, the first included. */
function watch<T>(read: () => T, run: () => void): T[] {
  const seen: T[] = [];
  root((dispose) => {
    effect(() => {
      seen.push(read());
    });
    run();
    dispose();
  });
  return seen;
}

const page = (fields: Partial<TimelinePage> = {}): TimelinePage => ({
  items: [],
  head: [],
  range: null,
  older: "none",
  newer: false,
  synchronized: true,
  acknowledgedClientMessageIds: [],
  ...fields,
});
const range = (startSeq: number, endSeq: number) => ({ epoch: "record", startSeq, endSeq });
const sent = (id: string, text = id) => rows.user(id, { clientMessageId: id, text });
const task = (status: TodoEntry["status"]): TodoEntry => ({
  id: "lint",
  text: "Fix the lint errors",
  completed: status === "completed",
  status,
});

describe("the conversation a Pane shows", () => {
  test("is cold, then the rows it kept, then the Host's page, which arrives as one change", () => {
    const model = open({ agent: null });
    const conversation = model.conversation(pane);
    expect(conversation.timeline()).toEqual({ status: "cold" });

    conversation.applyStream({ tail: [rows.answer("kept")] });
    expect(conversation.timeline()).toEqual({ status: "painted", items: [rows.answer("kept")] });

    const items = [rows.user("question"), rows.answer("reply")];
    const seen = watch(
      () => conversation.timeline(),
      () => conversation.applyPage(page({ items, range: range(4, 9), older: "available" })),
    );
    expect(seen.slice(1)).toEqual([
      { status: "synced", items, range: range(4, 9), older: "available", newer: "none" },
    ]);
  });

  test("keeps whether older rows exist when a later page does not say", () => {
    const conversation = open().conversation(pane);
    conversation.applyPage(page({ range: range(20, 24), older: "available" }));
    conversation.applyPage(page({ range: range(20, 30), older: "unchanged", newer: true }));
    expect(conversation.timeline()).toMatchObject({
      range: range(20, 30),
      older: "available",
      newer: "available",
    });
  });

  test("takes its task list from the newest list on a page and ignores an equal one", () => {
    const conversation = open().conversation(pane);
    const pending = rows.todo("pending", [task("pending")], { type: "created", count: 1 });
    const done = rows.todo("done", [task("completed")], { type: "completed", task: "lint" });
    conversation.applyPage(page({ items: [pending, done] }));
    expect(conversation.tasks()).toEqual([task("completed")]);

    const seen = watch(
      () => conversation.tasks(),
      () => {
        conversation.applyStream({ taskSnapshot: [task("completed")] });
        conversation.applyStream({ taskSnapshot: [task("in_progress")] });
      },
    );
    expect(seen).toEqual([[task("completed")], [task("in_progress")]]);
  });

  test("recalls the user's own prompts newest first, without blanks, peers or repeats", () => {
    const peer = rows.user("peer", { text: "Looks good", sender: { kind: "agent", name: "Bot" } });
    const conversation = open({
      rows: [rows.user("read", { text: "Read the file" }), rows.user("a", { text: "Run tests" })],
      head: [rows.user("b", { text: "Run tests" }), peer, rows.user("blank", { text: " " })],
    }).conversation(pane);
    expect(conversation.sentMessages()).toEqual(["Run tests", "Read the file"]);
    conversation.applyStream({ head: [rows.user("c", { text: "Fix imports" })] });
    expect(conversation.sentMessages()).toEqual(["Fix imports", "Run tests", "Read the file"]);
  });

  test("shows only its own agent's questions and approvals", () => {
    const model = open();
    const request = (id: string) =>
      ({ id, provider: "codex", kind: "tool", name: "Shell" }) as const;
    const pending = (agentId: string, id: string) => {
      const key = promptKey(agentId, request(id));
      return [key, { key, agentId, request: request(id) }] as const;
    };
    model.setPermissions(new Map([pending(pane, "mine"), pending("other", "theirs")]));
    expect([...model.conversation(pane).permissions().keys()]).toEqual([`${pane}:mine`]);
    expect(model.conversation("nobody").permissions().size).toBe(0);
  });
});

describe("a prompt the Composer sends", () => {
  test("appears with the turn busy in the same change", () => {
    const model = open();
    const conversation = model.conversation(pane);
    const seen = watch(
      () => ({ busy: conversation.turn().running, rows: rowIds(conversation.tail()) }),
      () => model.submissions.begin(pane, sent("prompt")),
    );
    expect(seen).toEqual([
      { busy: false, rows: [] },
      { busy: true, rows: ["prompt"] },
    ]);
  });

  test("needs its client id and cannot be sent twice", () => {
    const model = open();
    expect(() => model.submissions.begin(pane, rows.user("no-id"))).toThrow("client id");
    model.submissions.begin(pane, sent("once"));
    expect(() => model.submissions.begin(pane, sent("once"))).toThrow();
  });

  test("leaves the conversation when the Host refuses it, unless the record already shows it", () => {
    const model = open({ rows: [rows.answer("earlier")] });
    const conversation = model.conversation(pane);
    model.submissions.begin(pane, sent("refused"));
    expect(model.submissions.reject(pane, "refused")).toBe("rejected");
    expect(rowIds(conversation.tail())).toEqual(["earlier"]);

    model.submissions.begin(pane, sent("recorded"));
    conversation.applyStream({ acknowledgedClientMessageIds: ["recorded"] });
    expect(model.submissions.reject(pane, "recorded")).toBe("accepted");
    expect(rowIds(conversation.tail())).toEqual(["earlier", "recorded"]);
    expect(model.submissions.reject(pane, "never-sent")).toBe("unknown");
    expect(conversation.turn().running).toBe(false);
  });

  test("goes into the live head while the agent is still writing", () => {
    const writing = rows.answer("writing");
    const model = open({ rows: [], head: [writing] });
    model.submissions.begin(pane, sent("next"));
    expect(rowIds(model.conversation(pane).head())).toEqual(["writing", "next"]);
    expect(model.conversation(pane).tail()).toEqual([]);
  });

  test("keeps the turn busy until the record shows it, in every order the Host answers", () => {
    const turn = { turnId: "turn", startedAt: fixtureTime() };
    const steps: Record<string, (model: PaneModel) => void> = {
      accepted: (model) => model.submissions.accept(pane, "prompt"),
      recorded: (model) =>
        model.conversation(pane).applyStream({ acknowledgedClientMessageIds: ["prompt"] }),
      streamOpened: (model) => live(model, { kind: "started", turn }),
      streamClosed: (model) => live(model, { kind: "ended", turnId: "turn" }),
      reportedRunning: (model) => live(model, { kind: "reported", current: turn }),
      reportedIdle: (model) => live(model, { kind: "reported", current: null }),
    };
    const failures: string[] = [];
    let orders = 0;
    for (const order of permutations(Object.keys(steps))) {
      orders++;
      const model = createPaneModel(fixtureServer());
      model.setAgents(new Map([[pane, agentFixture()]]));
      model.submissions.begin(pane, sent("prompt"));
      let recorded = false;
      for (const step of order) {
        steps[step]?.(model);
        recorded ||= step === "recorded";
        if (!recorded && !model.conversation(pane).turn().running)
          failures.push(`${order.join(", ")}: idle after ${step}`);
      }
      steps.accepted?.(model);
      steps.recorded?.(model);
      live(model, { kind: "ended", turnId: "turn" }, { kind: "reported", current: null });
      if (model.conversation(pane).turn().running) failures.push(`${order.join(", ")}: busy`);
      model.dispose();
    }
    expect(orders).toBe(720);
    expect(failures).toEqual([]);
  });

  test("of a new agent appears in the Pane that then shows the agent, not in its draft's", () => {
    const draft = open({ paneId: "draft", agent: null });
    const first = sent("first", "Fix the login redirect");
    draft.handOffFirstPrompt(pane, first);
    expect(draft.conversation(pane).tail()).toEqual([]);

    const shown = open({ agent: null });
    expect(shown.conversation(pane).tail()).toEqual([first]);
    expect(shown.conversation(pane).submissions()).toEqual([]);
    // Taken once: a later Pane of the same agent starts from the Host's record.
    expect(open({ paneId: "later", agent: null }).conversation(pane).tail()).toEqual([]);
  });

  test("of a new agent joins a Pane that already shows the agent", () => {
    const shown = open({ agent: null, rows: [] });
    const draft = open({ paneId: "draft", agent: null });
    const first = sent("first");
    draft.handOffFirstPrompt(pane, first);
    draft.handOffFirstPrompt(pane, first);
    expect(shown.conversation(pane).tail()).toEqual([first]);
  });
});

function live(model: PaneModel, ...changes: TurnChange[]) {
  model.putAgent(pane, (agent) =>
    agent ? { ...agent, turn: changes.reduce(followTurn, agent.turn) } : agent,
  );
}

function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) {
    yield [...items];
    return;
  }
  for (const [index, item] of items.entries()) {
    const rest = items.filter((_, other) => other !== index);
    for (const tail of permutations(rest)) yield [item, ...tail];
  }
}

describe("a Pane model", () => {
  test("queues prompts per agent", () => {
    const model = open();
    const prompt = { id: "later", text: "Then run the tests", attachments: [] };
    model.queue.write((queues) => new Map(queues).set(pane, [prompt]));
    expect(model.queue.read(pane)).toEqual([prompt]);
    expect(model.conversation(pane).queued()).toEqual([prompt]);
    expect(model.queue.read("other")).toEqual([]);
  });

  test("changes one agent without touching the others", () => {
    const model = open();
    const other = agentFixture({ title: "Other" }, "other");
    model.putAgent("other", () => other);
    model.putAgent(pane, (agent) => agent && { ...agent, title: "Renamed" });
    model.putAgent("missing", (agent) => agent);
    expect(model.agent(pane)?.title).toBe("Renamed");
    expect(model.agent("other")).toBe(other);
    expect([...model.agents().keys()]).toEqual([pane, "other"]);
  });

  test("belongs to one Pane: another Pane's model shares nothing with it", () => {
    const first = open({ rows: [rows.answer("first")] });
    const second = open({ paneId: "second", rows: [rows.answer("second")] });
    expect(rowIds(first.conversation(pane).tail())).toEqual(["first"]);
    expect(rowIds(second.conversation("second").tail())).toEqual(["second"]);
    expect(second.agent(pane)).toBeUndefined();
  });

  test("lets go of everything when disposed", () => {
    const model = open({ rows: [rows.answer("kept")], features: { fsEntryOps: true } });
    model.hostLabel.set("Studio");
    model.queue.write(() => new Map([[pane, [{ id: "q", text: "queued", attachments: [] }]]]));
    expect([...livePaneModels()]).toContain(model);
    model.dispose();
    expect([...livePaneModels()]).not.toContain(model);
    expect(model.heldRows().flat()).toEqual([]);
    expect(model.conversation(pane).timeline()).toEqual({ status: "cold" });
    expect(model.agents().size).toBe(0);
    expect(model.queues().size).toBe(0);
    expect(model.client()).toBeNull();
    expect(model.features()).toBeNull();
    expect(model.hostLabel()).toBeUndefined();
  });

  test("keeps how its channel stands, and once it was ready", () => {
    const model = open();
    const seen: unknown[] = [];
    const stop = root((dispose) => {
      effect(() => {
        seen.push(model.link().state);
      });
      return dispose;
    });
    expect(model.link()).toMatchObject({ open: false, ready: false, everReady: false });
    model.setLink({ open: true, state: "idle" });
    model.setLink({ ready: true, metadata: { provider: "codex", cwd: "/repo" } });
    model.setLink({ ready: false, state: "recovering", error: "Lost", errorCode: "gone" });
    expect(model.link()).toEqual({
      open: true,
      ready: false,
      everReady: true,
      state: "recovering",
      metadata: { provider: "codex", cwd: "/repo" },
      error: "Lost",
      errorCode: "gone",
    });
    // Writing what the model already has changes nothing a screen reads.
    const before = model.link();
    model.setLink({ state: "recovering", open: true });
    expect(model.link()).toBe(before);
    stop();
    expect(seen).toEqual(["recovering", "idle", "idle", "recovering"]);
    model.dispose();
    expect(model.link()).toMatchObject({ open: false, everReady: false, error: null });
  });

  test("is where its Stoa services are found while it is mounted", () => {
    const model = open();
    const services = { notify() {} } as unknown as AgentServices;
    expect(findServices(fixtureServer())).toBeNull();
    model.setServices(services);
    expect(findServices(fixtureServer())).toBe(services);
    expect(getServices(fixtureServer())).toBe(services);
    expect(findServices(fixtureServer("other"))).toBeNull();
    model.dispose();
    expect(findServices(fixtureServer())).toBeNull();
    expect(() => getServices(fixtureServer())).toThrow("연결이 종료");
  });
});
