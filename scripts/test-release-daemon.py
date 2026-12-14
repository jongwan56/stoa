import argparse
import base64
import hashlib
import io
import importlib.util
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import release_inputs
import third_party_sources


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load("release_daemon", "release-daemon.py")
release_desktop = load("release_desktop", "release-desktop.py")
release_android = load("release_android", "release-android.py")
pack_web = load("pack_web", "pack-web.py")


class BinaryReleaseTest(unittest.TestCase):
    def test_each_platform_is_signed(self):
        identity = {"tag": "daemon-v0.2.207", "version": "0.2.207", "commit": "1" * 40}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            private, public = root / "key.pem", root / "public.pem"
            release.run("openssl", "genpkey", "-algorithm", "ED25519", "-out", private)
            public.write_bytes(release.run("openssl", "pkey", "-in", private, "-pubout"))
            binary = root / "stoa"
            binary.write_bytes(b"platform fixture executable")
            output = root / "release"
            output.mkdir()

            def verify_manifest(name):
                manifest = output / name
                signature = root / "signature"
                signature.write_bytes(base64.b64decode((output / f"{name}.sig").read_bytes()))
                release.run("openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey",
                            public, "-in", manifest, "-sigfile", signature)
                parsed = json.loads(manifest.read_bytes())
                for key, value in identity.items():
                    self.assertEqual(parsed[key], value)
                return parsed

            for platform, (target, executable) in release.TARGETS.items():
                archive, checksum, manifest, _ = release.prepare_platform(
                    identity, platform, binary, private, public, output
                )
                metadata = verify_manifest(manifest)
                self.assertEqual(metadata["target"], target)
                self.assertEqual(metadata["binary"], release.asset_info(output / archive))
                expected_checksum = f"{metadata['binary']['sha256']}  {archive}\n"
                self.assertEqual((output / checksum).read_text(), expected_checksum)
                with tarfile.open(output / archive) as package:
                    self.assertEqual(package.getnames(), [executable])
                    self.assertEqual(package.extractfile(executable).read(), binary.read_bytes())

    def test_the_web_build_is_packed_reproducibly_and_signed_like_the_executables(self):
        identity = {"tag": "daemon-v0.2.207", "version": "0.2.207", "commit": "1" * 40}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            private, public = root / "key.pem", root / "public.pem"
            release.run("openssl", "genpkey", "-algorithm", "ED25519", "-out", private)
            public.write_bytes(release.run("openssl", "pkey", "-in", private, "-pubout"))
            web = root / "dist"
            (web / "assets").mkdir(parents=True)
            (web / "index.html").write_text("<title>Stoa</title>")
            (web / "assets" / "app.js").write_text("export {}")
            first, second = root / "first.tar.gz", root / "second.tar.gz"
            (web / "third-party").mkdir()
            for notice in pack_web.NOTICES:
                (web / notice).write_text(notice)
            for notice in pack_web.NOTICES:
                with self.subTest(missing=notice):
                    (web / notice).unlink()
                    with self.assertRaisesRegex(ValueError, f"holds no {notice}"):
                        pack_web.pack(web, first)
                    (web / notice).write_text(notice)
            pack_web.pack(web, first)
            (web / "index.html").touch()
            pack_web.pack(web, second)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            with tarfile.open(first) as package:
                self.assertEqual(package.getnames(), [
                    "assets", "assets/app.js", "index.html", "third-party",
                    *sorted(pack_web.NOTICES),
                ])
                self.assertTrue(all(member.mtime == 0 for member in package.getmembers()))

            output = root / "release"
            output.mkdir()
            archive, checksum, manifest, signature = release.prepare_web(
                identity, first, private, public, output
            )
            self.assertEqual(archive, "stoa-web-0.2.207.tar.gz")
            self.assertEqual((manifest, signature), ("web.json", "web.json.sig"))
            raw = root / "signature"
            raw.write_bytes(base64.b64decode((output / signature).read_bytes()))
            release.run("openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", public,
                        "-in", output / manifest, "-sigfile", raw)
            parsed = json.loads((output / manifest).read_bytes())
            self.assertEqual(parsed["web"], release.asset_info(output / archive))
            self.assertEqual({key: parsed[key] for key in identity}, identity)

    def test_release_identity_derives_version_from_tag_without_requiring_cargo_bump(self):
        with patch.object(release, "run", side_effect=[b"tag\n", b"a" * 40 + b"\n"]):
            identity = release.release_identity("daemon-v0.2.999")
        self.assertEqual(
            identity,
            {"version": "0.2.999", "tag": "daemon-v0.2.999", "commit": "a" * 40},
        )
        for tag in ("daemon-v0.2.999-rc.1", "daemon-v0.2.999-alpha.3", "daemon-v0.2.999.1"):
            with self.subTest(tag=tag), self.assertRaisesRegex(ValueError, "expected a daemon-v"):
                release.release_identity(tag)

    def test_releases_come_only_from_the_release_repositorys_tag_on_main(self):
        tag, tag_object, commit = "daemon-v0.2.207", "2" * 40, "1" * 40
        repository = release_inputs.REPOSITORY

        def source(remote_ref=None, remote_tag=None, head=commit, local_type=b"tag\n",
                   compare=b"ahead\n", full_name=repository):
            answers = {
                ("gh", "api", f"repos/{repository}", "--jq", ".full_name"):
                    f"{full_name}\n".encode(),
                ("git", "cat-file", "-t", f"refs/tags/{tag}"): local_type,
                ("git", "rev-parse", "HEAD"): f"{head}\n".encode(),
                ("git", "rev-parse", f"refs/tags/{tag}"): f"{tag_object}\n".encode(),
                ("git", "rev-parse", f"refs/tags/{tag}^{{commit}}"): f"{commit}\n".encode(),
                ("gh", "api", f"repos/{repository}/git/ref/tags/{tag}"): json.dumps(
                    {"object": remote_ref or {"type": "tag", "sha": tag_object}}
                    if remote_ref != "prefix" else
                    [{"ref": f"refs/tags/{tag}0", "object": {"type": "tag", "sha": tag_object}}]
                ).encode(),
                ("gh", "api", f"repos/{repository}/git/tags/{tag_object}"): json.dumps(
                    {"object": remote_tag or {"type": "commit", "sha": commit}}).encode(),
                ("gh", "api", f"repos/{repository}/compare/{commit}...main?per_page=1",
                 "--jq", ".status"): compare,
            }
            return patch.object(release_inputs, "run", side_effect=lambda *args: answers[args])

        for compare in (b"ahead\n", b"identical\n"):
            with self.subTest(compare=compare), source(compare=compare):
                self.assertEqual(release_inputs.require_released_source(tag, repository), commit)
        refused = {
            "not an annotated tag in this checkout": source(local_type=b"commit\n"),
            f"check out {tag}": source(head="4" * 40),
            f"{tag} in .* is not an annotated tag": source(
                remote_ref={"type": "commit", "sha": commit}),
            "is not this checkout's tag and commit": source(
                remote_tag={"type": "commit", "sha": "3" * 40}),
            "not on the main branch": source(compare=b"diverged\n"),
            # GitHub's redirect from a renamed repository's old name.
            "answers as owner/renamed": source(full_name="owner/renamed"),
            # Only another tag that this one is a prefix of.
            f"has no tag {tag}": source(remote_ref="prefix"),
        }
        for reason, fake in refused.items():
            with self.subTest(reason=reason), fake:
                with self.assertRaisesRegex(ValueError, reason):
                    release_inputs.require_released_source(tag, repository)

    def test_a_local_release_needs_ci_to_have_passed_on_the_push_to_main(self):
        commit, run_id = "1" * 40, 7
        repository = release_inputs.REPOSITORY
        runs_query = ("gh", "api", f"repos/{repository}/actions/workflows/ci.yml/runs"
                      f"?head_sha={commit}&event=push&branch=main&per_page=1")
        jobs_query = ("gh", "api", f"repos/{repository}/actions/runs/{run_id}/jobs?per_page=100")

        def ci(newest_push_run=None, result_jobs=("success",)):
            """The newest push run of ci.yml on main for the commit, and its `CI result` jobs.
            Pull request runs and older runs are what the queries leave out."""
            runs = [] if newest_push_run is None else [
                {"id": run_id, "status": newest_push_run[0], "conclusion": newest_push_run[1]}]

            def fake(*args):
                if args[:len(runs_query)] == runs_query:
                    return json.dumps(runs).encode()
                self.assertEqual(args[:len(jobs_query)], jobs_query)
                return json.dumps(list(result_jobs)).encode()
            return patch.object(release_inputs, "run", side_effect=fake)

        with ci(("completed", "success")):
            release_inputs.require_ci_passed(commit)
        refused = {
            "has not run": ci(),
            "is still running": ci(("in_progress", None)),
            r"failed \(failure\)": ci(("completed", "failure")),
            r"did not pass \(missing\)": ci(("completed", "success"), result_jobs=()),
            r"did not pass \(skipped\)": ci(("completed", "success"), result_jobs=("skipped",)),
        }
        for reason, fake in refused.items():
            with self.subTest(reason=reason), fake:
                with self.assertRaisesRegex(ValueError, f"`CI result` check .* {reason}"):
                    release_inputs.require_ci_passed(commit)

    def test_daemon_releases_are_verified_with_the_chosen_distributions_key(self):
        commit = "1" * 40
        for chosen, config, key in (
            (None, "distribution/official.json", "daemon-release-public-key.pem"),
            ("distribution/mine.json", "distribution/mine.json", "mine.pem"),
            # A file outside distribution/ is missing from the Server image and resolves
            # differently in each build tool.
            ("forks/mine.json", None, None),
            ("/forks/mine.json", None, None),
            ("distribution/../mine.json", None, None),
            ("distribution/forks/mine.json", None, None),
            ("distribution/mine.json", "distribution/mine.json", "../keys/daemon.pem"),
            ("distribution/mine.json", "distribution/mine.json", "keys/daemon.pem"),
        ):
            answers = {
                ("git", "show", f"{commit}:{config}"): json.dumps(
                    {"daemonReleasePublicKey": key}).encode(),
                ("git", "show", f"{commit}:distribution/{key}"): b"PEM",
            }
            environment = {"STOA_DISTRIBUTION": chosen} if chosen else {}
            with self.subTest(chosen=chosen, key=key), \
                    patch.dict("os.environ", environment, clear=False), \
                    patch.object(release_inputs, "run", side_effect=lambda *args: answers[args]):
                if not chosen:
                    os.environ.pop("STOA_DISTRIBUTION", None)
                if config is None:
                    with self.assertRaisesRegex(ValueError, "directly in distribution/"):
                        release_inputs.daemon_release_public_key(commit)
                elif "/" in key:
                    with self.assertRaisesRegex(ValueError, "must name a file next to"):
                        release_inputs.daemon_release_public_key(commit)
                else:
                    self.assertEqual(release_inputs.daemon_release_public_key(commit), b"PEM")

    def test_release_workflows_run_only_in_the_release_repository(self):
        release_inputs.require_repository(release_inputs.REPOSITORY)
        with self.assertRaisesRegex(ValueError, "releases run only in"):
            release_inputs.require_repository(f"fork/{release_inputs.REPOSITORY.split('/')[1]}")

    def test_docker_build_scripts_share_cargo_home_and_clean_replaced_images(self):
        scripts_dir = Path(__file__).parent
        docker_scripts = [
            scripts_dir / "build-daemon-containers.sh",
            scripts_dir / "lint-daemon-windows.sh",
            scripts_dir / "build-desktop-windows.sh",
        ]
        for script in docker_scripts:
            with self.subTest(script=script.name):
                syntax = subprocess.run(["bash", "-n", str(script)], capture_output=True, text=True)
                self.assertEqual(syntax.returncode, 0, syntax.stderr)
                text = script.read_text()
                # Mount CARGO_HOME (not just registry/) so Cargo's `.package-cache` lock is shared.
                self.assertEqual(re.findall(r"--volume\s+([^:\s]+):/cargo-home", text), ["stoa-cargo-home"])
                self.assertIn("--env CARGO_HOME=/cargo-home", text)
                self.assertNotIn(":/usr/local/cargo/registry", text)
                self.assertIn("docker image rm", text)
                # A build in Docker keeps the distribution the release was started with.
                self.assertIn("--env STOA_DISTRIBUTION", text)

    def test_release_workflows_build_the_distribution_the_repository_names(self):
        # A fork sets the repository variable; the repository check reads the same config.
        # Each release checks, in its first job, where it may run and, for a stable tag, that CI
        # passed on main: a tag push or dispatch must not build or sign a commit whose CI failed or
        # never ran. Later jobs check out the commit that job checked, never a tag, which could
        # have moved by then.
        workflows = Path(__file__).resolve().parent.parent / ".github/workflows"
        for name, gate_check in (
            ("android-release", 'scripts/release_inputs.py check "$RELEASE_TAG" "$GITHUB_REPOSITORY"'),
            ("daemon-release", 'scripts/release_inputs.py check "$RELEASE_TAG" "$GITHUB_REPOSITORY"'),
            ("desktop-release", 'scripts/release_inputs.py check "$RELEASE_TAG" "$GITHUB_REPOSITORY"'),
            ("server-image", "scripts/release_inputs.py ci "),
        ):
            with self.subTest(workflow=name):
                text = (workflows / f"{name}.yml").read_text()
                self.assertIn("STOA_DISTRIBUTION: ${{ vars.STOA_DISTRIBUTION }}", text)
                gate = text[:text.index("needs:")]
                self.assertIn(gate_check, gate)
                self.assertIn("actions: read", gate)
                # Publishing repeats the CI check, so the job that publishes reads Actions too.
                if name != "server-image":
                    publish = text[text.index("\n  publish:\n"):]
                    self.assertIn("      actions: read\n", publish)
                later = text[text.index("needs:"):]
                for ref in re.findall(r"^\s+ref: (.+)$", later, re.MULTILINE):
                    self.assertFalse(ref.startswith("refs/"), ref)
        # Each platform's image and the version's index carry a build provenance attestation.
        image = (workflows / "server-image.yml").read_text()
        # A rerun by hand runs on the tag's own ref, with that tag's workflow and scripts.
        self.assertIn("  workflow_dispatch:\n\n", image)
        self.assertIn("  RELEASE_TAG: ${{ github.ref_name }}\n", image)
        self.assertIn('test "$GITHUB_REF" = "refs/tags/$RELEASE_TAG"', image)
        for job, subject in (("  build:", "steps.build.outputs.digest"),
                             ("  publish:", "steps.index.outputs.digest")):
            job_text = image[image.index(job):]
            attest = job_text[job_text.index("actions/attest-build-provenance"):]
            self.assertIn(f"subject-digest: ${{{{ {subject} }}}}", attest[:400])
            self.assertIn("push-to-registry: true", attest[:400])
            self.assertIn("      attestations: write\n", job_text[:job_text.index("steps:")])
        self.assertIn("scripts/release_inputs.py repository",
                      (workflows / "server-image.yml").read_text())
        self.assertIn("STOA_DISTRIBUTION=${{ env.STOA_DISTRIBUTION }}",
                      (workflows / "server-image.yml").read_text())

    def test_the_daemon_release_installs_what_its_web_build_needs(self):
        # The release runs in a fresh checkout of the tag, without node_modules.
        text = (Path(__file__).parent / "release-daemon-web.sh").read_text()
        install = text.index('install --frozen-lockfile\n')
        self.assertLess(install, text.index("run --filter @stoa/web build"))


