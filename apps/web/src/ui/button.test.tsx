// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, expect, test } from "vitest";
import { Button } from "./button";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function classes(view: () => unknown): string[] {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
  const button = container.querySelector("button");
  if (!button) throw new Error("Missing test element");
  return button.className.split(" ");
}

test("inherits contextual text color on quiet surfaces", () => {
  expect(classes(() => <Button variant="ghost">Copy</Button>)).toContain("text-inherit");
});

test.each(["default", "sm", "xs"] as const)(
  "keeps semantic contrast on %s primary actions",
  (size) => {
    const list = classes(() => <Button size={size}>Send</Button>);
    expect(list).toContain("bg-primary");
    expect(list).toContain("text-primary-foreground");
  },
);
