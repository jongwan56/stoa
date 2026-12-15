/**
 * Builds real DOM from JSX and keeps it current with signals.
 *
 * JSX produces descriptions that become DOM top-down when inserted, so a component runs inside its
 * parent's scope and sees the context its ancestors provide. A component runs once; what changes
 * later is read through accessors: a function given as an attribute or a child is an effect that
 * updates exactly that attribute or that region of children.
 */
import {
  type Accessor,
  computed,
  effect,
  getOwner,
  Owner,
  onCleanup,
  read,
  root,
  runWithOwner,
  scope,
  signal,
  untrack,
} from "./reactive";

const descriptorTag = Symbol("stoa.view.descriptor");

export interface Descriptor {
  readonly [descriptorTag]: true;
  readonly type: string | Component<never>;
  readonly props: Record<string, unknown>;
}

/** Anything that can be inserted: nodes, JSX, text, lists, and accessors of those. */
export type Child =
  | Node
  | Descriptor
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | readonly Child[]
  | (() => Child);

// biome-ignore lint/suspicious/noExplicitAny: a component is called with whatever props it declares
export type Component<P = any> = (props: P) => Child;

export function isDescriptor(value: unknown): value is Descriptor {
  return typeof value === "object" && value !== null && descriptorTag in value;
}

export function describe(
  type: string | Component<never>,
  props: Record<string, unknown>,
): Descriptor {
  return { [descriptorTag]: true, type, props };
}

export const Fragment = (props: { children?: Child }): Child => props.children;

const SVG_NS = "http://www.w3.org/2000/svg";
const MATHML_NS = "http://www.w3.org/1998/Math/MathML";
/** Elements that exist only in SVG. `a`, `title`, `style` and `script` default to HTML. */
const svgOnly = new Set(
  "svg animate animateMotion animateTransform circle clipPath defs desc ellipse feBlend feColorMatrix feComposite feFlood feGaussianBlur feMerge feMergeNode feOffset filter foreignObject g image line linearGradient marker mask metadata path pattern polygon polyline radialGradient rect stop switch symbol text textPath tspan use view".split(
    " ",
  ),
);

/** React-style event names whose DOM name is not just the lowercased rest. */
const eventNames: Record<string, string> = { DoubleClick: "dblclick" };

function eventName(key: string): { name: string; capture: boolean } {
  let rest = key.slice(2);
  const capture = rest.endsWith("Capture") && rest !== "Capture";
  if (capture) rest = rest.slice(0, -"Capture".length);
  return { name: eventNames[rest] ?? rest.toLowerCase(), capture };
}

const attributeNames: Record<string, string> = { className: "class", htmlFor: "for" };

/** Properties set on the element, not as attributes, so they track what the user changed. */
const liveProperties = new Set([
  "value",
  "checked",
  "selected",
  "indeterminate",
  "muted",
  "defaultValue",
  "defaultChecked",
  "innerHTML",
  "textContent",
  "scrollTop",
  "scrollLeft",
]);

function setStyle(element: HTMLElement | SVGElement, value: unknown, previous: unknown): void {
  const style = element.style;
  if (value == null || value === false) {
    element.removeAttribute("style");
    return;
  }
  if (typeof value === "string") {
    style.cssText = value;
    return;
  }
  const next = value as Record<string, string | number | null | undefined>;
  if (previous && typeof previous === "object") {
    for (const key of Object.keys(previous)) if (!(key in next)) setStyleProperty(style, key, null);
  } else if (typeof previous === "string") {
    style.cssText = "";
  }
  for (const [key, entry] of Object.entries(next)) setStyleProperty(style, key, entry);
}

function setStyleProperty(
  style: CSSStyleDeclaration,
  key: string,
  value: string | number | null | undefined,
): void {
  const name = key.startsWith("--")
    ? key
    : key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  if (value == null || value === "") style.removeProperty(name);
  else style.setProperty(name, String(value));
}

