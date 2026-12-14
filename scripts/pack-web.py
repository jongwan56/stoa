#!/usr/bin/env python3
"""Pack a Web build into the reproducible tarball a Daemon release carries for `stoa try`.

The same build always packs to the same bytes: entries in path order, without timestamps,
owners or modes beyond read and directory access. A build without the third-party notices the Web
ships (`third-party/`, from the Vite plugin `stoa-library-notices`) is refused.
"""

import argparse
import gzip
import io
import tarfile
from pathlib import Path


# The notices the Web build must carry wherever it is distributed.
NOTICES = (
    "third-party/THIRD_PARTY_NOTICES.md",
    "third-party/libheif-NOTICE.txt",
    "third-party/libheif-LICENSE.txt",
    "third-party/elkjs-NOTICE.txt",
    "third-party/liberation-NOTICE.txt",
)


def pack(root: Path, destination: Path) -> None:
    if not (root / "index.html").is_file():
        raise ValueError(f"{root} holds no Web build (index.html)")
    for notice in NOTICES:
        if not (root / notice).is_file():
            raise ValueError(f"{root} holds no {notice}; a Web build ships its notices")
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for path in sorted(root.rglob("*"), key=lambda item: item.relative_to(root).as_posix()):
            if path.is_symlink():
                raise ValueError(f"{path} is a link; a Web build holds files and directories only")
            member = tarfile.TarInfo(path.relative_to(root).as_posix())
            member.mtime = 0
            member.uid = member.gid = 0
            member.uname = member.gname = ""
            if path.is_dir():
                member.type = tarfile.DIRTYPE
                member.mode = 0o755
                archive.addfile(member)
            else:
                member.mode = 0o644
                member.size = path.stat().st_size
                with path.open("rb") as file:
                    archive.addfile(member, file)
    with destination.open("wb") as file, gzip.GzipFile(
        filename="", mode="wb", fileobj=file, mtime=0, compresslevel=9
    ) as compressed:
        compressed.write(buffer.getvalue())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path, help="the built Web directory, such as apps/web/dist")
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    pack(args.root, args.destination)


if __name__ == "__main__":
    main()
