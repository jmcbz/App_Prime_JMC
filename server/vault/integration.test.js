import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {authenticator} from 'otplib';
import express from 'express';
import cookieParser from 'cookie-parser';
import * as db from '../database/index.js';
import * as auth from '../auth.js';
import {encryptSecret} from '../mfa-service.js';
import {keyring,decrypt} from './crypto.js';
import {ensureStorage,identitySql,pin,configuration} from './storage.js';
import {createVaultGateway} from './routes.js';

if(!['postgresql://postgres@localhost:55433/postgres','postgresql://fixture_runtime@localhost:55433/postgres'].includes(process.env.LAB_VAULT_URL)||!process.env.DATABASE_URL?.includes('/tmp/socket-main')||process.env.HOME!=='/tmp')throw Error('isolated lab only');
test('coffre réel HTTP sur deux clusters, MFA, stockage et refus',async t=>{
 const {createVaultService}=await import('./service.js');
 const driver=await db.initDb(),ca=readFileSync('/tmp/vault-ca.crt'),pool=new pg.Pool({connectionString:process.env.LAB_VAULT_URL,ssl:{rejectUnauthorized:true,ca:ca.toString(),servername:'localhost'}});
 const env={VAULT_PRIME_ENABLED:'1',DATABASE_URL_VAULT_PRIME:process.env.LAB_VAULT_URL,VAULT_PRIME_CA_FILE:'/tmp/vault-ca.crt',VAULT_PRIME_CA_SHA256:createHash('sha256').update(ca).digest('hex'),VAULT_PRIME_ACTIVE_KEY_ID:'V1',VAULT_PRIME_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64'),VAULT_PRIME_TARGET_PIN:pin((await pool.query(identitySql)).rows[0])};
 const runtime=(await pool.query("SELECT current_user,current_setting('server_version') AS version,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser")).rows[0];if(process.env.MODE==='pg18'){assert.equal(runtime.superuser,false);assert.match(runtime.version,/^18\.7/);}console.log('fixture PG runtime',JSON.stringify(runtime));
 const ring=keyring(env);
 env.VAULT_PRIME_SESSION_EPOCH=String(Math.floor(Date.now()/1000)-60);
 const config={target:pin((await pool.query(identitySql)).rows[0]),allowInitialize:true,ring};
 await ensureStorage(pool,driver.pool,config);await ensureStorage(pool,driver.pool,config);
 const secret=authenticator.generateSecret();
 const users=[];
 for(const role of ['admin','prime','admin']){
  const u=(await driver.pool.query('INSERT INTO users(email,password_hash,prenom,nom,role,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING *',[randomUUID()+'@invalid.test','synthetic-hash','Test','Lab',role])).rows[0];
  await driver.pool.query('INSERT INTO user_mfa(user_id,secret_encrypted,mfa_enabled,pending_setup) VALUES ($1,$2,true,false)',[u.id,encryptSecret(secret)]);
  const mfa=await db.getMfaByUserId(u.id);users.push({u,token:auth.issueSessionToken(u,mfa)});
 }
 const p=await db.createPrime({nom:'Prime synthétique',specialites:[]});
 const c=await db.createClient({nom:'Client synthétique',secteur:'Lab',clientType:'ti',primeId:p.id});
 const actor={...users[0].u,sub:users[0].u.id,purpose:'session',mfaVersion:(await import('../session-policy.js')).mfaVersion(await db.getMfaByUserId(users[0].u.id)),exp:Math.floor(Date.now()/1000)+3600};
 const dossier=await db.createClientOnboarding({client_id:c.id,titre:'Fixture coffre',statut:'En cours',priorite:'Moyenne'},[],actor,randomUUID());
 const service=createVaultService({driver,pool,ring});
 const app=express();app.use(cookieParser());const gateway=createVaultGateway(env);app.use('/vault',gateway.router);
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}/vault`;
 env.VAULT_PRIME_PUBLIC_ORIGIN=new URL(base).origin;
 const call=async(path,body,who=0,grant='')=>{const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+users[who].token,'Content-Type':'application/json','X-Vault-Grant':grant,Origin:env.VAULT_PRIME_PUBLIC_ORIGIN},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
 const scope=`/onboardings/${dossier.id}`;
 const waitFor=async(fn)=>{const end=Date.now()+4000;while(Date.now()<end){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,15));}throw Error('controlled wait not reached');};
 await t.test('epoch obligatoire non nul et fence principal privé',async()=>{
  assert.throws(()=>configuration({...env,VAULT_PRIME_SESSION_EPOCH:'0'}));
  assert.equal((await db.getUserById(users[0].u.id)).vault_session_version,0);
 });
 await t.test('abandon intention absente clôture UUID contre tout POST tardif',async()=>{
  const requestKey=randomUUID();const r=await call(scope+`/abandon/${requestKey}`,{confirm:true});assert.equal(r.status,200);assert.equal(r.data.abandoned,true);
  assert.equal((await call(scope,{requestKey,bundle:{label:'test',url:'',username:'',password:'synthetic',notes:''}})).status,409);
 });
 await t.test('TLS strict et configuration fail-closed',async()=>{
  const configured=configuration(env);assert.equal(configured.poolOptions.ssl.rejectUnauthorized,true);assert.equal(configured.poolOptions.ssl.servername,'localhost');
  assert.throws(()=>configuration({...env,VAULT_PRIME_CA_SHA256:'0'.repeat(64)}));assert.throws(()=>configuration({...env,VAULT_PRIME_ENCRYPTION_KEY_V1:''}));assert.throws(()=>configuration({...env,DATABASE_URL_VAULT_PRIME:env.DATABASE_URL_VAULT_PRIME+'?sslmode=disable'}));
  const c=await pool.connect();assert.equal(c.connection.stream.authorized,true);assert.equal((await c.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0].ssl,true);c.release();
 });
 await t.test('migration refuse principal et schéma étranger sans DDL',async()=>{
  await assert.rejects(ensureStorage(driver.pool,driver.pool,{...config,target:pin((await driver.pool.query(identitySql)).rows[0])}));
  await pool.query('CREATE TABLE foreign_fixture(id integer)');await assert.rejects(ensureStorage(pool,driver.pool,config));assert.equal((await pool.query('SELECT * FROM foreign_fixture')).rowCount,0);await pool.query('DROP TABLE foreign_fixture');
 });
 await t.test('schéma incomplet sans unicité nonce est refusé sans réparation',async()=>{
  await pool.query('ALTER TABLE vault_versions DROP CONSTRAINT vault_versions_key_id_nonce_key');
  await assert.rejects(ensureStorage(pool,driver.pool,config));
  await pool.query('ALTER TABLE vault_versions ADD CONSTRAINT vault_versions_key_id_nonce_key UNIQUE(key_id,nonce)');
 });
 await t.test('CSRF origine étrangère et corps excessif refusés avant opération',async()=>{
  const r=await fetch(base+'/step-up',{method:'POST',headers:{Authorization:'Bearer '+users[0].token,Origin:'https://foreign.invalid','Content-Type':'application/json'},body:JSON.stringify({code:'123456'})});assert.equal(r.status,403);
  const big=await call('/step-up',{code:'1'.repeat(14000)});assert.equal(big.status,413);
 });
 await t.test('migration vide sans opt-in refuse; deux migrations simultanées convergent',async()=>{
  await pool.query('CREATE DATABASE migration_fixture');const target=new pg.Pool({connectionString:process.env.LAB_VAULT_URL.replace(/\/postgres$/,'/migration_fixture'),ssl:{rejectUnauthorized:true,ca:ca.toString()}});const cfg={...config,target:pin((await target.query(identitySql)).rows[0])};
  await assert.rejects(ensureStorage(target,driver.pool,{...cfg,allowInitialize:false}));assert.equal((await target.query("SELECT count(*)::integer AS n FROM information_schema.tables WHERE table_schema='public'")).rows[0].n,0);
  await Promise.all([ensureStorage(target,driver.pool,cfg),ensureStorage(target,driver.pool,cfg)]);assert.equal((await target.query('SELECT schema_version FROM vault_identity')).rows[0].schema_version,2);await target.end();await pool.query('DROP DATABASE migration_fixture');
 });
 await t.test('prime ne consulte ni métadonnées ni mutation',async()=>{assert.equal((await call(scope,undefined,1)).status,404);assert.equal((await call(scope,{requestKey:randomUUID(),bundle:{}},1)).status,404);});
 await t.test('liste admin sans déchiffrement',async()=>assert.deepEqual((await call(scope)).data.entries,[]));
 let record,key=randomUUID();const bundle={label:'canari-équipement',url:'https://fixture-only.invalid/canari-url',username:'canari-user-é',password:'  canari-password-秘密\n ',notes:'canari-notes-é'};
 await t.test('écriture chiffrée, réconciliation même clé, aucune valeur en écho',async()=>{const r=await call(scope,{requestKey:key,bundle});assert.equal(r.status,200);record=r.data;assert.ok(record.id);assert.equal(JSON.stringify(r).includes(bundle.password),false);assert.equal((await call(scope,{requestKey:key,bundle})).data.id,record.id);assert.equal((await call(scope,{requestKey:key,bundle:{...bundle,notes:'different'}})).status,409);});
 await t.test('session ancienne sans stepup ne révèle pas',async()=>assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'})).status,403));
 let grant;
 await t.test('MFA code faux refuse, vrai ouvre grant opaque',async()=>{let wrong='000000';while(wrong===authenticator.generate(secret))wrong='123456';assert.equal((await call('/step-up',{code:wrong})).status,403);const r=await call('/step-up',{code:authenticator.generate(secret)});assert.equal(r.status,200);grant=r.data.grant;assert.ok(grant);});
 await t.test('révélation et copie explicites auditées',async()=>{for(const intent of ['view','copy']){const r=await call(scope+`/${record.id}/reveal`,{intent},0,grant);assert.equal(r.status,200);assert.deepEqual(r.data.bundle,bundle);}const a=await pool.query("SELECT action FROM vault_audit WHERE record_id=$1 AND action IN ('view','copy')",[record.id]);assert.equal(a.rowCount,2);});
 await t.test('grant autre compte/session refuse',async()=>assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'},2,grant)).status,403));
 await t.test('code TOTP rejeu global refusé',async()=>assert.equal((await call('/step-up',{code:authenticator.generate(secret)})).status,403));
 await t.test('principal sans canaris et SQL coffre chiffré',async()=>{const tables=(await driver.pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows;for(const {tablename}of tables){const rows=(await driver.pool.query(`SELECT row_to_json(t) FROM "${tablename}" t`)).rows;for(const value of Object.values(bundle))assert.equal(JSON.stringify(rows).includes(value),false,tablename);}const raw=JSON.stringify((await pool.query('SELECT * FROM vault_versions')).rows);for(const value of Object.values(bundle))assert.equal(raw.includes(value),false);});
 await t.test('session distincte même admin ne réutilise pas le grant',async()=>{
  const original=users[0].token;users[0].token=auth.issueSessionToken(users[0].u,await db.getMfaByUserId(users[0].u.id));assert.notEqual(users[0].token,original);assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant)).status,403);users[0].token=original;
 });
 await t.test('version chiffrée modifiée avec MFA, ancienne envelope préservée',async()=>{
  const old=(await pool.query('SELECT envelope FROM vault_versions WHERE record_id=$1 AND version=1',[record.id])).rows[0].envelope;
  const changed={...bundle,username:'nouvel-identifiant-synthétique'};
  const r=await call(scope+`/${record.id}`,{requestKey:randomUUID(),expectedVersion:1,bundle:changed},0,grant);assert.equal(r.status,200);assert.equal(r.data.version,2);
  assert.equal((await pool.query('SELECT envelope FROM vault_versions WHERE record_id=$1 AND version=1',[record.id])).rows[0].envelope.ciphertext,old.ciphertext);
  assert.equal((await call(scope+`/${record.id}`,{requestKey:randomUUID(),expectedVersion:1,bundle},0,grant)).status,409);
 });
 await t.test('corruption tag refuse sans clair ni erreurs sensibles',async()=>{
  const row=(await pool.query('SELECT envelope FROM vault_versions WHERE record_id=$1 AND version=2',[record.id])).rows[0];const e={...row.envelope,tag:Buffer.alloc(16).toString('base64')};await pool.query('UPDATE vault_versions SET envelope=$2 WHERE record_id=$1 AND version=2',[record.id,e]);
  const r=await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant);assert.equal(r.status,503);assert.deepEqual(r.data,{error:'VAULT_INTEGRITY'});await pool.query('UPDATE vault_versions SET envelope=$2 WHERE record_id=$1 AND version=2',[record.id,row.envelope]);
 });
 await t.test('audit indisponible interdit toute révélation',async()=>{
  await pool.query("CREATE FUNCTION lab_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='view' THEN RAISE EXCEPTION 'fixture'; END IF; RETURN NEW; END $$; CREATE TRIGGER lab_audit_fail BEFORE INSERT ON vault_audit FOR EACH ROW EXECUTE FUNCTION lab_audit_fail()");
  const r=await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant);assert.equal(r.status,503);assert.equal(Object.hasOwn(r.data,'bundle'),false);await pool.query('DROP TRIGGER lab_audit_fail ON vault_audit;DROP FUNCTION lab_audit_fail()');
 });
 await t.test('MFA expirant pendant attente coffre refuse après verrou',async()=>{
  const hold=await pool.connect();await hold.query('BEGIN');await hold.query('SELECT pg_advisory_xact_lock(176930415,$1)',[dossier.id]);
  const inflight=call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant);
  await waitFor(async()=>(await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT pg_advisory_xact_lock(176930415,%'")).rowCount);
  await pool.query("UPDATE vault_grants SET expires_at=clock_timestamp()-interval '1 second'");await hold.query('COMMIT');hold.release();assert.equal((await inflight).status,403);
  await pool.query("UPDATE vault_grants SET expires_at=clock_timestamp()+interval '3 minutes'");
 });
 await t.test('accès gagnant conserve les verrous; writer rôle attend sans deadlock',async()=>{
  const hold=await pool.connect();await hold.query('BEGIN');await hold.query('SELECT pg_advisory_xact_lock(176930415,$1)',[dossier.id]);const read=call(scope);await waitFor(async()=>(await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT pg_advisory_xact_lock(176930415,%'")).rowCount);
  const writer=db.updateUserRole(users[0].u.id,'prime');await waitFor(async()=>(await driver.pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'UPDATE users SET role%'")).rowCount);await hold.query('COMMIT');hold.release();assert.equal((await read).status,200);await writer;await driver.pool.query("UPDATE users SET role='admin' WHERE id=$1",[users[0].u.id]);
 });
 await t.test('rétrogradation gagnante avant verrou autorité refuse',async()=>{
  const hold=await driver.pool.connect();await hold.query('BEGIN');await hold.query("UPDATE users SET role='prime' WHERE id=$1",[users[0].u.id]);
  const inflight=call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant);
  await waitFor(async()=>(await driver.pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT id,email,role,is_active,password_hash%'")).rowCount);
  await hold.query('COMMIT');hold.release();assert.equal((await inflight).status,404);await driver.pool.query("UPDATE users SET role='admin' WHERE id=$1",[users[0].u.id]);
 });
 await t.test('perte principal pendant COMMIT coffre: état non lisible, réparation explicite',async()=>{
  const hold=await pool.connect();await hold.query('SELECT pg_advisory_lock(91827,1)');
  await pool.query("CREATE FUNCTION lab_commit_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='create' THEN PERFORM pg_advisory_xact_lock(91827,1); END IF;RETURN NEW;END $$; CREATE CONSTRAINT TRIGGER lab_commit_pause AFTER INSERT ON vault_audit DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lab_commit_pause()");
  const requestKey=randomUUID(),before=(await call(scope)).data.entries.length;
  const inflight=call(scope,{requestKey,bundle});
  await waitFor(async()=>(await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query='COMMIT'")).rowCount);
  const pid=(await driver.pool.query("SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=176930415 AND objid=20261120 AND granted LIMIT 1")).rows[0].pid;
  await driver.pool.query('SELECT pg_terminate_backend($1)',[pid]);await hold.query('SELECT pg_advisory_unlock(91827,1)');hold.release();
  const r=await inflight;assert.notEqual(r.status,200);assert.equal(Object.hasOwn(r.data,'bundle'),false);
  const operation=(await pool.query('SELECT state,authority_xid FROM vault_operations WHERE request_key=$1',[requestKey])).rows[0];assert.equal(operation.state,'active');assert.equal((await driver.pool.query('SELECT pg_xact_status($1::xid8) AS status',[operation.authority_xid])).rows[0].status,'aborted');
  assert.equal((await call(scope)).data.entries.length,before);
  await pool.query('DROP TRIGGER lab_commit_pause ON vault_audit;DROP FUNCTION lab_commit_pause()');
  const repaired=await call(scope+`/reconcile/${requestKey}`,{});assert.equal(repaired.status,200);assert.equal((await call(scope)).data.entries.length,before+1);
  assert.equal((await pool.query('SELECT count(*)::integer AS n FROM vault_operations WHERE request_key=$1',[requestKey])).rows[0].n,1);
 });
 await t.test('changement MFA rend le JWT et son grant invalides',async()=>{
  const previous=await db.getMfaByUserId(users[0].u.id);await driver.pool.query('UPDATE user_mfa SET secret_encrypted=$2 WHERE user_id=$1',[users[0].u.id,encryptSecret(authenticator.generateSecret())]);assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant)).status,401);await driver.pool.query('UPDATE user_mfa SET secret_encrypted=$2 WHERE user_id=$1',[users[0].u.id,previous.secret_encrypted]);
 });
 await t.test('dump chiffré restauré avec clé récupérée hors base',async()=>{
  const url=process.env.LAB_VAULT_URL+'?sslmode=verify-full&sslrootcert=/tmp/vault-ca.crt';
  execFileSync('pg_dump',['--dbname='+url,'--file=/tmp/vault-fixture.dump'],{stdio:'pipe'});
  const dump=readFileSync('/tmp/vault-fixture.dump','utf8');for(const value of Object.values(bundle))assert.equal(dump.includes(value),false);
  await pool.query('CREATE DATABASE vault_restore_fixture');
  const restore=url.replace('/postgres?','/vault_restore_fixture?');execFileSync('psql',['--dbname='+restore,'-v','ON_ERROR_STOP=1','-f','/tmp/vault-fixture.dump'],{stdio:'pipe'});
  const restored=new pg.Pool({connectionString:process.env.LAB_VAULT_URL.replace(/\/postgres$/,'/vault_restore_fixture'),ssl:{rejectUnauthorized:true,ca:ca.toString(),servername:'localhost'}});
  await ensureStorage(restored,driver.pool,{...config,target:pin((await restored.query(identitySql)).rows[0]),allowInitialize:false});
  const row=(await restored.query('SELECT record_id AS id,client_id,onboarding_id,version,envelope FROM vault_versions WHERE record_id=$1 AND version=2',[record.id])).rows[0];
  assert.equal(decrypt(keyring(env),row,row.envelope).password,bundle.password);assert.equal((await restored.query('SELECT count(*) FROM vault_versions')).rows[0].count,(await pool.query('SELECT count(*) FROM vault_versions')).rows[0].count);
  await restored.end();await pool.query('DROP DATABASE vault_restore_fixture');
 });
 await t.test('Fait immuable mais consultation permise',async()=>{await driver.pool.query("UPDATE client_onboardings SET statut='Fait' WHERE id=$1",[dossier.id]);assert.equal((await call(scope,{requestKey:randomUUID(),bundle})).status,409);assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant)).status,200);});
 await t.test('rétrogradation JWT admin ancien refuse',async()=>{await driver.pool.query("UPDATE users SET role='prime' WHERE id=$1",[users[0].u.id]);assert.equal((await call(scope)).status,404);assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant)).status,404);});
 await t.test('logout coffre invalide la session exacte sans prétendre révoquer le JWT principal',async()=>{
  await driver.pool.query("UPDATE users SET role='admin' WHERE id=$1",[users[0].u.id]);
  await gateway.logout({cookies:{},headers:{authorization:'Bearer '+users[0].token}});
  assert.equal((await call(scope+`/${record.id}/reveal`,{intent:'view'},0,grant)).status,401);
  let reached=false;await auth.requireAuth({cookies:{},headers:{authorization:'Bearer '+users[0].token}},{status(){return this;},json(){}},()=>{reached=true;});assert.equal(reached,true);
 });
 await t.test('OFF/ON epoch durable, ancien JWT et grant refusés même panne coffre OFF',async()=>{
  const previous=users[0].token;const off=createVaultGateway({...env,VAULT_PRIME_ENABLED:'0'});await off.initializeLifecycle();await off.logout({cookies:{},headers:{authorization:'Bearer '+previous}});
  await assert.rejects(ensureStorage(pool,driver.pool,{...config,sessionEpoch:Number(env.VAULT_PRIME_SESSION_EPOCH),enabled:true}));
  const down=createVaultGateway({...env,VAULT_PRIME_ENABLED:'0',DATABASE_URL_VAULT_PRIME:'postgresql://postgres@localhost:1/postgres'});await down.logout({cookies:{},headers:{authorization:'Bearer '+previous}});
  const next={...env,VAULT_PRIME_SESSION_EPOCH:String(Number(env.VAULT_PRIME_SESSION_EPOCH)+1)},nextGateway=createVaultGateway(next);app.use('/vault-next',nextGateway.router);
  const response=await fetch(base.replace('/vault','/vault-next')+scope,{headers:{Authorization:'Bearer '+previous}});assert.equal(response.status,401);
  users[0].token=auth.issueSessionToken(await db.getUserById(users[0].u.id),await db.getMfaByUserId(users[0].u.id));const fresh=await fetch(base.replace('/vault','/vault-next')+scope,{headers:{Authorization:'Bearer '+users[0].token}});assert.equal(fresh.status,200);
 });
 await new Promise(r=>server.close(r));await pool.end();await driver.pool.end();
});
