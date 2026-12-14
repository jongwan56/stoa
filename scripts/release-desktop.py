#!/usr/bin/env python3
"""Check, sign and publish the Desktop packages built from a release tag.

  versions <version>      the Desktop's files name the version
  sign <tag> <dir>        sign the update packages in <dir> with STOA_DESKTOP_UPDATER_KEY and write
                          every package's `.sha256`
  publish <tag> <dir> <owner/name>
                          publish them as the release of that repository

The `Desktop release` workflow signs and publishes the packages it built from the tag
(`release_inputs.py`). Each update package gets `<package>.sig`, made by
the Tauri CLI of `@stoa/desktop` (install it with `bun install --frozen-lockfile --filter
@stoa/desktop`). The signature is then verified against the public key the app is built with
(`desktopUpdaterPublicKey` in the distribution config), so a key that does not belong to the app, or
a placeholder public key, fails here instead of on every installed app. The key has no password.
"""

import argparse
import base64
import hashlib
import json
import os
import subprocess
import tempfile
import tomllib
from pathlib import Path

from release_inputs import (
    distribution, publish_release, require_publishable, split_tag, write_checksum,
)

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / "apps/desktop/node_modules/.bin/tauri"
# DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow.
ED25519_SPKI = bytes.fromhex("302a300506032b6570032100")


def minisign_lines(encoded: str) -> list[str]:
    """A Tauri key or signature is the base64 of a minisign text file."""
    return base64.b64decode(encoded, validate=True).decode().splitlines()


def ed25519_verify(public_key: bytes, message: bytes, signature: bytes) -> bool:
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        (work / "key.der").write_bytes(ED25519_SPKI + public_key)
        (work / "message").write_bytes(message)
        (work / "signature").write_bytes(signature)
        result = subprocess.run(
            [
                "openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER",
                "-inkey", work / "key.der", "-rawin",
                "-in", work / "message", "-sigfile", work / "signature",
            ],
            capture_output=True,
        )
        return result.returncode == 0


def public_key_bytes(public_key: str) -> bytes:
    try:
        key = base64.b64decode(minisign_lines(public_key)[1], validate=True)
    except (ValueError, IndexError):
        key = b""
    if len(key) != 42 or key[:2] != b"Ed":
        raise ValueError(
            "desktopUpdaterPublicKey in the distribution config is not an updater public key; "
            "replace it with the updater key's public half"
        )
    return key


def verify(package: Path, signature: str, public_key: str) -> None:
    key = public_key_bytes(public_key)
    lines = minisign_lines(signature)
    signed = base64.b64decode(lines[1])
    trusted = lines[2].removeprefix("trusted comment: ")
    global_signature = base64.b64decode(lines[3])
    if len(signed) != 74 or signed[:2] != b"ED":
        raise ValueError(f"{package.name}.sig is not a prehashed minisign signature")
    if signed[2:10] != key[2:10]:
        raise ValueError(
            f"{package.name}.sig was made by key {signed[2:10][::-1].hex().upper()}, "
            f"but the app trusts {key[2:10][::-1].hex().upper()}"
        )
    digest = hashlib.blake2b(package.read_bytes(), digest_size=64).digest()
    if not ed25519_verify(key[10:], digest, signed[10:]):
        raise ValueError(f"{package.name}.sig does not verify")
    if not ed25519_verify(key[10:], signed[10:] + trusted.encode(), global_signature):
        raise ValueError(f"{package.name}.sig has a trusted comment that does not verify")


def sign(packages: list[Path], key: str) -> None:
    """`<package>.sig` beside each package, checked against the distribution's public key."""
    if not key:
        raise ValueError("no updater key; see native-app-releases.md#updater-key")
    public_key = distribution()["desktopUpdaterPublicKey"]
    public_key_bytes(public_key)
    environment = {
        **os.environ,
        "TAURI_SIGNING_PRIVATE_KEY": key,
        "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "",
    }
    environment.pop("STOA_DESKTOP_UPDATER_KEY", None)
    for package in packages:
        signature_file = package.with_name(f"{package.name}.sig")
        signature_file.unlink(missing_ok=True)
        subprocess.run(
            [TAURI, "signer", "sign", package],
            env=environment,
            stdout=subprocess.DEVNULL,
            check=True,
        )
        verify(package, signature_file.read_text().strip(), public_key)
        print(f"Signed {package.name}")


def require_versions(version):
    """The Desktop's version files all name `version`."""
    desktop = ROOT / "apps/desktop"
    named = (
        json.loads((desktop / "package.json").read_text())["version"],
        json.loads((desktop / "src-tauri/tauri.conf.json").read_text())["version"],
        tomllib.loads((desktop / "src-tauri/Cargo.toml").read_text())["package"]["version"],
    )
    if any(name != version for name in named):
        raise ValueError(f"the Desktop's version files name {', '.join(named)}; {version} needs "
                         f"{version} in all three")


def packages(version):
    """The built packages: the disk image, the macOS update package and the Windows installer,
    which is also its update package."""
    prefix = f"stoa-desktop-{version}"
    return (f"{prefix}-macos-arm64.dmg", f"{prefix}-macos-arm64.app.tar.gz",
            f"{prefix}-windows-x64.exe")


def sign_packages(version, directory: Path, key: str) -> None:
    """Signs the update packages of `version` in `directory` and writes each package's
    `.sha256`."""
    _, mac, windows = packages(version)
    sign([directory / mac, directory / windows], key)
    for name in packages(version):
        write_checksum(directory / name)


def sign_release(tag, directory: Path, key: str) -> None:
    _, version = split_tag(tag)
    require_versions(version)
    sign_packages(version, directory, key)


def release_files(version):
    """Every file of the release: the packages, their checksums and the update signatures."""
    dmg, mac, windows = packages(version)
    return [dmg, mac, windows, f"{dmg}.sha256", f"{mac}.sha256", f"{windows}.sha256",
            f"{mac}.sig", f"{windows}.sig"]


def publish(tag, directory, repository):
    commit = require_publishable(tag, repository)
    url = publish_release(repository, tag, directory, release_files(split_tag(tag)[1]), commit)
    print(f"Published {tag} at {commit}: {url}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("versions").add_argument("version")
    for name in ("sign", "publish"):
        command = commands.add_parser(name)
        command.add_argument("tag")
        command.add_argument("directory", type=Path)
        if name == "publish":
            command.add_argument("repository", help="owner/name, such as $GITHUB_REPOSITORY")
    args = parser.parse_args()
    try:
        if args.command == "versions":
            require_versions(args.version)
        elif args.command == "sign":
            sign_release(args.tag, args.directory.resolve(),
                         os.environ.get("STOA_DESKTOP_UPDATER_KEY", ""))
        else:
            publish(args.tag, args.directory.resolve(), args.repository)
    except ValueError as error:
        raise SystemExit(f"error: {error}") from error


if __name__ == "__main__":
    main()
