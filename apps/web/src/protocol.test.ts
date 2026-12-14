import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  validateAgentClientMessage,
  validateAgentDaemonMessage,
  validateClientMessage,
  validateMutationRequest,
} from "./generated/protocol-validators";

const generatedDirectory = new URL("./generated/", import.meta.url);
const validatorSources = readdirSync(generatedDirectory)
  .filter((name) => name === "protocol-validators.js" || name.endsWith(".validator.js"))
  .map((name) => readFileSync(new URL(name, generatedDirectory), "utf8"));

describe("generated protocol validators", () => {
  test("stays browser-safe ESM without CommonJS runtime imports", () => {
    expect(validatorSources.length).toBeGreaterThan(1);
    for (const source of validatorSources) expect(source).not.toContain("require(");
  });

  test("accepts a representative client hello with additive fields", () => {
    expect(
      validateClientMessage({
        type: "hello",
        clientId: "018f292e-1e7c-7a90-bf44-123456789abc",
        versions: { minimum: 1, maximum: 1, future: true },
        capabilities: [],
        resumeAfter: 0,
        futureField: "ignored",
      }),
    ).toBe(true);
  });

  test("rejects an unsafe sequence and malformed mutation", () => {
    expect(
      validateClientMessage({
        type: "hello",
        clientId: "018f292e-1e7c-7a90-bf44-123456789abc",
        versions: { minimum: 1, maximum: 1 },
        capabilities: [],
        resumeAfter: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toBe(false);
    expect(validateMutationRequest({ type: "not-a-mutation" })).toBe(false);
  });

  test("accepts the Host actions and runtime metadata, and rejects pre-the Host commands", () => {
    const paneId = "018f292e-1e7c-7a90-bf44-123456789abc";
    const attachmentId = "018f292e-1e7c-7a90-bf44-123456789abd";
    const operationId = "018f292e-1e7c-7a90-bf44-123456789abe";
    expect(
      validateAgentClientMessage({
        type: "providerAction",
        paneId,
        attachmentId,
        operationId,
        sequence: 2,
        action: { type: "provider", method: "protocol", args: [{}] },
      }),
    ).toBe(true);
    expect(
      validateAgentClientMessage({
        type: "updateConfig",
        paneId,
        attachmentId,
        operationId,
        sequence: 2,
        model: "gpt-5.6-sol",
      }),
    ).toBe(false);
    expect(
      validateAgentDaemonMessage({
        type: "runtimeMetadataUpdated",
        paneId,
        streamEpoch: operationId,
        runtimeSequence: 3,
        metadata: {
          config: {
            model: "gpt-5.6-sol",
            effort: "high",
            permissionProfile: ":workspace",
          },
          models: [],
          permissionProfiles: [],
          contextUsage: {
            totalTokens: 120000,
            inputTokens: 100000,
            cachedInputTokens: 40000,
            outputTokens: 20000,
            reasoningOutputTokens: 5000,
            modelContextWindow: 400000,
          },
        },
      }),
    ).toBe(true);
  });
});