function setProperty(
  element: Element,
  key: string,
  value: unknown,
  previous: unknown,
  svg: boolean,
): void {
  if (key === "style") {
    setStyle(element as HTMLElement, value, previous);
    return;
  }
  if (key === "class" || key === "className") {
    if (value == null || value === false || value === "") element.removeAttribute("class");
    else element.setAttribute("class", String(value));
    return;
  }
  if (liveProperties.has(key)) {
    const target = element as unknown as Record<string, unknown>;
    const next = key === "value" || key === "defaultValue" ? (value ?? "") : value;
    if (target[key] !== next) target[key] = next;
    return;
  }
  if (key.startsWith("aria-") || key.startsWith("data-")) {
    if (value == null) element.removeAttribute(key);
    else element.setAttribute(key, String(value));
    return;
  }
  const attribute = attributeNames[key] ?? (svg ? key : key.toLowerCase());
  // Enumerated attributes whose absence means their default, not "off": write the word.
  const words = enumerated[attribute];
  if (words) {
    if (value == null) element.removeAttribute(attribute);
    else
      element.setAttribute(
        attribute,
        typeof value === "boolean" ? (value ? words[0] : words[1]) : String(value),
      );
    return;
  }
  if (
    !svg &&
    key in element &&
    typeof (element as unknown as Record<string, unknown>)[key] === "boolean"
  ) {
    (element as unknown as Record<string, unknown>)[key] = Boolean(value);
    // Reflect the state for selectors and tests that read the attribute.
    if (value) element.setAttribute(attribute, "");
    else element.removeAttribute(attribute);
    return;
  }
  if (value == null || value === false) element.removeAttribute(attribute);
  else element.setAttribute(attribute, value === true ? "" : String(value));
}

/** Enumerated attributes and their words for true and false. */
const enumerated: Record<string, [string, string]> = {
  spellcheck: ["true", "false"],
  draggable: ["true", "false"],
  contenteditable: ["true", "false"],
  autocorrect: ["on", "off"],
  translate: ["yes", "no"],
};

type Listener = EventListenerOrEventListenerObject;

function createElement(type: string, props: Record<string, unknown>, parentSvg: boolean): Element {
  const svg = svgOnly.has(type) || (parentSvg && type !== "foreignObject");
  const element =
    type === "math"
      ? document.createElementNS(MATHML_NS, type)
      : svg
        ? document.createElementNS(SVG_NS, type)
        : document.createElement(type);
  let ref: ((element: Element) => void) | undefined;
  const deferred: [string, unknown][] = [];
  for (const [key, value] of Object.entries(props)) {
    if (key === "children" || key === "key") continue;
    if (key === "ref") {
      ref = value as (element: Element) => void;
      continue;
    }
    if (key.length > 2 && key.startsWith("on") && key[2] === key[2]?.toUpperCase()) {
      if (value == null) continue;
      const { name, capture } = eventName(key);
      element.addEventListener(name, value as Listener, capture);
      continue;
    }
    // A select's value applies once the options it selects exist.
    if (key === "value" || key === "defaultValue") {
      deferred.push([key, value]);
      continue;
    }
    bind(element, key, value, svg);
  }
  if ("children" in props)
    insert(element, props.children as Child, null, svg && type !== "foreignObject");
  for (const [key, value] of deferred) bind(element, key, value, svg);
  if (ref) ref(element);
  return element;
}

function bind(element: Element, key: string, value: unknown, svg: boolean): void {
  if (typeof value === "function") {
    let previous: unknown;
    effect(() => {
      const next = (value as () => unknown)();
      setProperty(element, key, next, previous, svg);
      previous = next;
    });
  } else {
    setProperty(element, key, value, undefined, svg);
  }
}

/**
 * Inserts a child into `parent` before `before`, in the current scope. Dynamic parts sit between
 * marker comments, so they stay correct wherever their range is moved, even before it is attached.
 */
export function insert(parent: Node, child: Child, before: Node | null = null, svg = false): void {
  if (child == null || typeof child === "boolean") return;
  if (typeof child === "string" || typeof child === "number" || typeof child === "bigint") {
    parent.insertBefore(document.createTextNode(String(child)), before);
    return;
  }
  if (child instanceof Node) {
    parent.insertBefore(child, before);
    return;
  }
  if (Array.isArray(child)) {
    for (const entry of child as Child[]) insert(parent, entry, before, svg);
    return;
  }
  if (typeof child === "function") {
    region(parent, child as () => Child, before, svg);
    return;
  }
  if (isDescriptor(child)) {
    const { type, props } = child;
    if (typeof type === "string") {
      parent.insertBefore(createElement(type, props, svg), before);
      return;
    }
    const result = untrack(() => (type as Component)(props));
    insert(parent, result, before, svg);
  }
}

