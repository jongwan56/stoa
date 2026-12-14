/**
 * Draws an SVG document given as text: file-type icons, catalog and Host provider marks, plugin
 * icons. The document is rebuilt element by element rather than set as inner HTML, so only what
 * draws reaches the page: scripts, styles, foreign content, event handlers and references out of
 * the document are dropped, and an element not known to draw is left out with all it holds. Like
 * Lucide's glyphs it is hidden from assistive technology, since a name beside it says what it marks.
 */
export function SvgMarkup(props: {
  markup: string;
  size: number;
  /** The color `currentColor` in the markup takes; the markup's own colors stay. */
  color?: string;
}): SVGSVGElement | null {
  const template = sanitized(props.markup);
  if (!template) return null;
  const svg = template.cloneNode(true) as SVGSVGElement;
  svg.setAttribute("width", String(props.size));
  svg.setAttribute("height", String(props.size));
  if (props.color !== undefined) svg.setAttribute("color", props.color);
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

const SVG = "http://www.w3.org/2000/svg";

/** Elements that draw, by their names in markup. */
const DRAWING = new Set(
  (
    "circle clipPath defs ellipse filter g image line linearGradient marker mask path pattern " +
    "polygon polyline radialGradient rect stop symbol text textPath tspan use " +
    "feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting " +
    "feDisplacementMap feDistantLight feDropShadow feFlood feGaussianBlur feImage feMerge " +
    "feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile " +
    "feTurbulence"
  ).split(" "),
);
/** Elements whose text is drawn. */
const WRITING = new Set(["text", "textPath", "tspan"]);

/** A `url()` reaching out of the document; `url(#id)` stays inside it. */
const OUTSIDE_URL = /url\(\s*['"]?(?!#)/i;

const documents = new Map<string, SVGSVGElement | null>();

/** The drawing in `markup`, cleaned, or nothing when it is not an SVG document. */
function sanitized(markup: string): SVGSVGElement | null {
  const known = documents.get(markup);
  if (known !== undefined) return known;
  const parsed = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement;
  const drawing =
    parsed.localName === "svg" && parsed.getElementsByTagName("parsererror").length === 0
      ? (rebuild(parsed) as SVGSVGElement)
      : null;
  documents.set(markup, drawing);
  return drawing;
}

function rebuild(source: Element): Element {
  const copy = document.createElementNS(SVG, source.localName);
  for (const attribute of Array.from(source.attributes)) {
    const value = kept(attribute);
    if (value !== null) copy.setAttributeNS(attribute.namespaceURI, attribute.name, value);
  }
  for (const child of Array.from(source.childNodes)) {
    if (child instanceof Element && DRAWING.has(child.localName)) copy.append(rebuild(child));
    else if (
      child.nodeType === Node.TEXT_NODE &&
      WRITING.has(source.localName) &&
      child.textContent
    )
      copy.append(child.textContent);
  }
  return copy;
}

/** The value an attribute keeps, or `null` when it could run code or reach out of the document. */
function kept({ name, value }: Attr): string | null {
  if (name === "xmlns" || name.startsWith("xmlns:") || /^on/i.test(name)) return null;
  if (/javascript\s*:/i.test(value) || OUTSIDE_URL.test(value)) return null;
  if ((name === "href" || name === "xlink:href") && !value.startsWith("#")) return null;
  if (name !== "style") return value;
  const declarations = value
    .split(";")
    .map((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon < 0) return null;
      const property = declaration.slice(0, colon).trim();
      const setting = declaration.slice(colon + 1).trim();
      return property && setting ? `${property}:${setting}` : null;
    })
    .filter((declaration): declaration is string => declaration !== null);
  return declarations.length ? declarations.join(";") : null;
}
