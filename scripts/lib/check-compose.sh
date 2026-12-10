#!/usr/bin/env bash
# Checks Compose files right before their use. tools/check-compose.mjs holds the
# rules and names each setting that breaks one. It runs in the toolchain image,
# without network, and sees nothing of the host but that tool.
#
# Callers define die and set ROOT, ACCOUNT_UID, ACCOUNT_GID, TOOLCHAIN_IMAGE and
# CHECK_COMPOSE_IMAGES, the pinned images that their services may use.

# Arguments: one or more pairs of a Compose file and the function that runs
# Docker Compose with it. Renders each file with that function and exits unless
# every one of them follows the rules.
check_compose() {
  local rules="$ROOT/tools/check-compose.mjs" rendered models=''

  [[ $# -ge 2 && -f "$rules" && ! -L "$rules" ]] || die 'the Compose check is unavailable or unsafe'
  while (( $# > 0 )); do
    [[ -f "$1" && ! -L "$1" ]] || die "${1##*/} is missing, non-regular, or a symlink"
    rendered="$("$2" config --format json)" || die "Docker Compose cannot render ${1##*/}"
    models+="${models:+,}\"${1##*/}\":${rendered}"
    shift 2
  done
  printf '{%s}' "$models" | docker run --rm --interactive --pull never --network none --read-only \
    --cap-drop ALL --security-opt no-new-privileges:true --user "${ACCOUNT_UID}:${ACCOUNT_GID}" --pids-limit 32 \
    --mount "type=bind,src=${rules},dst=/check-compose.mjs,readonly" \
    "$TOOLCHAIN_IMAGE" node /check-compose.mjs "$ROOT" "${ACCOUNT_UID}:${ACCOUNT_GID}" "${CHECK_COMPOSE_IMAGES[@]}" \
    || die 'the Compose check failed; the rules are in tools/check-compose.mjs'
}
