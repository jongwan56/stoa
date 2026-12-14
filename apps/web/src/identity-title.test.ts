import { describe, expect, it } from "vitest";
import type { IdentityView } from "./api";
import { navigationRowTitle, shownTitle } from "./identity-title";

const identity = (fields: Partial<IdentityView>): IdentityView => ({
  id: "pane",
  revision: 1,
  ...fields,
});

describe("shownTitle", () => {
  it("shows a rename, then a title a person set in the agent's record, then the generated one", () => {
    const generated = { title: "Generated", description: "Fixes the login." };
    expect(shownTitle(identity({ ...generated, manualTitle: "Typed", nativeTitle: "Agent" }))).toBe(
      "Typed",
    );
    expect(
      shownTitle(identity({ ...generated, nativeTitle: "Renamed", nativeTitleNamed: true })),
    ).toBe("Renamed");
    expect(shownTitle(identity({ ...generated, nativeTitle: "Made up" }))).toBe("Generated");
  });

  it("lets the agent's own title stand in only where Stoa generated none", () => {
    expect(shownTitle(identity({ nativeTitle: "Made up" }))).toBe("Made up");
    expect(shownTitle(identity({ title: "Agent", nativeTitle: "Made up" }))).toBe("Made up");
    expect(shownTitle(identity({ title: "Agent" }))).toBe("Agent");
    expect(shownTitle(undefined)).toBeUndefined();
  });
});

describe("navigationRowTitle", () => {
  const workspace = "클라우드 청구 금액";
  const tab = `${workspace}: 전체 금액 검토`;

  it("omits a Workspace prefix followed by a colon and space", () => {
    expect(navigationRowTitle(tab, workspace)).toBe("전체 금액 검토");
  });

  it("keeps a title equal to an ancestor or with no text after the separator", () => {
    expect(navigationRowTitle(workspace, workspace)).toBe(workspace);
    expect(navigationRowTitle(tab, workspace, tab)).toBe(tab);
    expect(navigationRowTitle(`${workspace}: `, workspace)).toBe(`${workspace}: `);
  });

  it("keeps titles whose prefix or separator differs", () => {
    expect(navigationRowTitle("금액 검토", workspace)).toBe("금액 검토");
    expect(navigationRowTitle(`${workspace}:검토`, workspace)).toBe(`${workspace}:검토`);
  });

  it("checks the full Tab title, its displayed label, and the Workspace for Pane rows", () => {
    expect(navigationRowTitle(`${tab}: 영수증 확인`, workspace, tab)).toBe("영수증 확인");
    expect(navigationRowTitle("전체 금액 검토: 영수증 확인", workspace, tab)).toBe("영수증 확인");
    expect(navigationRowTitle(`${workspace}: 청구서 비교`, workspace, tab)).toBe("청구서 비교");
  });
});
