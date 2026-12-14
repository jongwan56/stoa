# Nerd Fonts glyph licenses

The terminal font, Sarasa Term K Nerd v1.0.35-0, is Sarasa Gothic patched with Nerd Fonts 3.4.0
(its name table says so), and the Web build ships every glyph of it
([font provenance](../../apps/web/src/assets/fonts/README.md)). Its Private Use Area holds these
glyph sets; each keeps its own license. The files here are copied unchanged from the sources below,
except that CRLF line endings and a byte order mark were removed, and `tooling/licenses.ts` prints
them in the notices.

| Glyph set | License | File | Copied from |
| --- | --- | --- | --- |
| Nerd Fonts' own glyphs and patcher (Progress, Heavy Angle Brackets) | MIT, OFL-1.1 | `LICENSE` | [ryanoasis/nerd-fonts v3.4.0](https://github.com/ryanoasis/nerd-fonts/blob/v3.4.0/LICENSE) |
| Codicons | CC-BY-4.0 | `codicons-LICENSE.txt` | [nerd-fonts v3.4.0 `src/glyphs/codicons`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/codicons) |
| Font Awesome (6.5.1, from the desktop font `FontAwesome.otf`) | OFL-1.1, as Font Awesome Free licenses its desktop fonts | `font-awesome-LICENSE.txt` | [nerd-fonts v3.4.0 `src/glyphs/font-awesome`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/font-awesome) |
| Octicons | MIT | `octicons-LICENSE` | [nerd-fonts v3.4.0 `src/glyphs/octicons`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/octicons) |
| Pomicons | OFL-1.1 | `pomicons-LICENSE` | [nerd-fonts v3.4.0 `src/glyphs/pomicons`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/pomicons) |
| Powerline Extra Symbols | MIT | `powerline-extra-LICENSE` | [nerd-fonts v3.4.0 `src/glyphs/powerline-extra`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/powerline-extra) |
| Powerline Symbols | MIT | `powerline-symbols-LICENSE.txt` | [nerd-fonts v3.4.0 `src/glyphs/powerline-symbols`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/powerline-symbols) |
| Weather Icons | OFL-1.1 | `weather-icons-OFL.txt` | [nerd-fonts v3.4.0 `src/glyphs/weather-icons`](https://github.com/ryanoasis/nerd-fonts/tree/v3.4.0/src/glyphs/weather-icons) |
| Devicons (2.16.0, customized) | MIT | `devicons-LICENSE` | [devicons/devicon v2.16.0](https://github.com/devicons/devicon/blob/v2.16.0/LICENSE) |
| Font Awesome Extension | MIT | `font-awesome-extension-LICENCE` | [AndreLZGava/font-awesome-extension@09d8024](https://github.com/AndreLZGava/font-awesome-extension/blob/09d80249058ee8018a45da30add4339289dbb466/LICENCE) |
| Font Logos | Unlicense | `font-logos-LICENSE` | [Lukas-W/font-logos@d3bf5d2](https://github.com/Lukas-W/font-logos/blob/d3bf5d299e54595db1b19681a0cc57ab10454857/LICENSE) |
| IEC Power Symbols | MIT | `iec-power-symbols-LICENSE.txt` | [jloughry/Unicode@805536f](https://github.com/jloughry/Unicode/blob/805536fb6f93604da985d80e0c6b099f98f8b4d9/LICENSE.txt) |
| Seti-UI and Nerd Fonts' custom icons | MIT | `seti-ui-LICENSE.md` | [jesseweed/seti-ui@2d6c5e6](https://github.com/jesseweed/seti-ui/blob/2d6c5e68b4ded73c92dac291845ee44e1182d511/LICENSE.md) |

Nerd Fonts' [license audit](https://github.com/ryanoasis/nerd-fonts/blob/v3.4.0/license-audit.md)
gives the license of each set. It lists Font Awesome as CC-BY-4.0, which Font Awesome Free gives its
SVG icons; the patcher takes the glyphs from `FontAwesome.otf`, built from the Font Awesome Free
6.5.1 desktop fonts, which are under OFL-1.1. The font carries no Material Design Icons (Nerd Fonts 3 places them
at U+F0001 and above, and the font maps nothing there), so their Apache-2.0 license is not here.
When the font is replaced, check the glyph sets its Private Use Area holds against this table.
