import { type Accessor, type Child, effect } from "@stoa/view";
import type { IconNode } from "lucide";
import { cn } from "@/lib/utils";

export interface IconProps {
  class?: string | Accessor<string | undefined>;
  /** Width and height in px; the icon's CSS size wins where a class sets one. */
  size?: number;
  "stroke-width"?: number | string;
  /** The stroke, `currentColor` unless given, as Lucide's `color`. */
  color?: string;
  /** The fill inside the outline, none unless given. */
  fill?: string;
  style?: string | Record<string, string | number | null | undefined>;
  /** Naming the icon makes it an image for assistive technology; otherwise it is hidden. */
  "aria-label"?: string;
  role?: string;
  "data-icon"?: string;
  "data-slot"?: string;
  ref?: (element: SVGSVGElement) => void;
}

export type Icon = (props: IconProps) => Child;

/** A Lucide icon component drawing `node` as an inline SVG with `classes`. */
export function icon(classes: string, node: IconNode): Icon {
  return (props: IconProps) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const size = String(props.size ?? 24);
    const attributes: Record<string, string> = {
      xmlns: "http://www.w3.org/2000/svg",
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: props.fill ?? "none",
      stroke: props.color ?? "currentColor",
      "stroke-width": String(props["stroke-width"] ?? 2),
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    };
    for (const [name, value] of Object.entries(attributes)) svg.setAttribute(name, value);
    if (props["aria-label"]) {
      svg.setAttribute("aria-label", props["aria-label"]);
      svg.setAttribute("role", props.role ?? "img");
    } else {
      svg.setAttribute("aria-hidden", "true");
      if (props.role) svg.setAttribute("role", props.role);
    }
    for (const key of ["data-icon", "data-slot"] as const) {
      const value = props[key];
      if (value) svg.setAttribute(key, value);
    }
    for (const [tag, attrs] of node) {
      const child = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attrs)) child.setAttribute(name, String(value));
      svg.append(child);
    }
    const style = props.style;
    if (typeof style === "string") svg.setAttribute("style", style);
    else if (style)
      for (const [name, value] of Object.entries(style))
        if (value != null) svg.style.setProperty(name, String(value));
    const value = props.class;
    const apply = (extra: string | undefined) => svg.setAttribute("class", cn(classes, extra));
    if (typeof value === "function") effect(() => apply(value()));
    else apply(value);
    props.ref?.(svg);
    return svg;
  };
}
