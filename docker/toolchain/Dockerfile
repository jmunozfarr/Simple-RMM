FROM node:24.18.0-bookworm-slim@sha256:cb4e8f7c443347358b7875e717c29e27bf9befc8f5a26cf18af3c3dec80e58c5

ARG LOCAL_UID
ARG LOCAL_GID

LABEL io.remoteops.owner="toolchain" \
      io.remoteops.component="container-toolchain" \
      org.opencontainers.image.title="remoteops-toolchain"

RUN set -eux; \
    apt-get update; \
    apt-get install --yes --no-install-recommends git openssl; \
    rm -rf /var/lib/apt/lists/*; \
    case "${LOCAL_UID}" in ''|*[!0-9]*) echo 'LOCAL_UID must be a positive decimal numeric ID' >&2; exit 1;; esac; \
    case "${LOCAL_GID}" in ''|*[!0-9]*) echo 'LOCAL_GID must be a positive decimal numeric ID' >&2; exit 1;; esac; \
    test "${LOCAL_UID}" -gt 0; \
    test "${LOCAL_GID}" -gt 0; \
    if ! getent group "${LOCAL_GID}" >/dev/null; then groupadd --gid "${LOCAL_GID}" toolchain; fi; \
    if ! getent passwd "${LOCAL_UID}" >/dev/null; then \
      useradd --uid "${LOCAL_UID}" --gid "${LOCAL_GID}" --no-create-home --shell /usr/sbin/nologin toolchain; \
    fi; \
    install -d --owner "${LOCAL_UID}" --group "${LOCAL_GID}" --mode 0755 /pnpm-store; \
    npm install --global --no-audit --no-fund pnpm@11.10.0; \
    test "$(pnpm --version)" = '11.10.0'; \
    git --version; \
    openssl version; \
    bash --version >/dev/null
