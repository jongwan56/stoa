// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerNativeBack } from "./native-back";
import { Button } from "./ui/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
  Dialog,
  DialogContent,
  DialogTitle,
} from "./ui/dialog";
import { Drawer, DrawerContent, DrawerTitle } from "./ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/menu";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./ui/select";
import { SurfaceActivity } from "./ui/surface";

let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function show(view: () => unknown) {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
}
/** Waits for the animation frames a popup uses to move focus, then for promises they started. */
const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
async function back() {
  const event = new CustomEvent("stoa-native-back", { cancelable: true });
  window.dispatchEvent(event);
  await frames();
  return event.defaultPrevented;
}
async function click(selector: string) {
  const target = document.querySelector<HTMLElement>(selector);
  if (!target) throw new Error(`Missing ${selector}`);
  target.click();
  await frames();
}
const opened = (slot: string) => document.querySelector(`[data-slot="${slot}"][data-open]`);

test("a menu opened inside a drawer closes before its drawer, then navigation", async () => {
  const navigate = vi.fn();
  const remove = registerNativeBack({ priority: 0, available: () => true, dismiss: navigate });
  try {
    show(() => (
      <Drawer defaultOpen>
        <DrawerContent>
          <DrawerTitle>Workspace</DrawerTitle>
          <DropdownMenu>
            <DropdownMenuTrigger>
              {(trigger) => <Button {...trigger}>Menu</Button>}
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Rename</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </DrawerContent>
      </Drawer>
    ));
    await frames();
    await click('[data-slot="dropdown-menu-trigger"]');
    expect(opened("dropdown-menu-content")).not.toBeNull();
    expect(await back()).toBe(true);
    expect(opened("dropdown-menu-content")).toBeNull();
    expect(opened("drawer-content")).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    expect(await back()).toBe(true);
    expect(opened("drawer-content")).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    await back();
    expect(navigate).toHaveBeenCalledOnce();
  } finally {
    remove();
  }
});

test("a submenu and its parent close one at a time even when mounted open together", async () => {
  show(() => (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>{(trigger) => <Button {...trigger}>Menu</Button>}</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuSub defaultOpen>
          <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem>Item</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  ));
  await frames();
  expect(opened("dropdown-menu-sub-content")).not.toBeNull();
  await back();
  expect(opened("dropdown-menu-sub-content")).toBeNull();
  expect(opened("dropdown-menu-content")).not.toBeNull();
  await back();
  expect(opened("dropdown-menu-content")).toBeNull();
});

test("a blocked controlled dialog consumes Back without closing its parent or navigating", async () => {
  const close = vi.fn();
  const saving = signal(true);
  const open = signal(true);
  show(() => (
    <Dialog defaultOpen>
      <DialogContent>
        <DialogTitle>Preview</DialogTitle>
        <AlertDialog
          open={open}
          onOpenChange={(next, details) => {
            if (saving()) details.cancel();
            else {
              close();
              open.set(next);
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogTitle>Confirm</AlertDialogTitle>
            <button type="button" id="finish" onClick={() => saving.set(false)}>
              Finish
            </button>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  ));
  await frames();
  expect(await back()).toBe(true);
  expect(close).not.toHaveBeenCalled();
  expect(opened("alert-dialog-content")).not.toBeNull();
  await click("#finish");
  await back();
  expect(close).toHaveBeenCalledOnce();
  expect(opened("alert-dialog-content")).toBeNull();
  expect(opened("dialog-content")).not.toBeNull();
  await back();
  expect(opened("dialog-content")).toBeNull();
  expect(await back()).toBe(false);
});

test("Select dismissal retains its value and the underlying dialog", async () => {
  const change = vi.fn();
  show(() => (
    <Dialog defaultOpen>
      <DialogContent>
        <DialogTitle>Ports</DialogTitle>
        <Select
          value="a"
          items={[
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ]}
          onValueChange={change}
        >
          <SelectTrigger>Select</SelectTrigger>
          <SelectContent>
            <SelectItem value="a">A</SelectItem>
            <SelectItem value="b">B</SelectItem>
          </SelectContent>
        </Select>
      </DialogContent>
    </Dialog>
  ));
  await frames();
  await click('[data-slot="select-trigger"]');
  expect(opened("select-content")).not.toBeNull();
  await back();
  expect(opened("select-content")).toBeNull();
  expect(opened("dialog-content")).not.toBeNull();
  expect(change).not.toHaveBeenCalled();
  await back();
  expect(opened("dialog-content")).toBeNull();
});

// Pane header menus stay mounted inside retained Tabs.
test("inactive retained surfaces cannot consume Back, and unmount removes handlers", async () => {
  const close = vi.fn();
  const shown = signal(true);
  show(() => (
    <SurfaceActivity.Provider value={() => false}>
      {() =>
        shown() ? (
          <DropdownMenu defaultOpen onOpenChange={close}>
            <DropdownMenuTrigger>
              {(trigger) => <Button {...trigger}>Pane</Button>}
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Close</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div />
        )
      }
    </SurfaceActivity.Provider>
  ));
  await frames();
  expect(await back()).toBe(false);
  expect(close).not.toHaveBeenCalled();
  shown.set(false);
  expect(await back()).toBe(false);
});

test("native dismissal does not refocus a textarea and reopen the software keyboard", async () => {
  const editor = document.createElement("textarea");
  document.body.append(editor);
  const focus = vi.spyOn(editor, "focus");
  show(() => (
    <Dialog defaultOpen>
      <DialogContent finalFocus={editor}>
        <DialogTitle>Review</DialogTitle>
      </DialogContent>
    </Dialog>
  ));
  await frames();
  await back();
  expect(focus).not.toHaveBeenCalled();
  editor.remove();
});
