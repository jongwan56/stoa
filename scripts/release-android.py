#!/usr/bin/env python3
"""Check, sign and publish the Android APK built from a release tag.

  collect <version> <apk-dir> <output-dir>
                    check the unsigned APK `build-android-release.sh` built (its versionCode,
                    version and third-party notices) and write it as
                    stoa-android-<version>-unsigned.apk
  sign <version> <dir>
                    sign that APK in the Android toolchain image with the keystore
                    STOA_ANDROID_KEYSTORE names (STOA_ANDROID_KEYSTORE_PASSWORD,
                    STOA_ANDROID_KEY_ALIAS, STOA_ANDROID_KEY_PASSWORD), check it again with its
                    signing certificate, and write stoa-android-<version>.apk and its .sha256
  publish <tag> <dir> <owner/name>
                    publish them as the release of that repository

The `Android release` workflow signs and publishes the APK it built from the tag
(`release_inputs.py`). Each carries the distribution's signing certificate and a versionCode above
every earlier one, so Android installs each over the one before.
"""

import argparse
import os
import re
import shutil
import subprocess
import zipfile
from pathlib import Path

import third_party_sources
from release_inputs import (
    ROOT, android_version_code, distribution, publish_release, release_repository,
    require_publishable, split_tag, write_checksum,
)

# The app's notices and those of the Web build it bundles.
NOTICES = (
    "assets/THIRD_PARTY_NOTICES.md",
    "assets/public/third-party/THIRD_PARTY_NOTICES.md",
    "assets/public/third-party/libheif-NOTICE.txt",
    "assets/public/third-party/liberation-NOTICE.txt",
)
TOOLCHAIN = "stoa-android-build:api36"
BUILD_TOOLS = "/opt/android-sdk/build-tools/35.0.0"


def unsigned_name(version):
    return f"stoa-android-{version}-unsigned.apk"


def apk_name(version):
    return f"stoa-android-{version}.apk"


def certificate(fingerprint):
    return fingerprint.replace(":", "").lower()


def check(version, apk, badging, signers=None):
    """The APK must be the distribution's app at `version` with its versionCode and carry its
    notices; once signed, only by certificates the distribution names, so it installs over the
    official app."""
    package = dict(re.findall(r"(\w+)='([^']*)'", badging.splitlines()[0]))
    expected = {"name": distribution()["appId"], "versionName": version,
                "versionCode": str(android_version_code(version))}
    found = {key: package.get(key) for key in expected}
    if found != expected:
        raise ValueError(f"the APK is {found}, not {expected}")
    names = set(zipfile.ZipFile(apk).namelist())
    for notice in NOTICES:
        if notice not in names:
            raise ValueError(f"the APK has no {notice}")
    if signers is None:
        return
    signed = {certificate(digest) for digest in
              re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})$", signers,
                         re.MULTILINE)}
    trusted = {certificate(digest) for digest in distribution()["androidSigningCertificates"]}
    if not signed or not signed <= trusted:
        raise ValueError(f"the APK is signed by {sorted(signed) or 'nothing'}, not only by the "
                         "androidSigningCertificates of the distribution config")


def collect(version, built, output):
    apk = built / "app-release-unsigned.apk"
    check(version, apk, (built / "badging.txt").read_text())
    output.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(apk, output / unsigned_name(version))


def toolchain(directory, script, keystore=None, environment=()):
    """Runs `script` in the Android toolchain image with `directory` as /work, and the keystore
    mounted read-only at /run/secrets/release.p12."""
    subprocess.run(["docker", "build", "--quiet", "--tag", TOOLCHAIN, "--file",
                    "ops/android-build.Dockerfile", "."], cwd=ROOT, check=True,
                   stdout=subprocess.DEVNULL)
    mounts = ["--volume", f"{keystore}:/run/secrets/release.p12:ro"] if keystore else []
    subprocess.run(
        ["docker", "run", "--rm", "--user", f"{os.getuid()}:{os.getgid()}",
         *(arg for name in environment for arg in ("--env", name)),
         "--volume", f"{directory}:/work", *mounts, "--workdir", "/work", TOOLCHAIN,
         "bash", "-euo", "pipefail", "-c", script],
        check=True,
    )


def sign(version, directory):
    """Aligns and signs the unsigned APK in `directory` with the release keystore, verifies it and
    writes the APK the release publishes, with its `.sha256`."""
    keystore = Path(os.environ.get("STOA_ANDROID_KEYSTORE", ""))
    for name in ("STOA_ANDROID_KEYSTORE_PASSWORD", "STOA_ANDROID_KEY_ALIAS",
                 "STOA_ANDROID_KEY_PASSWORD"):
        if not os.environ.get(name):
            raise ValueError(f"{name} is not set")
    if not keystore.is_file():
        raise ValueError("STOA_ANDROID_KEYSTORE names no keystore file")
    signed = directory / apk_name(version)
    if signed.exists():
        raise ValueError(f"{signed.name} already exists")
    toolchain(directory, f"""
        {BUILD_TOOLS}/zipalign -P 16 -f 4 {unsigned_name(version)} aligned.apk
        {BUILD_TOOLS}/apksigner sign --ks /run/secrets/release.p12 \\
          --ks-key-alias "$STOA_ANDROID_KEY_ALIAS" \\
          --ks-pass env:STOA_ANDROID_KEYSTORE_PASSWORD --key-pass env:STOA_ANDROID_KEY_PASSWORD \\
          --out {apk_name(version)} aligned.apk
        rm aligned.apk
        {BUILD_TOOLS}/apksigner verify --verbose --print-certs {apk_name(version)} > signers.txt
        {BUILD_TOOLS}/aapt2 dump badging {apk_name(version)} > badging.txt
    """, keystore.resolve(), ("STOA_ANDROID_KEYSTORE_PASSWORD", "STOA_ANDROID_KEY_ALIAS",
                              "STOA_ANDROID_KEY_PASSWORD"))
    try:
        check(version, signed, (directory / "badging.txt").read_text(),
              (directory / "signers.txt").read_text())
    finally:
        for name in ("badging.txt", "signers.txt"):
            (directory / name).unlink()
    write_checksum(signed)


def release_files(version):
    return [apk_name(version), f"{apk_name(version)}.sha256"]


def publish(tag, directory, repository):
    _, version = split_tag(tag)
    commit = require_publishable(tag, repository)
    third_party_sources.require(release_repository(), third_party_sources.manifest())
    url = publish_release(repository, tag, directory, release_files(version), commit)
    print(f"Published {tag} at {commit}: {url}")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    collected = commands.add_parser("collect")
    collected.add_argument("version")
    collected.add_argument("built", type=Path)
    collected.add_argument("output", type=Path)
    signing = commands.add_parser("sign")
    signing.add_argument("version")
    signing.add_argument("directory", type=Path)
    published = commands.add_parser("publish")
    published.add_argument("tag")
    published.add_argument("directory", type=Path)
    published.add_argument("repository", help="owner/name, such as $GITHUB_REPOSITORY")
    args = parser.parse_args()
    try:
        if args.command == "collect":
            collect(args.version, args.built, args.output)
        elif args.command == "sign":
            sign(args.version, args.directory.resolve())
        else:
            publish(args.tag, args.directory.resolve(), args.repository)
    except ValueError as error:
        raise SystemExit(f"error: {error}") from error


if __name__ == "__main__":
    main()
