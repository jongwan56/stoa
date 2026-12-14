// Runs inside the sandboxed diagram frame, beside Mermaid. The Pane posts `render` requests; each
// is drawn into the page and answered with the drawing's natural size, or with a failure. A request
// that arrives while another is drawing wins: the older one's result is dropped unanswered.
(() => {
  const mermaid = globalThis.mermaid;
  const target = document.getElementById("drawing");
  let latest = 0;

  const reply = (message) => window.parent.postMessage(message, "*");

  const isRequest = (message) =>
    message?.type === "render" &&
    Number.isSafeInteger(message.revision) &&
    typeof message.source === "string" &&
    (message.scheme === "light" || message.scheme === "dark");

  async function draw({ revision, source, scheme, colors }) {
    const turn = ++latest;
    try {
      // Match the parent scheme so the browser composites the transparent frame over the Pane.
      document.documentElement.style.colorScheme = scheme;
      const { surface, mutedSurface, raisedSurface, ink, line, border } = colors;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: "base",
        themeVariables: {
          darkMode: scheme === "dark",
          background: surface,
          primaryColor: mutedSurface,
          secondaryColor: raisedSurface,
          tertiaryColor: surface,
          primaryTextColor: ink,
          secondaryTextColor: ink,
          tertiaryTextColor: ink,
          primaryBorderColor: border,
          secondaryBorderColor: border,
          tertiaryBorderColor: border,
          lineColor: line,
          arrowheadColor: line,
          edgeLabelBackground: surface,
          noteBkgColor: raisedSurface,
          noteTextColor: ink,
          noteBorderColor: border,
          altSectionBkgColor: mutedSurface,
          gridColor: border,
          stateLabelColor: ink,
          attributeBackgroundColorOdd: surface,
          attributeBackgroundColorEven: mutedSurface,
          emUiFill: mutedSurface,
          emUiStroke: border,
          emSwimlaneBackgroundOdd: surface,
          emSwimlaneBackgroundStroke: border,
          useGradient: false,
          dropShadow: "none",
        },
        fontFamily: "system-ui, sans-serif",
        flowchart: { useMaxWidth: false },
      });
      const { svg } = await mermaid.render(`stoa-diagram-${turn}`, source);
      if (turn !== latest) return;
      target.innerHTML = svg;
      const box = target.querySelector("svg")?.viewBox.baseVal;
      if (!box || !(box.width > 0) || !(box.height > 0)) throw new Error("The drawing has no size");
      reply({
        type: "drawn",
        revision,
        source,
        scheme,
        width: Math.ceil(box.width),
        height: Math.ceil(box.height),
      });
    } catch {
      if (turn !== latest) return;
      target.replaceChildren();
      reply({ type: "failed", revision });
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source === window.parent && isRequest(event.data)) void draw(event.data);
  });
  reply({ type: "ready" });
})();
