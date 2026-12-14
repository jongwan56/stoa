import { expect, test } from "vitest";
import { formatAgentModeLabel, formatThinkingOptionLabel } from "./labels";

test.each([
  ["plan", "Plan", "Plan"],
  ["full-access", "Full Access", "Full access"],
  ["auto-review", "Auto-review", "Auto-review"],
  ["read_only", "read_only", "Read only"],
  ["acceptEdits", "acceptEdits", "Accept edits"],
  ["auto-review", undefined, "Auto review"],
] as const)(
  "mode label %s is readable from a provider label when present",
  (id, label, expected) => {
    expect(formatAgentModeLabel({ id, label })).toBe(expected);
  },
);

test.each([
  ["none", "none", "없음"],
  ["low", "low", "낮음"],
  ["medium", "medium", "보통"],
  ["high", "high", "높음"],
  ["xhigh", undefined, "매우 높음"],
  ["extra_high", "extra_high", "매우 높음"],
  ["xhigh", "XHigh", "매우 높음"],
  ["xhigh", "Extra high", "매우 높음"],
  ["think-hard", "think-hard", "Think hard"],
  ["xhigh", "XHigh (68 | 12m)", "X high (68 | 12m)"],
] as const)("the reasoning control presents %s as $expected", (id, label, expected) => {
  expect(formatThinkingOptionLabel({ id, label })).toBe(expected);
});

test("known mode IDs and effort values translate while opaque provider labels stay available", async () => {
  const known = [
    ["claude", "plan", "계획 모드"],
    ["claude", "default", "항상 묻기"],
    ["claude", "acceptEdits", "파일 편집 허용"],
    ["claude", "auto", "자동 모드"],
    ["claude", "bypassPermissions", "권한 확인 건너뛰기"],
    ["codex", "auto", "기본 권한"],
    ["codex", "auto-review", "자동 검토"],
    ["codex", "full-access", "전체 권한"],
  ] as const;
  expect(known.map(([provider, id]) => formatAgentModeLabel({ id }, provider))).toEqual(
    known.map(([, , label]) => label),
  );
  const other = [
    ["claude", "draft-review", "Draft review"],
    ["gemini", "auto", "Auto"],
    ["copilot", "https://agentclientprotocol.com/protocol/session-modes#plan", "Plan"],
  ] as const;
  for (const [provider, id, label] of other)
    expect(formatAgentModeLabel({ id, label }, provider)).toBe(label);
  expect(formatAgentModeLabel({ id: "plan", label: "Plan Mode" })).toBe("Plan mode");
  const efforts = [
    ["off", "끄기"],
    ["none", "없음"],
    ["minimal", "최소"],
    ["low", "낮음"],
    ["medium", "보통"],
    ["high", "높음"],
    ["xhigh", "매우 높음"],
    ["max", "최대"],
    ["auto", "자동"],
  ] as const;
  expect(efforts.map(([id]) => formatThinkingOptionLabel({ id }))).toEqual(
    efforts.map(([, label]) => label),
  );
  expect(formatThinkingOptionLabel({ id: "unbounded", label: "Experimental Budget" })).toBe(
    "Experimental budget",
  );
  expect(formatThinkingOptionLabel({ id: "xhigh", label: "XHigh (68 | 12m)" })).toBe(
    "X high (68 | 12m)",
  );
  expect(formatThinkingOptionLabel({ id: "think-hard" })).toBe("Think hard");
});
