import {
  type ControlFit,
  TOOLBAR_DISCS,
  TOOLBAR_HEIGHTS,
  toolbarGlyphs,
} from "@stoa/agent-core/controls-layout";
import { ICON_STROKE_WIDTH } from "@stoa/agent-core/ui-tokens";

const inset = 16;
const touchDisc = TOOLBAR_DISCS.touch;
const touchBottom = 4;
const pressCenter = TOOLBAR_HEIGHTS.touch / 2;
const discEdge = touchBottom + pressCenter - touchDisc / 2;
const plusInk = toolbarGlyphs("touch").icon.size * (14 / 24) + ICON_STROKE_WIDTH;

const rails = {
  touch: {
    inset,
    top: 12,
    bottom: touchBottom,
    radius: touchDisc / 2 + discEdge,
    attachReach: (touchDisc - plusInk) / 2,
    sendReach: inset - discEdge,
  },
  pointer: {
    inset,
    top: 16,
    bottom: 12,
    // A Pane sheet's corner, so the Composer reads as part of the sheet it sits on.
    radius: 12,
    attachReach: 6,
    sendReach: 6,
  },
} as const;

export function composerRails(sizing: ControlFit) {
  return rails[sizing];
}
