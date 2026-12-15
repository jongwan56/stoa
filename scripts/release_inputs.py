#!/usr/bin/env python3
"""Release versions, checks and publication, shared by the Daemon, Desktop and Android releases.

Each product has one release workflow. A tag `<product>-vX.Y.Z` pushed to the release repository
(`releaseRepository` in the distribution config) builds the product in that run, from the tag,
signs it and publishes the release, with build provenance attestations. It runs only in the
release repository, for an annotated tag on its `main` whose CI passed there, above every other
version of the product tagged there.
"""

import argparse
import filecmp
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
# A distribution's files live directly in distribution/, so every build, the Server image's included,
# resolves them alike (distribution/README.md).
FILE_NAME = r"[A-Za-z0-9][A-Za-z0-9._-]*"
STABLE = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
# A build of a version may name a prerelease of it, which Android numbers into its versionCode
# below the version's own (`android_version_code`).
ALPHA = rf"(?P<base>{STABLE})-alpha\.(?P<alpha>[1-9][0-9]?)"
PRODUCTS = ("daemon", "desktop", "android")


def distribution_path():
    """The distribution config's path relative to the repository root (distribution/README.md)."""
    path = os.environ.get("STOA_DISTRIBUTION", "").strip() or "distribution/official.json"
    if not re.fullmatch(rf"distribution/{FILE_NAME}\.json", path):
        raise ValueError(f"STOA_DISTRIBUTION {path!r} must name a .json file directly in "
                         "distribution/, such as distribution/mine.json")
    return path


def distribution():
    """The distribution config (distribution/README.md)."""
    return json.loads((ROOT / distribution_path()).read_text())


def daemon_release_public_key(commit):
    """The PEM key that the distribution config at `commit` names to verify Daemon releases."""
    path = distribution_path()
    config = json.loads(run("git", "show", f"{commit}:{path}"))
    key = config["daemonReleasePublicKey"]
    if not re.fullmatch(FILE_NAME, key):
        raise ValueError(f"daemonReleasePublicKey {key!r} must name a file next to {path}")
    return run("git", "show", f"{commit}:distribution/{key}")


def release_repository():
    """The release repository of the checkout's distribution config. Read when first asked, so a
    script that names another config never loads this one."""
    return distribution()["releaseRepository"]


def __getattr__(name):
    # `REPOSITORY`, as the release scripts import it, read when they do.
    if name == "REPOSITORY":
        return release_repository()
    raise AttributeError(name)
# The executables and the Web build `stoa try` serves, both from the tagged commit.
WEB_INPUT = "stoa-web.tar.gz"
DAEMON_ASSETS = tuple(
    f"stoa-{platform}" for platform in
    ("macos-arm64", "macos-x64", "linux-arm64", "linux-x64", "windows-x64")
) + (WEB_INPUT,)


def run(*args):
    return subprocess.check_output(args)


# Versions


def split_tag(tag):
    """`<product>-v<version>` as (product, version)."""
    match = re.fullmatch(rf"({'|'.join(PRODUCTS)})-v({STABLE})", tag)
    if not match:
        raise ValueError(f"{tag} is not a release tag: <product>-vMAJOR.MINOR.PATCH")
    return match.group(1), match.group(2)


def is_stable(version):
    return re.fullmatch(STABLE, version) is not None


def alpha(version):
    """The version a prerelease build `MAJOR.MINOR.PATCH-alpha.N` precedes, and N. N stops at 98,
    as Android's versionCode leaves no more room."""
    match = re.fullmatch(ALPHA, version)
    if not match or int(match["alpha"]) > 98:
        raise ValueError(f"{version} is not a prerelease MAJOR.MINOR.PATCH-alpha.N with N from 1 "
                         "to 98")
    return match["base"], int(match["alpha"])


def precedence(version):
    """A sort key in SemVer precedence for any SemVer version, or None for anything else. Build
    metadata does not count."""
    match = re.fullmatch(
        r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
        r"(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
        r"(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?"
        r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?",
        version,
    )
    if not match:
        return None
    core = tuple(int(part) for part in match.groups()[:3])
    if match[4] is None:
        # A release ranks above its prereleases.
        return core + (1, ())
    # Numeric identifiers rank below alphanumeric ones, and a longer list above its prefix.
    return core + (0, tuple((0, int(part), "") if part.isdigit() else (1, 0, part)
                            for part in match[4].split(".")))


def android_version_code(version):
    """The Android versionCode of a version, as apps/android/android/app/build.gradle computes it:
    ((MAJOR × 100 + MINOR) × 1000 + PATCH) × 100 + 99, or + N for a build of `-alpha.N`, which
    falls between the version before it and its own. The codes follow version order, and every one
    is above the codes published before this scheme."""
    if is_stable(version):
        base, number = version, 99
    else:
        base, number = alpha(version)
    major, minor, patch = (int(part) for part in base.split("."))
    if minor >= 100 or patch >= 1000:
        raise ValueError(f"{version}: Android versionCodes need MINOR below 100 and PATCH below 1000")
    code = ((major * 100 + minor) * 1000 + patch) * 100 + number
    if code > 2_100_000_000:
        raise ValueError(f"{version}: the versionCode {code} exceeds Android's limit")
    return code


