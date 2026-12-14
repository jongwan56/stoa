import type { ProviderPresentation } from "@stoa/agent-core/provider-presentation";
import { describe, expect, it } from "vitest";
import { featureGlyph, modeGlyph, modeSkipsApprovals, THINKING_GLYPH } from "./icons";

const claude: ProviderPresentation = {
  id: "claude",
  label: "Claude",
  description: "",
  defaultModeId: "default",
  modes: [
    { id: "plan", label: "Plan", icon: "ShieldPlus", colorTier: "safe" },
    { id: "default", label: "Default", icon: "ShieldQuestionMark", colorTier: "moderate" },
    { id: "odd", label: "Odd", icon: "Mic", colorTier: "moderate" },
    { id: "proto", label: "Proto", icon: "toString", colorTier: "moderate" },
  ],
};

describe("mode glyphs", () => {
  it("prefer the supported icon the provider reports", () => {
    expect(modeGlyph("claude", { id: "plan", label: "Plan" }, [claude])).toBe("shield-plus");
    expect(modeGlyph("claude", { id: "plan", label: "Plan", icon: "Eye" }, [claude])).toBe("eye");
  });

  it("distinguish known modes when the Host sends only their IDs and labels", () => {
    const cases = [
      ["codex", "read-only", "eye"],
      ["codex", "auto", "shield"],
      ["codex", "auto-review", "shield-check"],
      ["codex", "full-access", "shield-off"],
      ["claude", "default", "shield-question-mark"],
      ["claude", "acceptEdits", "file-pen-line"],
      ["claude", "plan", "list-todo"],
      ["claude", "auto", "shield-check"],
      ["claude", "bypassPermissions", "shield-off"],
      ["copilot", "https://agentclientprotocol.com/protocol/session-modes#plan", "list-todo"],
      ["copilot", "allow-all", "shield-off"],
    ] as const;
    for (const [provider, id, glyph] of cases) {
      expect(modeGlyph(provider, { id, label: id }, [])).toBe(glyph);
      expect(modeSkipsApprovals(provider, { id, label: id }, [])).toBe(glyph === "shield-off");
    }
  });

  it("reads a provider's reported approval bypass from its mode metadata", () => {
    const mode = { id: "unattended", label: "Unattended" };
    const definition = { ...claude, modes: [{ ...mode, icon: "ShieldOff", colorTier: "danger" }] };
    expect(modeSkipsApprovals("claude", mode, [definition])).toBe(true);
    expect(modeSkipsApprovals("claude", { ...mode, icon: "ShieldCheck" }, [definition])).toBe(
      false,
    );
    expect(modeSkipsApprovals("claude", { ...mode, icon: "ShieldOff" }, [])).toBe(true);
    expect(modeSkipsApprovals("claude", mode, [])).toBe(false);
  });

  it("use a bot for an unrecognized mode with no supported icon", () => {
    for (const id of ["odd", "proto", "missing"]) {
      expect(modeGlyph("claude", { id, label: id }, [claude])).toBe("bot");
    }
    expect(modeGlyph("codex", { id: "plan", label: "Plan" }, [claude])).toBe("bot");
  });
});

describe("feature glyphs", () => {
  it("prefer the supported icon an option names", () => {
    expect(featureGlyph("codex", { key: "service_tier", icon: "shield-check" })).toBe(
      "shield-check",
    );
  });

  it("distinguish the native controls when the Host omits their icons", () => {
    expect(featureGlyph("codex", { key: "service_tier" })).toBe("zap");
    expect(featureGlyph("codex", { key: "plan_mode" })).toBe("list-todo");
    expect(featureGlyph("claude", { key: "fast_mode" })).toBe("zap");
  });

  it("uses the approval shield for the shared ACP Auto Accept toggle", () => {
    for (const provider of ["copilot", "antigravity", "custom"]) {
      expect(featureGlyph(provider, { key: "auto_accept" })).toBe("shield-check");
    }
  });

  it("use the settings sliders for unfamiliar options without supported icons", () => {
    expect(featureGlyph("codex", { key: "custom" })).toBe("settings-2");
    expect(featureGlyph("custom", { key: "plan_mode" })).toBe("settings-2");
    expect(featureGlyph("custom", { key: "custom", icon: "Mic" })).toBe("settings-2");
  });
});

it("uses a lightbulb for reasoning effort", () => {
  expect(THINKING_GLYPH).toBe("lightbulb");
});
