import { api } from "./api";
import { submitNativeDaemonCatalog } from "./native-bridge";

export async function sendCatalog() {
  try {
    const { authenticated } = await api.authStatus();
    const daemons = authenticated ? (await api.bootstrap()).daemons : [];
    await submitNativeDaemonCatalog(daemons);
  } catch {
    await submitNativeDaemonCatalog(null);
  }
}