PUBLIC = "owner/public"
FORK = "owner/fork"


class FakeGitHub:
    """Answers the `git` and `gh` commands of the release scripts from memory; everything else, as
    `openssl`, runs. A tag is `(tag object, commit)` in each repository that has it. CI passed on
    every commit of the release repository."""

    def __init__(self, commit, tags, public_key=b""):
        self.commit = commit
        self.tags = tags
        self.public_key = public_key
        self.releases = {}
        self.dispatches = []

    def __call__(self, *args, **kwargs):
        args = [str(arg) for arg in args]
        if args[0] == "git":
            return self.git(args[1:])
        if args[0] == "gh":
            return self.gh(args[1:])
        return subprocess.run(args, check=True, capture_output=True).stdout

    def git(self, args):
        if args[:2] == ["cat-file", "-t"]:
            return b"tag\n"
        if args == ["rev-parse", "HEAD"]:
            return f"{self.commit}\n".encode()
        if args[0] == "rev-parse":
            ref = args[-1]
            tag = ref.removeprefix("refs/tags/").removesuffix("^{commit}")
            tag_object, commit = next(tags[tag] for tags in self.tags.values() if tag in tags)
            return f"{commit if ref.endswith('^{commit}') else tag_object}\n".encode()
        if args[0] == "show":
            if args[1].endswith(".json"):
                return json.dumps({"daemonReleasePublicKey": "test-public-key.pem"}).encode()
            return self.public_key
        raise AssertionError(args)

    def gh(self, args):
        if args[0] == "api":
            return self.api([arg for arg in args[1:] if arg != "--paginate"])
        if args[0] == "workflow":
            self.dispatches.append(args)
            return b""
        command, tag = args[1], args[2]
        repository = args[args.index("--repo") + 1]
        files, skip = [], False
        for arg in args[3:]:
            if skip or arg in ("--repo", "--title", "--notes", "--dir", "--pattern", "--json"):
                skip = not skip
            elif not arg.startswith("--"):
                files.append(Path(arg))
        if command == "create":
            assert (repository, tag) not in self.releases
            self.releases[(repository, tag)] = {
                "draft": "--draft" in args, "prerelease": False,
                "assets": {file.name: file.read_bytes() for file in files},
            }
            return b""
        published = self.releases[(repository, tag)]
        if command == "view":
            return json.dumps({
                "tagName": tag, "isDraft": published["draft"],
                "isPrerelease": published["prerelease"],
                "assets": [{"name": name} for name in published["assets"]],
                "url": f"https://github.com/{repository}/releases/tag/{tag}",
            }).encode()
        if command == "upload":
            for file in files:
                published["assets"][file.name] = file.read_bytes()
        elif command == "download":
            directory = Path(args[args.index("--dir") + 1])
            for index, arg in enumerate(args):
                if arg == "--pattern":
                    (directory / args[index + 1]).write_bytes(published["assets"][args[index + 1]])
        elif command == "delete-asset":
            del published["assets"][args[3]]
        elif command == "edit":
            for arg in args:
                if arg.startswith("--draft="):
                    published["draft"] = arg == "--draft=true"
        else:
            raise AssertionError(args)
        return b""

    def api(self, args):
        path = args[0]
        repository = "/".join(path.split("/")[1:3])
        rest = path.split("/", 3)[3] if path.count("/") > 2 else ""
        tags = self.tags.get(repository, {})
        if not rest:
            return f"{repository}\n".encode()
        if rest.startswith("git/ref/tags/"):
            tag_object, _ = tags[rest.removeprefix("git/ref/tags/")]
            return json.dumps({"object": {"type": "tag", "sha": tag_object}}).encode()
        if rest.startswith("git/tags/"):
            commit = next(commit for tag_object, commit in tags.values()
                          if tag_object == rest.removeprefix("git/tags/"))
            return json.dumps({"object": {"type": "commit", "sha": commit}}).encode()
        if rest.startswith("compare/"):
            return b"ahead\n"
        if rest.startswith("git/matching-refs/tags/"):
            prefix = rest.removeprefix("git/matching-refs/tags/")
            return "".join(f"refs/tags/{tag}\n" for tag in tags if tag.startswith(prefix)).encode()
        if rest.startswith("actions/workflows/ci.yml/runs"):
            return json.dumps([{"id": 1, "status": "completed", "conclusion": "success"}]).encode()
        if rest.startswith("actions/runs/1/jobs"):
            return b'["success"]'
        raise AssertionError(args)


