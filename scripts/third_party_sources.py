#!/usr/bin/env python3
"""Publish and check the corresponding source of the copyleft components in the Web build.

`third_party/sources.json` lists source sets, one per component version: libheif-js (libheif and
libde265, LGPL-3.0-or-later) and Liberation Sans (GPL-2.0 with the font exception). Each set pins
the exact upstream files with their SHA-256, and the archive they pack into, `<id>-sources.tar.gz`,
with its own SHA-256: the same pins always pack to the same bytes.

Each archive is published once, as the only asset of the release tagged `sources/<id>` in the
release repository (`releaseRepository` in the distribution config), whatever Stoa version ships
the component. The notices point there, so the directions hold for any build of the
distribution.

  build <output-dir> [--from <dir>]   pack every set into the directory
  publish [--from <dir>]              for each set on its own: create its release, or add its
                                      missing archive (replacing only an incomplete upload),
                                      building only that archive; a published archive with other
                                      bytes, or a set that cannot be built or verified, fails the
                                      run once every other set is done
  require [--commit <commit>] [--wait <seconds>]
                                      fail unless every set the commit's manifest lists is
                                      published with its pinned bytes, in the release repository
                                      the commit's distribution config names; with --wait, look
                                      again until then. Every release path that ships the Web
                                      build runs this first, in the job that publishes
  url <id>                            print the set's release URL
"""

import argparse
import gzip
import hashlib
import io
import json
import re
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = "third_party/sources.json"
# The Web build's generated notices, which `licenses:check` keeps current: each `sources/<id>`
# release they point to must be in the manifest.
WEB_NOTICES = "third_party/notices/web/THIRD_PARTY_NOTICES.md"


def read(path, commit=None):
    """A file of the checkout or, with `commit`, as that commit has it."""
    if commit is None:
        return (ROOT / path).read_text()
    return subprocess.check_output(["git", "-C", str(ROOT), "show", f"{commit}:{path}"], text=True)


def manifest(commit=None):
    """The source sets, from the checkout or, with `commit`, as that commit has them."""
    return json.loads(read(MANIFEST, commit))


def pointed_sets(commit=None):
    """The ids of the source releases the Web build's notices point to."""
    return sorted({found.rstrip(".") for found in
                   re.findall(r"/releases/tag/sources/([A-Za-z0-9._-]+)", read(WEB_NOTICES, commit))})


def check_complete(pins, pointed):
    """A manifest that lists no set, or not every set the notices point to, checks nothing."""
    ids = {entry["id"] for entry in pins.get("sets", [])}
    if not ids:
        raise ValueError(f"{MANIFEST} lists no source set")
    if not pointed:
        raise ValueError(f"{WEB_NOTICES} points to no source release")
    missing = sorted(set(pointed) - ids)
    if missing:
        raise ValueError(f"the notices point to sources/{', sources/'.join(missing)}, "
                         f"which {MANIFEST} does not list")


def archive_name(entry):
    return f"{entry['id']}-sources.tar.gz"


def tag(entry):
    return f"sources/{entry['id']}"


def release_url(repository, entry):
    return f"https://github.com/{repository}/releases/tag/{tag(entry)}"


def readme(entry):
    lines = [f"Corresponding source: {entry['component']} {entry['version']} in Stoa's Web app", ""]
    lines += entry["summary"] + [""]
    for source in entry["sources"]:
        lines += [
            source["file"],
            f"  {source['about']}",
            f"  Downloaded from {source['url']}",
            f"  SHA-256 {source['sha256']}",
            "",
        ]
    return "\n".join(lines + entry["rebuild"]) + "\n"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def fetch(source, cache):
    """The source's bytes, from `cache` when it holds the file, checked against its pin."""
    if cache is not None and (cache / source["file"]).is_file():
        data = (cache / source["file"]).read_bytes()
    else:
        request = urllib.request.Request(source["url"], headers={"User-Agent": "stoa-release"})
        with urllib.request.urlopen(request, timeout=120) as response:
            data = response.read()
    if sha256(data) != source["sha256"]:
        raise ValueError(f"{source['file']} from {source['url']} does not match its pinned SHA-256")
    return data


