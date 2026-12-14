export async function setStringAsync(text: string) {
  await navigator.clipboard.writeText(text);
  return true;
}
export async function getStringAsync() {
  return navigator.clipboard.readText();
}
export const StringFormat = { PLAIN_TEXT: "plainText", HTML: "html" } as const;
