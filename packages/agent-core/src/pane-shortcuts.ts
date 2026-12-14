import type { FocusArea } from "@stoa/agent-core/focused-pane";
import { text } from "@stoa/agent-core/i18n/text";
import type { ShortcutAction } from "@stoa/agent-core/shortcut-router";
import {
  chordStringToShortcutKeys,
  isModifierKeyCode,
  type KeyCombo,
  parseChordString,
} from "./input-chords";

export interface KeyboardShortcutInput {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
}

interface Definition {
  labelId: string;
  title: () => string;
  combo: string;
  mac?: boolean;
  disableInTerminal?: boolean;
  noRepeat?: boolean;
  action: ShortcutAction;
}

const definitions: readonly Definition[] = [
  {
    labelId: "focus-message-input",
    title: () => text("composer.input.focusInput"),
    combo: "Cmd+L",
    mac: true,
    action: { id: "message-input.focus" },
  },
  {
    labelId: "focus-message-input",
    title: () => text("composer.input.focusInput"),
    combo: "Ctrl+L",
    mac: false,
    disableInTerminal: true,
    action: { id: "message-input.focus" },
  },
];

function forPlatform(mac: boolean) {
  return definitions.filter((item) => item.mac === undefined || item.mac === mac);
}

export function paneShortcuts(mac: boolean) {
  return forPlatform(mac).map((definition) => ({
    id: definition.labelId,
    label: definition.title(),
    chord: chordStringToShortcutKeys(definition.combo),
  }));
}

export function paneShortcutKeys(labelId: string, mac: boolean) {
  const definition = forPlatform(mac).find((item) => item.labelId === labelId);
  return definition ? chordStringToShortcutKeys(definition.combo) : null;
}

function matchesKey(combo: KeyCombo, event: KeyboardShortcutInput) {
  if (combo.code === "Digit") {
    const digit = /^(Digit|Numpad)/.test(event.code)
      ? event.code.replace(/^(Digit|Numpad)/, "")
      : event.key;
    return /^[1-9]$/.test(digit);
  }
  if (!combo.key) return event.code === combo.code;
  const key = event.key.toLowerCase();
  if (key === combo.key || (combo.shift && key === combo.shiftedKey)) return true;
  const physicalLetter =
    /^[a-z]$/.test(combo.key) && /^\p{Letter}$/u.test(event.key) && !/^[a-z]$/.test(key);
  return Boolean((combo.alt || combo.codeFallback || physicalLetter) && event.code === combo.code);
}

function matchesCombo(combo: KeyCombo, event: KeyboardShortcutInput, mac: boolean) {
  if (
    Boolean(combo.meta || (combo.mod && mac)) !== event.metaKey ||
    Boolean(combo.ctrl || (combo.mod && !mac)) !== event.ctrlKey ||
    Boolean(combo.alt) !== event.altKey ||
    Boolean(combo.shift) !== event.shiftKey
  )
    return false;
  return matchesKey(combo, event);
}

export function createPaneShortcutMatcher(mac: boolean) {
  const bindings = forPlatform(mac).map((definition) => ({
    definition,
    chord: parseChordString(definition.combo),
  }));
  let candidates = bindings;
  let step = 0;
  let until = 0;
  function reset() {
    candidates = bindings;
    step = 0;
    until = 0;
  }

  return (event: KeyboardShortcutInput, scope: FocusArea, now = Date.now()) => {
    if (step && now > until) reset();
    if (isModifierKeyCode(event.code)) return null;

    const complete: Definition[] = [];
    const continuing: typeof candidates = [];
    for (const binding of candidates) {
      const { definition, chord } = binding;
      if (definition.disableInTerminal && scope === "terminal") continue;
      const combo = chord[step];
      if (!combo || !matchesCombo(combo, event, mac)) continue;
      if (step + 1 < chord.length) continuing.push(binding);
      else if (!(definition.noRepeat && event.repeat)) complete.push(definition);
    }

    if (continuing.length && (step === 0 || !complete.length)) {
      candidates = continuing;
      step++;
      until = now + 1500;
      return null;
    }

    reset();
    return complete[0]?.action ?? null;
  };
}
