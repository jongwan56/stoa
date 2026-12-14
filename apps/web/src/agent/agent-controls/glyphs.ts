import type { ControlGlyph } from "@stoa/agent-core/agent-controls/icons";
import type { Icon } from "@/ui/icon";
import {
  Bot,
  Eye,
  FilePenLine,
  Lightbulb,
  ListTodo,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldEllipsis,
  ShieldOff,
  ShieldPlus,
  ShieldQuestionMark,
  Zap,
} from "@/ui/icons";

/** The Lucide icon each agent control glyph is drawn with. */
const drawn: Readonly<Record<ControlGlyph, Icon>> = {
  bot: Bot,
  eye: Eye,
  "file-pen-line": FilePenLine,
  lightbulb: Lightbulb,
  "list-todo": ListTodo,
  "settings-2": Settings2,
  shield: Shield,
  "shield-alert": ShieldAlert,
  "shield-check": ShieldCheck,
  "shield-ellipsis": ShieldEllipsis,
  "shield-off": ShieldOff,
  "shield-plus": ShieldPlus,
  "shield-question-mark": ShieldQuestionMark,
  zap: Zap,
};

export function glyphIcon(glyph: ControlGlyph): Icon {
  return drawn[glyph];
}
