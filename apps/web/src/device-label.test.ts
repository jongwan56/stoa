import { expect, test } from "vitest";
import { deviceLabel } from "./device-label";

test("a device shows as its person's, without repeating the person's name", () => {
  expect(deviceLabel({ name: "Mac Studio", personName: "지훈" })).toBe("지훈의 Mac Studio");
  expect(deviceLabel({ name: "지훈 MacBook Pro", personName: "지훈" })).toBe("지훈의 MacBook Pro");
  expect(deviceLabel({ name: "지훈", personName: "지훈" })).toBe("지훈의 지훈");
  expect(deviceLabel({ name: "Galaxy Fold", personName: null })).toBe("Galaxy Fold");
  expect(deviceLabel({ name: "Galaxy Fold", personName: " " })).toBe("Galaxy Fold");
});
