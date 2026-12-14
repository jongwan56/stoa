// @vitest-environment jsdom
import { beforeEach, expect, test } from "vitest";
import type { MutationRequest } from "./generated/v3-mutation.schema";
import {
  forgetMutation,
  MUTATION_OUTBOX_KEY,
  pendingMutations,
  rememberMutation,
} from "./mutation-outbox";

const request: MutationRequest = {
  clientId: "01900000-0000-7000-8000-000000000001",
  mutationId: "01900000-0000-7000-8000-000000000002",
  preconditions: [],
  command: {
    type: "workspaceRename",
    workspaceId: "01900000-0000-7000-8000-000000000003",
    name: "Durable",
  },
};

beforeEach(() => localStorage.clear());

test("keeps one durable copy until a mutation receives a definitive response", () => {
  rememberMutation(request);
  rememberMutation(request);
  expect(pendingMutations()).toEqual([request]);

  forgetMutation(request.mutationId);
  expect(pendingMutations()).toEqual([]);
  expect(localStorage.getItem(MUTATION_OUTBOX_KEY)).toBeNull();
});

test("drops corrupt or invalid pending mutations", () => {
  localStorage.setItem(MUTATION_OUTBOX_KEY, JSON.stringify([request, { mutationId: "invalid" }]));
  expect(pendingMutations()).toEqual([request]);
});
