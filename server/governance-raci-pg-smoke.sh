#!/bin/bash
# Run from the candidate/archive root: unshare --mount --net bash server/governance-raci-pg-smoke.sh /absolute/baseline
set -euo pipefail
for ns in net mnt; do [[ $(readlink /proc/self/ns/$ns) != "$(readlink /proc/1/ns/$ns)" ]]; done
[[ $(ip -j route) == '[]' && $(ip -j -6 route) == '[]' ]]
[[ ! -e .env && ! -e server/.env && ! -e "$1/.env" && ! -e "$1/server/.env" && -f "$1/server/index.js" ]]
mount --make-rprivate /
mount -t tmpfs tmpfs /var/lib/postgresql
socket=/var/lib/postgresql/prime-raci
install -d -m 700 -o postgres -g postgres "$socket"
pg=/usr/lib/postgresql/16/bin
runuser -u postgres -- "$pg/initdb" -D "$socket/data" -U raci_fixture --auth=trust >/dev/null
runuser -u postgres -- "$pg/pg_ctl" -D "$socket/data" -o "-c listen_addresses= -k $socket -p 5496" -l "$socket/log" start >/dev/null
trap 'runuser -u postgres -- "$pg/pg_ctl" -D "$socket/data" stop -m immediate >/dev/null' EXIT
runuser -u postgres -- "$pg/createdb" -h "$socket" -p 5496 -U raci_fixture raci_fixture
ip link set lo up
env -i PATH="$PATH" HOME="$socket" TMPDIR="$socket" NODE_ENV=production PORT=4196 PGSSL=disable \
  APP_PRIME_RACI_FIXTURE=1 APP_PRIME_ALLOW_NEW_DATABASE=1 RACI_BASELINE="$1" \
  RACI_PYTHON="${RACI_PYTHON:-}" RACI_BROWSER="${RACI_BROWSER:-}" RACI_EVIDENCE="${RACI_EVIDENCE:-}" \
  DATABASE_URL='postgresql://raci_fixture@localhost/raci_fixture?host=/var/lib/postgresql/prime-raci&port=5496&sslmode=disable' \
  JWT_SECRET='raci-isolated-public-fixture' MFA_ENCRYPTION_KEY='raci-isolated-mfa-fixture' \
  SEED_ADMIN_EMAIL='raci-admin@example.invalid' SEED_ADMIN_PASSWORD='raci-fixture-only-password' \
  node --test server/governance-raci-http.test.mjs
