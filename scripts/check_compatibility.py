"""Compare the candidate with the last stable Server and Daemon in this major line."""

import argparse
import json
import os
import re
import sqlite3
import subprocess
from pathlib import Path


def git(*args):
    return subprocess.check_output(["git", *args])


def previous(product, version):
    major = version[0] if version else 1
    tags = git("tag", "--list", f"{product}-v{major}.*").decode().splitlines()
    versions = {tuple(map(int, tag.split("-v")[1].split("."))): tag for tag in tags
                if re.fullmatch(rf"{product}-v\d+\.\d+\.\d+", tag)}
    candidates = [v for v in versions if version is None or v < version]
    if not candidates:
        if version is None or version[1:] != (0, 0):
            raise ValueError(f"Missing {product} baseline for {version}")
        return None
    return versions[max(candidates)]


def check(tag, product, patch):
    print(f"Checking compatibility with {tag}")
    directory = f"apps/{product}/migrations"
    files = git("ls-tree", "-r", "--name-only", tag, directory).decode().splitlines()
    current = sorted(str(path) for path in Path(directory).glob("*.sql"))
    if current[:len(files)] != files or (patch and files != current):
        raise ValueError(f"{tag}: preserve migrations and keep Server patches schema-neutral")
    with sqlite3.connect(":memory:") as db:
        for path in current:
            sql = Path(path).read_bytes()
            if path in files and git("show", f"{tag}:{path}") != sql:
                raise ValueError(f"{tag}: changed migration {path}")
            db.executescript(sql.decode())
            if product == "server" and path == files[-1]:
                db.execute("INSERT INTO daemons(id) VALUES ('compatibility')")
        if product == "server" and not db.execute(
                "SELECT 1 FROM daemons WHERE id='compatibility'").fetchone():
            raise ValueError(f"{tag}: lost Host")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError(f"{tag}: invalid database")

    major = "schemas/protocol/protocol-major.json"
    if git("show", f"{tag}:{major}") != Path(major).read_bytes():
        raise ValueError(f"{tag}: incompatible control protocol")
    for path in git("ls-tree", "-r", "--name-only", tag, "crates/protocol/tests/wire").decode().splitlines():
        current_samples = json.loads(Path(path).read_bytes())
        for name, value in json.loads(git("show", f"{tag}:{path}")).items():
            if current_samples[name] != value:
                raise ValueError(f"{tag}: changed wire sample {path}/{name}")

    for name in ("main", "config"):
        path = f"apps/{product}/src/{name}.rs"
        # Existing clap commands, long options and environment names.
        pattern = (r'(?m)^    ([A-Z]\w*)(?=[,( {])|\benv\s*=\s*"([^"]+)"|'
                   r'\blong\s*=\s*"([^"]+)"|#\[arg\([^]]*\blong\b[^]]*\)\]\s*(?:pub )?(\w+):')
        old = set(re.findall(pattern, git("show", f"{tag}:{path}").decode()))
        missing = old - set(re.findall(pattern, Path(path).read_text()))
        if missing:
            raise ValueError(f"{tag}: removed CLI/config names in {path}: {missing}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", help="exact Server version to release")
    args = parser.parse_args()
    if args.server:
        notes = Path(f"docs/releases/server-v{args.server}.md")
        if not notes.read_text().strip():
            raise ValueError(f"Empty release notes: {notes}")
    for product in ("server", "daemon"):
        version = (tuple(map(int, args.server.split(".")))
                   if product == "server" and args.server else None)
        tag = previous(product, version)
        if tag:
            patch = version is not None and version[2] > 0
            check(tag, product, patch)
            if patch:
                if not tag.startswith(f"server-v{version[0]}.{version[1]}."):
                    raise ValueError(f"Missing previous patch for {args.server}")
                if "GITHUB_OUTPUT" in os.environ:
                    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                        print(f"previous={tag.removeprefix('server-v')}", file=output)
