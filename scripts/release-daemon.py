#!/usr/bin/env python3
"""Sign and publish the Daemon's per-platform executables built from a release tag.

Beside them the release carries the Web build `stoa try` serves. Its notices point to the
corresponding source of its copyleft components, published once per component version
(`third_party_sources.py`); the release stops unless those releases hold the pinned archives.

The `Daemon release` workflow runs both steps on the executables it built from the tag
(`release_inputs.py`):

  sign      sign the executables and Web build in --inputs into the release's files
  publish   publish those files as the release of --repository
"""

import argparse
import base64
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

import third_party_sources
from release_inputs import (
    STABLE, WEB_INPUT, daemon_release_public_key, publish_release, release_repository,
    require_publishable,
)
TARGETS = {
    "macos-arm64": ("aarch64-apple-darwin", "stoa"),
    "macos-x64": ("x86_64-apple-darwin", "stoa"),
    "linux-arm64": ("aarch64-unknown-linux-gnu", "stoa"),
    "linux-x64": ("x86_64-unknown-linux-gnu", "stoa"),
    "windows-x64": ("x86_64-pc-windows-msvc", "stoa.exe"),
}
MAX_ASSET_BYTES = 256 * 1024 * 1024


def run(*args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, **kwargs).stdout


def asset_info(path):
    size = path.stat().st_size
    if not 0 < size <= MAX_ASSET_BYTES:
        raise ValueError(f"{path.name} exceeds updater size limits")
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return {"asset": path.name, "size": size, "sha256": digest}


def archive_entry(destination, name, size, mode, contents):
    with tarfile.open(destination, "w:gz", format=tarfile.USTAR_FORMAT) as archive:
        member = tarfile.TarInfo(name)
        member.size = size
        member.mode = mode
        archive.addfile(member, contents)


def release_identity(tag):
    match = re.fullmatch(rf"daemon-v({STABLE})", tag)
    if not match:
        raise ValueError("expected a daemon-vMAJOR.MINOR.PATCH tag")
    return tag_identity(tag, match.group(1))


def tag_identity(tag, version):
    """What each signed manifest names: the version, the annotated tag and the commit it names."""
    if run("git", "cat-file", "-t", f"refs/tags/{tag}").decode().strip() != "tag":
        raise ValueError("daemon releases require an annotated tag")
    commit = run("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}").decode().strip()
    return {"version": version, "tag": tag, "commit": commit}


def sign_manifest(manifest, name, key, public, output):
    path = output / name
    path.write_bytes((json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())
    signature = run("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", path)
    with tempfile.TemporaryDirectory(prefix="stoa-signature-") as temporary:
        sig = Path(temporary) / "signature.bin"
        sig.write_bytes(signature)
        run("openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", public,
            "-in", path, "-sigfile", sig)
    (output / f"{name}.sig").write_bytes(base64.b64encode(signature) + b"\n")


def prepare_platform(identity, platform, binary, key, public, output):
    target, executable = TARGETS[platform]
    size = asset_info(binary)["size"]
    name = f"stoa-daemon-{identity['version']}-{platform}.tar.gz"
    with binary.open("rb") as file:
        archive_entry(output / name, executable, size, 0o755, file)
    asset = asset_info(output / name)
    (output / f"{name}.sha256").write_text(f"{asset['sha256']}  {name}\n", encoding="ascii")
    manifest = f"{platform}.json"
    sign_manifest({"schemaVersion": 1, **identity, "target": target, "binary": asset},
                  manifest, key, public, output)
    return [name, f"{name}.sha256", manifest, f"{manifest}.sig"]


def prepare_web(identity, bundle, key, public, output):
    """The Web build `stoa try` downloads, with `web.json` signed like the executables'."""
    name = f"stoa-web-{identity['version']}.tar.gz"
    shutil.copyfile(bundle, output / name)
    asset = asset_info(output / name)
    (output / f"{name}.sha256").write_text(f"{asset['sha256']}  {name}\n", encoding="ascii")
    sign_manifest({"schemaVersion": 1, **identity, "web": asset}, "web.json", key, public, output)
    return [name, f"{name}.sha256", "web.json", "web.json.sig"]


def sign_release(identity, inputs, key, output):
    """Every file of the release, from the built executables and Web build in `inputs`, signed with
    `key` into the empty `output`. Each signature is checked against the public key the tagged
    commit's distribution config names, which installed Daemons trust, before anything is
    published. Returns the files' names."""
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError("release output directory must be empty")
    with tempfile.TemporaryDirectory(prefix="stoa-daemon-key-") as temporary:
        public = Path(temporary) / "release-public-key.pem"
        public.write_bytes(daemon_release_public_key(identity["commit"]))
        assets = []
        for platform in TARGETS:
            assets.extend(prepare_platform(identity, platform, inputs / f"stoa-{platform}", key,
                                           public, output))
        assets.extend(prepare_web(identity, inputs / WEB_INPUT, key, public, output))
    return assets


def release_files(version):
    """Every file of the release, as `sign_release` writes them."""
    files = []
    for platform in TARGETS:
        archive = f"stoa-daemon-{version}-{platform}.tar.gz"
        files.extend([archive, f"{archive}.sha256", f"{platform}.json", f"{platform}.json.sig"])
    web = f"stoa-web-{version}.tar.gz"
    return files + [web, f"{web}.sha256", "web.json", "web.json.sig"]


def publish(args):
    identity = release_identity(args.tag)
    if require_publishable(args.tag, args.repository) != identity["commit"]:
        raise ValueError("the checkout is not the release commit")
    third_party_sources.require(release_repository(), third_party_sources.manifest())
    url = publish_release(args.repository, args.tag, args.output_dir,
                          release_files(identity["version"]), identity["commit"])
    print(f"Published {args.tag} at {identity['commit']}: {url}")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    signing = commands.add_parser("sign")
    signing.add_argument("--tag", required=True)
    signing.add_argument("--signing-key", type=Path, required=True)
    signing.add_argument("--inputs", type=Path, required=True,
                         help="the built executables and Web build")
    signing.add_argument("--output-dir", type=Path, required=True)
    publishing = commands.add_parser("publish")
    publishing.add_argument("--tag", required=True)
    publishing.add_argument("--output-dir", type=Path, required=True)
    publishing.add_argument("--repository", required=True, help="owner/name, $GITHUB_REPOSITORY")
    args = parser.parse_args()
    try:
        if args.command == "sign":
            identity = release_identity(args.tag)
            sign_release(identity, args.inputs, args.signing_key, args.output_dir)
        else:
            publish(args)
    except ValueError as error:
        raise SystemExit(f"error: {error}") from error


if __name__ == "__main__":
    main()
