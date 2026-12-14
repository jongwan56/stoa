#!/usr/bin/env python3
"""Split Sarasa Term K Nerd Font Regular into disjoint unicode-range WOFF2 subsets.

Usage:
    uvx --from 'fonttools[woff]' python3 tooling/fonts/subset-sarasa.py \\
        path/to/sarasa-term-k-nerd-regular.woff2

Generates:
    apps/web/src/assets/fonts/sarasa-term-k-nerd-regular/<subset>.woff2
    apps/web/src/assets/fonts/sarasa-term-k-nerd-regular.css
"""

from __future__ import annotations

import argparse
import multiprocessing as mp
import os
import re
import struct
import tempfile
from pathlib import Path
from typing import Iterable

from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_PRETENDARD_CSS = (
    REPO_ROOT
    / "apps/web/node_modules/pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css"
)
DEFAULT_OUT_DIR = REPO_ROOT / "apps/web/src/assets/fonts/sarasa-term-k-nerd-regular"
DEFAULT_OUT_CSS = REPO_ROOT / "apps/web/src/assets/fonts/sarasa-term-k-nerd-regular.css"

HANGUL_BUCKET_SIZES = (500, 500, 750, 750)
HANGUL_DEFAULT_BUCKET_SIZE = 1100
CJK_BUCKET_SIZE = 1800


def parse_pretendard_hangul_blocks(css_path: Path) -> list[set[int]]:
    """Return Pretendard's Hangul syllable blocks ordered from rarest to most frequent."""
    text = css_path.read_text(encoding="utf-8")
    blocks: list[set[int]] = []
    for match in re.finditer(r"unicode-range:\s*([^;]+);", text):
        cps: set[int] = set()
        for part in match.group(1).split(","):
            part = part.strip()
            if not part.startswith("U+"):
                continue
            rng = part[2:]
            if "-" in rng:
                start_s, end_s = rng.split("-", 1)
                cps.update(range(int(start_s, 16), int(end_s, 16) + 1))
            else:
                cps.add(int(rng, 16))
        hangul = {cp for cp in cps if 0xAC00 <= cp <= 0xD7A3}
        if hangul:
            blocks.append(hangul)
    return blocks


def partition_codepoints(
    all_cps: set[int], pretendard_hangul_blocks: list[set[int]]
) -> list[tuple[str, list[int]]]:
    """Partition every mapped codepoint in Sarasa into disjoint dynamic subsets."""
    assigned: set[int] = set()
    groups: list[tuple[str, list[int]]] = []

    def take(name: str, pred) -> None:
        selected = {cp for cp in all_cps if cp not in assigned and pred(cp)}
        if selected:
            assigned.update(selected)
            groups.append((name, sorted(selected)))

    # Core ASCII/Latin-1, common punctuation (incl. U+2026 ellipsis), arrows, and box drawing.
    take(
        "latin",
        lambda cp: (
            cp <= 0x00FF
            or (0x2000 <= cp <= 0x206F)
            or (0x2190 <= cp <= 0x21FF)
            or (0x2500 <= cp <= 0x259F)
        ),
    )
    # Latin extended, math/technical/geometric symbols, braille spinners, dingbats.
    take("symbols", lambda cp: (0x0100 <= cp <= 0x024F) or (0x2070 <= cp <= 0x2BFF))
    # Greek, Cyrillic, IPA, Vietnamese, combining marks, Hangul Jamo.
    take("scripts", lambda cp: 0x0250 <= cp <= 0x1FFF)
    # CJK punctuation, Hiragana, Katakana, Hangul Compatibility Jamo, Halfwidth/Fullwidth.
    take("cjk-kana-jamo", lambda cp: (0x2C00 <= cp <= 0x33FF) or (0xF900 <= cp <= 0xFFFF))
    # Nerd Fonts: Powerline, Seti, Devicons, Codicons.
    take("nerd-dev", lambda cp: 0xE000 <= cp <= 0xECFF)
    # Nerd Fonts: FontAwesome, Octicons.
    take("nerd-icons", lambda cp: 0xED00 <= cp <= 0xF8FF)
    # Supplementary math/alphanumeric/geometric/legacy computing symbols.
    take("supp-symbols", lambda cp: 0x10000 <= cp <= 0x1FFFF)

    # Hangul syllables ordered from most frequent to rarest using Pretendard's frequency buckets.
    hangul_buckets: list[set[int]] = []
    current: set[int] = set()
    for block in reversed(pretendard_hangul_blocks):
        remaining = (block & all_cps) - assigned
        if not remaining:
            continue
        limit = (
            HANGUL_BUCKET_SIZES[len(hangul_buckets)]
            if len(hangul_buckets) < len(HANGUL_BUCKET_SIZES)
            else HANGUL_DEFAULT_BUCKET_SIZE
        )
        if len(current) + len(remaining) > limit and current:
            hangul_buckets.append(current)
            current = set()
        current.update(remaining)
        assigned.update(remaining)
    if current:
        hangul_buckets.append(current)
    leftover_hangul = sorted(
        cp for cp in all_cps if cp not in assigned and 0xAC00 <= cp <= 0xD7AF
    )
    if leftover_hangul:
        hangul_buckets.append(set(leftover_hangul))
        assigned.update(leftover_hangul)
    for idx, bucket in enumerate(hangul_buckets):
        groups.append((f"hangul-{idx:02d}", sorted(bucket)))

    # Remaining CJK Unified Ideographs (BMP, Ext-A, and Supplementary planes).
    remaining_cjk = sorted(all_cps - assigned)
    for idx, offset in enumerate(range(0, len(remaining_cjk), CJK_BUCKET_SIZE)):
        chunk = remaining_cjk[offset : offset + CJK_BUCKET_SIZE]
        assigned.update(chunk)
        groups.append((f"cjk-{idx:02d}", chunk))

    if assigned != all_cps:
        missing = len(all_cps - assigned)
        raise RuntimeError(f"Partition missed {missing} codepoints")
    return groups