def release_tags(repository, product):
    """The SemVer versions of `product`'s tags in `repository`."""
    refs = run("gh", "api", "--paginate", f"repos/{repository}/git/matching-refs/tags/{product}-v",
               "--jq", ".[].ref").decode().split()
    prefix = f"refs/tags/{product}-v"
    return [ref.removeprefix(prefix) for ref in refs
            if ref.startswith(prefix) and precedence(ref.removeprefix(prefix)) is not None]


def require_newest(product, version, repositories):
    """`version` must be above every other version of `product` tagged in each of `repositories`,
    so that it supersedes all of them."""
    for repository in repositories:
        for other in release_tags(repository, product):
            if other != version and precedence(other) >= precedence(version):
                raise ValueError(f"{product} {version} is not above {other}, tagged in "
                                 f"{repository}; take a higher version")


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def write_checksum(path):
    """`<name>.sha256` beside the file, as `sha256sum` writes it."""
    checksum = path.with_name(f"{path.name}.sha256")
    checksum.write_text(f"{sha256(path)}  {path.name}\n", encoding="ascii")
    return checksum.name


def download_assets(tag, directory, names, repository):
    args = ["gh", "release", "download", tag, "--repo", repository, "--dir", str(directory)]
    for name in names:
        args.extend(["--pattern", name])
    run(*args)


# Where a release may come from


def require_repository(repository):
    """Stable releases run only in the release repository, never in a fork or another copy."""
    if repository != release_repository():
        raise ValueError(f"releases run only in {release_repository()}, not in {repository}")


def require_answers_as(repository):
    """GitHub redirects a renamed repository's old name; a release never follows that redirect to
    another repository."""
    answered = run("gh", "api", f"repos/{repository}", "--jq", ".full_name").decode().strip()
    if answered != repository:
        raise ValueError(f"{repository} answers as {answered}; refusing to release there")


def released_tag(tag, repository):
    """The annotated tag object and the commit that `tag` names in `repository`."""
    answer = json.loads(run("gh", "api", f"repos/{repository}/git/ref/tags/{tag}"))
    # Without the exact ref GitHub lists the refs that `tag` is a prefix of.
    if not isinstance(answer, dict):
        raise ValueError(f"{repository} has no tag {tag}")
    target = answer["object"]
    if target["type"] != "tag":
        raise ValueError(f"{tag} in {repository} is not an annotated tag")
    tag_object = target["sha"]
    while target["type"] == "tag":
        target = json.loads(run("gh", "api", f"repos/{repository}/git/tags/{target['sha']}"))["object"]
    if target["type"] != "commit":
        raise ValueError(f"{tag} in {repository} does not name a commit")
    return tag_object, target["sha"]


def require_released_source(tag, repository):
    """The checkout must be the commit that the annotated `tag` of `repository` names, through the
    same tag object, and that commit must be on that repository's main. Returns it."""
    require_answers_as(repository)
    ref = f"refs/tags/{tag}"
    if run("git", "cat-file", "-t", ref).strip() != b"tag":
        raise ValueError(f"{tag} is not an annotated tag in this checkout")
    commit = run("git", "rev-parse", "HEAD").decode().strip()
    local = (run("git", "rev-parse", ref).decode().strip(),
             run("git", "rev-parse", f"{ref}^{{commit}}").decode().strip())
    if local[1] != commit:
        raise ValueError(f"check out {tag} to release it")
    if released_tag(tag, repository) != local:
        raise ValueError(
            f"{tag} in {repository} is not this checkout's tag and commit; "
            f"release from a checkout of {repository}"
        )
    status = run("gh", "api", f"repos/{repository}/compare/{commit}...main?per_page=1",
                 "--jq", ".status").decode().strip()
    if status not in ("ahead", "identical"):
        raise ValueError(f"{tag} is not on the main branch of {repository}")
    return commit


# The workflow that runs every check of `mise run verify` on a push to main, and its job that
# passes only when every planned check passed.
CI_WORKFLOW = "ci.yml"
CI_CHECK = "CI result"


def require_ci_passed(commit):
    """The release repository's CI must have passed on the push of the commit to main, where it runs
    every check; it replaces a local verify. A pull request's run checks only its change, and only
    the newest push run counts, so an older success never hides a later failure."""
    runs = json.loads(run(
        "gh", "api",
        f"repos/{release_repository()}/actions/workflows/{CI_WORKFLOW}/runs"
        f"?head_sha={commit}&event=push&branch=main&per_page=1",
        "--jq", "[.workflow_runs[] | {id, status, conclusion}]",
    ))
    if not runs:
        state = "has not run"
    elif runs[0]["status"] != "completed":
        state = "is still running"
    elif runs[0]["conclusion"] != "success":
        state = f"failed ({runs[0]['conclusion']})"
    else:
        jobs = json.loads(run(
            "gh", "api", f"repos/{release_repository()}/actions/runs/{runs[0]['id']}/jobs?per_page=100",
            "--jq", f'[.jobs[] | select(.name == "{CI_CHECK}") | .conclusion]',
        ))
        if jobs == ["success"]:
            return
        state = f"did not pass ({', '.join(str(job) for job in jobs) or 'missing'})"
    raise ValueError(
        f"the `{CI_CHECK}` check of {release_repository()}'s {CI_WORKFLOW} on the push of {commit} to main "
        f"{state}; release a commit whose CI passed on main"
    )


