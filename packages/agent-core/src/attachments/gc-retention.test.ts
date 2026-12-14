import { leaseAttachment, leasedAttachmentIds } from "@stoa/agent-core/attachment-leases";
import { expect, test } from "vitest";

test("an image two previews show stays leased until both let go, each only once", () => {
  const leases = [leaseAttachment("chart"), leaseAttachment("chart")];
  const leased = () => leasedAttachmentIds().has("chart");
  expect(leased()).toBe(true);

  const [first, second] = leases;
  first?.();
  first?.();
  expect(leased()).toBe(true);
  second?.();
  expect(leased()).toBe(false);
});
