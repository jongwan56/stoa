import { draftSubmissionError } from "@stoa/agent-core/draft-provider";
import { expect, test } from "vitest";

const ready = {
  connected: true,
  cwd: "/project",
  availableProviders: 1,
  provider: "codex",
  loading: false,
};

test("a disconnected draft reports the Host before its missing catalog", () => {
  expect(
    draftSubmissionError({
      ...ready,
      connected: false,
      availableProviders: 0,
      provider: null,
      loading: true,
    }),
  ).toBe("호스트 연결이 끊겨 세션을 시작할 수 없습니다");
});

test("waits while the Host resolves defaults, then allows the provider's own model", () => {
  expect(draftSubmissionError({ ...ready, loading: true })).toBe("호스트의 기본 모델을 읽는 중…");
  expect(draftSubmissionError(ready)).toBeNull();
});
