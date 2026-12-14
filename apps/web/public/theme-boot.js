// Runs before the stylesheet and the app bundle so the first frame already has the remembered
// theme, the rail width (none while hidden) and the Desktop platform: the window never flashes a wrong theme or shifts
// the brand row while the app loads. Kept dependency-free; the app re-applies all of it later.
(() => {
  const root = document.documentElement;
  try {
    const theme = localStorage.getItem("stoa.theme");
    if (theme === "light" || theme === "dark") root.dataset.theme = theme;
    const dark =
      theme === "dark" ||
      (theme !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    root.classList.toggle("dark", dark);
    const width = Number(localStorage.getItem("stoa.sidebar.width"));
    // The app clamps a stored width to 240–420px (sidebar-resize.ts); the first frame does too.
    if (localStorage.getItem("stoa.sidebar.collapsed") === "true") {
      root.style.setProperty("--boot-rail-width", "0px");
      root.style.setProperty("--boot-sheet-left", "8px");
    } else if (width > 0)
      root.style.setProperty("--boot-rail-width", `${Math.min(420, Math.max(240, width))}px`);
    // Only a signed-in owner has window navigation; the login screen starts on a plain sheet.
    if (localStorage.getItem("stoa.navigation.v1") !== null) root.dataset.boot = "shell";
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
  if (window.isTauri) {
    root.dataset.client = "desktop";
    const agent = navigator.userAgent;
    if (/Mac OS X/.test(agent)) root.dataset.nativePlatform = "macos";
    else if (/Windows/.test(agent)) root.dataset.nativePlatform = "windows";
  }
})();
