import type { ToolCallGlyph } from "@stoa/agent-core/utils/tool-call-icon-name";
import type { Icon } from "@/ui/icon";
import {
  Bot,
  Cpu,
  Eye,
  Globe,
  Image,
  ListTodo,
  MessageCircleQuestionMark,
  MicVocal,
  Pencil,
  Search,
  Sparkles,
  SquareTerminal,
  Wrench,
} from "@/ui/icons";

/**
 * The Lucide glyph drawn for each tool-call icon the Agent core picks from a tool's name and
 * details (`utils/tool-call-icon-name`), on a call's row and atop its sheet.
 */
export const TOOL_CALL_GLYPHS: Readonly<Record<ToolCallGlyph, Icon>> = {
  wrench: Wrench,
  square_terminal: SquareTerminal,
  eye: Eye,
  pencil: Pencil,
  search: Search,
  globe: Globe,
  image: Image,
  bot: Bot,
  sparkles: Sparkles,
  brain: Cpu,
  list_todo: ListTodo,
  question: MessageCircleQuestionMark,
  mic_vocal: MicVocal,
};
