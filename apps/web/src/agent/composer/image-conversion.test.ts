import { describe, expect, test } from "vitest";
import { needsConversion } from "./image-conversion";

// Stoa: an image its agent does not take is converted before sending (patch 0037).
describe("an image the Composer converts", () => {
  const claude = ["image/jpeg", "image/png", "image/gif", "image/webp"];

  test("is one in a format its provider does not take", () => {
    expect(needsConversion("image/heic", claude)).toBe(true);
    expect(needsConversion("image/avif", claude)).toBe(true);
    expect(needsConversion("image/jpeg", claude)).toBe(false);
  });

  test("is none for a provider that names no formats, and never a file", () => {
    expect(needsConversion("image/heic", undefined)).toBe(false);
    expect(needsConversion("image/heic", [])).toBe(false);
    expect(needsConversion("application/pdf", claude)).toBe(false);
  });
});
