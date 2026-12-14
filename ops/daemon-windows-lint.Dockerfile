# Lints the Windows Daemon on Linux. Clippy only type-checks, so nothing is
# linked; Zig is the C cross compiler that the ring, aws-lc and SQLite build scripts need.
FROM rust:1.97.1-bookworm@sha256:0e2bcaef56d041a486784e54104a81aebe0da44bd03019bd70bc0401e42e4a97

ARG ZIG_VERSION=0.14.1
ARG ZIG_SHA256_AARCH64=f7a654acc967864f7a050ddacfaa778c7504a0eca8d2b678839c21eea47c992b
ARG ZIG_SHA256_X86_64=24aeeec8af16c381934a6cd7d95c807a8cb2cf7df9fa40d359aa884195c4716c

RUN arch="$(uname -m)" \
    && case "${arch}" in \
        aarch64) sha256="${ZIG_SHA256_AARCH64}" ;; \
        x86_64) sha256="${ZIG_SHA256_X86_64}" ;; \
        *) echo "unsupported runner architecture: ${arch}" >&2; exit 1 ;; \
    esac \
    && curl --fail --location --retry 3 --output /tmp/zig.tar.xz \
        "https://ziglang.org/download/${ZIG_VERSION}/zig-${arch}-linux-${ZIG_VERSION}.tar.xz" \
    && echo "${sha256}  /tmp/zig.tar.xz" | sha256sum --check --strict \
    && mkdir /opt/zig \
    && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 \
    && rm /tmp/zig.tar.xz \
    && rustup component add clippy rustfmt \
    && rustup target add x86_64-pc-windows-gnu

COPY zig-windows-cc zig-windows-ar /usr/local/bin/

ENV PATH=/opt/zig:${PATH} \
    CC_x86_64_pc_windows_gnu=/usr/local/bin/zig-windows-cc \
    AR_x86_64_pc_windows_gnu=/usr/local/bin/zig-windows-ar

WORKDIR /workspace
