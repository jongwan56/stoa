import type { Icon } from "@/ui/icon";
import * as icons from "@/ui/icons";
import { hasProviderLogo, providerLogo } from "./provider-logos";

const marks = new Map<string, Icon>([
  ["auggie", icons.ArrowUpRight],
  ["cline", icons.CodeXml],
  ["copilot", icons.BotMessageSquare],
  ["cursor", icons.MousePointer2],
  ["devin", icons.Compass],
  ["dirac", icons.Fingerprint],
  ["factory-droid", icons.Cpu],
  ["fast-agent", icons.Gauge],
  ["gemini", icons.Sparkles],
  ["goose", icons.Feather],
  ["hermes", icons.Command],
  ["kimi", icons.CircleDot],
  ["kiro", icons.Scan],
  ["minimax", icons.Binary],
  ["minimax-code", icons.Binary],
  ["mistral-vibe", icons.Zap],
  ["qwen-code", icons.Hexagon],
]);

const initials = new Map([
  ["agoragentic-acp", "AG"],
  ["amp-acp", "AM"],
  ["autohand", "AH"],
  ["codebuddy-code", "CB"],
  ["codewhale", "CW"],
  ["cortex-code", "CX"],
  ["corust-agent", "CR"],
  ["crow-cli", "CC"],
  ["deepagents", "DA"],
  ["dimcode", "DC"],
  ["fx", "FX"],
  ["gjc", "GJ"],
  ["glm-acp-agent", "GL"],
  ["hoplite", "HO"],
  ["junie", "JU"],
  ["kilo", "KL"],
  ["minion-code", "MC"],
  ["nova", "NO"],
  ["poolside", "PS"],
  ["qoder", "QO"],
  ["sigit", "SI"],
  ["stakpak", "SP"],
  ["traecli", "TR"],
  ["vtcode", "VT"],
]);

export const providerMarkId = (provider: string) => (provider === "agy" ? "antigravity" : provider);

export function hasProviderIcon(provider: string): boolean {
  const id = providerMarkId(provider);
  return hasProviderLogo(id) || marks.has(id) || initials.has(id);
}

/**
 * A provider's logo, glyph or framed initials as an SVG element;
 * null for a provider with neither.
 */
export function providerIcon({
  provider,
  class: className,
  size = 16,
  monochrome = false,
}: {
  provider: string;
  class?: string;
  size?: number;
  monochrome?: boolean;
}): SVGSVGElement | null {
  const id = providerMarkId(provider);
  const logo = providerLogo(id, size, monochrome);
  const mark = marks.get(id);
  let svg: SVGSVGElement;
  if (logo) {
    svg = logo;
    if (className) svg.setAttribute("class", className);
  } else if (mark) {
    svg = mark({ class: className, size }) as SVGSVGElement;
  } else {
    const label = initials.get(id);
    if (!label) return null;
    const ns = "http://www.w3.org/2000/svg";
    svg = document.createElementNS(ns, "svg");
    if (className) svg.setAttribute("class", className);
    for (const [name, value] of Object.entries({
      width: String(size),
      height: String(size),
      viewBox: "0 0 24 24",
      fill: "none",
    }))
      svg.setAttribute(name, value);
    const rect = document.createElementNS(ns, "rect");
    for (const [name, value] of Object.entries({
      x: "2",
      y: "4",
      width: "20",
      height: "16",
      rx: "4",
      stroke: "currentColor",
      "stroke-width": "1.75",
    }))
      rect.setAttribute(name, value);
    const text = document.createElementNS(ns, "text");
    for (const [name, value] of Object.entries({
      x: "12",
      y: "15",
      "text-anchor": "middle",
      "font-size": "8",
      "font-family": "system-ui, sans-serif",
      "font-weight": "700",
      fill: "currentColor",
    }))
      text.setAttribute(name, value);
    text.textContent = label;
    svg.append(rect, text);
  }
  svg.setAttribute("data-provider-icon", provider);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  return svg;
}
