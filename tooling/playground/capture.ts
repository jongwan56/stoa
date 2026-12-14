/**
 * Captures the development fixture routes in light and dark on the desktop, tablet and phone
 * profiles of the Agent Pane browser suite, with the on-screen keyboard open on the touch profiles
 * where a scene asks for it, so visual changes can be compared side by side and pixel by pixel.
 * Requires a running Web dev server (`mise run playground` or `mise run web:dev`) and a Playwright
 * Chromium (`bunx playwright-core install chromium`).
 *
 * Two captures of the same code come out pixel-identical: fixture pages run on a wall clock that
 * starts at the same instant, and each capture waits for a still frame with the clock stopped,
 * endless animations held at their start and the text caret hidden. What still varies between
 * repeated captures of the same code becomes the label's noise mask, which comparisons set apart
 * from real changes.
 *
 * Output goes to `.qa/captures/<label>/` by default (git-ignored; override with `--output`).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, type Locator, type Page } from "playwright-core";
import { featureLabel } from "../../apps/web/src/agent/agent-controls/feature-labels";
import {
  CLAUDE_AGENT,
  CODEX_AGENT,
  FIXTURE_CONTROLS,
  FIXTURE_STATES,
} from "../../apps/web/src/components/agent-fixture-states";
import { text } from "../browser-text";
import { runSummaryLabel } from "../../packages/agent-core/src/tool-calls/detail-level/overview/label";
import {
  type RunSummary,
  summarizeRun,
} from "../../packages/agent-core/src/tool-calls/detail-level/overview/model";
import { toolCallCard } from "../../packages/agent-core/src/tool-card-data";
import { contextOptions, Fixture, PROFILES, type Profile } from "../agent-ui-browser/harness";
import { playgroundInvite } from "./invite";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { values: options } = parseArgs({
  options: {
    base: { type: "string" },
    label: { type: "string", default: new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-") },
    only: { type: "string" },
    // Earlier label to place beside each capture and diff against, e.g. `baseline`.
    compare: { type: "string" },
    // Playground root whose development Daemon invites the browser for the live scenes.
    root: { type: "string" },
    // Capture every scene a second time into `repeat/`; what differs between the two passes
    // becomes this label's noise mask.
    repeat: { type: "boolean", default: false },
    // Earlier labels of the same code, e.g. `before-2`; what differs from them joins the mask.
    noise: { type: "string" },
    // Directory where `<label>/` captures and comparisons are written (git-ignored by default).
    output: { type: "string" },
    // Keep this label's captures and only rebuild its noise mask, diffs and sheet.
    "skip-capture": { type: "boolean", default: false },
  },
});

type ProfileName = Profile["name"];
type Scene = {
  name: string;
  path: string;
  /** The profiles that show this scene; all by default. */
  profiles?: ProfileName[];
  live?: boolean;
  /** Also capture the touch profiles with the on-screen keyboard open over the composer. */
  keyboard?: boolean;
  /** Brings the page into the scene's state, as its user would. */
  prepare?: (fixture: Fixture) => Promise<void>;
};

const agent = (state: string) => `/?agentFixtures=stoa&state=${state}`;
const TOUCH: ProfileName[] = ["tablet", "phone"];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Match a localized label whose displayed value varies with the current fixture state. */
function labelWithValue(key: string, slot: string): RegExp {
  const marker = "{{value}}";
  const [before, after] = text(key, { [slot]: marker }).split(marker);
  if (before === undefined || after === undefined)
    throw new Error(`Missing ${slot} slot in ${key}`);
  return new RegExp(`^${escapeRegExp(before)}.*${escapeRegExp(after)}$`);
}

const modelControl = labelWithValue("modelSelector.selectedModel", "model");
const modeControl = labelWithValue("agentControls.mode.selectWithValue", "value");
const thinkingControl = labelWithValue("agentControls.thinking.selectWithValue", "value");
const contextMeter = labelWithValue("contextWindow.accessibility", "percentage");
const chatDisplay = text("settings.general.chatDisplay.label");
const collapseToolCalls = text("settings.general.chatDisplay.options.collapseToolCalls");

function workSummary(counts: Partial<RunSummary>): string {
  const { label, failureLabel } = runSummaryLabel({ ...summarizeRun([]), ...counts });
  return failureLabel ? `${label} · ${failureLabel}` : label;
}

const controlFixture = FIXTURE_STATES.controls;
if (!controlFixture) throw new Error("Missing controls fixture");
const controlConversation = controlFixture.conversation();

function fixtureFeature(key: string) {
  const control = controlConversation.controls.find((option) => option.key === key);
  if (!control) throw new Error(`Missing fixture feature ${key}`);
  return featureLabel(controlConversation.agent.provider, control);
}

function fixtureTool(state: string, callId: string): string {
  const row = FIXTURE_STATES[state]
    ?.conversation()
    .rows.find(({ item }) => item.type === "tool_call" && item.callId === callId);
  if (row?.item.type !== "tool_call") throw new Error(`Missing ${state} tool call ${callId}`);
  const { name, status, detail, error, metadata } = row.item;
  const card = toolCallCard({ toolName: name, status, detail, error, metadata, cwd: "/fixture" });
  return [card.name, card.summary, status === "failed" ? text("toolCallGroup.failed") : undefined]
    .filter(Boolean)
    .join(" ");
}

/** Types into the composer as the profile's user does. */
async function type(fixture: Fixture, text: string) {
  await fixture.press(fixture.composer());
  await fixture.page.keyboard.type(text);
}

/** Replaces the composer's draft, which earlier scenes may have left, with three lines. */
async function longDraft(fixture: Fixture) {
  await fixture.composer().fill("");
  await type(fixture, "첫 줄");
  for (const line of ["둘째 줄", "셋째 줄"]) {
    await fixture.page.keyboard.press("Shift+Enter");
    await fixture.page.keyboard.type(line);
  }
}

/** Opens the tools state's finished turn, which the original folds into a summary row. */
async function openTurn(fixture: Fixture) {
  await fixture.press(
    fixture.page.getByRole("button", {
      name: workSummary({ editedFileCount: 2, commandCount: 1, readFileCount: 1 }),
    }),
  );
  await fixture.page.getByRole("button", { name: fixtureTool("tools", "fixture-edit") }).waitFor();
}

/** Shows a sent message's or answer's hover actions on a mouse profile. */
async function reach(fixture: Fixture, text: string) {
  const line = fixture.page.getByText(text);
  await line.waitFor();
  if (!fixture.touch) await line.hover();
}

/** Points at `control` and waits for its tooltip; the capture waits for it to come to rest. */
async function tip(fixture: Fixture, control: Locator) {
  await control.hover();
  await fixture.page.getByRole("tooltip").waitFor();
}

/** The Pane's find shortcut on the browser's platform, as the Host reads it. */
async function findShortcut({ page }: Fixture) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  return mac ? "Meta+f" : "Control+f";
}

/** Waits for the menu or sheet holding `name` to appear; the capture waits for it to stop. */
async function menuOpen(fixture: Fixture, name: string | RegExp) {
  await fixture.page.getByRole("menuitem", { name }).waitFor();
}

/** Opens the list of a composer control: in the toolbar, or on the phone, from its row in the
 * model sheet the composer folds its controls into. */
async function listControl(fixture: Fixture, name: string | RegExp) {
  const { page } = fixture;
  if (fixture.profile.name === "phone") {
    await fixture.press(page.getByRole("button", { name: modelControl }).first());
    await page.getByPlaceholder(text("modelSelector.searchPlaceholder")).waitFor();
    await fixture.pressSettled(page.getByRole("button", { name }).last());
    return;
  }
  await fixture.press(page.getByRole("button", { name }));
}

