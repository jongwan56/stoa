import { api } from "../api";
import type {
  ConversationEvent,
  HostAgentInventory,
  TerminalCommand,
  TerminalDirectory,
} from "../generated/v3-http-api.schema";
import type { AgentBackgroundTask } from "../generated/v3-server-message.schema";
import { syncHostKeys } from "./enrollment";
import { keyStore } from "./key-store";
import { openValue } from "./values";
import { text } from "../i18n/text";

type Runtime =
  | { purpose: "runtime.terminalCommands"; clear: TerminalCommand[] }
  | { purpose: "runtime.terminalDirectories"; clear: TerminalDirectory[] }
  | { purpose: "runtime.hostAgents"; clear: HostAgentInventory }
  | { purpose: "runtime.conversation"; clear: ConversationEvent }
  | { purpose: "runtime.backgroundTasks"; clear: Record<string, AgentBackgroundTask[]> };

export async function openSealedHostValue(daemonId: string, wire: string) {
  const match = /^e1\.([1-9][0-9]*)\.([a-z][A-Za-z0-9.]*)\./.exec(wire);
  if (!match?.[1] || !match[2]) throw new Error(text("keys.runtime.badSeal"));
  const generation = Number(match[1]);
  const purpose = match[2];
  const device = (await api.authStatus()).device;
  if (!device) throw new Error(text("keys.runtime.sessionEnded"));
  const readKey = async () =>
    (await keyStore.relayHost(device.id, daemonId))?.keys[generation]?.key;
  let key = await readKey();
  if (!key) {
    await syncHostKeys(daemonId, device);
    key = await readKey();
  }
  if (!key) throw new Error(text("keys.hostKeyNotFound"));
  const clear = await openValue(key, daemonId, generation, purpose, wire);
  return { purpose, clear };
}

export async function openSealedRuntime(daemonId: string, wire: string) {
  return (await openSealedHostValue(daemonId, wire)) as Runtime;
}

export async function openHostErrorDetail(daemonId: string, wire: string, requestId: string) {
  const detail = await openSealedHostValue(daemonId, wire);
  const clear = detail.clear as { requestId?: unknown; message?: unknown } | null;
  if (
    detail.purpose !== "rpc.error" ||
    clear?.requestId !== requestId ||
    typeof clear.message !== "string"
  ) {
    throw new Error(text("keys.runtime.errorMismatch"));
  }
  return clear.message;
}
