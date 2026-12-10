#!/usr/bin/env bash
# ADR-011: local secrets live in Docker named volumes, one per secret.
#
# - Volumes are created here with ownership labels; Compose files reference
#   them as external volumes, so no `docker compose down -v` removes them.
# - Every container that touches a volume runs the pinned toolchain image
#   without network, with a read-only root filesystem and no new privileges,
#   and mounts only the volumes it needs. Writers run as root with only CAP_CHOWN, so
#   that they can give each file to the user of the container that reads it;
#   readers run as that user with no capabilities.
# - A secret is never replaced. Nothing here prints a secret value.
#
# Callers set SECRET_VOLUME_IMAGE to the pinned toolchain image.

SECRET_VOLUME_OWNER_LABEL=secrets

secret_volume_name_is_safe() {
  [[ "${1:-}" =~ ^remoteops-[a-z0-9]+(-[a-z0-9]+)*$ && "${#1}" -le 64 ]]
}

secret_volume_word_is_safe() {
  [[ "${1:-}" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]
}

# 0: the volume exists with exactly these labels; 1: it is absent; 2: it is
# unusable (other labels, or Docker failed).
secret_volume_state() {
  local name="${1:-}" resource="${2:-}" names line labels found=false

  [[ $# == 2 ]] && secret_volume_name_is_safe "$name" && secret_volume_word_is_safe "$resource" || return 2
  names="$(docker volume ls --quiet --filter "name=${name}")" || return 2
  while IFS= read -r line; do
    [[ "$line" == "$name" ]] && found=true
  done <<<"$names"
  [[ "$found" == true ]] || return 1
  labels="$(docker volume inspect --format '{{index .Labels "io.remoteops.owner"}}|{{index .Labels "io.remoteops.resource"}}' "$name")" || return 2
  [[ "$labels" == "${SECRET_VOLUME_OWNER_LABEL}|${resource}" ]] || return 2
}

# Creates the volume when it is absent. Fails for an unusable volume.
secret_volume_ensure() {
  local name="${1:-}" resource="${2:-}" state=0

  [[ $# == 2 ]] || return 1
  secret_volume_state "$name" "$resource" || state=$?
  case "$state" in
    0) return 0 ;;
    1)
      docker volume create \
        --label "io.remoteops.owner=${SECRET_VOLUME_OWNER_LABEL}" \
        --label "io.remoteops.resource=${resource}" \
        "$name" >/dev/null || return 1
      secret_volume_state "$name" "$resource"
      ;;
    *) return 1 ;;
  esac
}

# Runs SCRIPT with bash in a hardened container. MOUNTS lists `volume:target`
# pairs separated by spaces; targets are /secret or /secret-<word>. They are
# mounted read-write (rw) or read-only (ro), as `root` with only CAP_CHOWN or
# as a numeric `uid:gid` with no capabilities. Further arguments go to
# `docker run` before the image; callers pass only --interactive and
# --env NAME=value.
secret_volume_run() {
  local mounts="${1:-}" access="${2:-}" user="${3:-}" script="${4:-}" pair name target suffix
  local -a identity mount_arguments=()

  [[ $# -ge 4 && -n "$mounts" && -n "$script" && -n "${SECRET_VOLUME_IMAGE:-}" ]] || return 1
  case "$access" in
    rw) suffix='' ;;
    ro) suffix=',readonly' ;;
    *) return 1 ;;
  esac
  for pair in $mounts; do
    name="${pair%%:*}"
    target="${pair#*:}"
    secret_volume_name_is_safe "$name" && [[ "$target" =~ ^/secret(-[a-z]+)?$ ]] || return 1
    mount_arguments+=(--mount "type=volume,src=${name},dst=${target}${suffix}")
  done
  if [[ "$user" == root ]]; then
    identity=(--cap-drop ALL --cap-add CHOWN --user 0:0)
  elif [[ "$user" =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]; then
    identity=(--cap-drop ALL --user "$user")
  else
    return 1
  fi
  shift 4
  docker run --rm --pull never --network none --read-only \
    --security-opt no-new-privileges:true "${identity[@]}" --pids-limit 32 \
    --tmpfs /tmp:mode=1777,noexec,nosuid,nodev,size=1m \
    "${mount_arguments[@]}" --env SECRET_DIR=/secret "$@" \
    "$SECRET_VOLUME_IMAGE" bash -ceu "$script"
}

# The in-container script that publishes one file. It reads the content from
# standard input (import) or from GENERATOR (a fixed command of the caller),
# checks its size, sets mode and owner, and moves it into place without
# replacing an existing file. It prints `present`, `imported` or `generated`.
# It reads SECRET_DIR, SECRET_FILE, SECRET_SOURCE (import|generate),
# SECRET_UID, SECRET_GID, SECRET_MODE, SECRET_MIN_BYTES and SECRET_MAX_BYTES.
secret_volume_publish_script() {
  local generator="${1:-}"

  [[ $# == 1 && -n "$generator" ]] || return 1
  cat <<EOF
set -Eeuo pipefail
umask 077
case "\$SECRET_FILE" in ''|*/*|.*) exit 1 ;; esac
final="\$SECRET_DIR/\$SECRET_FILE"
if [ -e "\$final" ] || [ -L "\$final" ]; then echo present; exit 0; fi
temporary="\$(mktemp "\$SECRET_DIR/.\$SECRET_FILE.XXXXXXXX")"
trap 'rm -f -- "\$temporary"' EXIT
case "\$SECRET_SOURCE" in
  import) cat >"\$temporary" ;;
  generate) ${generator} >"\$temporary" ;;
  *) exit 1 ;;
esac
size="\$(stat -c %s -- "\$temporary")"
[ "\$size" -ge "\$SECRET_MIN_BYTES" ] || exit 1
[ "\$size" -le "\$SECRET_MAX_BYTES" ] || exit 1
sync -- "\$temporary"
chmod -- "\$SECRET_MODE" "\$temporary"
chown -- "\$SECRET_UID:\$SECRET_GID" "\$temporary"
mv -n -T -- "\$temporary" "\$final"
if [ -e "\$temporary" ]; then echo present; exit 0; fi
trap - EXIT
sync -f -- "\$SECRET_DIR"
if [ "\$SECRET_SOURCE" = import ]; then echo imported; else echo generated; fi
EOF
}

# Publishes FILE in VOLUME. SOURCE is `generate`, or `import` with the content
# on standard input. Prints the publication result word.
secret_volume_publish() {
  local name="${1:-}" file="${2:-}" source="${3:-}" uid="${4:-}" gid="${5:-}" mode="${6:-}"
  local min="${7:-}" max="${8:-}" generator="${9:-}" script result
  local -a interactive=()

  [[ $# == 9 && "$file" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || return 1
  [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ && "$mode" =~ ^[0-7]{3}$ && "$min" =~ ^[1-9][0-9]*$ && "$max" =~ ^[1-9][0-9]*$ ]] || return 1
  case "$source" in
    import) interactive=(--interactive) ;;
    generate) ;;
    *) return 1 ;;
  esac
  script="$(secret_volume_publish_script "$generator")" || return 1
  secret_volume_name_is_safe "$name" || return 1
  result="$(secret_volume_run "${name}:/secret" rw root "$script" "${interactive[@]}" \
    --env "SECRET_FILE=${file}" --env "SECRET_SOURCE=${source}" \
    --env "SECRET_UID=${uid}" --env "SECRET_GID=${gid}" --env "SECRET_MODE=${mode}" \
    --env "SECRET_MIN_BYTES=${min}" --env "SECRET_MAX_BYTES=${max}")" || return 1
  case "$result" in
    present|imported|generated) printf '%s\n' "$result" ;;
    *) return 1 ;;
  esac
}

# Prints `absent`, or `uid|gid|mode|links|size|type` for FILE in VOLUME. The
# file content is never read.
secret_volume_file_metadata() {
  local name="${1:-}" file="${2:-}"

  [[ $# == 2 && "$file" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] && secret_volume_name_is_safe "$name" || return 1
  # shellcheck disable=SC2016
  secret_volume_run "${name}:/secret" ro root 'f="$SECRET_DIR/$SECRET_FILE"; if [ -e "$f" ] || [ -L "$f" ]; then stat -c "%u|%g|%a|%h|%s|%F" -- "$f"; else echo absent; fi' \
    --env "SECRET_FILE=${file}"
}

# Succeeds when FILE in VOLUME is a regular single-link file with this owner,
# mode and a size between MIN and MAX bytes.
secret_volume_file_is_expected() {
  local name="${1:-}" file="${2:-}" uid="${3:-}" gid="${4:-}" mode="${5:-}" min="${6:-}" max="${7:-}"
  local metadata owner group actual_mode links size type

  [[ $# == 7 && "$min" =~ ^[0-9]+$ && "$max" =~ ^[0-9]+$ ]] || return 1
  metadata="$(secret_volume_file_metadata "$name" "$file")" || return 1
  IFS='|' read -r owner group actual_mode links size type <<<"$metadata"
  [[ "$owner" == "$uid" && "$group" == "$gid" && "$actual_mode" == "$mode" && "$links" == 1 && "$type" == "regular file" && "$size" =~ ^[0-9]+$ ]] || return 1
  (( size >= min && size <= max ))
}

# Succeeds when FILE in VOLUME has exactly the bytes on standard input. It runs
# as OWNER (`uid:gid`), the only user that can read the file, and prints nothing.
secret_volume_file_matches() {
  local name="${1:-}" file="${2:-}" owner="${3:-}"

  [[ $# == 3 && "$file" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] && secret_volume_name_is_safe "$name" || return 1
  # shellcheck disable=SC2016
  secret_volume_run "${name}:/secret" ro "$owner" 'cmp -s -- "$SECRET_DIR/$SECRET_FILE" -' \
    --interactive --env "SECRET_FILE=${file}"
}