/** Keeps the Agent Pane `width` pixels wide, as a split Tab does, so its toolbar folds. */
async function narrowPane({ page }: Fixture, width: number) {
  await page.addStyleTag({
    content: `[data-agent-root] { width: ${width}px !important; max-width: ${width}px !important; }`,
  });
}

/** Opens a viewer's toolbar: on touch screens by touching the image, else by pointing at it. */
async function showViewerControls(fixture: Fixture, image: Locator) {
  const { page } = fixture;
  const target = fixture.touch
    ? image
    : page.getByRole("dialog").getByRole("button", { name: text("message.diagram.zoomIn") });
  // The viewer may still be settling into place as it opens.
  await fixture.settled(target);
  const box = await target.boundingBox();
  if (!box) throw new Error("The viewer has no box");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (fixture.touch) await page.touchscreen.tap(x, y);
  else await page.mouse.move(x, y);
}

const scenes: Scene[] = [
  { name: "agent-conversation", path: agent("conversation"), keyboard: true },
  {
    name: "agent-conversation-scrolled",
    path: agent("conversation"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.").waitFor();
      await page.waitForTimeout(500);
      if (fixture.touch)
        await fixture.cdp.send("Input.synthesizeScrollGesture", {
          x: fixture.profile.width / 2,
          y: fixture.profile.height / 2,
          yDistance: 1200,
          gestureSourceType: "touch",
          speed: 2400,
        });
      else {
        await page.mouse.move(fixture.profile.width / 2, fixture.profile.height / 2);
        await page.mouse.wheel(0, -1200);
      }
      await page.getByRole("button", { name: text("agentStream.scrollToBottom") }).waitFor();
    },
  },
  { name: "agent-tools", path: agent("tools") },
  { name: "agent-turn-outcomes", path: agent("turn-outcomes"), profiles: ["desktop", "phone"] },
  {
    name: "agent-tools-expanded",
    path: agent("tools"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await openTurn(fixture);
      if (fixture.profile.name === "phone") {
        // The compact layout opens a tool's details in a sheet.
        await fixture.press(
          page.getByRole("button", { name: fixtureTool("tools", "fixture-edit") }),
        );
        await page.getByText("+export const retries = 5;", { exact: true }).waitFor();
        return;
      }
      for (const id of ["fixture-bash", "fixture-read", "fixture-edit", "fixture-write"])
        await fixture.press(page.getByRole("button", { name: fixtureTool("tools", id) }));
      const edit = page.getByText("+export const retries = 5;", { exact: true });
      await fixture.settled(edit);
      await edit.evaluate((line) => line.scrollIntoView({ block: "nearest" }));
    },
  },
  {
    name: "agent-rows",
    path: agent("rows"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(
        page.getByRole("button", {
          name: workSummary({
            commandCount: 1,
            searchCount: 1,
            otherToolCount: 4,
            failedCallCount: 1,
          }),
        }),
      );
      if (fixture.profile.name === "phone") {
        // The compact layout opens a tool's details in a sheet.
        await fixture.press(page.getByRole("button", { name: fixtureTool("rows", "rows-lint") }));
        await page.getByText("Command failed with exit code 1", { exact: true }).waitFor();
        return;
      }
      for (const name of [
        fixtureTool("rows", "rows-lint"),
        fixtureTool("rows", "rows-search"),
        fixtureTool("rows", "rows-fetch"),
        fixtureTool("rows", "rows-mcp"),
        text("message.todo.activity.created", { count: 2 }),
      ])
        await fixture.press(page.getByRole("button", { name }));
    },
  },
  { name: "agent-long-answer", path: agent("long-answer") },
  { name: "agent-approval", path: agent("approval") },
  { name: "agent-questions", path: agent("questions"), keyboard: true },
  { name: "agent-plan", path: agent("plan") },
  {
    name: "agent-reasoning",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", { name: text("message.reasoning.title"), exact: true }),
      );
    },
  },
  { name: "agent-tracks", path: agent("tracks") },
  { name: "agent-track-expanded", path: agent("background-commands") },
  {
    name: "agent-track-collapsed",
    path: agent("background-commands"),
    prepare: async (fixture) => {
      const finished = fixture.page.getByRole("button", {
        name: FIXTURE_CONTROLS.finishBackgroundCommand,
      });
      await fixture.page
        .getByRole("button", { name: text("backgroundCommands.count", { count: 2 }) })
        .waitFor();
      await fixture.press(finished);
      await fixture.page
        .getByRole("button", { name: text("backgroundCommands.count", { count: 1 }) })
        .waitFor();
      await fixture.press(finished);
      await fixture.page.getByTestId("composer-track-scroll").waitFor({ state: "detached" });
    },
  },
  {
    name: "agent-tracks-subagents",
    path: agent("tracks"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", {
          name: text("subagents.pillLabelWorking", { count: 1 }),
        }),
      );
      await menuOpen(fixture, /^키보드 레이아웃 분석/);
    },
  },
  {
    name: "agent-tracks-tasks",
    path: agent("tracks"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", {
          name: text("message.todo.tasksProgress", { completed: 1, total: 3 }),
        }),
      );
      await fixture.page.getByText("테스트 실패 원인을 조사하는 중").waitFor();
    },
  },
  { name: "agent-tracks-many", path: agent("tracks-many") },
  {
    name: "agent-tracks-many-subagents",
    path: agent("tracks-many"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", {
          name: [
            text("subagents.pillLabelFailed", { count: 1 }),
            text("subagents.pillLabelWorking", { count: 2 }),
          ].join(", "),
        }),
      );
      await menuOpen(fixture, "레이아웃 전환 코드 찾기");
    },
  },
  {
    name: "agent-tracks-many-narrow",
    path: agent("tracks-many"),
    prepare: async (fixture) => {
      await narrowPane(fixture, 240);
    },
  },
  { name: "agent-subagent", path: agent("subagent") },
  { name: "agent-image", path: agent("image") },
  { name: "agent-markdown", path: agent("markdown") },
  { name: "agent-markdown-elements", path: agent("markdown-elements") },
  ...(
    [
      ["agent-markdown-elements-top", { name: "알림 설계", level: 1 }],
      ["agent-markdown-elements-middle", { name: "끝난 작업" }],
    ] as const
  ).map(
    ([name, target]): Scene => ({
      name,
      path: agent("markdown-elements"),
      prepare: async ({ page }) => {
        const element =
          "level" in target
            ? page.getByRole("heading", target)
            : page.getByText(target.name, { exact: true });
        await element.evaluate((node) => node.scrollIntoView({ block: "start" }));
      },
    }),
  ),
  {
    name: "agent-code-expanded",
    path: agent("code"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(
        page.getByRole("button", { name: workSummary({ editedFileCount: 1, readFileCount: 1 }) }),
      );
      if (fixture.profile.name === "phone") {
        // The compact layout opens a tool's details in a sheet.
        await fixture.press(page.getByRole("button", { name: fixtureTool("code", "code-edit") }));
        await page.getByText("@@ -98,3 +98,3 @@", { exact: true }).waitFor();
        return;
      }
      for (const id of ["code-read", "code-edit"])
        await fixture.press(page.getByRole("button", { name: fixtureTool("code", id) }));
      await page.getByText("@@ -98,3 +98,3 @@", { exact: true }).scrollIntoViewIfNeeded();
    },
  },
  { name: "agent-question-preview", path: agent("question-preview") },
  { name: "agent-question-text", path: agent("question-text") },
  { name: "agent-question-optional", path: agent("question-optional") },
  { name: "agent-approvals", path: agent("approvals") },
  { name: "agent-provider-approvals", path: agent("provider-approvals") },
  { name: "agent-acp-tools", path: agent("acp-tools"), profiles: ["desktop", "phone"] },
  {
    name: "agent-unsupported",
    path: agent("unsupported"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", {
          name: text("agentStream.unsupported.item", { kind: "system/notification" }),
        }),
      );
    },
  },
  {
    name: "agent-retry",
    path: agent("retry"),
    prepare: async ({ page }) => {
      await page
        .getByText(text("agentStream.retry.apiErrorStatus", { status: 529 }), { exact: true })
        .waitFor();
    },
  },
  { name: "agent-reconnect", path: agent("reconnect") },
  { name: "agent-usage-warning", path: agent("usage-warning") },
  { name: "agent-warnings", path: agent("warnings") },
  {
    name: "agent-warnings-panel",
    path: agent("warnings"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", {
          name: text("agentStream.warnings.count", { count: 13 }),
        }),
      );
      await fixture.page.getByText("MCP · slow").waitFor();
    },
  },
  {
    name: "agent-plan-outcomes",
    path: agent("plan-outcomes"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", { name: workSummary({ otherToolCount: 4 }) }),
      );
      await fixture.page
        .getByRole("button", { name: text("agentStream.permission.approvedPlan") })
        .waitFor();
    },
  },
  { name: "agent-archived", path: agent("archived") },
  { name: "agent-archived-empty", path: agent("archived-empty") },
  { name: "agent-running", path: agent("running"), keyboard: true },
  // Before agent-queue, whose queued message keeps the stop control from this context's Pane.
  {
    name: "agent-tooltip-shortcut",
    path: agent("running"),
    profiles: ["desktop"],
    prepare: async (fixture) => {
      await tip(
        fixture,
        fixture.page.getByRole("button", { name: text("composer.input.interruptAgent") }),
      );
    },
  },
  {
    name: "agent-queue",
    path: agent("running"),
    profiles: ["desktop"],
    prepare: async (fixture) => {
      await type(fixture, "다음에 할 일");
      await fixture.page.keyboard.press("Control+Enter");
      await fixture.page
        .getByRole("button", { name: text("composer.attachments.sendQueuedMessageNow") })
        .waitFor();
    },
  },
  { name: "agent-readonly", path: agent("readonly") },
  { name: "agent-draft", path: agent("draft"), keyboard: true },
  { name: "agent-file", path: agent("file") },
  {
    name: "agent-files-error",
    path: agent("files"),
    prepare: async (fixture) => {
      // Before the scenes that open folders: a refresh then lists the root alone, which fails.
      const { page } = fixture;
      await page.getByText("docs", { exact: true }).waitFor();
      await fixture.press(page.getByRole("button", { name: FIXTURE_CONTROLS.failListing }));
      await fixture.press(
        page.getByRole("button", { name: text("workspace.fileExplorer.actions.refresh") }),
      );
      await page.getByText(text("workspace.fileExplorer.actions.retry"), { exact: true }).waitFor();
    },
  },
  {
    name: "agent-files",
    path: agent("files"),
    prepare: async (fixture) => {
      await fixture.press(fixture.page.getByText("docs", { exact: true }));
      await fixture.page.getByText("retries.md", { exact: true }).waitFor();
    },
  },
  {
    name: "agent-files-menu",
    path: agent("files"),
    prepare: async (fixture) => {
      const row = await fixture.page.getByText("sample.md", { exact: true }).boundingBox();
      if (!row) throw new Error("sample.md has no row");
      await fixture.page.mouse.click(row.x + 10, row.y + row.height / 2, { button: "right" });
      await menuOpen(fixture, text("workspace.fileActions.delete"));
    },
  },
  {
    name: "agent-files-new",
    path: agent("files"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", {
          name: text("workspace.fileActions.newFolder"),
          exact: true,
        }),
      );
      await fixture.page
        .getByRole("textbox", { name: text("workspace.fileExplorer.draft.folderPlaceholder") })
        .waitFor();
    },
  },
  {
    name: "agent-files-large",
    path: agent("files&explorer=large"),
    prepare: async (fixture) => {
      await fixture.press(fixture.page.getByText("logs", { exact: true }));
      await fixture.page.getByText("run-0001.log", { exact: true }).waitFor();
    },
  },
  {
    name: "agent-files-empty",
    path: agent("files&explorer=empty"),
    prepare: async ({ page }) => {
      await page.getByText(text("workspace.fileExplorer.empty.noFiles"), { exact: true }).waitFor();
    },
  },
  {
    name: "agent-files-loading",
    path: agent("files&listing=held"),
    prepare: async ({ page }) => {
      await page
        .getByText(text("workspace.fileExplorer.states.loading"), { exact: true })
        .waitFor();
    },
  },
  {
    name: "agent-file-preview",
    path: agent("files"),
    prepare: async (fixture) => {
      await fixture.press(fixture.page.getByText("sample.md", { exact: true }));
      await fixture.page.getByRole("heading", { name: "원본 파일 화면" }).waitFor();
    },
  },
  {
    name: "agent-file-conflict",
    path: agent("file"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(page.getByRole("button", { name: FIXTURE_CONTROLS.refuseWrites }));
      await fixture.press(page.getByText("export const retries = 3;"));
      await page.keyboard.press("End");
      await page.keyboard.type(" // 내 편집");
      await page.getByText(text("panels.file.editor.saveFailed"), { exact: true }).waitFor();
      await fixture.press(page.getByRole("button", { name: FIXTURE_CONTROLS.changeOnDisk }));
      await page.getByRole("button", { name: text("panels.file.editor.overwrite") }).waitFor();
    },
  },
  {
    name: "agent-file-html",
    path: agent("file&file=preview%2Fplan.html"),
    prepare: async ({ page }) => {
      await page
        .frameLocator(`iframe[title="${text("panes.htmlPreview")}"]`)
        .frameLocator("iframe#artifact")
        .getByRole("heading", { name: "계획 페이지" })
        .waitFor();
    },
  },
  {
    name: "agent-file-image",
    path: agent("file&file=preview%2Fmark.png"),
    prepare: async ({ page }) => {
      await page
        .getByRole("button", { name: text("message.diagram.zoomIn") })
        .waitFor({ state: "attached" });
    },
  },
  {
    name: "agent-file-readonly",
    path: agent("file&file=preview%2Flarge.log"),
    prepare: async ({ page }) => {
      await page.getByText("line 1 of the log", { exact: true }).waitFor();
    },
  },
  {
    name: "agent-file-find",
    path: agent("file"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(page.getByText("export const retries = 3;"));
      await page.keyboard.press(await findShortcut(fixture));
      await page.getByRole("textbox", { name: text("paneFind.placeholder") }).waitFor();
      await page.keyboard.type("retries");
      await page
        .getByRole("status", { name: text("paneFind.matches") })
        .getByText(text("paneFind.position", { current: 1, total: 1 }))
        .waitFor();
      await fixture.press(page.getByRole("button", { name: text("paneFind.toggleReplace") }));
      await page.getByRole("button", { name: text("paneFind.replaceAll") }).waitFor();
    },
  },
  {
    name: "agent-chat-find",
    path: agent("tools"),
    profiles: ["desktop"],
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(fixture.composer());
      await page.keyboard.press(await findShortcut(fixture));
      await page.getByRole("textbox", { name: text("paneFind.placeholder") }).waitFor();
      await page.keyboard.type("재시도");
      await page
        .getByRole("status", { name: text("paneFind.matches") })
        .getByText(text("paneFind.position", { current: 1, total: 3 }))
        .waitFor();
    },
  },
  {
    name: "agent-diagram-toolbar",
    path: agent("markdown"),
    prepare: async (fixture) => {
      const diagram = fixture.page.getByRole("img", {
        name: text("message.diagram.diagram"),
        exact: true,
      });
      await diagram.scrollIntoViewIfNeeded();
      const box = await diagram.boundingBox();
      if (!box) throw new Error("The diagram has no box");
      // The toolbar shows while a pointer is over the diagram, and after a touch on it.
      const corner = { position: { x: 8, y: box.height - 8 } };
      if (fixture.touch) await diagram.tap(corner);
      else await diagram.hover(corner);
      await fixture.page.getByRole("button", { name: text("message.diagram.zoomIn") }).waitFor();
    },
  },
  { name: "agent-messages", path: agent("messages") },
  {
    name: "agent-messages-expanded",
    path: agent("messages"),
    prepare: async (fixture) => {
      await fixture.press(fixture.page.getByRole("button", { name: text("turnSummary.showMore") }));
      await fixture.page.getByRole("button", { name: text("turnSummary.showLess") }).waitFor();
    },
  },
  { name: "agent-settings", path: agent("settings") },
  {
    name: "agent-settings-select",
    path: agent("settings"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", { name: new RegExp(`^${escapeRegExp(chatDisplay)}: `) }),
      );
      await menuOpen(fixture, text("settings.general.chatDisplay.options.full"));
    },
  },
  { name: "agent-pane-error", path: agent("pane-error") },
  {
    name: "agent-rewind-menu",
    path: agent("tools"),
    prepare: async (fixture) => {
      await reach(fixture, "테스트를 돌리고 재시도 횟수를 5로 올려 주세요.");
      await fixture.press(fixture.page.getByRole("button", { name: text("rewind.tooltip") }));
      await menuOpen(fixture, text("rewind.actions.conversation"));
    },
  },
  {
    name: "agent-fork-menu",
    path: agent("tools"),
    prepare: async (fixture) => {
      await reach(fixture, "의 재시도 횟수를 5로 올렸습니다.");
      await fixture.press(
        fixture.page.getByRole("button", { name: text("message.actions.forkMenu") }),
      );
      await menuOpen(fixture, text("message.actions.forkInNewPane"));
    },
  },
  {
    name: "agent-attach-menu",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      await fixture.press(
        fixture.page.getByRole("button", { name: text("composer.input.addAttachment") }),
      );
      await menuOpen(fixture, text("composer.attachments.addFile"));
    },
  },
  {
    name: "agent-attachment",
    path: agent("reasoning"),
    keyboard: true,
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(page.getByRole("button", { name: text("composer.input.addAttachment") }));
      const upload = page.getByRole("menuitem", { name: text("composer.attachments.addFile") });
      await upload.waitFor();
      await fixture.settled(upload);
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        fixture.press(upload),
      ]);
      await chooser.setFiles({
        name: "실패 로그.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("log\n"),
      });
      await page.getByRole("button", { name: "실패 로그.txt" }).waitFor();
    },
  },
  {
    name: "agent-drop",
    path: agent("reasoning"),
    profiles: ["desktop", "tablet"],
    prepare: async (fixture) => {
      await fixture.composer().evaluate((field) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(["memo\n"], "끌어온 메모.txt", { type: "text/plain" }));
        for (const type of ["dragenter", "dragover"])
          field.dispatchEvent(
            new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }),
          );
      });
      await fixture.page.getByText(text("composer.attachments.dropFilesHere")).waitFor();
    },
  },
  {
    name: "agent-slash",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      await type(fixture, "/");
      await fixture.page.getByLabel(/^\/review/).waitFor();
    },
  },
  {
    name: "agent-mention",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      await type(fixture, "@conf");
      await fixture.page.getByText("src/config.ts", { exact: true }).waitFor();
    },
  },
  {
    name: "agent-model-list",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      // The phone folds the composer's controls into the model sheet.
      await fixture.press(fixture.page.getByRole("button", { name: modelControl }).first());
      await fixture.page.getByPlaceholder(text("modelSelector.searchPlaceholder")).waitFor();
    },
  },
  {
    name: "agent-mode-list",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      await listControl(fixture, modeControl);
      await fixture.page
        .getByRole("option", { name: text("agentControls.modes.codex.full-access") })
        .waitFor();
    },
  },
  {
    name: "agent-mode-list-filtered",
    path: agent("many-modes"),
    profiles: ["desktop", "tablet"],
    prepare: async (fixture) => {
      await listControl(fixture, modeControl);
      await fixture.page.getByPlaceholder(text("agentControls.mode.searchPlaceholder")).fill("zzz");
      await fixture.page.getByText(text("common.empty.noOptionsMatchSearch")).waitFor();
    },
  },
  {
    name: "agent-thinking-list",
    path: agent("reasoning"),
    prepare: async (fixture) => {
      await listControl(fixture, thinkingControl);
      await fixture.page
        .getByRole("option", { name: text("agentControls.thinking.options.high"), exact: true })
        .waitFor();
    },
  },
  {
    name: "agent-option-list",
    path: agent("controls"),
    prepare: async (fixture) => {
      await listControl(fixture, fixtureFeature("effort"));
      await fixture.page.getByText("끝까지 확인합니다", { exact: true }).waitFor();
    },
  },
  {
    name: "agent-toggle-list",
    path: agent("controls"),
    profiles: ["phone"],
    prepare: async (fixture) => {
      await listControl(fixture, fixtureFeature("fast_mode"));
      await fixture.page
        .getByText(text("agentControls.features.on"), { exact: true })
        .last()
        .waitFor();
    },
  },
  {
    name: "agent-tooltip-keyboard",
    path: agent("tools"),
    profiles: ["desktop", "tablet"],
    prepare: async (fixture) => {
      // Keyboard focus reaches the mode control after the attach, model and thinking controls.
      await fixture.press(fixture.composer());
      for (let step = 0; step < 4; step += 1) await fixture.page.keyboard.press("Tab");
      await fixture.page
        .getByRole("tooltip")
        .filter({ hasText: text("agentControls.hints.mode") })
        .waitFor();
    },
  },
  {
    name: "agent-context-details",
    path: agent("claude"),
    profiles: ["desktop", "tablet"],
    prepare: async (fixture) => {
      // Pointing opens the meter's details on the desktop; on a tablet a tap opens them.
      const meter = fixture.page.getByRole("button", { name: contextMeter });
      if (fixture.touch) await meter.tap();
      else await meter.hover();
      await fixture.page.getByRole("dialog", { name: text("contextWindow.title") }).waitFor();
    },
  },
  {
    name: "agent-context-sheet",
    path: agent("claude"),
    profiles: ["phone"],
    prepare: async (fixture) => {
      await fixture.press(fixture.page.getByRole("button", { name: contextMeter }));
      await fixture.page.getByRole("dialog", { name: text("contextWindow.title") }).waitFor();
    },
  },
  {
    name: "agent-model-browser-sheet",
    path: agent("reasoning"),
    profiles: ["phone"],
    prepare: async (fixture) => {
      const { page } = fixture;
      await listControl(fixture, modelControl);
      await page.getByRole("dialog", { name: CODEX_AGENT.provider }).waitFor();
    },
  },
  {
    name: "agent-model-dialog",
    path: agent("controls"),
    profiles: ["desktop", "tablet"],
    prepare: async (fixture) => {
      const { page } = fixture;
      // A Pane this narrow folds the composer's controls into the model sheet.
      await narrowPane(fixture, 460);
      await fixture.press(page.getByRole("button", { name: modelControl }));
      await page
        .getByRole("dialog")
        .getByText(text("modelSelector.selectModel"), { exact: true })
        .waitFor();
    },
  },
  {
    name: "agent-features-dialog",
    path: agent("controls"),
    profiles: ["desktop", "tablet"],
    prepare: async (fixture) => {
      const { page } = fixture;
      await narrowPane(fixture, 560);
      await fixture.press(page.getByRole("button", { name: text("agentControls.features.open") }));
      await page
        .getByRole("dialog")
        .getByText(text("agentControls.features.title"), { exact: true })
        .waitFor();
    },
  },
  { name: "agent-claude", path: agent("claude") },
  { name: "agent-codex", path: agent("codex") },
  {
    name: "agent-claude-mode-list",
    path: agent("claude"),
    prepare: async (fixture) => {
      await listControl(fixture, modeControl);
      await fixture.page
        .getByRole("option", { name: text("agentControls.modes.claude.plan") })
        .waitFor();
    },
  },
  {
    name: "agent-codex-speed-list",
    path: agent("codex"),
    prepare: async (fixture) => {
      await listControl(
        fixture,
        fixture.profile.name === "phone"
          ? text("agentControls.features.options.codex.service_tier.tooltip")
          : `${text("agentControls.features.options.codex.service_tier.label")}: ${text("agentControls.features.options.codex.service_tier.choices.default")}`,
      );
      await fixture.page
        .getByRole("option", {
          name: text("agentControls.features.options.codex.service_tier.choices.fast"),
        })
        .waitFor();
    },
  },
  {
    name: "agent-draft-providers",
    path: agent("draft-providers"),
    prepare: async (fixture) => {
      const { page } = fixture;
      // The phone opens the provider list from the model row of its model sheet.
      const model = page.getByRole("button", { name: modelControl });
      await fixture.press(model.first());
      if (fixture.profile.name === "phone") {
        await page.getByRole("dialog", { name: text("modelSelector.selectModel") }).waitFor();
        await fixture.pressSettled(model.last());
      }
      await page
        .getByRole("button", {
          name: `${CLAUDE_AGENT.provider} ${text("modelSelector.modelCountPlural", { count: CLAUDE_AGENT.models.length })}`,
        })
        .waitFor();
    },
  },
  {
    name: "agent-image-viewer",
    path: agent("image"),
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(
        page.getByRole("button", { name: text("composer.attachments.openImage") }),
      );
      const image = page
        .getByRole("dialog")
        .getByRole("img", { name: text("composer.attachments.openImage") });
      await image.waitFor();
      await showViewerControls(fixture, image);
      await page.getByRole("button", { name: text("message.diagram.zoomIn") }).waitFor();
    },
  },
  {
    name: "agent-diagram-fullscreen",
    path: agent("markdown"),
    prepare: async (fixture) => {
      const { page } = fixture;
      const diagram = page.getByRole("img", { name: text("message.diagram.diagram"), exact: true });
      await diagram.waitFor();
      await diagram.scrollIntoViewIfNeeded();
      const box = await diagram.boundingBox();
      if (!box) throw new Error("The diagram has no box");
      const corner = { position: { x: 8, y: box.height - 8 } };
      if (fixture.touch) await diagram.tap(corner);
      else await diagram.click(corner);
      await fixture.press(page.getByRole("button", { name: text("message.diagram.fullscreen") }));
      const image = page
        .getByRole("dialog")
        .getByRole("img", { name: text("message.diagram.diagram") });
      await image.waitFor();
      await showViewerControls(fixture, image);
    },
  },
  {
    name: "agent-delete-confirm",
    path: agent("files"),
    prepare: async (fixture) => {
      const { page } = fixture;
      const row = page.getByText("sample.md", { exact: true });
      await row.waitFor();
      const box = await row.boundingBox();
      if (!box) throw new Error("sample.md has no box");
      await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: "right" });
      await fixture.pressSettled(
        page.getByRole("menuitem", { name: text("workspace.fileActions.delete") }),
      );
      // The question is the browser's own where the page does not draw it; the browser declines it.
      await page.waitForTimeout(500);
    },
  },
  {
    name: "agent-tooltip-path",
    path: agent("markdown"),
    profiles: ["desktop"],
    prepare: async (fixture) => {
      await tip(fixture, fixture.page.getByRole("link", { name: "한글 파일" }));
    },
  },
  {
    name: "agent-tooltip-toolbar",
    path: agent("files"),
    profiles: ["desktop"],
    prepare: async (fixture) => {
      await tip(
        fixture,
        fixture.page.getByRole("button", {
          name: text("workspace.fileActions.newFile"),
          exact: true,
        }),
      );
    },
  },
  // Last among the Agent scenes: the draft they type stays in this context's Composer.
  {
    name: "agent-composer-lines",
    path: agent("reasoning"),
    profiles: ["desktop", "tablet"],
    keyboard: true,
    prepare: longDraft,
  },
  {
    name: "agent-composer-long",
    path: agent("reasoning"),
    profiles: ["phone"],
    prepare: async (fixture) => {
      await longDraft(fixture);
      await fixture.page
        .getByRole("button", { name: text("composer.input.fullscreen"), exact: true })
        .waitFor();
    },
  },
  {
    name: "agent-composer-fullscreen",
    path: agent("reasoning"),
    profiles: ["phone"],
    prepare: async (fixture) => {
      const { page } = fixture;
      await longDraft(fixture);
      await fixture.press(
        page.getByRole("button", { name: text("composer.input.fullscreen"), exact: true }),
      );
      await page.getByRole("button", { name: text("composer.input.exitFullscreen") }).waitFor();
    },
  },
  // After the Composer scenes, whose draft it shows: its chat display choice stays in this context.
  {
    name: "agent-tool-group-sheet",
    path: agent("settings"),
    profiles: ["phone"],
    prepare: async (fixture) => {
      const { page } = fixture;
      await fixture.press(
        page.getByRole("button", { name: new RegExp(`^${escapeRegExp(chatDisplay)}: `) }),
      );
      await fixture.pressSettled(page.getByRole("menuitem", { name: collapseToolCalls }));
      await page.getByRole("button", { name: `${chatDisplay}: ${collapseToolCalls}` }).waitFor();
      await page.goto(`${base}${agent("tool-group")}`);
      const group = workSummary({ editedFileCount: 1, readFileCount: 1 });
      await fixture.press(page.getByRole("button", { name: group }));
      await page.getByRole("button", { name: fixtureTool("tool-group", "fixture-edit") }).waitFor();
    },
  },
  { name: "git", path: "/?gitFixtures" },
  { name: "version", path: "/?versionFixtures" },
  {
    name: "host-agents",
    path: "/?versionFixtures",
    prepare: async ({ page }) => {
      await page
        .getByRole("switch", { name: text("panes.hostAgentEnabled", { name: "Antigravity" }) })
        .scrollIntoViewIfNeeded();
    },
  },
  { name: "workspace-daemons", path: "/?navigationFixtures=daemons" },
  { name: "navigation", path: "/?navigationFixtures" },
  { name: "navigation-questions", path: "/?navigationFixtures=questions" },
  { name: "navigation-offline", path: "/?navigationFixtures=offline" },
  { name: "keyboard", path: "/?keyboardFixtures", profiles: TOUCH },
  { name: "live-workspace", path: "/", live: true },
  { name: "live-settings", path: "/settings", live: true },
];

