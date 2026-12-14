# Cross-builds the Windows Desktop installer from a Linux container. cargo-xwin supplies the
# MSVC CRT and Windows SDK, LLVM links and compiles the resource file, NSIS packages the installer
# and Bun, also installed as `node` for the CLI's shebang, runs the Tauri CLI.
FROM rust:1.97.1-trixie@sha256:b1b3c9c0d921d7fa0a6d1f9ec7e4eab87f8c8ec97644c3d791450f131dec813f

ARG CARGO_XWIN_VERSION=0.23.1
ARG CARGO_XWIN_SHA256_AARCH64=dc0a0fb28fdd90405f69e7365bce91d2504ea7491eb4d79d5655ffa106358925
ARG CARGO_XWIN_SHA256_X86_64=c492c6dfb7e5ac0eee586b796e0fc950ba13077e7f0bbb046f445d71790d5360
ARG BUN_VERSION=1.4.4
ARG BUN_SHA256_AARCH64=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e
ARG BUN_SHA256_X86_64=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c

RUN apt-get update \
    && apt-get install --yes --no-install-recommends clang lld llvm nsis unzip \
    && rm -rf /var/lib/apt/lists/* \
    && for tool in clang-cl lld-link llvm-lib llvm-rc; do \
        ln -s "$(ls /usr/lib/llvm-*/bin/${tool} | sort -V | tail -1)" "/usr/local/bin/${tool}"; \
    done \
    && arch="$(uname -m)" \
    && case "${arch}" in \
        aarch64) xwin_sha256="${CARGO_XWIN_SHA256_AARCH64}"; bun_arch=aarch64; bun_sha256="${BUN_SHA256_AARCH64}" ;; \
        x86_64) xwin_sha256="${CARGO_XWIN_SHA256_X86_64}"; bun_arch=x64; bun_sha256="${BUN_SHA256_X86_64}" ;; \
        *) echo "unsupported runner architecture: ${arch}" >&2; exit 1 ;; \
    esac \
    && curl --fail --location --retry 3 --output /tmp/cargo-xwin.tar.gz \
        "https://github.com/rust-cross/cargo-xwin/releases/download/v${CARGO_XWIN_VERSION}/cargo-xwin-v${CARGO_XWIN_VERSION}.${arch}-unknown-linux-musl.tar.gz" \
    && echo "${xwin_sha256}  /tmp/cargo-xwin.tar.gz" | sha256sum --check --strict \
    && tar -xzf /tmp/cargo-xwin.tar.gz -C /usr/local/cargo/bin cargo-xwin \
    && curl --fail --location --retry 3 --output /tmp/bun.zip \
        "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${bun_arch}.zip" \
    && echo "${bun_sha256}  /tmp/bun.zip" | sha256sum --check --strict \
    && unzip -j -d /usr/local/bin /tmp/bun.zip "bun-linux-${bun_arch}/bun" \
    && ln -s bun /usr/local/bin/node \
    && rm /tmp/cargo-xwin.tar.gz /tmp/bun.zip \
    && rustup target add x86_64-pc-windows-msvc

ENV XWIN_ARCH=x86_64

WORKDIR /workspace
