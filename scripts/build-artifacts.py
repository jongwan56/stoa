#!/usr/bin/env python3
"""Bound local Daemon release caches and reclaim an integrated task's Cargo output."""

import argparse
import os
import shutil
import subprocess
from pathlib import Path

RELEASE_CACHE_MAX_KIB = 12 * 1024 * 1024


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def finish_worktree():
    root = Path(git("rev-parse", "--show-toplevel"))
    if not (root / ".git").is_file():
        raise SystemExit("Run this from the task's linked worktree.")
    if git("-C", str(root), "status", "--porcelain", "--untracked-files=normal"):
        raise SystemExit("The worktree has uncommitted or untracked changes.")
    if subprocess.run(
        ["git", "-C", str(root), "merge-base", "--is-ancestor", "HEAD", "origin/main"]
    ).returncode:
        raise SystemExit("The worktree's HEAD has not been integrated into origin/main.")
    target = root / "target"
    if target.is_symlink():
        raise SystemExit("Refusing to clean a linked target directory.")
    if target.exists():
        if not (target / "CACHEDIR.TAG").is_file():
            raise SystemExit("The target directory has no Cargo cache marker.")
        git("-C", str(root), "check-ignore", "target/")
        clean = ["cargo", "clean", "--target-dir", str(target)]
        env = {**os.environ, "CARGO_BUILD_BUILD_DIR": str(target)}
        subprocess.run(clean, cwd=root, env=env, check=True)


def rotate_release_cache(cache):
    if not cache.is_dir() or not (cache / "CACHEDIR.TAG").is_file():
        return
    size = subprocess.check_output(["du", "-sk", str(cache)], text=True)
    if int(size.split()[0]) > RELEASE_CACHE_MAX_KIB:
        expected = {
            "CACHEDIR.TAG", ".rustc_info.json", "release",
            "aarch64-apple-darwin", "x86_64-apple-darwin",
        }
        if any(path.name not in expected for path in cache.iterdir()):
            raise SystemExit(f"Unexpected contents in the designated release cache: {cache}")
        print(f"Rotating Daemon release cache above 12 GiB: {cache}", flush=True)
        shutil.rmtree(cache)


def with_release_cache(path, command, rotate):
    import fcntl

    if path.is_symlink():
        raise SystemExit("Use a dedicated release cache directory.")
    cache = path.absolute()
    cache.parent.mkdir(parents=True, exist_ok=True)
    with (cache.parent / f".{cache.name}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if rotate:
            rotate_release_cache(cache)
        try:
            return subprocess.call(command)
        finally:
            if rotate:
                rotate_release_cache(cache)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("finish-worktree")
    release = commands.add_parser("with-release-cache")
    release.add_argument("--no-rotate", action="store_true")
    release.add_argument("path", type=Path)
    release.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.action == "finish-worktree":
        finish_worktree()
        return 0
    return with_release_cache(args.path, args.command, rotate=not args.no_rotate)


if __name__ == "__main__":
    raise SystemExit(main())
