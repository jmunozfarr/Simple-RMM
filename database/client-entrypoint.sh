#!/bin/sh
set -eu

umask 077
mkdir -p "$HOME"
passfile="$HOME/.pgpass"

cleanup() {
  rm -f -- "$passfile"
}
trap cleanup EXIT HUP INT TERM

test -r "$REMOTEOPS_DATABASE_SECRET_FILE"
password="$(cat "$REMOTEOPS_DATABASE_SECRET_FILE")"
test -n "$password"
printf '%s:%s:%s:%s:%s\n' "$PGHOST" "$PGPORT" "$PGDATABASE" "$REMOTEOPS_DATABASE_USER" "$password" >"$passfile"
unset password
chmod 600 "$passfile"
export PGPASSFILE="$passfile"
exec "$@"
