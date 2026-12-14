// @vitest-environment jsdom
import { expect, test } from "vitest";
import { trackScrollEdges } from "./scroll-edges";

function list(scrollHeight: number, clientHeight: number) {
  const element = document.createElement("nav");
  Object.defineProperty(element, "scrollHeight", { value: scrollHeight });
  Object.defineProperty(element, "clientHeight", { value: clientHeight });
  document.body.append(element);
  return element;
}

function scrollTo(element: HTMLElement, top: number) {
  element.scrollTop = top;
  element.dispatchEvent(new Event("scroll"));
}

const edges = (element: HTMLElement) => [
  element.hasAttribute("data-scroll-start"),
  element.hasAttribute("data-scroll-end"),
];

test("marks each edge only while it hides rows", () => {
  const element = list(900, 300);
  const cleanup = trackScrollEdges(element);
  expect(edges(element)).toEqual([false, true]);
  scrollTo(element, 200);
  expect(edges(element)).toEqual([true, true]);
  scrollTo(element, 600);
  expect(edges(element)).toEqual([true, false]);
  cleanup?.();
  // Once the list goes away, scrolling no longer updates it.
  scrollTo(element, 0);
  expect(edges(element)).toEqual([true, false]);
});

test("leaves a list that fits without edges", () => {
  const element = list(300, 300);
  trackScrollEdges(element)?.();
  expect(edges(element)).toEqual([false, false]);
});
