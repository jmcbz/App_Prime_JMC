#!/bin/bash
set -euo pipefail
[[ $(ip -o link show | wc -l) == 1 ]]
[[ ! -e /root/.hermes ]]
if [[ $MODE == pg18 ]];then export PATH=/opt/pg18/usr/lib/postgresql/18/bin:$PATH LD_LIBRARY_PATH=/opt/pg18/usr/lib/x86_64-linux-gnu;fi
openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/ca.key -out /tmp/vault-ca.crt -days 1 -subj /CN=FixtureCA -config /dev/null -addext basicConstraints=critical,CA:TRUE >/tmp/openssl.log 2>&1
openssl req -newkey rsa:2048 -nodes -keyout /tmp/vault.key -out /tmp/vault.csr -subj /CN=localhost -config /dev/null >>/tmp/openssl.log 2>&1
printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > /tmp/server-ext
openssl x509 -req -in /tmp/vault.csr -CA /tmp/vault-ca.crt -CAkey /tmp/ca.key -CAcreateserial -out /tmp/vault.crt -days 1 -extfile /tmp/server-ext >>/tmp/openssl.log 2>&1
chown postgres:postgres /tmp/vault.key /tmp/vault.crt;chmod 600 /tmp/vault.key
mkdir -p /tmp/pgmain /tmp/pgvault /tmp/socket-main /tmp/socket-vault
chown -R postgres:postgres /tmp/pg* /tmp/socket-*
for kind in main vault;do
 setpriv --reuid=postgres --regid=postgres --init-groups -- initdb -D /tmp/pg$kind -A trust --no-locale > /out/initdb-$kind.log
 options="-k /tmp/socket-$kind -c listen_addresses=''"
 if [[ $kind == vault ]];then options="-k /tmp/socket-vault -p 55433 -c listen_addresses=localhost -c ssl=on -c ssl_cert_file=/tmp/vault.crt -c ssl_key_file=/tmp/vault.key";fi
 if [[ $MODE == pg18 ]];then options="$options -c io_method=sync";fi
 setpriv --reuid=postgres --regid=postgres --init-groups -- pg_ctl -D /tmp/pg$kind -l /tmp/pg$kind.log -o "$options" start >/dev/null
done
trap 'for kind in main vault;do setpriv --reuid=postgres --regid=postgres --init-groups -- pg_ctl -D /tmp/pg$kind stop -m immediate >/dev/null;done' EXIT
export DATABASE_URL='postgresql://postgres@localhost/postgres?host=/tmp/socket-main&sslmode=disable' PGSSL=disable NODE_ENV=test APP_PRIME_ALLOW_NEW_DATABASE=1 JWT_SECRET=fixture-jwt-not-real MFA_ENCRYPTION_KEY=fixture-mfa-not-real
export LAB_VAULT_URL='postgresql://postgres@localhost:55433/postgres'
if [[ $MODE == pg18 ]];then
 for kind in main vault;do
  port=5432;if [[ $kind == vault ]];then port=55433;fi
  psql -h /tmp/socket-$kind -p "$port" -U postgres -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE fixture_runtime LOGIN NOSUPERUSER CREATEDB; ALTER DATABASE postgres OWNER TO fixture_runtime; GRANT EXECUTE ON FUNCTION pg_control_system() TO fixture_runtime;' >/out/pg18-role-$kind.log
  psql -h /tmp/socket-$kind -p "$port" -U postgres -d template1 -c 'GRANT EXECUTE ON FUNCTION pg_control_system() TO fixture_runtime;' >>/out/pg18-role-$kind.log
 done
 export DATABASE_URL='postgresql://fixture_runtime@localhost/postgres?host=/tmp/socket-main&sslmode=disable' LAB_VAULT_URL='postgresql://fixture_runtime@localhost:55433/postgres'
fi
node --test server/vault/crypto.test.js > /out/crypto-green.log 2>&1
node --test server/vault/integration.test.js > /out/integration.log 2>&1
node --test src/components/ClientVaultPanel.test.mjs > /out/ui.log 2>&1
if [[ $MODE == integration || $MODE == pg18 ]];then exit 0;fi
mkdir -p /tmp/build
(tar -C /work --exclude=node_modules --exclude=server/node_modules --exclude=.git -cf - .) | tar -C /tmp/build -xf -
ln -s /work/node_modules /tmp/build/node_modules
ln -s /work/server/node_modules /tmp/build/server/node_modules
cd /tmp/build
NODE_ENV=production npm run build > /out/build.log 2>&1
set +e
timeout 100 node server/vault/browser-lab.mjs > /out/browser.log 2>&1
browser_status=$?
printf '%s\n' "$browser_status" > /out/browser.exit
if [[ $MODE == browser ]];then exit "$browser_status";fi
node --test src/pages/ClientOnboarding.test.mjs src/pages/ClientOnboarding.behavior.test.mjs src/services/clientOnboardingService.test.mjs src/services/clientOnboardingExport.test.mjs > /out/onboarding-regression.log 2>&1
printf '%s\n' "$?" > /out/onboarding-regression.exit
NODE_ENV=test node --test server/auth-session.test.mjs > /out/auth-sqlite.log 2>&1
printf '%s\n' "$?" > /out/auth-sqlite.exit
mkdir -p /tmp/baseline
(tar -C /baseline -cf - .) | tar -C /tmp/baseline -xf -
ln -s /work/node_modules /tmp/baseline/node_modules
ln -s /work/server/node_modules /tmp/baseline/server/node_modules
cd /tmp/baseline
node --test src/pages/ClientOnboarding.test.mjs src/pages/ClientOnboarding.behavior.test.mjs src/services/clientOnboardingService.test.mjs src/services/clientOnboardingExport.test.mjs > /out/baseline-onboarding-regression.log 2>&1
printf '%s\n' "$?" > /out/baseline-onboarding-regression.exit
for f in browser onboarding-regression auth-sqlite baseline-onboarding-regression;do read -r result < /out/$f.exit;if [[ $result != 0 ]];then exit 1;fi;done