def format_unicode_range(codepoints: Iterable[int]) -> str:
    sorted_cps = sorted(codepoints)
    ranges: list[str] = []
    start = prev = sorted_cps[0]
    for cp in sorted_cps[1:]:
        if cp == prev + 1:
            prev = cp
            continue
        ranges.append(f"U+{start:04X}" if start == prev else f"U+{start:04X}-{prev:04X}")
        start = prev = cp
    ranges.append(f"U+{start:04X}" if start == prev else f"U+{start:04X}-{prev:04X}")
    return ", ".join(ranges)


def _build_subset(args: tuple[str, str, str, list[int]]) -> tuple[str, int, int, int, list[int]]:
    ttf_path, out_dir, name, cps = args
    font = TTFont(ttf_path)
    opts = Options()
    opts.layout_features = ["*"]
    opts.name_IDs = ["*"]
    opts.name_languages = ["*"]
    opts.drop_tables += ["PfEd"]
    subsetter = Subsetter(options=opts)
    subsetter.populate(unicodes=cps)
    subsetter.subset(font)
    font.flavor = "woff2"
    out_path = Path(out_dir) / f"{name}.woff2"
    font.save(out_path)

    raw = out_path.read_bytes()
    if raw[:4] != b"wOF2":
        raise RuntimeError(f"{out_path} is not WOFF2")
    sfnt_size = struct.unpack(">I", raw[16:20])[0]
    actual_cps = sorted(font.getBestCmap().keys())
    return name, len(actual_cps), len(raw), sfnt_size, actual_cps


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Path to sarasa-term-k-nerd-regular.woff2")
    parser.add_argument("--pretendard-css", type=Path, default=DEFAULT_PRETENDARD_CSS)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--out-css", type=Path, default=DEFAULT_OUT_CSS)
    args = parser.parse_args()

    pretendard_blocks = parse_pretendard_hangul_blocks(args.pretendard_css)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    for stale in args.out_dir.glob("*.woff2"):
        stale.unlink()

    with tempfile.TemporaryDirectory() as td:
        ttf_path = Path(td) / "source.ttf"
        source_font = TTFont(args.source)
        all_cps = set(source_font.getBestCmap().keys())
        source_font.flavor = None
        source_font.save(ttf_path)

        groups = partition_codepoints(all_cps, pretendard_blocks)
        work = [(str(ttf_path), str(args.out_dir), name, cps) for name, cps in groups]

        ctx = mp.get_context("fork")
        with ctx.Pool(processes=min(8, os.cpu_count() or 4)) as pool:
            results = pool.map(_build_subset, work)

    covered: set[int] = set()
    css_blocks = [
        "/* Generated by tooling/fonts/subset-sarasa.py from sarasa-term-k-nerd-regular.woff2. */",
        "",
    ]
    total_woff2 = 0
    total_sfnt = 0
    rel_dir = os.path.relpath(args.out_dir, args.out_css.parent).replace(os.sep, "/")
    if not rel_dir.startswith("."):
        rel_dir = f"./{rel_dir}"

    for name, count, woff2_bytes, sfnt_bytes, actual_cps in results:
        overlap = covered & set(actual_cps)
        if overlap:
            raise RuntimeError(f"Subset {name} overlaps {len(overlap)} codepoints")
        covered.update(actual_cps)
        total_woff2 += woff2_bytes
        total_sfnt += sfnt_bytes
        css_blocks.append(
            "\n".join(
                [
                    "@font-face {",
                    '  font-family: "Sarasa Term K Nerd Font";',
                    "  font-style: normal;",
                    "  font-weight: 400;",
                    "  font-display: swap;",
                    f'  src: url("{rel_dir}/{name}.woff2") format("woff2");',
                    f"  unicode-range: {format_unicode_range(actual_cps)};",
                    "}",
                    "",
                ]
            )
        )
        print(
            f"  {name:14s}: {count:5d} cps | woff2={woff2_bytes / 1024:6.1f} KiB | sfnt={sfnt_bytes / 1024:7.1f} KiB"
        )

    if covered != all_cps:
        raise RuntimeError(
            f"Coverage mismatch: missing {len(all_cps - covered)}, extra {len(covered - all_cps)}"
        )

    args.out_css.write_text("\n".join(css_blocks), encoding="utf-8")
    print(
        f"Generated {len(results)} subsets covering {len(covered)} codepoints: "
        f"WOFF2={total_woff2 / 1048576:.2f} MiB (source={args.source.stat().st_size / 1048576:.2f} MiB), "
        f"sum(SFNT)={total_sfnt / 1048576:.2f} MiB"
    )


if __name__ == "__main__":
    main()