/** The wall-clock instant every fixture page starts at, so the days, times of day and elapsed
 * times it shows do not depend on when the capture runs. */
const CLOCK_START = Date.parse("2026-01-15T10:30:00+09:00");
/** Where the clock stops for a scene's capture and for its capture with the keyboard open. */
const STILL_AT = CLOCK_START + 10_000;
const KEYBOARD_STILL_AT = CLOCK_START + 20_000;
/** How long the frame must stay the same before it counts as still. */
const STILL_FOR = 400;
/** How long a scene may take to come to rest before it is captured as it is and reported. */
const SETTLE_TIMEOUT = 8_000;

interface CaptureClock {
  freeze(at: number | null): void;
  thaw(): void;
}
type CaptureWindow = typeof globalThis & {
  stoaCaptureClock?: CaptureClock;
  stoaCaptureHeld?: WeakSet<Animation>;
};

/** Runs before the page's own scripts: replaces `Date` with a clock that starts at `start` (or
 * the real time) and that the capture can stop and restart. Timers, animation frames and
 * `performance.now()` keep real time. */
function installClock(start: number | null) {
  const NativeDate = Date;
  let base = start ?? NativeDate.now();
  let anchor = NativeDate.now();
  let frozen: number | null = null;
  const now = () => frozen ?? base + (NativeDate.now() - anchor);
  const DateWith = NativeDate as unknown as new (...args: unknown[]) => Date;
  function CaptureDate(...args: unknown[]) {
    if (!new.target) return new NativeDate(now()).toString();
    return args.length ? new DateWith(...args) : new NativeDate(now());
  }
  Object.setPrototypeOf(CaptureDate, NativeDate);
  CaptureDate.prototype = NativeDate.prototype;
  CaptureDate.now = now;
  const target = globalThis as CaptureWindow;
  target.stoaFixtureStartedAt = base;
  target.Date = CaptureDate as unknown as DateConstructor;
  target.stoaCaptureClock = {
    freeze(at) {
      frozen ??= at ?? now();
    },
    thaw() {
      if (frozen === null) return;
      base = frozen;
      anchor = NativeDate.now();
      frozen = null;
    },
  };
}

