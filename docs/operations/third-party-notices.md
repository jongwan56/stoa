# Third-party notices

Every release carries Stoa's own license and the licenses of the third-party components it ships. The corresponding
source of the copyleft components in the Web build is published once per component version, and
no release that ships the Web build goes out before it is.

## Generated notices

`mise run licenses` (`tooling/licenses.ts`) reads `Cargo.lock`, the installed npm closure of the
Web and Android apps, the source map of Mermaid's prebuilt `mermaid.min.js` (which the Web serves
as published, so its notices list the packages compiled into it at the versions it was built with),
the Android app's resolved runtime dependencies and the script's list of bundled assets, and
writes:

- `THIRD_PARTY_NOTICES.md`, covering every release;
- `third_party/notices/<artifact>/THIRD_PARTY_NOTICES.md` for `server`, `daemon`, `desktop`, `web`
  and `android`: Stoa's own MIT License (the repository's `LICENSE` verbatim, which recipients
  must keep with every copy), then the components that artifact ships, their license texts, the
  license notes that apply to it and the components under their vendors' licenses (Google Play
  services and Firebase's interop libraries in the Android app, Microsoft's WebView2 loader in the
  Windows Desktop app).

The hand-written notices in `third_party/`, and so the generated files, name the release
repository as `{releaseRepository}`; the Web build (the Vite plugin `stoa-library-notices`) and the
Android app's Gradle build (`renderThirdPartyNotices`) put in that of the distribution being built
(`STOA_DISTRIBUTION`, [distribution config](../../distribution/README.md)).

