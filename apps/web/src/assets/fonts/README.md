# Font asset provenance

## Sarasa Term K Nerd Font Regular

- Assets: `sarasa-term-k-nerd-regular.css` and `sarasa-term-k-nerd-regular/*.woff2` (dynamic `unicode-range` subsets)
- Source release: `jonz94/woff2-sarasa-gothic-nerd-fonts` `v1.0.35-0`
- Source archive: `sarasa-term-k-nerd-font-woff2.zip`
- Source URL: <https://github.com/jonz94/woff2-sarasa-gothic-nerd-fonts/releases/tag/v1.0.35-0>
- Source archive SHA-256: `6b103fc0eb4b6bc2bb0aacc4d78230738e221a5ba6f20055c4e29f3062a3a01b`
- Source WOFF2 SHA-256: `b96e4de5dd9f10ad96ab13b7f7ab5603b25fe7ce0d419570957a635a6162a1e5`
- Source WOFF2 bytes: `9,430,344`
- Subset generator: `uvx --from 'fonttools[woff]' python3 tooling/fonts/subset-sarasa.py path/to/sarasa-term-k-nerd-regular.woff2`

The font is derived from Sarasa Gothic and patched with Nerd Fonts glyphs. It is split into
disjoint `unicode-range` WOFF2 subsets covering all 54,496 codepoints so browsers download and
decode only the glyph ranges actually rendered instead of decompressing the full 27 MiB SFNT face
on load. Font software remains under SIL Open Font License 1.1. The patch/build repositories' MIT
and ISC licenses are included beside the font. Only Regular is shipped in Phase 1.5; browser
synthetic bold avoids a second face until real Terminal rendering demonstrates that a separate bold
face is required.

## Pretendard Variable

Pretendard `1.3.9` is pinned as a Bun workspace dependency. Its official variable dynamic-subset
CSS is imported at build time, and Vite emits the referenced WOFF2 subsets as same-origin hashed
assets. Pretendard is distributed under SIL Open Font License 1.1; its license is retained in the
installed package and source release.
