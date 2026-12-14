import type { Accessor } from "@stoa/view";
import { surfaceActive } from "./ui/surface";

export function Greeting(props: Accessor<{ name: string }>) {
  return <b class="greeting">{() => `Hello ${props().name}`}</b>;
}

export function ActiveFlag() {
  const active = surfaceActive();
  return <i>{() => (active() ? "active" : "inactive")}</i>;
}