def pack(entry, cache=None):
    """The set's archive bytes: the upstream files unchanged and a README, without timestamps."""
    folder = archive_name(entry).removesuffix(".tar.gz")
    files = {"README": readme(entry).encode()}
    for source in entry["sources"]:
        files[source["file"]] = fetch(source, cache)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        directory = tarfile.TarInfo(folder)
        directory.type, directory.mode, directory.mtime = tarfile.DIRTYPE, 0o755, 0
        archive.addfile(directory)
        for name in sorted(files):
            member = tarfile.TarInfo(f"{folder}/{name}")
            member.size, member.mode, member.mtime = len(files[name]), 0o644, 0
            archive.addfile(member, io.BytesIO(files[name]))
    compressed = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=compressed, mtime=0, compresslevel=9) as out:
        out.write(buffer.getvalue())
    return compressed.getvalue()


def build(output, cache=None, pins=None):
    """Write every set's archive into `output`, each checked against its pinned SHA-256."""
    written = []
    for entry in (pins or manifest())["sets"]:
        data = pack(entry, cache)
        if sha256(data) != entry["archiveSha256"]:
            raise ValueError(
                f"{archive_name(entry)} packs to SHA-256 {sha256(data)}, not the pinned "
                f"{entry['archiveSha256'] or '(none)'}; after checking its sources, pin that in {MANIFEST}"
            )
        path = output / archive_name(entry)
        path.write_bytes(data)
        written.append(path)
    return written


def gh(*args):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True).stdout


def published(repository, entry):
    """The release's asset of the set, as GitHub lists it, or None without a release."""
    try:
        release = json.loads(gh("api", f"repos/{repository}/releases/tags/{tag(entry)}"))
    except subprocess.CalledProcessError:
        return None
    if release.get("draft") or release.get("prerelease"):
        raise ValueError(f"{tag(entry)} in {repository} is a draft or prerelease")
    assets = {asset["name"]: asset for asset in release.get("assets", [])}
    return assets.get(archive_name(entry), {})


def asset_sha256(repository, entry, asset):
    digest = asset.get("digest") or ""
    if digest.startswith("sha256:"):
        return digest.removeprefix("sha256:")
    with tempfile.TemporaryDirectory(prefix="stoa-sources-") as temporary:
        gh("release", "download", tag(entry), "--repo", repository,
           "--pattern", archive_name(entry), "--dir", temporary)
        return sha256((Path(temporary) / archive_name(entry)).read_bytes())


class Unpublished(ValueError):
    """A set whose release or archive is not there yet, which publishing it would fix."""


def require_set(repository, entry):
    asset = published(repository, entry)
    if asset is None:
        raise Unpublished(f"{repository} has no release {tag(entry)}; publish the sources first "
                          "(the Third-party sources workflow)")
    if not asset:
        raise Unpublished(f"{tag(entry)} in {repository} lacks {archive_name(entry)}; "
                          "rerun the Third-party sources workflow")
    if asset.get("state") != "uploaded":
        raise Unpublished(f"{archive_name(entry)} of {tag(entry)} in {repository} is "
                          f"{asset.get('state')}, not uploaded; rerun the Third-party sources workflow")
    # A download that fails raises: an unverified archive is an error, never a mismatch.
    if asset_sha256(repository, entry, asset) != entry["archiveSha256"]:
        raise ValueError(f"{archive_name(entry)} of {tag(entry)} in {repository} is not the "
                         "pinned archive. A published archive is never replaced, since builds "
                         "point to it: give the corrected set a new id in third_party/sources.json")
    print(f"{release_url(repository, entry)} holds {archive_name(entry)}")


def require(repository, pins, wait=0, pointed=None):
    """Every set published with its pinned bytes, all in one pass: with `wait`, a pass that finds
    one missing is repeated in full until it passes or the time is up."""
    check_complete(pins, pointed_sets() if pointed is None else pointed)
    deadline = time.monotonic() + wait
    while True:
        try:
            for entry in pins["sets"]:
                require_set(repository, entry)
            return
        except Unpublished as missing:
            if time.monotonic() >= deadline:
                raise
            print(f"{missing}; checking every set again in 30 seconds", flush=True)
            time.sleep(30)