/** Holds the document still for a capture: stops the clock at `at`, which also stops the loaders
 * and status rings that draw from it, holds every endless animation at its start, and hides the
 * text caret. Returns how many finite animations are still running. Repeats cheaply, so it also
 * catches animations that start while the capture waits. */
function holdStill(at: number | null) {
  const target = globalThis as CaptureWindow;
  target.stoaCaptureClock?.freeze(at);
  if (!document.getElementById("stoa-capture-still")) {
    const style = document.createElement("style");
    style.id = "stoa-capture-still";
    style.textContent = "*,*::before,*::after{caret-color:transparent!important}";
    document.head.append(style);
  }
  target.stoaCaptureHeld ??= new WeakSet();
  let running = 0;
  for (const animation of document.getAnimations()) {
    if (animation.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY) {
      if (animation.playState !== "paused") {
        animation.pause();
        target.stoaCaptureHeld.add(animation);
      }
      if (target.stoaCaptureHeld.has(animation) && animation.currentTime !== 0)
        animation.currentTime = 0;
    } else if (animation.playState === "running") {
      running += 1;
    }
  }
  return running;
}

/** Ends the finite animations that are still running, such as a transition waiting out a delay. */
function finishAnimations() {
  for (const animation of document.getAnimations()) {
    if (animation.playState !== "running") continue;
    try {
      animation.finish();
    } catch {}
  }
}