def fake_github(fake, *modules):
    """Every module's `run` answered by `fake`, the release repository being PUBLIC."""
    from contextlib import ExitStack
    stack = ExitStack()
    for module in (release_inputs, *modules):
        if "run" in vars(module):
            stack.enter_context(patch.object(module, "run", side_effect=fake))
        if "release_repository" in vars(module):
            stack.enter_context(patch.object(module, "release_repository", return_value=PUBLIC))
    stack.enter_context(patch.object(third_party_sources, "require"))
    stack.enter_context(patch("sys.stdout"))
    return stack


class VersionTest(unittest.TestCase):
    def test_versions_order_by_semver_and_prereleases_precede_their_release(self):
        ordered = ["0.2.46", "0.2.47-alpha.1", "0.2.47-alpha.2", "0.2.47-alpha.10", "0.2.47",
                   "0.2.48-alpha.1", "0.3.0", "1.0.0-alpha.1", "1.0.0"]
        keys = [release_inputs.precedence(version) for version in ordered]
        self.assertEqual(keys, sorted(keys))
        self.assertEqual(len(set(keys)), len(keys))
        self.assertLess(release_inputs.precedence("1.0.0-alpha"), release_inputs.precedence("1.0.0-alpha.1"))
        self.assertLess(release_inputs.precedence("1.0.0-1"), release_inputs.precedence("1.0.0-alpha"))
        self.assertLess(release_inputs.precedence("1.0.0-rc.1"), release_inputs.precedence("1.0.0"))
        self.assertIsNone(release_inputs.precedence("1.0"))
        self.assertEqual(release_inputs.split_tag("android-v0.2.47"), ("android", "0.2.47"))
        for tag in ("server-v1.0.0", "android-v0.2.47-alpha.3", "daemon-v1.0"):
            with self.subTest(tag=tag), self.assertRaisesRegex(ValueError, "not a release tag"):
                release_inputs.split_tag(tag)

    def test_android_version_codes_follow_versions_with_room_below_each(self):
        code = release_inputs.android_version_code
        self.assertEqual(code("0.2.47"), 204799)
        self.assertEqual(code("0.2.47-alpha.1"), 204701)
        self.assertEqual(code("1.0.0"), 10000099)
        # Above every versionCode published before the scheme (41).
        self.assertGreater(code("0.2.47-alpha.1"), 41)
        ordered = ["0.2.46", "0.2.47-alpha.1", "0.2.47-alpha.98", "0.2.47", "0.2.48-alpha.1",
                   "0.2.999", "0.3.0-alpha.1", "0.99.0", "1.0.0", "209.99.999"]
        self.assertEqual([code(version) for version in ordered],
                         sorted(code(version) for version in ordered))
        self.assertLessEqual(code("209.99.999"), 2_100_000_000)
        for version, reason in (("0.100.0", "MINOR below 100"), ("0.2.1000", "PATCH below 1000"),
                                ("210.0.0", "exceeds Android's limit"), ("0.2.47-alpha.99", "N from 1 to 98")):
            with self.subTest(version=version), self.assertRaisesRegex(ValueError, reason):
                code(version)

    def test_the_gradle_build_computes_the_same_version_codes_and_signs_nothing(self):
        # build.gradle computes the codes itself and the release build compares the APK's with
        # android_version_code; this keeps the two formulas in view of each other. Only the
        # release workflow signs, with its keystore (release-android.py sign).
        gradle = (Path(__file__).resolve().parent.parent / "apps/android/android/app/build.gradle").read_text()
        self.assertIn("((versionMajor * 100 + versionMinor) * 1000 + versionPatch) * 100 + versionPrerelease", gradle)
        self.assertIn("versionCode androidVersionCode as int", gradle)
        self.assertNotRegex(gradle, r"versionCode\s+\d")
        self.assertNotIn("signingConfig", gradle)

    def test_a_version_must_be_above_every_other_of_its_product(self):
        tags = {PUBLIC: {"android-v0.2.46": ("1" * 40, "2" * 40), "daemon-v0.2.400": ("3" * 40, "4" * 40)}}
        with fake_github(FakeGitHub("6" * 40, tags)):
            release_inputs.require_newest("android", "0.2.47", [PUBLIC])
            # Its own tag does not count against it.
            release_inputs.require_newest("android", "0.2.46", [PUBLIC])
            for version in ("0.2.45", "0.1.99"):
                with self.subTest(version=version), self.assertRaisesRegex(ValueError, "not above 0.2.46"):
                    release_inputs.require_newest("android", version, [PUBLIC])
            tags[PUBLIC]["android-v0.2.48"] = ("7" * 40, "8" * 40)
            with self.assertRaisesRegex(ValueError, "not above 0.2.48, tagged in owner/public"):
                release_inputs.require_newest("android", "0.2.47", [PUBLIC])

    def test_releases_come_only_from_the_release_repository(self):
        commit = "c" * 40
        tags = {PUBLIC: {"daemon-v0.2.401": ("1" * 40, commit)},
                FORK: {"daemon-v0.2.402": ("2" * 40, commit)}}
        with fake_github(FakeGitHub(commit, tags)):
            self.assertEqual(release_inputs.require_publishable("daemon-v0.2.401", PUBLIC), commit)
            with self.assertRaisesRegex(ValueError, "releases run only in owner/public"):
                release_inputs.require_publishable("daemon-v0.2.402", FORK)
            with self.assertRaisesRegex(ValueError, "not a release tag"):
                release_inputs.require_publishable("daemon-v0.2.402-alpha.1", PUBLIC)

    def test_release_workflows_build_attest_and_publish_only_a_pushed_tag(self):
        workflows = Path(__file__).resolve().parent.parent / ".github/workflows"
        for product in ("daemon", "desktop", "android"):
            with self.subTest(product=product):
                text = (workflows / f"{product}-release.yml").read_text()
                # Only a pushed MAJOR.MINOR.PATCH tag starts it, and nothing else can.
                self.assertIn(f"  push:\n    tags:\n      - '{product}-v*'\n      - '!{product}-v*-*'\n",
                              text)
                self.assertIn(rf'[[ "$RELEASE_TAG" =~ ^{product}-v${{stable}}$ ]]', text)
                self.assertNotIn("workflow_dispatch", text)
                self.assertNotRegex(text, r"\$\{\{\s*inputs\.")
                self.assertNotIn("if: github.event_name", text)
                # Everything it publishes was built in this run and is attested.
                self.assertIn("actions/attest-build-provenance", text)
                for action in re.findall(r"uses: ([^\s]+)", text):
                    self.assertRegex(action, r"^[\w-]+/[\w-]+@[0-9a-f]{40}$")


