import runtime from "mermaid/dist/mermaid.min.js?url";
import bootstrap from "./diagram-frame-entry.js?raw";

function attribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

export function diagramDocument(base: string, nonce: string = crypto.randomUUID()) {
  const asset = new URL(runtime, base);
  const safeNonce = attribute(nonce);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${safeNonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src 'none'; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer">
<style>
html, body, #drawing { width: 100%; height: 100%; margin: 0; overflow: hidden; }
#drawing > svg { width: 100%; height: 100%; max-width: none !important; display: block; }
</style>
</head>
<body>
<div id="drawing"></div>
<script nonce="${safeNonce}" src="${attribute(asset.href)}"></script>
<script nonce="${safeNonce}">${bootstrap}</script>
</body>
</html>`;
}