/** Undoes `holdStill` so the page runs again as its user sees it. */
function letGo() {
  const target = globalThis as CaptureWindow;
  target.stoaCaptureClock?.thaw();
  document.getElementById("stoa-capture-still")?.remove();
  for (const animation of document.getAnimations())
    if (target.stoaCaptureHeld?.has(animation)) animation.play();
  target.stoaCaptureHeld = new WeakSet();
}

/** Runs `script` in every frame of the page and collects the results. */
async function everyFrame<Result>(
  page: Page,
  script: (at: number | null) => Result,
  at: number | null = null,
) {
  return Promise.all(
    page.frames().map((frame) => frame.evaluate(script, at).catch(() => undefined)),
  );
}

/** Holds the page still at `at` and takes screenshots with `shoot` until one has stayed the
 * same for `STILL_FOR`, so sheets, menus and springs have come to rest. */
async function stillFrame(page: Page, at: number | null, shoot: () => Promise<Buffer>) {
  if ((await page.getByTestId("turn-working-elapsed").count()) > 0) {
    // Elapsed time reads Date on a one-second interval, longer than the still-frame window.
    await everyFrame(page, holdStill, at);
    await page.waitForTimeout(1000);
  }
  const deadline = Date.now() + SETTLE_TIMEOUT;
  let previous: Buffer | undefined;
  let since = 0;
  for (;;) {
    const counts = await everyFrame(page, holdStill, at);
    const running = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
    const png = await shoot();
    const now = Date.now();
    if (!previous?.equals(png)) {
      previous = png;
      since = now;
    } else if (now - since >= STILL_FOR) {
      if (!running) return { png, settled: true };
      // The frame looks done, but an animation would still change it later: end it, then wait for
      // the frame to settle again.
      await everyFrame(page, finishAnimations);
      previous = undefined;
    }
    if (now > deadline) {
      await everyFrame(page, finishAnimations);
      return { png: await shoot(), settled: false };
    }
    await page.waitForTimeout(50);
  }
}

