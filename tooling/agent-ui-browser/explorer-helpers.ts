import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { eventually, type Fixture } from "./harness";

export const filesReady = {
  ready: ({ page }: Fixture) => page.getByText("sample.md", { exact: true }),
};

/** The explorer's rows, which say whether they are the selected one. */
export const rows = (page: Page) => page.getByRole("treeitem");

/** The names of the explorer's rows, top to bottom. */
export async function rowNames(page: Page) {
  return rows(page).evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("aria-label")),
  );
}

/** The explorer's row named `name`. */
export function row(page: Page, name: string) {
  return page.getByRole("treeitem", { name, exact: true });
}

/** The names of the rows that read as selected. */
export async function selectedNames(page: Page) {
  return page
    .getByRole("treeitem", { selected: true })
    .evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label")));
}

/** The Pane targets the explorer asked Stoa to open, in order. */
export const targets = async (fixture: Fixture) =>
  (await fixture.navigations()).map((navigation) => navigation.target);

/** Opens the menu of the row named `name` with a secondary click, as the menu tests do. */
export async function openRowMenu(fixture: Fixture, name: string) {
  const found = await fixture.page.getByText(name, { exact: true }).boundingBox();
  if (!found) throw new Error(`${name} has no row`);
  await fixture.page.mouse.click(found.x + 10, found.y + found.height / 2, { button: "right" });
}

/** Chooses `item` in the menu of the row named `name`. */
export async function chooseRowAction(fixture: Fixture, name: string, item: string) {
  await openRowMenu(fixture, name);
  await fixture.pressSettled(fixture.page.getByRole("menuitem", { name: item, exact: true }));
}

/** The names of the open menu's items, in order. */
export async function menuItems(page: Page) {
  return page
    .getByRole("menuitem")
    .evaluateAll((elements) => elements.map((element) => element.textContent?.trim()));
}

/** Presses Enter as the profile's user does: the physical key, or the on-screen keyboard's. */
export async function enter(fixture: Fixture) {
  if (fixture.touch) await fixture.onScreenEnter();
  else await fixture.page.keyboard.press("Enter");
}

/** The field a new entry or a rename names its entry in, holding the cursor. */
export async function nameField(page: Page, placeholder: "파일 이름" | "폴더 이름") {
  const field = page.getByRole("textbox", { name: placeholder });
  await field.waitFor();
  await eventually(async () =>
    expect(await field.evaluate((element) => element === document.activeElement)).toBe(true),
  );
  return field;
}

/** What the fixture Host received of an entry change: `create`, `rename`, `duplicate`, `delete`. */
export async function entryRequests(fixture: Fixture, kind: string) {
  return fixture.protocol(`fs.entry.${kind}.request`);
}

/** Waits a moment and confirms the Host received no entry change of `kind`. */
export async function noEntryRequest(fixture: Fixture, kind: string) {
  await fixture.page.waitForTimeout(500);
  expect(await entryRequests(fixture, kind)).toEqual([]);
}

export async function clipboard(page: Page) {
  return page.evaluate(() => navigator.clipboard.readText());
}
