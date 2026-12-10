#!/usr/bin/env bash
# Generates the development heartbeat TLS bundle in the current directory,
# which must be empty:
#
#   ca-certificate      ephemeral P-256 CA, valid for 366 days; its private key
#                       never leaves a private temporary directory
#   server-certificate  P-256 server certificate for control-plane, localhost
#                       and 127.0.0.1, valid for 365 days, so that a browser
#                       imports the CA once a year
#   server-private-key  the server's PKCS#8 private key
#
# Files are created exclusively with modes 0644, 0644 and 0600. On any failure,
# the files this run created are removed and only a generic message is printed,
# so neither key material nor OpenSSL diagnostics reach the caller's logs.
set -Eeuo pipefail
umask 077
export LC_ALL=C

readonly CA_CERTIFICATE=ca-certificate
readonly SERVER_CERTIFICATE=server-certificate
readonly SERVER_PRIVATE_KEY=server-private-key
readonly MAXIMUM_FILE_SIZE=1048576

# Keep the caller's stderr on descriptor 3 for the single failure message.
exec 3>&2 1>/dev/null 2>/dev/null

work=''
success=false
declare -A created=()

finish() {
  local name identity

  trap - EXIT
  if [[ "$success" != true ]]; then
    for name in "$SERVER_PRIVATE_KEY" "$SERVER_CERTIFICATE" "$CA_CERTIFICATE"; do
      identity="${created[$name]:-}"
      [[ -n "$identity" && -f "$name" && ! -L "$name" ]] || continue
      [[ "$(stat -c '%d:%i' -- "$name")" == "$identity" ]] && rm -f -- "$name"
    done
    sync -- . || true
  fi
  [[ -z "$work" ]] || rm -rf -- "$work"
  if [[ "$success" == true ]]; then
    exit 0
  fi
  printf '%s\n' 'certificate generation failed' >&3
  exit 1
}

directory_entries() {
  local -a entries

  shopt -s nullglob dotglob
  entries=(*)
  shopt -u nullglob dotglob
  printf '%s\n' "${#entries[@]}"
}

# 160 random bits with the top bit cleared: positive and non-zero.
random_serial() {
  local hex first

  hex="$(openssl rand -hex 20)"
  [[ "$hex" =~ ^[0-9a-f]{40}$ ]] || return 1
  first=$((16#${hex:0:2} & 0x7f))
  hex="$(printf '%02x' "$first")${hex:2}"
  [[ "$hex" =~ [1-9a-f] ]] || hex="${hex:0:38}01"
  printf '%s\n' "$hex"
}

publish() {
  local name="$1" mode="$2" source="$3"

  (set -o noclobber && : >"$name")
  created[$name]="$(stat -c '%d:%i' -- "$name")"
  cat -- "$source" >>"$name"
  chmod -- "$mode" "$name"
  sync -- "$name"
}

validate_inventory() {
  local specification name mode metadata links owner group actual_mode size

  [[ "$(directory_entries)" == 3 ]] || return 1
  for specification in "$CA_CERTIFICATE:644" "$SERVER_CERTIFICATE:644" "$SERVER_PRIVATE_KEY:600"; do
    name="${specification%:*}"
    mode="${specification##*:}"
    [[ -f "$name" && ! -L "$name" ]] || return 1
    metadata="$(stat -c '%h|%u|%g|%a|%s' -- "$name")"
    IFS='|' read -r links owner group actual_mode size <<<"$metadata"
    [[ "$links" == 1 && "$owner" == "$(id -u)" && "$group" == "$(id -g)" && "$actual_mode" == "$mode" ]] || return 1
    ((size >= 1 && size <= MAXIMUM_FILE_SIZE)) || return 1
  done
}

trap finish EXIT
trap 'exit 1' HUP INT TERM

(($# == 0))
[[ "$(directory_entries)" == 0 ]]

work="$(mktemp -d)"
cat >"$work/openssl.cnf" <<'EOF'
[ req ]
distinguished_name = subject
prompt = no

[ subject ]

[ ca_extensions ]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign, digitalSignature
subjectKeyIdentifier = hash

[ server_extensions ]
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:control-plane, DNS:localhost, IP:127.0.0.1
authorityKeyIdentifier = keyid:always
EOF

ca_serial="$(random_serial)"
server_serial="$(random_serial)"
while [[ "$server_serial" == "$ca_serial" ]]; do
  server_serial="$(random_serial)"
done

for key in ca-key server-key; do
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 \
    -pkeyopt ec_param_enc:named_curve -out "$work/$key"
done
openssl req -config "$work/openssl.cnf" -new -x509 -key "$work/ca-key" \
  -subj '/CN=RemoteOps development heartbeat CA' -days 366 -sha256 \
  -set_serial "0x$ca_serial" -extensions ca_extensions -out "$work/ca-certificate"
openssl req -config "$work/openssl.cnf" -new -key "$work/server-key" \
  -subj '/CN=control-plane' -out "$work/server-request"
openssl x509 -req -in "$work/server-request" -CA "$work/ca-certificate" \
  -CAkey "$work/ca-key" -set_serial "0x$server_serial" -days 365 -sha256 \
  -extfile "$work/openssl.cnf" -extensions server_extensions -out "$work/server-certificate"
openssl verify -CAfile "$work/ca-certificate" "$work/server-certificate"

publish "$CA_CERTIFICATE" 644 "$work/ca-certificate"
publish "$SERVER_CERTIFICATE" 644 "$work/server-certificate"
publish "$SERVER_PRIVATE_KEY" 600 "$work/server-key"
sync -- .
validate_inventory
success=true
