# syntax=docker/dockerfile:1

FROM rust:1-slim-bookworm AS builder
WORKDIR /build

# Cache dependency compilation separately from source changes.
COPY Cargo.toml Cargo.lock ./
COPY crates/vaultd-core/Cargo.toml crates/vaultd-core/
COPY crates/vaultd/Cargo.toml crates/vaultd/
COPY crates/vaultctl/Cargo.toml crates/vaultctl/
RUN for c in vaultd-core vaultd vaultctl; do mkdir -p crates/$c/src && echo "fn main() {}" > crates/$c/src/main.rs && touch crates/$c/src/lib.rs; done \
    && cargo build --release \
    && rm -rf crates/*/src

COPY crates ./crates
RUN touch crates/*/src/*.rs && cargo build --release -p vaultd -p vaultctl

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates git git-lfs openssh-client tzdata \
    && rm -rf /var/lib/apt/lists/* \
    # The data volume may be owned by another uid (NAS datasets often are).
    && git config --system safe.directory '*'

COPY --from=builder /build/target/release/vaultd /build/target/release/vaultctl /usr/local/bin/

# Not root, so that a bug in vaultd or git can do less. The user needs a name
# and a home, or ssh refuses to run for the mirror. The data folder has to
# belong to this id (docs/INSTALL.md).
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin vaultd \
    && install -d -o vaultd -g vaultd /data

ENV VAULTD_DATA=/data \
    VAULTD_LISTEN=0.0.0.0:8384
VOLUME /data
EXPOSE 8384
USER vaultd

ENTRYPOINT ["vaultd"]
