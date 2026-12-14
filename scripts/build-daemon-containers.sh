#!/usr/bin/env bash
# Build signed-release inputs from the exact checkout using ARM64 Linux containers.
set -euo pipefail
output=${1:?usage: build-daemon-containers.sh <output-directory> <version>}
version=${2:?usage: build-daemon-containers.sh <output-directory> <version>}
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-alpha\.[1-9][0-9]?)?$ ]]
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
mkdir -p "$output"
output=$(cd "$output" && pwd)
commit=$(git rev-parse HEAD)
toolchain=$(python3 -c 'import tomllib; print(tomllib.load(open("mise.toml", "rb"))["tools"]["rust"])')
max_target_mib=${STOA_DAEMON_TARGET_MAX_MIB:-4096}

build_image() {
    local image=$1
    shift
    local previous current
    previous=$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)
    docker build --tag "$image" "$@" >/dev/null
    current=$(docker image inspect -f '{{.Id}}' "$image")
    if [ -n "$previous" ] && [ "$previous" != "$current" ] && docker image inspect "$previous" >/dev/null 2>&1; then
        if ! docker image rm "$previous" >/dev/null; then
            echo "warning: could not remove replaced builder image $previous" >&2
        fi
    fi
}

build_image stoa-daemon-linux --quiet --platform linux/arm64 \
    --file ops/daemon-linux.Dockerfile ops
build_image stoa-desktop-windows --quiet --platform linux/arm64 \
    --file ops/desktop-windows.Dockerfile ops

artifact=$(mktemp "${output}/.stoa-daemon.XXXXXXXX")
trap 'rm -f "$artifact"' EXIT
for platform in linux-arm64 linux-x64 windows-x64; do
    image=stoa-daemon-linux
    cross=()
    case "$platform" in
        linux-arm64) triple=aarch64-unknown-linux-gnu; exe=stoa ;;
        linux-x64) triple=x86_64-unknown-linux-gnu; exe=stoa ;;
        windows-x64)
            triple=x86_64-pc-windows-msvc
            exe=stoa.exe
            image=stoa-desktop-windows
            cross=(--volume stoa-desktop-windows-xwin:/xwin --env XWIN_CACHE_DIR=/xwin)
            ;;
    esac
    git archive HEAD | docker run --rm -i --platform linux/arm64 ${cross[@]+"${cross[@]}"} \
      --volume stoa-cargo-home:/cargo-home \
      --volume "stoa-daemon-binary-$platform-target:/target" \
      --env CARGO_HOME=/cargo-home \
      --env CARGO_TARGET_DIR=/target --env CARGO_BUILD_BUILD_DIR=/target \
      --env "STOA_BUILD_COMMIT=$commit" --env "STOA_RELEASE_VERSION=$version" --env STOA_DISTRIBUTION \
      --env "STOA_DAEMON_TARGET_MAX_MIB=$max_target_mib" "$image" \
      bash -euo pipefail -c '
        # Keep the executable alone on stdout so the Mac need not share its output directory.
        exec 3>&1 1>&2
        platform=$1
        triple=$2
        exe=$3
        toolchain=$4
        version=$5
        exec 9>/target/.stoa-cache.lock
        flock -x 9
        trim_target() {
            if [ "$(du -sm /target | cut -f1)" -gt "${STOA_DAEMON_TARGET_MAX_MIB}" ]; then
                find /target -mindepth 1 -maxdepth 1 ! -name .stoa-cache.lock -exec rm -rf -- {} +
            fi
        }
        trim_target
        trap trim_target EXIT
        mkdir /tmp/stoa-tag
        # `git archive` dates every file at the commit, which can be older than what an earlier
        # release left in the cached target; Cargo would then keep those stale workspace crates.
        # Dating the files at extraction makes every build compile the sources of this tag.
        tar -xmf - -C /tmp/stoa-tag
        cd /tmp/stoa-tag
        . scripts/release-paths.sh .
        rustup target add --toolchain "$toolchain" "$triple"
        if [ "$platform" = windows-x64 ]; then
            release_paths_clang_cl
            rustup run "$toolchain" cargo xwin build --release --locked -p stoa-daemon --bin stoa --target "$triple"
        else
            rustup run "$toolchain" cargo build --release --locked -p stoa-daemon --bin stoa --target "$triple"
        fi
        binary=/target/$triple/release/$exe
        case "$platform" in
            linux-arm64) test "$("$binary" --version)" = "stoa $version" ;;
            linux-x64) readelf -h "$binary" | grep -q "X86-64" ;;
            windows-x64) llvm-readobj --file-headers "$binary" | grep -q "IMAGE_FILE_MACHINE_AMD64" ;;
        esac
        release_paths_check "$binary"
        cat "$binary" >&3
      ' build "$platform" "$triple" "$exe" "$toolchain" "$version" > "$artifact"
    install -m 755 "$artifact" "$output/stoa-$platform"
done
