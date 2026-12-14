import type { KeyName } from "@stoa/agent-core/shortcut-labels";

export interface KeyCombo {
  code: string;
  key?: string;
  shiftedKey?: string;
  codeFallback?: boolean;
  meta?: true;
  ctrl?: true;
  alt?: true;
  shift?: true;
  mod?: true;
}

const modifiers = new Map<string, "meta" | "ctrl" | "alt" | "shift" | "mod">([
  ["Cmd", "meta"],
  ["Ctrl", "ctrl"],
  ["Alt", "alt"],
  ["Shift", "shift"],
  ["Mod", "mod"],
] as const);

const punctuation = new Map<string, readonly [string, string?]>([
  ["-", ["Minus", "_"]],
  ["=", ["Equal", "+"]],
  ["\\", ["Backslash", "|"]],
  ["[", ["BracketLeft", "{"]],
  ["]", ["BracketRight", "}"]],
  [";", ["Semicolon", ":"]],
  ["'", ["Quote", '"']],
  [",", ["Comma", "<"]],
  [".", ["Period", ">"]],
  ["`", ["Backquote", "~"]],
  ["/", ["Slash", "?"]],
  ["?", ["Slash"]],
]);

const named = new Set([
  "Digit",
  "Backspace",
  "Escape",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Tab",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Insert",
]);

function keyFor(name: string): KeyCombo | undefined {
  if (/^[A-Z]$/.test(name)) return { code: `Key${name}`, key: name.toLowerCase() };
  if (/^[0-9]$/.test(name))
    return { code: `Digit${name}`, key: name, shiftedKey: ")!@#$%^&*("[Number(name)] };
  if (name === "Space") return { code: "Space", key: " ", codeFallback: true };
  if (name === "Enter") return { code: "Enter", key: "Enter", codeFallback: true };
  if (named.has(name) || /^F(?:[1-9]|1[0-2])$/.test(name)) return { code: name };
  const mapping = punctuation.get(name);
  if (!mapping) return undefined;
  const [code, shiftedKey] = mapping;
  return shiftedKey ? { code, key: name, shiftedKey } : { code, key: name };
}

function parseCombo(value: string): KeyCombo {
  const held: Partial<KeyCombo> = {};
  let key: KeyCombo | undefined;
  for (const part of value.split("+")) {
    const flag = modifiers.get(part);
    if (flag) {
      held[flag] = true;
      continue;
    }
    const next = keyFor(part);
    if (key || !next) throw new Error(`Invalid shortcut: ${value}`);
    key = next;
  }
  if (!key) throw new Error(`Missing key in shortcut: ${value}`);
  return { ...key, ...held };
}

export function parseChordString(value: string): KeyCombo[] {
  return value.split(" ").map(parseCombo);
}

const labels = new Map<string, string>([
  ["Cmd", "mod"],
  ["Ctrl", "ctrl"],
  ["Alt", "alt"],
  ["Shift", "shift"],
  ["Mod", "mod"],
  ["Digit", "1-9"],
  ["ArrowLeft", "Left"],
  ["ArrowRight", "Right"],
  ["ArrowUp", "Up"],
  ["ArrowDown", "Down"],
  ["Escape", "Esc"],
]);

export function chordStringToShortcutKeys(value: string): KeyName[][] {
  return value.split(" ").map((combo) => combo.split("+").map((key) => labels.get(key) ?? key));
}

export function isModifierKeyCode(code: string): boolean {
  return /^(?:Meta|Control|Alt|Shift)(?:Left|Right)$/.test(code);
}
