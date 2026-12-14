export type TerminalKeyOperation = {
  key: string;
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
};

const shifted = new Map(
  Array.from("1234567890-=[]\\;',./`").map((key, index) => [
    key,
    Array.from('!@#$%^&*()_+{}|:"<>?~')[index] ?? key,
  ]),
);

export function terminalKeyLabel(key: string, shift: boolean): string {
  return shift ? (shifted.get(key) ?? key.toUpperCase()) : key;
}

/** Explicit VT key operations, independent of browser/platform keyboard events. */
export function encodeTerminalKey(
  { key, shift = false, ctrl = false, alt = false }: TerminalKeyOperation,
  applicationCursorKeys = false,
): string {
  const esc = "\x1b";
  const modifier = 1 + Number(shift) + 2 * Number(alt) + 4 * Number(ctrl);
  const cursor: Record<string, string> = {
    ArrowUp: "A",
    ArrowDown: "B",
    ArrowRight: "C",
    ArrowLeft: "D",
    Home: "H",
    End: "F",
  };
  const final = cursor[key];
  if (final) {
    if (modifier > 1) return `${esc}[1;${modifier}${final}`;
    return `${esc}${applicationCursorKeys ? "O" : "["}${final}`;
  }
  const functionNumber = /^F([1-9]|1[0-2])$/.exec(key);
  if (functionNumber) {
    const number = Number(functionNumber[1]);
    if (number <= 4) {
      const suffix = "PQRS"[number - 1];
      return modifier > 1 ? `${esc}[1;${modifier}${suffix}` : `${esc}O${suffix}`;
    }
    const code = [15, 17, 18, 19, 20, 21, 23, 24][number - 5];
    return `${esc}[${code}${modifier > 1 ? `;${modifier}` : ""}~`;
  }
  const navigation: Record<string, number> = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6 };
  if (navigation[key]) return `${esc}[${navigation[key]}${modifier > 1 ? `;${modifier}` : ""}~`;
  if (key === "Tab") return shift ? `${esc}[Z` : "\t";
  let data: string;
  if (key === "Escape") data = esc;
  else if (key === "Enter") data = "\r";
  else if (key === "Backspace") data = ctrl ? "\b" : "\x7f";
  else if (key.length === 1) {
    data = terminalKeyLabel(key, shift);
    if (ctrl) {
      const upper = data.toUpperCase();
      if (upper >= "A" && upper <= "Z") data = String.fromCharCode(upper.charCodeAt(0) - 64);
      else {
        const controls: Record<string, string> = {
          " ": "\0",
          "@": "\0",
          "2": "\0",
          "[": esc,
          "3": esc,
          "\\": "\x1c",
          "4": "\x1c",
          "]": "\x1d",
          "5": "\x1d",
          "^": "\x1e",
          "6": "\x1e",
          _: "\x1f",
          "7": "\x1f",
          "?": "\x7f",
          "8": "\x7f",
        };
        data = controls[data] ?? data;
      }
    }
  } else return "";
  return alt ? esc + data : data;
}

/** Preserve xterm's own input attributes (including its IME configuration) on exit. */
export function controlTerminalKeyboard(textarea: HTMLTextAreaElement | undefined) {
  const readOnly = textarea?.readOnly ?? false;
  const inputMode = textarea?.getAttribute("inputmode") ?? null;
  return (virtual: boolean) => {
    if (!textarea) return;
    textarea.readOnly = virtual || readOnly;
    if (virtual) {
      textarea.setAttribute("inputmode", "none");
      textarea.blur();
    } else if (inputMode === null) textarea.removeAttribute("inputmode");
    else textarea.setAttribute("inputmode", inputMode);
  };
}
