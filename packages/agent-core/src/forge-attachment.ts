import type { AgentAttachment, ForgeSearchItem } from "@stoa/agent-protocol/pane-wire";

type TextField = "body" | "projectPath" | "baseRefName" | "headRefName";

/** Those of the named fields that hold text; an empty or missing one is left out. */
function filled<Field extends TextField>(
  result: ForgeSearchItem,
  fields: readonly Field[],
): { [Key in Field]?: string } {
  const kept: { [Key in Field]?: string } = {};
  for (const field of fields) {
    const value = result[field];
    if (value) kept[field] = value;
  }
  return kept;
}

/** An issue or change request from a forge search, as a prompt sends it. */
export function forgeItemForAgent(result: ForgeSearchItem): AgentAttachment {
  const { number, title, url } = result;
  const about = { number, title, url, ...filled(result, ["body"]) };
  const isChange = result.kind === "change_request";
  const branches = isChange ? filled(result, ["baseRefName", "headRefName"]) : {};

  const place = { forge: result.forge ?? "github", ...filled(result, ["projectPath"]) };
  return isChange
    ? {
        type: "forge_change_request",
        mimeType: "application/stoa-forge-change-request",
        ...about,
        ...place,
        ...branches,
      }
    : { type: "forge_issue", mimeType: "application/stoa-forge-issue", ...about, ...place };
}