const review = options.output ? resolve(options.output) : join(repo, ".qa/captures");
const out = join(review, options.label);
mkdirSync(out, { recursive: true });
const only = options.only?.split(",");
const root = options.root;
const urlsFile = root && join(root, "urls.json");
const hasDaemon = !!root && existsSync(join(root, "daemon/config/config.json"));
let base = options.base;
if (urlsFile && !options["skip-capture"]) {
  if (existsSync(urlsFile)) {
    const { webUrl } = JSON.parse(readFileSync(urlsFile, "utf8"));
    if (typeof webUrl !== "string") throw new Error(`missing webUrl in ${urlsFile}`);
    base = options.base ?? webUrl;
  } else if (!hasDaemon) {
    throw new Error(`no running playground found at ${root}`);
  }
}
if (!options["skip-capture"] && !base) {
  throw new Error(
    "missing Web dev server URL: start `mise run playground` or `mise run web:dev` and pass `--root <dir>` or `--base <url>`",
  );
}

const browser = await chromium.launch();
const failures: string[] = [];
/** Captures that kept changing until `SETTLE_TIMEOUT`. */
const unsettled: string[] = [];

/** Captures every selected scene into `dir` and returns the file names. */
async function capturePass(dir: string, pass: string) {
  mkdirSync(dir, { recursive: true });
  const shots: string[] = [];
  for (const colorScheme of ["light", "dark"] as const) {
    for (const profile of PROFILES) {
      const context = await browser.newContext({
        ...contextOptions(profile, colorScheme),
        deviceScaleFactor: 2,
      });
      context.setDefaultTimeout(10_000);
      if (root && hasDaemon) {
        // Each browser context registers as its own device with a fresh one-time invitation.
        const invite = playgroundInvite(root);
        const page = await context.newPage();
        const invitation = new URL(invite.url);
        await page.goto(`${base}${invitation.pathname}${invitation.hash}`);
        await page.getByRole("button", { name: text("shell.register.register") }).click();
        // A Host invitation brings in a new person, who names themselves first.
        const person = page.getByRole("textbox", { name: text("shell.register.personName") });
        const pending = page.getByText(text("shell.register.pendingHost"), { exact: true });
        await Promise.race([person.or(pending).waitFor(), page.waitForURL(`${base}/`)]);
        if (await person.isVisible()) {
          await person.fill("Playground");
          await page.getByRole("button", { name: text("shell.register.register") }).click();
        }
        await Promise.race([page.waitForURL(`${base}/`), pending.waitFor()]);
        if (await pending.isVisible()) {
          await page.getByRole("button", { name: text("shell.register.continue") }).click();
          await page.waitForURL(`${base}/`);
        }
        await page.close();
      }
      for (const scene of scenes) {
        if (only && !only.includes(scene.name)) continue;
        if (scene.live && !hasDaemon) continue;
        if (scene.profiles && !scene.profiles.includes(profile.name)) continue;
        const page = await context.newPage();
        // Live scenes talk to a real Server, so their clock keeps the real time until it stops.
        await page.addInitScript(installClock, scene.live ? null : CLOCK_START);
        const fixture = new Fixture(profile, context, page, await context.newCDPSession(page), []);
        const file = (variant = "") => `${scene.name}.${profile.name}${variant}.${colorScheme}.png`;
        const keep = async (name: string, shot: { png: Buffer; settled: boolean }) => {
          writeFileSync(join(dir, name), shot.png);
          shots.push(name);
          if (!shot.settled) unsettled.push(`${pass}${name}`);
        };
        try {
          // Authenticated scenes read the persisted theme preference, not the emulated OS scheme.
          // Fixture and live routes keep sockets or pollers open, so settle on a fixed delay.
          await page.goto(`${base}${scene.path}`, { waitUntil: "load" });
          await page.waitForTimeout(scene.live ? 2500 : 1500);
          await scene.prepare?.(fixture);
          await keep(
            file(),
            await stillFrame(page, scene.live ? null : STILL_AT, () => page.screenshot()),
          );
          if (scene.keyboard && profile.touch) {
            await everyFrame(page, letGo);
            if (!(await fixture.composer().evaluate((field) => field === document.activeElement)))
              await fixture.press(fixture.composer());
            await fixture.openKeyboard();
            await keep(
              file("-keyboard"),
              // Playwright's own screenshot would restore its viewport and close the keyboard.
              await stillFrame(page, scene.live ? null : KEYBOARD_STILL_AT, () =>
                fixture.screenshot(),
              ),
            );
          }
        } catch (error) {
          failures.push(
            `${pass}${file()}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
          );
        }
        await page.close();
      }
      await context.close();
    }
  }
  return shots;
}

/** What one comparison of two captures found, in device pixels. */
interface Comparison {
  /** Pixels that changed outside the noise mask. */
  changed: number;
  /** Pixels that changed inside the noise mask. */
  noise: number;
  /** Pixels the noise mask covers. */
  mask: number;
  /** Pixels in the frame. */
  pixels: number;
}

/** Compares two PNGs in the browser's own decoder. In `noise` mode it returns a mask of the pixels
 * that differ, grown by one pixel for antialiasing, or no image when none differ. In `diff` mode
 * it counts the changed pixels outside and inside the union of `masks` and returns an image that
 * dims `after` and marks changes outside the mask in magenta, changes inside it in cyan and the
 * rest of the mask in pale amber. */
async function comparePngs(
  page: Page,
  mode: "noise" | "diff",
  before: string,
  after: string,
  masks: string[] = [],
) {
  const encode = (file: string) => readFileSync(file).toString("base64");
  const result = await page.evaluate(
    async ({ mode, before, after, masks }) => {
      const decode = async (data: string) =>
        createImageBitmap(
          new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], {
            type: "image/png",
          }),
        );
      const [a, b, ...maskBitmaps] = await Promise.all([before, after, ...masks].map(decode));
      if (!a || !b) throw new Error("Missing capture");
      const width = Math.max(a.width, b.width);
      const height = Math.max(a.height, b.height);
      const read = (bitmap: ImageBitmap) => {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("No 2D context");
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, width, height);
      };
      const old = read(a).data;
      const next = read(b);
      const pixels = next.data;
      const differs = (index: number) =>
        Math.abs((old[index] ?? 0) - (pixels[index] ?? 0)) +
          Math.abs((old[index + 1] ?? 0) - (pixels[index + 1] ?? 0)) +
          Math.abs((old[index + 2] ?? 0) - (pixels[index + 2] ?? 0)) +
          Math.abs((old[index + 3] ?? 0) - (pixels[index + 3] ?? 0)) >
        8;
      const png = async (image: ImageData) => {
        const canvas = new OffscreenCanvas(width, height);
        canvas.getContext("2d")?.putImageData(image, 0, 0);
        const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        return btoa(binary);
      };
      if (mode === "noise") {
        const varied = new Uint8Array(width * height);
        let count = 0;
        for (let pixel = 0; pixel < varied.length; pixel += 1)
          if (differs(pixel * 4)) {
            varied[pixel] = 1;
            count += 1;
          }
        if (!count) return { count, image: null };
        const mask = new ImageData(width, height);
        for (let y = 0; y < height; y += 1)
          for (let x = 0; x < width; x += 1) {
            let near = false;
            for (let dy = -1; dy <= 1 && !near; dy += 1)
              for (let dx = -1; dx <= 1 && !near; dx += 1) {
                const nx = x + dx;
                const ny = y + dy;
                near = nx >= 0 && ny >= 0 && nx < width && ny < height && !!varied[ny * width + nx];
              }
            if (near) mask.data.fill(255, (y * width + x) * 4, (y * width + x) * 4 + 4);
          }
        return { count, image: await png(mask) };
      }
      const masked = new Uint8Array(width * height);
      for (const bitmap of maskBitmaps) {
        const data = read(bitmap).data;
        for (let pixel = 0; pixel < masked.length; pixel += 1)
          if ((data[pixel * 4 + 3] ?? 0) > 0) masked[pixel] = 1;
      }
      let changed = 0;
      let noise = 0;
      let mask = 0;
      for (let pixel = 0; pixel < masked.length; pixel += 1) {
        const index = pixel * 4;
        const inMask = masked[pixel] === 1;
        if (inMask) mask += 1;
        let red: number;
        let green: number;
        let blue: number;
        if (differs(index)) {
          if (inMask) noise += 1;
          else changed += 1;
          [red, green, blue] = inMask ? [0, 170, 255] : [255, 0, 255];
        } else {
          const gray =
            ((pixels[index] ?? 0) + (pixels[index + 1] ?? 0) + (pixels[index + 2] ?? 0)) / 3;
          const dim = 200 + gray / 5;
          [red, green, blue] = inMask ? [255, dim, dim * 0.75] : [dim, dim, dim];
        }
        pixels[index] = red;
        pixels[index + 1] = green;
        pixels[index + 2] = blue;
        pixels[index + 3] = 255;
      }
      return {
        count: changed,
        comparison: { changed, noise, mask, pixels: width * height },
        image: await png(next),
      };
    },
    { mode, before: encode(before), after: encode(after), masks: masks.map(encode) },
  );
  return result;
}

/** Records as `noise/<file>` the pixels of each capture in `files` that differ from the same
 * capture in any of `others`, captures of the same code, and returns each mask's area. */
async function recordNoise(files: string[], others: string[]) {
  const page = await browser.newPage();
  const areas = new Map<string, { area: number; pixels: number }>();
  mkdirSync(join(out, "noise"), { recursive: true });
  for (const file of files) {
    const masks: string[] = [];
    for (const other of others) {
      if (!existsSync(join(other, file))) continue;
      const { image } = await comparePngs(page, "noise", join(other, file), join(out, file));
      if (image) {
        const path = join(out, "noise", `${masks.length}-${file}`);
        writeFileSync(path, Buffer.from(image, "base64"));
        masks.push(path);
      }
    }
    const mask = join(out, "noise", file);
    rmSync(mask, { force: true });
    if (!masks.length) continue;
    // Several sources merge by drawing one mask over the others.
    const merged = await page.evaluate(
      async (images) => {
        const bitmaps = await Promise.all(
          images.map((data) =>
            createImageBitmap(
              new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], {
                type: "image/png",
              }),
            ),
          ),
        );
        const width = Math.max(...bitmaps.map((bitmap) => bitmap.width));
        const height = Math.max(...bitmaps.map((bitmap) => bitmap.height));
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("No 2D context");
        for (const bitmap of bitmaps) context.drawImage(bitmap, 0, 0);
        const data = context.getImageData(0, 0, width, height).data;
        let area = 0;
        for (let index = 3; index < data.length; index += 4) if ((data[index] ?? 0) > 0) area += 1;
        const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        return { area, pixels: width * height, image: btoa(binary) };
      },
      masks.map((path) => readFileSync(path).toString("base64")),
    );
    for (const path of masks) rmSync(path);
    writeFileSync(mask, Buffer.from(merged.image, "base64"));
    areas.set(file, { area: merged.area, pixels: merged.pixels });
  }
  await page.close();
  return areas;
}

/** Per capture of this label with a same-named capture in `compare`, the pixels that changed
 * outside and inside the noise masks of both labels, with a diff image under `diff/`. */
async function diffAgainst(compare: string) {
  const previous = join(review, compare);
  mkdirSync(join(out, "diff"), { recursive: true });
  const page = await browser.newPage();
  const comparisons = new Map<string, Comparison>();
  for (const file of readdirSync(out).filter((name) => name.endsWith(".png"))) {
    if (!existsSync(join(previous, file))) continue;
    const masks = [join(out, "noise", file), join(previous, "noise", file)].filter(existsSync);
    const result = await comparePngs(page, "diff", join(previous, file), join(out, file), masks);
    if (!result.comparison || !result.image) continue;
    writeFileSync(join(out, "diff", file), Buffer.from(result.image, "base64"));
    comparisons.set(file, result.comparison);
  }
  await page.close();
  return comparisons;
}

const started = Date.now();
let shots: string[] = [];
if (!options["skip-capture"]) {
  shots = await capturePass(out, "");
  if (options.repeat) await capturePass(join(out, "repeat"), "repeat/");
}
const captureSeconds = Math.round((Date.now() - started) / 1000);

const noiseSources = [
  ...(options.repeat ? [join(out, "repeat")] : []),
  ...(options.noise?.split(",").map((label) => join(review, label)) ?? []),
];
const noiseAreas = noiseSources.length
  ? await recordNoise(
      options["skip-capture"] ? readdirSync(out).filter((name) => name.endsWith(".png")) : shots,
      noiseSources,
    )
  : new Map<string, { area: number; pixels: number }>();
const diffs = options.compare ? await diffAgainst(options.compare) : new Map<string, Comparison>();
await browser.close();

const percent = (part: number, whole: number) => `${((100 * part) / whole).toFixed(2)}%`;
/** Each noise mask's area: of both labels' masks together when comparing, else of this label's
 * new mask. A large mask can hide a real change beneath it. */
const maskAreas = (
  options.compare
    ? [...diffs].map(([file, { mask, pixels }]) => [file, { area: mask, pixels }] as const)
    : [...noiseAreas]
)
  .filter(([, { area }]) => area > 0)
  .sort(([, a], [, b]) => b.area - a.area);
const maskText = ({ area, pixels }: { area: number; pixels: number }) =>
  `noise mask ${area} px (${percent(area, pixels)})`;

// The sheet lists every capture in the label, so partial `--only` runs keep earlier scenes. With
// `--compare <label>` each capture sits beside the same scene from that earlier label and its
// diff, with the number of changed pixels outside and inside the noise mask and the mask's area.
const figure = (src: string, caption: string) =>
  `<figure><img src="${src}" alt="${caption}" loading="lazy"><figcaption>${caption}</figcaption></figure>`;
const captures = readdirSync(out)
  .filter((file) => file.endsWith(".png"))
  .sort();
const cards = captures
  .map((file) => {
    if (!options.compare) return `<section id="${file}">${figure(file, file)}</section>`;
    const comparison = diffs.get(file);
    const status = comparison
      ? `<span class="${comparison.changed ? "changed" : "same"}">${comparison.changed} changed pixels</span>${
          comparison.mask
            ? ` · <span class="noise">${comparison.noise} within noise · ${maskText({ area: comparison.mask, pixels: comparison.pixels })}</span>`
            : ""
        }`
      : `<span class="new">no ${options.compare} capture</span>`;
    return `<section class="pair" id="${file}"><h2>${file} · ${status}</h2><div>${figure(`../${options.compare}/${file}`, options.compare)}${figure(file, options.label)}${comparison ? figure(`diff/${file}`, "diff") : ""}</div></section>`;
  })
  .join("\n");
const changedFiles = [...diffs]
  .filter(([, comparison]) => comparison.changed > 0)
  .sort(([, a], [, b]) => b.changed - a.changed);
const noiseOnly = [...diffs].filter(
  ([, comparison]) => comparison.changed === 0 && comparison.noise > 0,
);
const changedText = `${changedFiles.length} of ${diffs.size} captures differ from ${options.compare} outside the noise mask${
  noiseOnly.length ? `, ${noiseOnly.length} more only within it` : ""
}`;
const list = (entries: (readonly [string, string])[]) =>
  `<ol>${entries.map(([file, text]) => `<li><a href="#${file}">${file}</a> · ${text}</li>`).join("")}</ol>`;
const summary = [
  options.compare
    ? `<b>${changedText}</b>${list(
        changedFiles.map(([file, { changed, noise }]) => [
          file,
          `${changed} · ${noise} within noise`,
        ]),
      )}`
    : "",
  maskAreas.length
    ? `<b>Noise masks</b>${list(maskAreas.map(([file, area]) => [file, maskText(area)]))}`
    : "",
  unsettled.length
    ? `<b>Captured before coming to rest</b><ol>${unsettled.map((file) => `<li>${file}</li>`).join("")}</ol>`
    : "",
]
  .filter(Boolean)
  .join("");
writeFileSync(
  join(out, "index.html"),
  `<!doctype html><meta charset="utf-8"><title>Stoa capture ${options.label}</title>
<style>body{font:13px system-ui;margin:16px;background:#888}main{display:flex;flex-wrap:wrap;gap:16px}
nav{background:#fff;padding:8px 12px;border-radius:8px;margin-bottom:16px}
.pair{padding:8px;background:#0002;border-radius:8px}.pair>div{display:flex;gap:8px}
h2{font-size:13px;margin:0 0 6px}.changed{color:#b0006a}.same{color:#05631f}.new{color:#333}.noise{color:#00577f}
figure{margin:0}img{display:block;max-height:420px;border:1px solid #0003}figcaption{padding:4px 0}</style>
${summary ? `<nav>${summary}</nav>` : ""}<main>${cards}</main>\n`,
);

if (!options["skip-capture"])
  console.log(
    `${shots.length} screenshots${options.repeat ? " captured twice" : ""} in ${captureSeconds} s → ${out}`,
  );
if (noiseSources.length)
  console.log(
    `${noiseAreas.size} captures varied between captures of the same code and got a noise mask`,
  );
if (options.compare) {
  console.log(changedText);
  for (const [file, { changed, noise }] of changedFiles)
    console.log(`  ${file}: ${changed} px · ${noise} within noise`);
}
if (maskAreas.length) {
  console.log(
    `Noise masks${options.compare ? ` of ${options.label} and ${options.compare}` : ""}:`,
  );
  for (const [file, area] of maskAreas) console.log(`  ${file}: ${maskText(area)}`);
}
if (unsettled.length)
  console.warn(
    `${unsettled.length} captures were still changing after ${SETTLE_TIMEOUT / 1000} s:\n  ${unsettled.join("\n  ")}`,
  );
if (failures.length) {
  console.error(`${failures.length} scenes failed:\n${failures.join("\n")}`);
  process.exitCode = 1;
}
