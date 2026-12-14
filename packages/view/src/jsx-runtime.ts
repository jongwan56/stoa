/**
 * The JSX entry point (`jsxImportSource: "@stoa/view"`). JSX makes descriptions that become DOM
 * when inserted; see `dom.ts`.
 */
import { type Child, type Component, describe, Fragment } from "./dom";
import type { Accessor } from "./reactive";

export { Fragment };

export function jsx(type: string | Component, props: Record<string, unknown>): JSX.Element {
  return describe(type as string | Component<never>, props);
}

export const jsxs = jsx;
export const jsxDEV = jsx;

/** An attribute that may be given plainly or as an accessor that keeps it current. */
type Value<T> = T | Accessor<T>;

/** React-style event props and the DOM events they listen to. */
interface EventProps {
  onAbort: Event;
  onAnimationEnd: AnimationEvent;
  onAnimationStart: AnimationEvent;
  onBeforeInput: InputEvent;
  onBlur: FocusEvent;
  onCancel: Event;
  onChange: Event;
  onClick: MouseEvent;
  onClose: Event;
  onCompositionEnd: CompositionEvent;
  onCompositionStart: CompositionEvent;
  onCompositionUpdate: CompositionEvent;
  onContextMenu: MouseEvent;
  onCopy: ClipboardEvent;
  onCut: ClipboardEvent;
  onDoubleClick: MouseEvent;
  onDrag: DragEvent;
  onDragEnd: DragEvent;
  onDragEnter: DragEvent;
  onDragLeave: DragEvent;
  onDragOver: DragEvent;
  onDragStart: DragEvent;
  onDrop: DragEvent;
  onError: Event;
  onFocus: FocusEvent;
  onFocusIn: FocusEvent;
  onFocusOut: FocusEvent;
  onGotPointerCapture: PointerEvent;
  onInput: InputEvent;
  onInvalid: Event;
  onKeyDown: KeyboardEvent;
  onKeyUp: KeyboardEvent;
  onLoad: Event;
  onLoadedData: Event;
  onLoadedMetadata: Event;
  onLostPointerCapture: PointerEvent;
  onMouseDown: MouseEvent;
  onMouseEnter: MouseEvent;
  onMouseLeave: MouseEvent;
  onMouseMove: MouseEvent;
  onMouseOut: MouseEvent;
  onMouseOver: MouseEvent;
  onMouseUp: MouseEvent;
  onPaste: ClipboardEvent;
  onPointerCancel: PointerEvent;
  onPointerDown: PointerEvent;
  onPointerEnter: PointerEvent;
  onPointerLeave: PointerEvent;
  onPointerMove: PointerEvent;
  onPointerOut: PointerEvent;
  onPointerOver: PointerEvent;
  onPointerUp: PointerEvent;
  onReset: Event;
  onScroll: Event;
  onScrollEnd: Event;
  onSelect: Event;
  onSelectionChange: Event;
  onSubmit: SubmitEvent;
  onToggle: Event;
  onTouchCancel: TouchEvent;
  onTouchEnd: TouchEvent;
  onTouchMove: TouchEvent;
  onTouchStart: TouchEvent;
  onTransitionEnd: TransitionEvent;
  onWheel: WheelEvent;
}

type Handlers<E> = {
  [K in keyof EventProps]?: ((event: EventProps[K] & { currentTarget: E }) => void) | null;
} & {
  [K in keyof EventProps as `${K}Capture`]?:
    | ((event: EventProps[K] & { currentTarget: E }) => void)
    | null;
};

type IfEquals<X, Y, A> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? A : never;

/** An element's writable, non-function, non-handler properties. */
type WritableProps<E> = {
  [K in keyof E]-?: K extends `on${string}` | "style" | "children" | "innerText" | "outerHTML"
    ? never
    : E[K] extends (...args: never[]) => unknown
      ? never
      : IfEquals<{ [Q in K]: E[K] }, { -readonly [Q in K]: E[K] }, K>;
}[keyof E];

type ElementProps<E> = {
  [K in WritableProps<E>]?: Value<E[K] | null | undefined>;
};

type Primitive = string | number | boolean | null | undefined;

export type StyleValue = string | Record<string, string | number | null | undefined>;

interface CommonProps<E> extends Handlers<E> {
  children?: JSX.Element;
  ref?: (element: E) => void;
  class?: Value<string | null | undefined | false>;
  style?: Value<StyleValue | null | undefined>;
  role?: Value<string | null | undefined>;
  /** Set as attributes: `aria-*`, `data-*` and other hyphenated names. */
  [attribute: `aria-${string}`]: Value<Primitive>;
  [attribute: `data-${string}`]: Value<Primitive>;
}

type HTMLProps<E> = CommonProps<E> &
  Omit<ElementProps<E>, "autocorrect"> & {
    for?: Value<string | null | undefined>;
    inert?: Value<boolean | null | undefined>;
    popover?: Value<string | null | undefined>;
    enterkeyhint?: Value<string | null | undefined>;
    inputmode?: Value<string | null | undefined>;
    autocapitalize?: Value<string | null | undefined>;
    autocorrect?: Value<"on" | "off" | boolean | null | undefined>;
    list?: Value<string | null | undefined>;
    form?: Value<string | null | undefined>;
    writingsuggestions?: Value<string | null | undefined>;
  };

/** SVG presentation and geometry attributes, written as their attribute names. */
interface SVGProps<E> extends CommonProps<E> {
  id?: Value<string | null | undefined>;
  tabindex?: Value<number | string | null | undefined>;
  [attribute: string]: unknown;
}

type HTMLElements = {
  [K in keyof HTMLElementTagNameMap]: HTMLProps<HTMLElementTagNameMap[K]>;
};

type SVGElements = {
  [K in Exclude<keyof SVGElementTagNameMap, keyof HTMLElementTagNameMap>]: SVGProps<
    SVGElementTagNameMap[K]
  >;
};

export declare namespace JSX {
  type Element = Child;
  interface ElementChildrenAttribute {
    // biome-ignore lint/complexity/noBannedTypes: TypeScript reads the children prop's name from this
    children: {};
  }
  interface IntrinsicElements extends HTMLElements, SVGElements {}
  interface IntrinsicAttributes {
    key?: unknown;
  }
}