Never edit the generated files by hand. `mise run licenses:check`, part of `mise run verify` and
CI, fails when one of them is out of date, when a component's license is outside the script's
policy or has no text, when a hand-written notice no longer names the version that ships, when a
source set in `third_party/sources.json` pins another version than the one shipped, lacks a source
its notice promises or is not where the notice points, and when an entry worked out for a
package version (the Emscripten runtime, the Java libraries in elkjs, a vendor component,
wasm-bindgen in pdf.js's qcms module) no longer matches what ships.

Mermaid's bundle can embed package versions that are not installed; their `package.json` and
license files live in `third_party/bundled/`, and `bun tooling/licenses.ts --fetch-bundled` copies
any that are missing from the npm registry.

The Android list, `apps/android/android/runtime-dependencies.txt`, holds every Maven library the
release APK packages with the licenses its POM names, and the local jars any packaged module
(the app, the Cordova plugin module, the Capacitor modules) adds from its `libs`. A release build
stops when Gradle resolves anything else, and `licenses:check` refuses local jars, in that list or
in those modules' `libs`, until something covers their licenses. After changing an Android dependency, with Java 21 and the Android SDK:

```sh
bun run --filter @stoa/web build && bun run --filter @stoa/android check
cd apps/android/android
ANDROID_HOME=~/Library/Android/sdk mise exec java@temurin-21 -- ./gradlew :app:writeRuntimeDependencies
cd - && mise run licenses
```

## Where each release carries them

| Release | Notices |
| --- | --- |
| Web build (Server image, `stoa-web-<version>.tar.gz` of a Daemon release, Android app) | `third-party/THIRD_PARTY_NOTICES.md`, with `libheif-NOTICE.txt`, `libheif-LICENSE.txt`, `elkjs-NOTICE.txt` and `liberation-NOTICE.txt` beside it, emitted by the Vite plugin `stoa-library-notices`; pdf.js's font and decoder licenses stay beside their files under `pdfjs/<version>/` |
| Server image | `/usr/share/doc/stoa-server/THIRD_PARTY_NOTICES.md`, besides the Web build's in `/opt/stoa/web/third-party/` |
| Daemon | Built into the executable; `stoa licenses` prints them. The release archive holds the executable alone, because installed Daemons' updater accepts nothing else |
| Desktop app | `THIRD_PARTY_NOTICES.md` among the app's resources (`Stoa.app/Contents/Resources` on macOS, the installation folder on Windows), from `bundle.resources` in `tauri.conf.json` |
| Android app | `assets/THIRD_PARTY_NOTICES.md` in the APK, which also covers the bundled Web build, besides the Web build's own `assets/public/third-party/` |

A build without them fails: Vite, Tauri and the Daemon's `include_str!` read the files at build
time, Gradle refuses to configure without its file, `scripts/pack-web.py` refuses a Web build
without `third-party/`, the Android release checks the APK for them, and
`bun tooling/verify/web-image-sources.ts` checks that the Server image's Web stage copies them.

## Corresponding sources

`third_party/sources.json` lists one source set per copyleft component version in the Web build:
libheif-js (libheif and libde265, LGPL-3.0-or-later; with the build scripts of libheif-emscripten
and libheif-js) and the Liberation fonts release whose Liberation Sans TTFs pdf.js serves (GPL-2.0
with the font exception). Each pins its upstream files and the archive they pack into, both by
SHA-256. `scripts/third_party_sources.py` (`mise run licenses:sources -- <command>`):

- `build <directory>` downloads and checks the sources and packs each set into
  `<id>-sources.tar.gz`, the pinned bytes every time;
- `publish` handles each set on its own: it creates the release `sources/<id>` in the release
  repository with that set's archive, or uploads the archive to a release that lacks it, replacing
  only an incomplete upload (one GitHub does not list as `uploaded`, such as a failed upload's
  `starter` placeholder). It builds only the archives it uploads. A set that cannot be built, or
  whose published archive cannot be downloaded to verify it, fails the run once the other sets are
  done;
- `require [--commit <commit> [--distribution <config>]] [--wait <seconds>]` fails unless the
  manifest lists a set for every source release the Web build's generated notices point to, and
  every set is published, fully uploaded, with its pinned bytes, in the release repository that the
  commit's distribution config (the one its build reads) names. `--wait` repeats the whole check
  until one pass finds every set or the time is up.

The notices point to `https://github.com/<releaseRepository>/releases/tag/sources/<id>`, which does
not depend on the Stoa version, so it holds for any build of the distribution for as long as the
release stays. The `Third-party sources` workflow
(`.github/workflows/third-party-sources.yml`) runs `publish` on every push to `main`, and by hand;
run it again to repair a missing archive. It has no path filter, since GitHub matches path filters
against at most the first 300 files a push changes: the first push of a repository, or of a fork,
publishes every set, and later pushes find them published and upload nothing. Everything that
ships the Web build checks first: the Server image, Daemon and Android release workflows run
`require` in each job that publishes, the Server image's build jobs that push by digest included,
so re-running a failed job checks again (the release workflows and the Server image also in
their first job, to fail early); and the Demo workflow waits for the sources in its build and
deploy jobs.

A published archive is immutable: builds point to it. `publish` never replaces a fully uploaded
archive, and one whose bytes differ from the pin fails `publish` and `require`. To correct a set,
give it the next revision id, `<component>-<version>-r2` and so on (and so a new release), in
`sources.json` and in the notices that point to it.

## Changing a dependency

- **libheif-js:** find the libheif-emscripten tag its `scripts/install.js` downloads, the libheif
  commit that tag's `libheif` submodule names, the Emscripten version its workflow uses and the
  `LIBDE265_VERSION` of that libheif's `build-emscripten.sh`. Replace its set in `sources.json`
  with one for the new version (URLs and SHA-256 of each download; the releases of earlier sets
  stay for the builds that point to them) and update the versions in
  `third_party/libheif/NOTICE`. Run `mise run licenses:sources -- build <directory>`, which names
  the archive's SHA-256 to pin, then `mise run licenses`, and publish the set (the workflow, once
  on `main`) before any release ships it.
- **pdfjs-dist:** do the same for the Liberation fonts release its standard fonts come from, and
  check which Emscripten built its WebAssembly against `third_party/emscripten/README.md`.
- **Mermaid:** run `bun tooling/licenses.ts --fetch-bundled`, then `mise run licenses`, and update
  `third_party/elkjs/NOTICE` and the Java libraries GWT compiles into elkjs (`elkjsLibraries` in
  `tooling/licenses.ts`) with the elkjs version its bundle embeds and that tag's `build.gradle`.
- **The terminal font:** check the glyph sets its Private Use Area holds against
  `third_party/nerd-fonts/README.md` and copy any missing set's license from upstream.
- **A vendor component** (`proprietary` in `tooling/licenses.ts`): check what it brings in at the
  new version and update its statement and version.