class ReleaseTest(unittest.TestCase):
    """The release workflows sign and publish what they built from the tag."""

    def key_pair(self, root):
        private = root / "release-key.pem"
        release.run("openssl", "genpkey", "-algorithm", "ED25519", "-out", private)
        return private, release.run("openssl", "pkey", "-in", private, "-pubout")

    def test_a_daemon_release_is_signed_and_published(self):
        commit = "c" * 40
        tag = "daemon-v0.2.401"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            key, public = self.key_pair(root)
            built = root / "built"
            built.mkdir()
            for name in release_inputs.DAEMON_ASSETS:
                (built / name).write_bytes(f"built {name}".encode())
            fake = FakeGitHub(commit, {PUBLIC: {tag: ("1" * 40, commit)}}, public)
            with fake_github(fake, release):
                release.sign_release(release.release_identity(tag), built, key, root / "release")
                release.publish(argparse.Namespace(tag=tag, output_dir=root / "release",
                                                   repository=PUBLIC))
                self.assertEqual(third_party_sources.require.call_count, 1)
            published = fake.releases[(PUBLIC, tag)]
            self.assertEqual((published["draft"], published["prerelease"]), (False, False))
            self.assertEqual(sorted(published["assets"]), sorted(release.release_files("0.2.401")))
            (root / "public.pem").write_bytes(public)
            for name, content in published["assets"].items():
                if name.endswith(".json"):
                    (root / "signature").write_bytes(base64.b64decode(published["assets"][f"{name}.sig"]))
                    (root / "manifest").write_bytes(content)
                    release.run("openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey",
                                root / "public.pem", "-in", root / "manifest", "-sigfile",
                                root / "signature")
                    self.assertEqual(json.loads(content)["tag"], tag)
                elif name.startswith("stoa-daemon-") and name.endswith(".tar.gz"):
                    with tarfile.open(fileobj=io.BytesIO(content)) as archive:
                        member = archive.getnames()[0]
                        platform = name.removeprefix("stoa-daemon-0.2.401-").removesuffix(".tar.gz")
                        self.assertEqual(archive.extractfile(member).read(),
                                         f"built stoa-{platform}".encode())

    def test_a_key_the_tagged_commit_does_not_trust_signs_nothing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            key, _ = self.key_pair(root)
            other = root / "other.pem"
            release.run("openssl", "genpkey", "-algorithm", "ED25519", "-out", other)
            built = root / "built"
            built.mkdir()
            for name in release_inputs.DAEMON_ASSETS:
                (built / name).write_bytes(b"built")
            fake = FakeGitHub("c" * 40, {PUBLIC: {"daemon-v0.2.402": ("2" * 40, "c" * 40)}},
                              release.run("openssl", "pkey", "-in", other, "-pubout"))
            with fake_github(fake, release), self.assertRaises(subprocess.CalledProcessError):
                release.sign_release(release.release_identity("daemon-v0.2.402"), built,
                                     key, root / "release")

    def test_a_desktop_release_is_signed_and_published(self):
        commit = "c" * 40
        version = json.loads((release_inputs.ROOT / "apps/desktop/package.json").read_text())["version"]
        tag = f"desktop-v{version}"
        signed_with = []

        def sign(packages, key):
            signed_with.append(key)
            for package in packages:
                package.with_name(f"{package.name}.sig").write_text(f"signature of {package.name}")

        with tempfile.TemporaryDirectory() as temporary:
            built = Path(temporary).resolve()
            for name in release_desktop.packages(version):
                (built / name).write_text(f"package {name.rsplit('-', 2)[-2:]}")
            fake = FakeGitHub(commit, {PUBLIC: {tag: ("1" * 40, commit)}})
            with fake_github(fake, release_desktop), patch.object(release_desktop, "sign", side_effect=sign):
                release_desktop.sign_release(tag, built, "updater key")
                release_desktop.publish(tag, built, PUBLIC)
                with self.assertRaisesRegex(ValueError, "version files name"):
                    release_desktop.require_versions("9.9.9")
            self.assertEqual(signed_with, ["updater key"])
            published = fake.releases[(PUBLIC, tag)]
            self.assertEqual((published["draft"], published["prerelease"]), (False, False))
            self.assertEqual(sorted(published["assets"]), sorted(release_desktop.release_files(version)))
            for name, content in published["assets"].items():
                if name.endswith(".sha256"):
                    package = name.removesuffix(".sha256")
                    self.assertEqual(content.decode(), f"{release_inputs.sha256(built / package)}  {package}\n")
                elif name.endswith(".sig"):
                    self.assertEqual(content.decode(), f"signature of {name.removesuffix('.sig')}")
                else:
                    self.assertEqual(content, (built / name).read_bytes())

    def test_an_android_release_is_checked_signed_and_published(self):
        commit = "c" * 40
        version = "0.2.47"
        trusted = release_inputs.distribution()["androidSigningCertificates"][0]
        digest = trusted.replace(":", "").lower()
        signer = [digest]

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            for broken, reason in (({"code": 41}, "versionCode"),
                                   ({"notices": release_android.NOTICES[1:]},
                                    "has no assets/THIRD_PARTY_NOTICES.md")):
                with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                    release_android.collect(version, built_apk(root / reason, version, **broken), root / "out")
            tag = f"android-v{version}"
            fake = FakeGitHub(commit, {PUBLIC: {"android-v0.2.46": ("4" * 40, "d" * 40),
                                                tag: ("1" * 40, commit)}})
            keystore = root / "release.p12"
            keystore.write_text("keystore")
            environment = {"STOA_ANDROID_KEYSTORE": str(keystore), "STOA_ANDROID_KEYSTORE_PASSWORD": "a",
                           "STOA_ANDROID_KEY_ALIAS": "b", "STOA_ANDROID_KEY_PASSWORD": "c"}
            with fake_github(fake, release_android), \
                    patch.object(release_android, "toolchain", side_effect=signing_toolchain(signer)), \
                    patch.dict("os.environ", environment):
                release_android.collect(version, built_apk(root / "apk", version), root / "release")
                signer[0] = "0" * 64
                with self.assertRaisesRegex(ValueError, "androidSigningCertificates"):
                    release_android.sign(version, root / "release")
                (root / "release" / f"stoa-android-{version}.apk").unlink()
                signer[0] = digest
                release_android.sign(version, root / "release")
                release_android.publish(tag, root / "release", PUBLIC)
                self.assertEqual(third_party_sources.require.call_count, 1)
            published = fake.releases[(PUBLIC, tag)]
            self.assertEqual((published["draft"], published["prerelease"]), (False, False))
            self.assertEqual(sorted(published["assets"]),
                             [f"stoa-android-{version}.apk", f"stoa-android-{version}.apk.sha256"])

    def test_the_local_build_scripts_take_only_a_release_version(self):
        scripts = Path(__file__).resolve().parent
        for script, args in (("release-daemon.sh", []), ("release-desktop.sh", []),
                             ("release-android.sh", ["google-services.json"])):
            for given in (["0.2.1-alpha.1", *args, "out"], ["0.2.1", *args, "out", "extra"],
                          ["0.2.1", *args]):
                with self.subTest(script=script, given=given):
                    result = subprocess.run(["bash", scripts / script, *given], capture_output=True,
                                            text=True, cwd=tempfile.gettempdir())
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("usage", result.stderr)


