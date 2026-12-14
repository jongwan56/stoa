# Stoa — Colonnade

## Source and use

[mark.svg](mark.svg) is the only source of the symbol. Three columns under one roof, narrowing in
perspective with a subtle difference in lightness (`100 / 84 / 68%`), stand for both an open
colonnade (a stoa) and split Panes.

The app icon and the in-app brand mark (`apps/web/src/assets/brand/mark.svg`) both set the white
colonnade on a balanced blue tile (`#2d7ee6 → #0f52b8`). Where the operating system allows only a
single-color mask, such as Safari pinned tabs and Android status bar notifications, the solid
colonnade appears alone without the tile.

The app shows the logo only in the brand spot of the login, update and share entry screens and the
shared page's header. The Desktop app's and the browser's Workspace sidebar carry neither logo nor
name. Messages, Agent states, Terminals, ordinary button icons and repeated Pane headers never
carry the logo. Ordinary UI icons come from Lucide.

## Platform requirements

- The macOS icon keeps the Dock's outer margin. The Windows ICO is adjusted so the mark stays
  recognizable at small sizes, with the 32px image as its first layer.
- The Android adaptive icon keeps the foreground inside the safe zone so the launcher can apply its
  mask, and the background fills to the edges. The regular and round icons for API 24–25 and the
  white colonnade silhouette for notifications are generated separately.
- The Web's home screen icon keeps the maskable safe zone. Browsers cache favicons per URL, so when
  the image changes, also raise the `?v=` value of the icon URLs in `apps/web/index.html`.

## Regenerating

```sh
bun install --frozen-lockfile
bun run brand:generate
bun run brand:check
```

The [generator](../../../tooling/brand/generate.ts) makes every platform's assets from the source.
Change the source or the generator, never the outputs. `brand:check` regenerates into a temporary
directory and compares the files byte for byte with those in the repository.

## References

- [Tauri app icons](https://v2.tauri.app/develop/icons/)
- [Android adaptive icons](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive)
- [Android splash migration](https://developer.android.com/develop/ui/views/launch/splash-screen/migrate)
- [Windows icon construction](https://learn.microsoft.com/en-us/windows/apps/design/iconography/app-icon-construction)
- [Apple app icons](https://developer.apple.com/design/human-interface-guidelines/app-icons)
