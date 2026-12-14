// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, expect, test } from "vitest";
import { Button } from "./button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";

/** Waits for the animation frames a popup uses to move focus, then for promises they started. */
const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function show(view: () => unknown) {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
  return container;
}

test("the trigger opens and closes the panel, which exists only while open", async () => {
  const changes: boolean[] = [];
  const container = show(() => (
    <Collapsible class="group" onOpenChange={(open) => changes.push(open)}>
      <CollapsibleTrigger class="row">Details</CollapsibleTrigger>
      <CollapsibleContent class="panel">
        <p>hidden text</p>
      </CollapsibleContent>
    </Collapsible>
  ));
  const root = container.querySelector('[data-slot="collapsible"]') as HTMLElement;
  const trigger = container.querySelector("button") as HTMLButtonElement;
  expect(root.className).toBe("group");
  expect(root.hasAttribute("data-closed")).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.hasAttribute("aria-controls")).toBe(false);
  expect(container.querySelector('[data-slot="collapsible-content"]')).toBeNull();

  trigger.click();
  const panel = container.querySelector('[data-slot="collapsible-content"]') as HTMLElement;
  expect(panel.textContent).toBe("hidden text");
  expect(panel.classList.contains("panel")).toBe(true);
  expect(panel.hasAttribute("data-open")).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.getAttribute("aria-controls")).toBe(panel.id);
  expect(trigger.hasAttribute("data-panel-open")).toBe(true);
  expect(root.hasAttribute("data-open")).toBe(true);

  trigger.click();
  expect(panel.hasAttribute("data-closed")).toBe(true);
  await frames();
  expect(container.querySelector('[data-slot="collapsible-content"]')).toBeNull();
  expect(changes).toEqual([true, false]);
});

test("a controlled section follows its state and renders its trigger through render", () => {
  const open = signal(true);
  const container = show(() => (
    <Collapsible open={open} onOpenChange={(next) => open.set(next)}>
      <CollapsibleTrigger
        render={(trigger) => (
          <Button variant="ghost" {...trigger}>
            More
          </Button>
        )}
      />
      <CollapsibleContent>body</CollapsibleContent>
    </Collapsible>
  ));
  const trigger = container.querySelector('[data-slot="collapsible-trigger"]') as HTMLButtonElement;
  expect(trigger.dataset.variant).toBe("ghost");
  expect(container.textContent).toContain("body");
  trigger.click();
  expect(open()).toBe(false);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("a disabled section does not toggle", () => {
  const container = show(() => (
    <Collapsible disabled>
      <CollapsibleTrigger>Details</CollapsibleTrigger>
      <CollapsibleContent>body</CollapsibleContent>
    </Collapsible>
  ));
  const trigger = container.querySelector("button") as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
  trigger.click();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});