def built_apk(directory, version, code=None, notices=release_android.NOTICES,
              name="app-release-unsigned.apk"):
    """What build-android-release.sh leaves for `release-android.py collect`: the APK and its
    badging."""
    directory.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(directory / name, "w") as apk:
        for notice in notices:
            apk.writestr(notice, "notice")
    code = code or release_inputs.android_version_code(version)
    app_id = release_inputs.distribution()["appId"]
    (directory / "badging.txt").write_text(
        f"package: name='{app_id}' versionCode='{code}' versionName='{version}' "
        "platformBuildVersionName='16'\nsdkVersion:'24'\n")
    return directory


def signing_toolchain(signer):
    """The signing the Android toolchain image does, as a copy signed by the certificate whose
    digest is `signer[0]`."""
    def toolchain(directory, script, keystore=None, environment=()):
        unsigned = next(directory.glob("*-unsigned.apk"))
        version = unsigned.name.removeprefix("stoa-android-").removesuffix("-unsigned.apk")
        built_apk(directory, version, name=f"stoa-android-{version}.apk")
        (directory / "signers.txt").write_text(
            f"Verifies\nSigner #1 certificate SHA-256 digest: {signer[0]}\n")
    return toolchain


class CorrespondingSourceTest(unittest.TestCase):
    @staticmethod
    def pins(cache):
        sources = []
        for name in ("library-v1.tar.gz", "build-scripts-v1.tar.gz"):
            data = name.encode() * 64
            (cache / name).write_bytes(data)
            sources.append({
                "name": name.split("-v")[0], "version": "v1", "file": name,
                "url": f"https://example.invalid/{name}",
                "sha256": hashlib.sha256(data).hexdigest(), "about": f"About {name}",
            })
        entry = {"id": "library-9.8.7", "component": "library", "version": "9.8.7",
                 "summary": ["Summary."], "rebuild": ["Rebuild."], "sources": sources}
        entry["archiveSha256"] = third_party_sources.sha256(third_party_sources.pack(entry, cache))
        return {"sets": [entry]}

    def test_the_pinned_sources_pack_to_the_pinned_bytes_and_a_changed_one_is_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            cache = root / "upstream"
            cache.mkdir()
            pins = self.pins(cache)
            built = []
            for output in (root / "first", root / "second"):
                output.mkdir()
                built.extend(third_party_sources.build(output, cache, pins))
            self.assertEqual(built[0].name, "library-9.8.7-sources.tar.gz")
            self.assertEqual(built[0].read_bytes(), built[1].read_bytes())
            with tarfile.open(built[0]) as package:
                folder = "library-9.8.7-sources"
                self.assertEqual(package.getnames(), [folder] + [
                    f"{folder}/{name}" for name in sorted(
                        ["README", "library-v1.tar.gz", "build-scripts-v1.tar.gz"])
                ])
                self.assertTrue(all(member.mtime == 0 for member in package.getmembers()))
            (cache / "library-v1.tar.gz").write_bytes(b"something else")
            with self.assertRaisesRegex(ValueError, "does not match its pinned SHA-256"):
                third_party_sources.build(root / "first", cache, pins)

    def test_a_release_requires_the_published_archive_with_its_pinned_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            pins = self.pins(cache)
            entry = pins["sets"][0]
            name = "library-9.8.7-sources.tar.gz"
            good = {"name": name, "state": "uploaded",
                    "digest": f"sha256:{entry['archiveSha256']}"}
            pointed = ["library-9.8.7"]
            for asset, reason in (
                (None, "has no release sources/library-9.8.7"),
                ({}, "lacks library-9.8.7-sources.tar.gz"),
                (dict(good, state="starter", digest=None), "is starter, not uploaded"),
                (dict(good, digest="sha256:" + "0" * 64), "is not the pinned archive"),
            ):
                with self.subTest(reason=reason), \
                        patch.object(third_party_sources, "published", return_value=asset):
                    with self.assertRaisesRegex(ValueError, reason):
                        third_party_sources.require("owner/name", pins, pointed=pointed)
            with patch.object(third_party_sources, "published", return_value=good), \
                    patch("sys.stdout"):
                third_party_sources.require("owner/name", pins, pointed=pointed)

            # A manifest that lists nothing, or not every release the notices point to, checks
            # nothing and fails before looking.
            with patch.object(third_party_sources, "published", return_value=good):
                for manifest, notices, reason in (
                    ({"sets": []}, pointed, "lists no source set"),
                    (pins, [*pointed, "fonts-1.0"], "point to sources/fonts-1.0"),
                    (pins, [], "points to no source release"),
                ):
                    with self.subTest(reason=reason), \
                            self.assertRaisesRegex(ValueError, reason):
                        third_party_sources.require("owner/name", manifest, pointed=notices)

    def test_waiting_passes_only_when_every_set_passes_in_the_same_pass(self):
        sets = {"sets": [{"id": "first"}, {"id": "second"}]}
        # First pass: the second is missing; second pass: the first has gone meanwhile.
        outcomes = iter([None, third_party_sources.Unpublished("second missing"),
                         third_party_sources.Unpublished("first gone"),
                         third_party_sources.Unpublished("first gone")])

        def check(repository, entry):
            outcome = next(outcomes)
            if outcome:
                raise outcome

        clock = iter([0, 10, 70])
        with patch.object(third_party_sources, "require_set", side_effect=check), \
                patch.object(third_party_sources.time, "monotonic", side_effect=lambda: next(clock)), \
                patch.object(third_party_sources.time, "sleep"), patch("sys.stdout"):
            with self.assertRaisesRegex(ValueError, "first gone"):
                third_party_sources.require("owner/name", sets, wait=60,
                                            pointed=["first", "second"])

    def test_publishing_replaces_a_failed_uploads_placeholder(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            pins = self.pins(cache)
            starter = {"name": "library-9.8.7-sources.tar.gz", "state": "starter", "size": 0}
            calls = []
            with patch.object(third_party_sources, "manifest", return_value=pins), \
                    patch.object(third_party_sources, "published", return_value=starter), \
                    patch.object(third_party_sources, "gh",
                                 side_effect=lambda *args: calls.append(args) or ""), \
                    patch.object(third_party_sources, "require_set"), patch("sys.stdout"):
                third_party_sources.publish("owner/name", cache)
            self.assertEqual([call[:2] for call in calls],
                             [("release", "delete-asset"), ("release", "upload")])
            self.assertEqual(calls[0][2:4], ("sources/library-9.8.7", "library-9.8.7-sources.tar.gz"))

    def test_publishing_never_replaces_a_published_archive(self):
        # Builds point to a published archive: other bytes, or a verification that fails to
        # download it, fail the run and leave the asset alone.
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            pins = self.pins(cache)
            uploaded = {"name": "library-9.8.7-sources.tar.gz", "state": "uploaded", "size": 9}
            for asset, download, reason in (
                (dict(uploaded, digest="sha256:" + "0" * 64), None,
                 "is never replaced.*new id"),
                (dict(uploaded, digest=None),
                 subprocess.CalledProcessError(1, ["gh", "release", "download"]),
                 "library-9.8.7: Command .*download.* returned non-zero"),
            ):
                calls = []

                def gh(*args, download=download):
                    calls.append(args)
                    if args[:2] == ("release", "download") and download:
                        raise download
                    return ""

                with self.subTest(reason=reason), \
                        patch.object(third_party_sources, "manifest", return_value=pins), \
                        patch.object(third_party_sources, "published", return_value=asset), \
                        patch.object(third_party_sources, "gh", side_effect=gh), \
                        patch("sys.stdout") as output:
                    with self.assertRaisesRegex(ValueError, "not published: library-9.8.7"):
                        third_party_sources.publish("owner/name", cache)
                    printed = "".join(str(call.args[0]) for call in output.write.call_args_list)
                    self.assertRegex(printed, reason)
                self.assertFalse([call for call in calls
                                  if call[:2] in (("release", "delete-asset"), ("release", "upload"))])

    def test_an_explicit_distribution_never_loads_the_checkouts(self):
        with patch.dict("os.environ", {"STOA_DISTRIBUTION": "distribution/missing.json"}), \
                patch.object(third_party_sources, "read",
                             return_value=json.dumps({"releaseRepository": "owner/name"})) as read:
            self.assertEqual(third_party_sources.repository("abc123", "distribution/official.json"),
                             "owner/name")
        read.assert_called_once_with("distribution/official.json", "abc123")

    def test_publishing_repairs_each_set_on_its_own(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            pins = self.pins(cache)
            published_set = dict(pins["sets"][0])
            missing_set = dict(pins["sets"][0], id="other-1.0.0")
            missing_set["archiveSha256"] = third_party_sources.sha256(
                third_party_sources.pack(missing_set, cache))
            # The published set's upstream is gone: publishing must not need it.
            published_set["sources"] = [dict(published_set["sources"][0], file="gone.tar.gz",
                                             url="https://example.invalid/gone.tar.gz")]
            assets = {
                "library-9.8.7": {"name": "library-9.8.7-sources.tar.gz", "state": "uploaded",
                                  "digest": f"sha256:{pins['sets'][0]['archiveSha256']}"},
                "other-1.0.0": {},
            }
            calls = []
            with patch.object(third_party_sources, "manifest",
                              return_value={"sets": [published_set, missing_set]}), \
                    patch.object(third_party_sources, "published",
                                 side_effect=lambda repository, entry: assets[entry["id"]]), \
                    patch.object(third_party_sources, "gh",
                                 side_effect=lambda *args: calls.append(args) or ""), \
                    patch.object(third_party_sources, "require_set") as checked, \
                    patch("sys.stdout"):
                third_party_sources.publish("owner/name", cache)
            self.assertEqual([call[:2] for call in calls], [("release", "upload")])
            self.assertEqual(calls[0][2], "sources/other-1.0.0")
            self.assertEqual(checked.call_count, 2)

            # A set that cannot be built fails the run, after the others are done.
            fetch = third_party_sources.fetch

            def unavailable(source, cache):
                if source["file"] == "gone.tar.gz":
                    raise OSError("unavailable")
                return fetch(source, cache)

            assets["library-9.8.7"] = {}
            calls.clear()
            with patch.object(third_party_sources, "manifest",
                              return_value={"sets": [published_set, missing_set]}), \
                    patch.object(third_party_sources, "published",
                                 side_effect=lambda repository, entry: assets[entry["id"]]), \
                    patch.object(third_party_sources, "gh",
                                 side_effect=lambda *args: calls.append(args) or ""), \
                    patch.object(third_party_sources, "fetch", side_effect=unavailable), \
                    patch.object(third_party_sources, "require_set"), patch("sys.stdout"):
                with self.assertRaisesRegex(ValueError, "not published: library-9.8.7"):
                    third_party_sources.publish("owner/name", cache)
            self.assertEqual([call[2] for call in calls], ["sources/other-1.0.0"])

    def test_a_commit_is_checked_against_the_release_repository_its_build_names(self):
        answers = {}

        def show(args, text):
            answers["path"] = args[-1]
            return json.dumps({"releaseRepository": "fork/stoa"})

        with patch.dict("os.environ", {"STOA_DISTRIBUTION": "distribution/mine.json"}), \
                patch.object(third_party_sources.subprocess, "check_output", side_effect=show):
            self.assertEqual(third_party_sources.repository("abc123"), "fork/stoa")
        self.assertEqual(answers["path"], "abc123:distribution/mine.json")

    def test_every_push_to_main_publishes_the_sources_without_a_path_filter(self):
        # GitHub matches path filters against at most the first 300 changed files, which the first
        # push of a repository exceeds; a run that finds every set published uploads nothing.
        text = (Path(__file__).parent.parent / ".github/workflows/third-party-sources.yml").read_text()
        self.assertIn("on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n", text)
        self.assertNotIn("paths", text)

    def test_every_path_that_ships_the_web_build_requires_the_sources_first(self):
        # The Web build's notices point to the sources releases.
        scripts = Path(__file__).parent
        for script in ("release-daemon.py", "release-android.py"):
            body = (scripts / script).read_text()
            body = body[body.index("\ndef publish("):]
            self.assertLess(body.index("third_party_sources.require("), body.index("publish_release("))
        # In the job that publishes, so re-running a failed job checks again.
        for workflow, job, publishing in (
            ("android-release", "  gate:", "  publish:"),
            ("daemon-release", "  gate:", "  build-macos:"),
            ("server-image", "  publish:", "imagetools create"),
            ("server-image", "  build:", "push-by-digest=true"),
            ("demo-pages", "  deploy:", "actions/deploy-pages"),
        ):
            with self.subTest(workflow=workflow):
                text = (scripts.parent / f".github/workflows/{workflow}.yml").read_text()
                job_text = text[text.index(job):]
                self.assertLess(job_text.index("third_party_sources.py require"),
                                job_text.index(publishing))


class WindowsDesktopSourceTest(unittest.TestCase):
    FAKE_DOCKER = """#!/usr/bin/env bash
case "$1" in
  image) [ "$2" = inspect ] && echo sha256:builder ;;
  run)
    cat > "${CAPTURE}"
    installer=$(mktemp -d)
    touch "${installer}/stoa-setup.exe"
    tar -C "${installer}" -cf - stoa-setup.exe
    ;;
esac
"""

    SCRIPTS = ("build-desktop-windows.sh", "lint-daemon-windows.sh")

    def place_scripts(self, tree: Path) -> None:
        for name in (*self.SCRIPTS, "source-files.sh"):
            shutil.copy(Path(__file__).with_name(name), tree / "scripts")

    def sent(self, root: Path, tree: Path, script: str, env: dict[str, str] | None = None) -> set[str]:
        bin_dir = root / "bin"
        bin_dir.mkdir(exist_ok=True)
        (bin_dir / "docker").write_text(self.FAKE_DOCKER)
        (bin_dir / "docker").chmod(0o755)
        capture = root / "sent.tar"
        subprocess.run(
            ["bash", str(tree / "scripts" / script), str(root / "out")],
            env={**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "CAPTURE": str(capture),
                 "STOA_BUILD_COMMIT": "0" * 40, **(env or {})},
            check=True,
            capture_output=True,
        )
        with tarfile.open(capture) as archive:
            return {os.path.normpath(name) for name in archive.getnames()}

    def test_windows_builds_send_only_what_git_tracks_or_would_track(self):
        # Stoa as its own checkout, and as a directory of a larger one.
        for subdirectory in ("", "vendor/stoa"):
            with self.subTest(subdirectory=subdirectory), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                checkout = root / "checkout"
                repo = checkout / subdirectory
                (repo / "scripts").mkdir(parents=True)
                (repo / "ops").mkdir()
                self.place_scripts(repo)
                (repo / ".gitignore").write_text("google-services.json\nnode_modules/\n")
                (repo / "tracked.txt").write_text("a")
                (repo / "deleted.txt").write_text("b")
                (repo / "replaced.txt").write_text("c")
                if subdirectory:
                    (checkout / "outside.txt").write_text("not Stoa")
                git = ["git", "-C", str(checkout), "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
                subprocess.run(["git", "init", "-q", str(checkout)], check=True)
                subprocess.run([*git, "add", "-A"], check=True)
                subprocess.run([*git, "commit", "-qm", "c"], check=True)
                (repo / "deleted.txt").unlink()
                (repo / "new.txt").write_text("d")
                (repo / "google-services.json").write_text("credential")
                (repo / "node_modules").mkdir()
                (repo / "node_modules/x.js").write_text("e")
                # A tracked file replaced by a directory sends nothing from inside it.
                (repo / "replaced.txt").unlink()
                (repo / "replaced.txt").mkdir()
                (repo / "replaced.txt/google-services.json").write_text("credential")
                expected = {
                    ".gitignore", "tracked.txt", "new.txt",
                    *(f"scripts/{name}" for name in (*self.SCRIPTS, "source-files.sh")),
                }
                for script in self.SCRIPTS:
                    self.assertEqual(self.sent(root, repo, script), expected, script)

        # A tree without Git metadata, as `git archive` makes for the release wrapper or as an
        # unpacked source archive, keeps its ignore rules too, negations included.
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            exported = root / "exported"
            (exported / "scripts").mkdir(parents=True)
            (exported / "ops").mkdir()
            self.place_scripts(exported)
            (exported / ".gitignore").write_text(".env\n*-key.pem\n!*public-key.pem\n")
            (exported / "tracked.txt").write_text("a")
            (exported / "release-public-key.pem").write_text("public")
            (exported / ".env").write_text("SECRET=1")
            (exported / "signing-key.pem").write_text("private")
            expected = {
                ".gitignore", "tracked.txt", "release-public-key.pem",
                *(f"scripts/{name}" for name in (*self.SCRIPTS, "source-files.sh")),
            }
            # This machine's global excludes leave out nothing the repository commits.
            (root / "global-ignore").write_text("tracked.txt\n")
            (root / "gitconfig").write_text(f"[core]\n\texcludesFile = {root / 'global-ignore'}\n")
            for script in self.SCRIPTS:
                self.assertEqual(
                    self.sent(root, exported, script, {"GIT_CONFIG_GLOBAL": str(root / "gitconfig")}),
                    expected,
                    script,
                )


class ReleasePathsTest(unittest.TestCase):
    def check(self, root: Path, artifact: Path) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["bash", "-c", '. "$1" "$2" && release_paths_check "$3"', "check",
             str(Path(__file__).with_name("release-paths.sh")), str(root / "check.out+(1)"),
             str(artifact)],
            env={
                "PATH": os.environ["PATH"],
                "HOME": str(root / "home"),
                "CARGO_TARGET_DIR": str(root / "target dir"),
            },
            capture_output=True,
            text=True,
        )

    def test_a_built_artifact_names_no_build_path_and_must_be_readable(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            for directory in ("home", "check.out+(1)", "target dir"):
                (root / directory).mkdir()
            artifact = root / "artifact"
            cases = {
                b"\0/builder/src/main.rs\0/stoa/crates/x.rs\0/target/release\0": True,
                f"\0{root}/homeless\0{root}/checkXout+(1)\0".encode(): True,
                f"\0{root}/home\0".encode(): False,
                f"{root}/home/.cargo/registry".encode(): False,
                f"\xff{root}/check.out+(1)".encode(): False,
                f"\0{root}/target dir/release/build\0".encode(): False,
                # Windows executables also hold UTF-16LE strings.
                b"\0\0" + f"{root}/home".encode("utf-16-le") + b"\0\0": False,
                f"{root}/check.out+(1)/src/lib.rs".encode("utf-16-le"): False,
                f"{root}/homeless".encode("utf-16-le"): True,
                "/builder/src/main.rs".encode("utf-16-le"): True,
            }
            for content, clean in cases.items():
                with self.subTest(content=content):
                    artifact.write_bytes(content)
                    result = self.check(root, artifact)
                    self.assertEqual(result.returncode == 0, clean, result.stderr)
            # A symlink is checked as the file it names, and one that names nothing fails.
            link = root / "link"
            link.symlink_to(artifact)
            artifact.write_bytes(f"{root}/home/x".encode())
            self.assertNotEqual(self.check(root, link).returncode, 0)
            artifact.write_bytes(b"clean")
            self.assertEqual(self.check(root, link).returncode, 0)
            # A framework reaches its version's directory twice, through Versions/Current.
            framework = root / "Stoa.framework"
            (framework / "Versions/A").mkdir(parents=True)
            (framework / "Versions/A/Stoa").write_bytes(b"clean")
            (framework / "Versions/Current").symlink_to("A")
            (framework / "Stoa").symlink_to("Versions/Current/Stoa")
            self.assertEqual(self.check(root, framework).returncode, 0, self.check(root, framework).stderr)
            (framework / "Versions/A/Stoa").write_bytes(f"{root}/home/x".encode())
            self.assertNotEqual(self.check(root, framework).returncode, 0)
            bundle = root / "bundle"
            bundle.mkdir()
            (bundle / "dangling").symlink_to(root / "missing")
            result = self.check(root, bundle)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("names no file", result.stderr)
            if os.geteuid() != 0:
                artifact.write_bytes(b"clean")
                artifact.chmod(0)
                result = self.check(root, artifact)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("could not be read", result.stderr)


if __name__ == "__main__":
    unittest.main()