def publish(repository, cache=None, target=None):
    """Each set on its own: one whose upstream is unavailable never holds up another's repair."""
    failures = []
    for entry in manifest()["sets"]:
        try:
            asset = published(repository, entry)
            # A fully uploaded archive is never replaced: builds point to it, so other bytes need
            # a set with a new id. Only a release without it, or a failed upload's placeholder
            # (`starter`), gets the archive.
            if asset is None or asset.get("state") != "uploaded":
                with tempfile.TemporaryDirectory(prefix="stoa-sources-") as temporary:
                    path = build(Path(temporary), cache, {"sets": [entry]})[0]
                    if asset is None:
                        gh("release", "create", tag(entry), str(path), "--repo", repository,
                           *(["--target", target] if target else []), "--latest=false",
                           "--title", f"Sources of {entry['component']} {entry['version']}",
                           "--notes", f"The corresponding source of {entry['component']} "
                           f"{entry['version']} as Stoa's Web app ships it; see the README inside.")
                    else:
                        if asset:
                            # An incomplete upload, which no build can have pointed to.
                            gh("release", "delete-asset", tag(entry), archive_name(entry),
                               "--repo", repository, "--yes")
                        gh("release", "upload", tag(entry), str(path), "--repo", repository)
            require_set(repository, entry)
        except (ValueError, OSError, subprocess.CalledProcessError) as error:
            print(f"{entry['id']}: {error}", flush=True)
            failures.append(entry["id"])
    if failures:
        raise ValueError(f"not published: {', '.join(failures)}")


def repository(commit=None, distribution=None):
    """The release repository of the distribution config a build uses: the checkout's, or with
    `commit`, the one that commit has, as a build of it reads it. `distribution` names the
    config when the build chooses it otherwise than by STOA_DISTRIBUTION."""
    # Read lazily: with an explicit `distribution`, the checkout's STOA_DISTRIBUTION is never loaded.
    import release_inputs

    if distribution is not None:
        if not re.fullmatch(rf"distribution/{release_inputs.FILE_NAME}\.json", distribution):
            raise ValueError(f"--distribution {distribution!r} must name a .json file directly "
                             "in distribution/")
        path = distribution
    elif commit is None:
        return release_inputs.REPOSITORY
    else:
        path = release_inputs.distribution_path()
    config = json.loads(read(path, commit))
    named = config.get("releaseRepository", "")
    if not isinstance(named, str) or named.count("/") != 1 or not all(named.split("/")):
        raise ValueError(f"{path} at {commit} names no release repository")
    return named


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    built = commands.add_parser("build")
    built.add_argument("output", type=Path)
    built.add_argument("--from", dest="cache", type=Path)
    published_ = commands.add_parser("publish")
    published_.add_argument("--from", dest="cache", type=Path)
    published_.add_argument("--target", help="the commit a new release's tag names")
    required = commands.add_parser("require")
    required.add_argument("--commit")
    required.add_argument("--wait", type=int, default=0, metavar="SECONDS")
    required.add_argument("--distribution", help="with --commit: the distribution config the "
                          "commit's build reads, such as distribution/official.json")
    url = commands.add_parser("url")
    url.add_argument("id")
    args = parser.parse_args()
    try:
        if args.command == "build":
            args.output.mkdir(parents=True, exist_ok=True)
            for path in build(args.output, args.cache):
                print(path)
        elif args.command == "publish":
            publish(repository(), args.cache, args.target)
        elif args.command == "require":
            if args.distribution and not args.commit:
                raise ValueError("--distribution needs --commit")
            require(repository(args.commit, args.distribution), manifest(args.commit), args.wait,
                    pointed_sets(args.commit))
        else:
            entry = next(entry for entry in manifest()["sets"] if entry["id"] == args.id)
            print(release_url(repository(), entry))
    except ValueError as error:
        raise SystemExit(f"error: {error}") from error


if __name__ == "__main__":
    main()
