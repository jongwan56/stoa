# syntax=docker/dockerfile:1
FROM oven/bun:1.4.4-debian AS web-deps
RUN apt-get update && apt-get install --yes --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json bun.lock ./
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/android/package.json apps/android/package.json
COPY packages/agent-core/package.json packages/agent-core/package.json
COPY packages/agent-protocol/package.json packages/agent-protocol/package.json
COPY packages/view/package.json packages/view/package.json
COPY patches patches
RUN --mount=type=cache,id=stoa-bun,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

FROM web-deps AS web-source
COPY tsconfig.json ./
COPY apps/web apps/web
COPY apps/daemon/src/e2e/*.json apps/daemon/src/e2e/
COPY crates/telemetry/export-attributes.json crates/telemetry/export-attributes.json
COPY packages packages
COPY third_party/libheif third_party/libheif
COPY third_party/elkjs third_party/elkjs
COPY third_party/liberation third_party/liberation
COPY distribution distribution
COPY third_party/notices/web third_party/notices/web
COPY tooling/agent tooling/agent
COPY crates/text/resources crates/text/resources

FROM web-source AS web-builder
ARG STOA_BUILD_COMMIT=unknown
ARG STOA_RELEASE_VERSION=unknown
# Another distribution's config, under `distribution/`, whose release repository the notices name.
ARG STOA_DISTRIBUTION=
ENV STOA_BUILD_COMMIT=${STOA_BUILD_COMMIT} \
    STOA_RELEASE_VERSION=${STOA_RELEASE_VERSION} \
    STOA_DISTRIBUTION=${STOA_DISTRIBUTION}
# Vite copies `public/` with its checkout modes, which a checkout made under umask 077 leaves
# unreadable to others. The unprivileged Server must still read every file it serves.
RUN bun run --filter @stoa/web build && chmod -R a+rX apps/web/dist

FROM rust:1.97.1-bookworm AS rust-source
ARG CARGO_BUILD_JOBS=2
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}
# A name no remapped build path contains, so the build path check can look for it.
WORKDIR /stoa-src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
# Cargo parses every workspace member manifest even when only Server is built. Keep unrelated
# source trees out of the Server cache key by supplying inert targets for metadata resolution.
COPY apps/server/Cargo.toml apps/server/Cargo.toml
COPY apps/daemon/Cargo.toml apps/daemon/Cargo.toml
COPY apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.toml
COPY crates/distribution/Cargo.toml crates/distribution/Cargo.toml
COPY crates/domain/Cargo.toml crates/domain/Cargo.toml
COPY crates/protocol/Cargo.toml crates/protocol/Cargo.toml
COPY crates/releases/Cargo.toml crates/releases/Cargo.toml
COPY crates/telemetry/Cargo.toml crates/telemetry/Cargo.toml
COPY crates/text/Cargo.toml crates/text/Cargo.toml
COPY crates/transport/Cargo.toml crates/transport/Cargo.toml
COPY tests/integration/Cargo.toml tests/integration/Cargo.toml
RUN mkdir -p apps/daemon/src apps/desktop/src-tauri/src tests/integration/src \
    && printf 'pub fn placeholder() {}\n' > apps/daemon/src/lib.rs \
    && printf 'fn main() {}\n' > apps/daemon/src/main.rs \
    && printf 'fn main() {}\n' > apps/desktop/src-tauri/src/main.rs \
    && printf 'pub fn placeholder() {}\n' > tests/integration/src/lib.rs
COPY apps/server apps/server
COPY distribution distribution
COPY crates/distribution crates/distribution
COPY crates/domain crates/domain
COPY crates/protocol crates/protocol
COPY crates/releases crates/releases
COPY crates/telemetry crates/telemetry
COPY crates/text crates/text
COPY crates/transport crates/transport

FROM rust-source AS rust-builder
# Another distribution's config, under `distribution/` (distribution/README.md).
ARG STOA_DISTRIBUTION=
COPY scripts/release-paths.sh scripts/release-paths.sh
RUN --mount=type=cache,id=stoa-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=stoa-server-target,target=/stoa-src/target \
    bash -euo pipefail -c '. scripts/release-paths.sh . \
      && cargo build --release --locked -p stoa-server -p stoa-releases \
      && release_paths_check target/release/stoa-server target/release/stoa-releases \
      && cp target/release/stoa-server target/release/stoa-releases /'

FROM web-source AS web-validation
COPY Cargo.toml DESIGN.md ./
COPY apps/desktop/start apps/desktop/start
COPY apps/desktop/src-tauri/src apps/desktop/src-tauri/src
COPY apps/desktop/src-tauri/ko.lproj apps/desktop/src-tauri/ko.lproj
COPY apps/android/android/app/src/main/res/values/colors.xml apps/android/android/app/src/main/res/values/colors.xml
COPY apps/android/android/app/src/main/res/values-night/colors.xml apps/android/android/app/src/main/res/values-night/colors.xml
COPY apps/android/android/app/src/main/res/values/strings.xml apps/android/android/app/src/main/res/values/strings.xml
COPY apps/android/android/app/src/main/res/values-ko/strings.xml apps/android/android/app/src/main/res/values-ko/strings.xml
COPY apps/daemon/src apps/daemon/src
COPY apps/server/src apps/server/src
# Vitest uses Node's module/worker runtime locally; bind-mount Node for validation so each source
# change does not duplicate the Node binary into a fresh layer.
RUN --mount=type=bind,from=node:24.19.0-bookworm-slim,source=/usr/local/bin/node,target=/opt/test-node/bin/node \
    PATH="/opt/test-node/bin:${PATH}" bun run --filter @stoa/web test

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN test -s /etc/ssl/certs/ca-certificates.crt
RUN addgroup --system --gid 10001 stoa \
    && adduser --system --uid 10001 --ingroup stoa --home /nonexistent --no-create-home stoa
COPY --from=rust-builder /stoa-server /usr/local/bin/stoa-server
# The release collector a distribution's service Server runs beside it from this image
# (docs/operations/release-collector.md).
COPY --from=rust-builder /stoa-releases /usr/local/bin/stoa-releases
COPY --from=web-builder /src/apps/web/dist /opt/stoa/web
# The Server's third-party notices; the Web build carries its own under /opt/stoa/web/third-party.
COPY third_party/notices/server/THIRD_PARTY_NOTICES.md /usr/share/doc/stoa-server/THIRD_PARTY_NOTICES.md
ARG STOA_BUILD_COMMIT=unknown
ARG STOA_RELEASE_VERSION=unknown
ENV STOA_BUILD_COMMIT=${STOA_BUILD_COMMIT} \
    STOA_RELEASE_VERSION=${STOA_RELEASE_VERSION}
# A volume mounted empty at either directory starts with this owner.
RUN mkdir -p /var/lib/stoa /var/lib/stoa-releases \
    && chown stoa:stoa /var/lib/stoa /var/lib/stoa-releases
USER stoa:stoa
EXPOSE 8080
ENV STOA_LISTEN=0.0.0.0:8080 \
    SQLITE_TMPDIR=/var/lib/stoa \
    STOA_DATABASE_URL=sqlite:///var/lib/stoa/stoa.db \
    STOA_WEB_ROOT=/opt/stoa/web
ENTRYPOINT ["/usr/local/bin/stoa-server"]
CMD ["serve"]
