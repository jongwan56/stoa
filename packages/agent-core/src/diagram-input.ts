const prohibited = [
  /@\s*\{/,
  /url\s*\(|@import\b|themeCSS/i,
  /&#/,
  /<(?!\/?(?:br|i)\s*\/?>)[a-z!/]/i,
];

const escapes = [/\\u\{([\da-fA-F]{1,6})\}/g, /\\u([\da-fA-F]{4})/g, /\\x([\da-fA-F]{2})/g];

function mayFetchOrEmbed(value: string) {
  return prohibited.some((pattern) => pattern.test(value));
}

export function containsUnsafeMermaidSource(source: string): boolean {
  if (mayFetchOrEmbed(source)) return true;
  try {
    let decoded = source;
    for (const form of escapes) {
      decoded = decoded.replace(form, (_, digits: string) =>
        String.fromCodePoint(Number.parseInt(digits, 16)),
      );
    }
    return mayFetchOrEmbed(decoded.replace(/["'`\\]/g, ""));
  } catch {
    return true;
  }
}
