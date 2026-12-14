import { utf8 } from "./bytes";
import { sealValue } from "./values";
import { text } from "../i18n/text";

export interface HostValueWriter {
  root: CryptoKey;
  daemonId: string;
  generation: number;
}

export function sealName(
  key: HostValueWriter,
  purpose: "workspace.name" | "tab.name",
  input: string,
) {
  return sealHostValue(key, purpose, checkedName(input));
}

export function sealProfile(key: HostValueWriter, name: string) {
  return sealHostValue(key, "host.profile", { name: checkedName(name) });
}

function checkedName(input: string) {
  const name = input.trim();
  if (!name || utf8(name).length > 512 || /\p{Cc}/u.test(name))
    throw new Error(text("keys.nameInvalid"));
  return name;
}

export function sealHostValue(key: HostValueWriter, purpose: string, value: unknown) {
  return sealValue(key.root, key.daemonId, key.generation, purpose, value);
}
