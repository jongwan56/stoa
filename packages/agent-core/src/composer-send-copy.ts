import { text } from "@stoa/agent-core/i18n/text";
import { effectiveSendBehavior, type SendCommand } from "./composer-policy";
import type { SendWhileBusy } from "./pane-settings";

const SEND_COPY = {
  stop: "composer.input.interruptAgent",
  queue: "composer.input.queueMessage",
  steer: "composer.input.sendAndSteer",
  interrupt: "composer.input.sendAndInterrupt",
  send: "composer.input.sendMessage",
} as const;

export function composerSendCopy(
  command: SendCommand,
  behavior: SendWhileBusy,
  running: boolean,
  canStop: boolean,
  permissionPending: boolean,
) {
  const effective = effectiveSendBehavior(behavior, permissionPending);
  const purpose = canStop
    ? "stop"
    : command === "send" && running
      ? effective === "steer"
        ? "steer"
        : "interrupt"
      : command;
  const label = text(SEND_COPY[purpose]);
  return {
    purpose,
    accessibleName: label,
    tooltip: label,
    notice:
      purpose === "interrupt" && behavior !== effective
        ? text("composer.input.queueInterruptedForApproval")
        : null,
  };
}