/** A start and end marker around nodes that are replaced or moved together. */
class Range {
  readonly start = document.createComment("");
  readonly end = document.createComment("");
  constructor(parent: Node, before: Node | null) {
    parent.insertBefore(this.start, before);
    parent.insertBefore(this.end, before);
  }
  /** The nodes between the markers. */
  nodes(): Node[] {
    const nodes: Node[] = [];
    for (let node = this.start.nextSibling; node && node !== this.end; node = node.nextSibling)
      nodes.push(node);
    return nodes;
  }
  clear(): void {
    for (const node of this.nodes()) node.parentNode?.removeChild(node);
  }
  /** Moves the markers and everything between them before `before` in `parent`. */
  moveBefore(parent: Node, before: Node | null): void {
    const nodes = [this.start, ...this.nodes(), this.end];
    for (const node of nodes) parent.insertBefore(node, before);
  }
  remove(): void {
    this.clear();
    this.start.parentNode?.removeChild(this.start);
    this.end.parentNode?.removeChild(this.end);
  }
}

/** Children kept current by an effect; a text result updates its text node in place. */
function region(parent: Node, render: () => Child, before: Node | null, svg: boolean): void {
  const range = new Range(parent, before);
  let text: Text | null = null;
  effect(() => {
    const value = render();
    if (typeof value === "string" || typeof value === "number") {
      const data = String(value);
      if (text && text.parentNode === range.end.parentNode && text.nextSibling === range.end) {
        if (text.data !== data) text.data = data;
        return;
      }
      range.clear();
      text = document.createTextNode(data);
      range.end.parentNode?.insertBefore(text, range.end);
      return;
    }
    text = null;
    range.clear();
    const target = range.end.parentNode;
    if (target) untrack(() => insert(target, value, range.end, svg));
  });
}

/** Makes nodes from a child in the current scope, held in a fragment until inserted. */
export function render(child: Child, svg = false): DocumentFragment {
  const fragment = document.createDocumentFragment();
  insert(fragment, child, null, svg);
  return fragment;
}

/**
 * Renders `view` into `container` in a scope of its own and returns the function that removes the
 * DOM and disposes everything the view created.
 */
export function mount(view: Child, container: Element | DocumentFragment): () => void {
  return root((dispose) => {
    const range = new Range(container, null);
    insert(container, view, range.end, container instanceof SVGElement);
    return () => {
      dispose();
      range.remove();
    };
  });
}

/** Makes one element from JSX in the current scope, for code that needs the node itself. */
export function element<E extends Element = HTMLElement>(child: Child): E {
  const fragment = render(child);
  const found = fragment.firstElementChild;
  if (!found || fragment.childNodes.length !== 1)
    throw new Error("Expected JSX that makes one element");
  return found as E;
}

/** Shows `children` while `when` is truthy, `fallback` otherwise. Children exist only while shown. */
export function Show<T>(props: {
  when: T | Accessor<T>;
  fallback?: Child;
  children: Child | ((value: Accessor<NonNullable<T>>) => Child);
}): Child {
  const value = computed(() => read(props.when));
  const shown = computed(() => Boolean(value()));
  return () => {
    if (!shown()) return props.fallback ?? null;
    const children = props.children;
    if (typeof children === "function" && children.length > 0)
      return untrack(() =>
        (children as (value: Accessor<NonNullable<T>>) => Child)(() => value() as NonNullable<T>),
      );
    return children as Child;
  };
}

class RowOwner extends Owner {
  moves?: Set<() => void>;
}

/** Runs after an existing For row containing this scope moves, including outer rows. */
export function onRowMove(callback: () => void): void {
  for (let owner = getOwner(); owner; owner = owner.parent) {
    if (!(owner instanceof RowOwner)) continue;
    owner.moves ??= new Set();
    const moves = owner.moves;
    moves.add(callback);
    onCleanup(() => moves.delete(callback));
  }
}

// Keep a longest increasing subsequence of the old positions in the new order. A new row
// (-1) has no position yet. Each tail has the smallest final position seen for its length.
function stationaryRows(positions: number[]): Set<number> {
  type Tail = { index: number; position: number; previous?: Tail };
  const tails: Tail[] = [];
  for (const [index, position] of positions.entries()) {
    if (position < 0) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((tails[mid] as Tail).position < position) low = mid + 1;
      else high = mid;
    }
    tails[low] = { index, position, previous: tails[low - 1] };
  }
  const stationary = new Set<number>();
  for (let tail = tails.at(-1); tail; tail = tail.previous) stationary.add(tail.index);
  return stationary;
}

interface Row<T> {
  item: ReturnType<typeof signal<T>>;
  index: ReturnType<typeof signal<number>>;
  range: Range;
  owner: RowOwner;
}

/**
 * Renders a list, keeping each row's DOM and scope while its key stays in the list. Rows get their
 * item and index as accessors, so a row whose item changed under the same key updates in place.
 */
