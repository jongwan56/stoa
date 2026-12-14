import { webScrollbarThumbColor } from "@stoa/agent-core/scrollbar-layout";
import { expect, test } from "vitest";

test.each([
  { opacity: undefined, ink: "40%" },
  { opacity: 0.6, ink: "60%" },
  { opacity: 1, ink: "100%" },
])("the thumb opacity blends $ink of the theme color", ({ opacity, ink }) => {
  const color = "var(--muted-foreground)";
  expect(webScrollbarThumbColor(color, opacity)).toBe(
    `color-mix(in srgb, ${color} ${ink}, transparent)`,
  );
});
