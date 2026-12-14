import type { Child } from "@stoa/view";
import { Label } from "@/ui/label";

export function FormField(props: { label: string; htmlFor: string; children: Child }): Child {
  return (
    <div class="grid gap-2">
      <Label for={props.htmlFor}>{props.label}</Label>
      {props.children}
    </div>
  );
}
