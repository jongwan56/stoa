import { composerSendCopy } from "@stoa/agent-core/composer-send-copy";
import { text } from "@stoa/agent-core/i18n/text";
import { describe, expect, it } from "vitest";

describe("composer send copy", () => {
  const flags = [false, true] as const;
  const combinations = (["send", "queue"] as const).flatMap((command) =>
    (["steer", "interrupt", "queue"] as const).flatMap((behavior) =>
      flags.flatMap((running) =>
        flags.flatMap((canStop) =>
          flags.map(
            (permissionPending) =>
              [command, behavior, running, canStop, permissionPending] as const,
          ),
        ),
      ),
    ),
  );
  it.each(combinations)(
    "uses one name for %s/%s (running %s, can stop %s, approval pending %s)",
    (command, behavior, running, canStop, permissionPending) => {
      const { accessibleName, tooltip } = composerSendCopy(
        command,
        behavior,
        running,
        canStop,
        permissionPending,
      );
      expect(tooltip.split("\n")[0]).toBe(accessibleName);
    },
  );

  it.each([
    ["send", "interrupt", true, true, "interruptAgent"],
    ["queue", "queue", true, false, "queueMessage"],
    ["send", "interrupt", true, false, "sendAndInterrupt"],
    ["send", "steer", true, false, "sendAndSteer"],
    ["send", "interrupt", false, false, "sendMessage"],
    ["send", "queue", true, false, "sendAndInterrupt"],
  ] as const)("names the %s action for %s", (command, behavior, running, stop, label) => {
    expect(composerSendCopy(command, behavior, running, stop, false).accessibleName).toBe(
      text(`composer.input.${label}`),
    );
  });

  it("explains the pending approval when the default send interrupts instead of queueing", () => {
    expect(composerSendCopy("send", "queue", true, false, true)).toMatchObject({
      purpose: "interrupt",
      notice: text("composer.input.queueInterruptedForApproval"),
    });
    expect(composerSendCopy("queue", "queue", true, false, true).notice).toBeNull();
    expect(composerSendCopy("send", "queue", false, false, true).notice).toBeNull();
    expect(composerSendCopy("send", "interrupt", true, false, true).notice).toBeNull();
  });
});
