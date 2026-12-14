import type { Child } from "@stoa/view";
import mark from "../assets/brand/mark.svg";

/** Decorative product identity. The surrounding heading or control supplies its accessible name. */
export function BrandMark(props: { size?: number }): Child {
  const size = props.size ?? 32;
  return (
    <img
      class="block shrink-0"
      src={mark}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}