export function For<T>(props: {
  each: readonly T[] | Accessor<readonly T[] | null | undefined>;
  keyBy?: (item: T, index: number) => unknown;
  fallback?: Child;
  children: (item: Accessor<T>, index: Accessor<number>) => Child;
}): Child {
  const holder = document.createDocumentFragment();
  const list = new Range(holder, null);
  const keyOf = props.keyBy ?? ((item: T) => item);
  const owner = getOwner();
  let rows = new Map<unknown, Row<T>>();
  let fallback: { range: Range; dispose: () => void } | undefined;

  onCleanup(() => {
    for (const row of rows.values()) row.owner.dispose();
    fallback?.dispose();
  });

  effect(() => {
    const items = read(props.each) ?? [];
    untrack(() => {
      const parent = list.end.parentNode as Node;
      // New rows are made aside and put in place below, so the rows already shown stay where
      // they are instead of being moved around the new ones (which redraws them).
      const staging = document.createDocumentFragment();
      const next = new Map<unknown, Row<T>>();
      const order: Row<T>[] = [];
      const positions: number[] = [];
      let lastPosition = -1;
      let reordered = false;
      items.forEach((item, index) => {
        let key = keyOf(item, index);
        // Duplicate keys get rows of their own rather than sharing one.
        while (next.has(key)) key = [key, index];
        let row = rows.get(key);
        if (row) {
          rows.delete(key);
          const position = row.index.peek();
          positions.push(position);
          if (position < lastPosition) reordered = true;
          lastPosition = position;
          row.item.set(item);
          row.index.set(index);
        } else {
          positions.push(-1);
          const itemSignal = signal(item);
          const indexSignal = signal(index);
          const rowOwner = new RowOwner(owner);
          const range = new Range(staging, null);
          runWithOwner(rowOwner, () =>
            insert(staging, props.children(itemSignal, indexSignal), range.end),
          );
          row = { item: itemSignal, index: indexSignal, range, owner: rowOwner };
        }
        next.set(key, row);
        order.push(row);
      });
      for (const row of rows.values()) {
        row.owner.dispose();
        row.range.remove();
      }
      rows = next;

      const wantFallback = order.length === 0 && props.fallback != null;
      if (!wantFallback && fallback) {
        fallback.dispose();
        fallback.range.remove();
        fallback = undefined;
      }
      if (wantFallback && !fallback) {
        fallback = runWithOwner(owner, () =>
          scope((dispose) => {
            const range = new Range(parent, list.end);
            insert(parent, props.fallback as Child, range.end);
            return { range, dispose };
          }),
        );
      }
      // Walk back from the end, moving only rows that are out of place. Moving a node takes focus
      // from it, so an element that had focus gets it back.
      const stationary = reordered ? stationaryRows(positions) : null;
      const focused = parent.ownerDocument?.activeElement ?? null;
      let anchor: Node = list.end;
      for (let i = order.length - 1; i >= 0; i--) {
        const row = order[i] as Row<T>;
        if (positions[i] === -1) row.range.moveBefore(parent, anchor);
        else if (stationary && !stationary.has(i)) {
          row.range.moveBefore(parent, anchor);
          if (row.owner.moves) for (const moved of row.owner.moves) moved();
        }
        anchor = row.range.start;
      }
      if (
        focused instanceof HTMLElement &&
        focused.isConnected &&
        focused.ownerDocument.activeElement !== focused
      )
        focused.focus({ preventScroll: true });
    });
  });
  return holder;
}

/** Renders children into another container, `document.body` by default, while this scope lives. */
export function Portal(props: { mount?: Element; children: Child }): Child {
  const target = props.mount ?? document.body;
  const range = new Range(target, null);
  insert(target, props.children, range.end);
  onCleanup(() => range.remove());
  return null;
}

export interface Context<T> {
  readonly key: symbol;
  readonly defaultValue: T;
  Provider: (props: { value: T; children: Child }) => Child;
}

export function createContext<T>(defaultValue: T, name = "context"): Context<T> {
  const key = Symbol(name);
  return {
    key,
    defaultValue,
    Provider(props) {
      const owner = new Owner(getOwner());
      owner.provide(key, props.value);
      onCleanup(() => owner.dispose());
      return runWithOwner(owner, () => render(props.children));
    },
  };
}

export function readContext<T>(context: Context<T>): T {
  const found = getOwner()?.lookup(context.key);
  return found?.found ? (found.value as T) : context.defaultValue;
}

/** Runs `fn` under the scope current when `bindScope` was called, e.g. later from an event. */
export function bindScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const owner = getOwner();
  return (...args) => runWithOwner(owner, () => fn(...args));
}
