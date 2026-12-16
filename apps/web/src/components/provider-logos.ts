import { SvgMarkup } from "../agent/icons/svg-markup";
import antigravity from "../assets/provider-logos/antigravity.svg?raw";
import antigravityColor from "../assets/provider-logos/antigravity-color.png";
import claude from "../assets/provider-logos/claude.svg?raw";
import claudeColor from "../assets/provider-logos/claude-color.svg";
import codex from "../assets/provider-logos/codex.svg?raw";
import codexColor from "../assets/provider-logos/codex-color.svg";
import grok from "../assets/provider-logos/grok.svg?raw";

/**
 * Product logos from LobeHub Icons (MIT; `sources.json` beside them records each file), which
 * identify their owners' agents: Antigravity (Google), Claude (Anthropic), Codex (OpenAI) and
 * Grok (xAI). The monochrome mark draws in `currentColor`; Grok has no color variant. The color
 * logo is drawn as an image, where WebKit draws an SVG's mask coarsely and at times not at all,
 * so a color logo that needs masks or filters, as Antigravity's does, comes as a PNG.
 */
const logos = new Map<string, { monochrome: string; color?: string }>([
  ["antigravity", { monochrome: antigravity, color: antigravityColor }],
  ["claude", { monochrome: claude, color: claudeColor }],
  ["codex", { monochrome: codex, color: codexColor }],
  ["grok", { monochrome: grok }],
]);

const SVG = "http://www.w3.org/2000/svg";

export function hasProviderLogo(id: string): boolean {
  return logos.has(id);
}

export function providerLogo(id: string, size: number, monochrome: boolean): SVGSVGElement | null {
  const logo = logos.get(id);
  if (!logo) return null;
  if (monochrome || !logo.color) return SvgMarkup({ markup: logo.monochrome, size });

  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  const image = document.createElementNS(SVG, "image");
  image.setAttribute("width", "24");
  image.setAttribute("height", "24");
  image.setAttribute("href", logo.color);
  svg.append(image);
  return svg;
}