def require_publishable(tag, repository):
    """What a release published in `repository` needs, checked before it is built and again
    before it is published: only the release repository, from the checkout of the annotated tag it
    has on its main, on a commit whose CI passed there, above every other version of the product
    tagged there. Returns the commit."""
    product, version = split_tag(tag)
    require_repository(repository)
    commit = require_released_source(tag, repository)
    require_ci_passed(commit)
    require_newest(product, version, [repository])
    return commit


# Publication


def latest(tag):
    """Whether the release of `tag` becomes the repository's Latest release: only a Daemon
    release, so the apps' releases never displace it."""
    return str(split_tag(tag)[0] == "daemon").lower()


def create_draft(repository, tag, directory, names, title, notes):
    """A draft of `tag` in `repository` holding `names` from `directory`."""
    run("gh", "release", "create", tag, *(str(directory / name) for name in names),
        "--repo", repository, "--verify-tag", "--draft", f"--latest={latest(tag)}",
        "--title", title, "--notes", notes)


def verify_uploaded(repository, tag, directory, names):
    """Downloads `names` from the draft and compares them byte for byte with `directory`'s, and
    every downloaded `.sha256` with the file it names."""
    with tempfile.TemporaryDirectory(prefix="stoa-release-verify-") as temporary:
        downloaded = Path(temporary)
        download_assets(tag, downloaded, names, repository)
        for name in names:
            if not filecmp.cmp(downloaded / name, directory / name, shallow=False):
                raise ValueError(f"download verification failed: {name}; the release remains a draft")
        for name in names:
            if name.endswith(".sha256"):
                digest, named = (downloaded / name).read_text().split()
                if named != name.removesuffix(".sha256") or sha256(downloaded / named) != digest:
                    raise ValueError(f"{name} does not verify; the release remains a draft")


def summarize(title, url, commit):
    """Names the published release in the workflow run's summary."""
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as file:
            file.write(f"[{title}]({url}), from {commit}\n")


def publish_release(repository, tag, directory, names, commit):
    """Publishes the signed files as a new draft of `repository`, checks them on download and
    publishes the release. Returns its URL."""
    product, version = split_tag(tag)
    title = f"Stoa {product.title()} {version}"
    notes = f"Stoa {product.title()} built and signed from {commit}."
    if product == "desktop":
        notes = (f"Stoa Desktop built from {commit}.\n\n"
                 "The macOS app is development-signed without Apple notarization. The Windows "
                 "installer is unsigned. Your system may warn you during installation. "
                 "You can use Stoa in a browser or "
                 f"[build Desktop yourself](https://github.com/{repository}/blob/{tag}/"
                 "docs/operations/building-apps.md#personal-desktop-build).")
    create_draft(repository, tag, directory, names, title, notes)
    verify_uploaded(repository, tag, directory, names)
    run("gh", "release", "edit", tag, "--repo", repository, "--draft=false",
        f"--latest={latest(tag)}")
    published = json.loads(run("gh", "release", "view", tag, "--repo", repository,
                               "--json", "isDraft,isPrerelease,assets,url"))
    if (published["isDraft"] or published["isPrerelease"]
            or sorted(asset["name"] for asset in published["assets"]) != sorted(names)):
        raise ValueError(f"{tag} in {repository} did not publish as a release of exactly its files")
    summarize(title, published["url"], commit)
    return published["url"]


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    checked = commands.add_parser("check", help="check that the checkout may publish a tag in the "
                                  "release repository")
    checked.add_argument("tag")
    checked.add_argument("repository", help="owner/name, such as $GITHUB_REPOSITORY")
    commands.add_parser("ci", help="check that the release repository's CI passed on the push "
                        "of a commit to main").add_argument("commit")
    commands.add_parser("distribution", help="print a field of the distribution config") \
        .add_argument("field")
    commands.add_parser("repository", help="check that a workflow runs in the release repository") \
        .add_argument("repository", help="owner/name, such as $GITHUB_REPOSITORY")
    args = parser.parse_args()
    try:
        if args.command == "check":
            print(f"{args.tag} is {require_publishable(args.tag, args.repository)} in {args.repository}")
        elif args.command == "ci":
            require_ci_passed(args.commit)
        elif args.command == "distribution":
            print(distribution()[args.field])
        else:
            require_repository(args.repository)
    except ValueError as error:
        raise SystemExit(f"error: {error}") from error


if __name__ == "__main__":
    main()
