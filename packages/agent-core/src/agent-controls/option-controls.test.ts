import type { AgentOptionControl } from "@stoa/agent-protocol/agent-types";
import { expect, test } from "vitest";
import { isControlOn, selectValue, toggleValue } from "./option-controls";

const tiers = {
  type: "select",
  key: "service_tier",
  label: "Request speed",
  defaultValue: "normal",
  choices: [
    { label: "Normal", value: "normal" },
    { label: "Priority", value: "priority" },
  ],
} satisfies AgentOptionControl;

test.each([
  { options: {}, current: "normal", active: false },
  { options: { service_tier: "normal" }, current: "normal", active: false },
  { options: { service_tier: "future-tier" }, current: "normal", active: false },
  { options: { service_tier: "priority" }, current: "priority", active: true },
])("the select shows $current for Host options $options", ({ options, current, active }) => {
  expect(selectValue(tiers, options)).toBe(current);
  expect(isControlOn(tiers, options)).toBe(active);
});

test.each([undefined, false, true])(
  "a stored toggle value %j is active only when enabled",
  (value) => {
    const toggle = { type: "toggle", key: "plan_mode", label: "Plan" } satisfies AgentOptionControl;
    const options = value === undefined ? {} : { plan_mode: value };
    expect(toggleValue(toggle, options)).toBe(value === true);
    expect(isControlOn(toggle, options)).toBe(value === true);
  },
);
