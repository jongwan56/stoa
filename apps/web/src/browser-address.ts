// Preserve a clicked URL's query and fragment for its initial navigation on this device.
export const browserLaunchAddresses = new Map<string, string>();

/** The address bar's HTTP(S) target, with an HTTPS default for a bare hostname. */
export function browserWebAddress(raw: string): URL | null {
  const input = raw.trim();
  if (!input || /[\s\\]/.test(input) || input.startsWith("/")) return null;
  const explicit = /^https?:\/\/[^/]/i.test(input);
  const authority = input.split("/")[0] ?? "";
  if (!explicit && !/^(?:[^:]+\.[^:]+|\[[\da-f:]+\])(?::\d+)?$/i.test(authority)) return null;
  try {
    const candidate = explicit ? input : `https://${input}`;
    const url = new URL(candidate);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      url.hostname
      ? url
      : null;
  } catch {
    return null;
  }
}

/** The part of a remote address that can be resumed on another device. */
export function browserResumeAddress(address: string): string | null {
  const url = browserWebAddress(address);
  if (!url || url.port === "0") return null;
  const host = url.hostname.replace(/\.+$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127(?:\.\d+){3}$/.test(host) ||
    host === "0.0.0.0" ||
    host === "[::]" ||
    host === "[::1]" ||
    /^\[::ffff:(?:7f[0-9a-f]{2}:|0:0\])/i.test(host) ||
    host === "stoa-html.document" ||
    host === "stoa-html.invalid"
  )
    return null;
  url.search = "";
  url.hash = "";
  return url.href;
}
