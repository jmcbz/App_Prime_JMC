import fs from 'node:fs';
import {createHash} from 'node:crypto';
import pg from 'pg';
import {fail,keyring,namespace} from './crypto.js';
export const identitySql="SELECT system_identifier::text AS cluster,current_database() AS database,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid FROM pg_control_system()";
export const pin=row=>`${row.cluster}/${row.database}/${row.oid}`;
const schema=`
CREATE TABLE vault_identity (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), namespace text NOT NULL, schema_version integer NOT NULL);
INSERT INTO vault_identity VALUES (true,'${namespace}',2);
CREATE TABLE vault_lifecycle(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),session_epoch bigint NOT NULL,enabled boolean NOT NULL);
INSERT INTO vault_lifecycle VALUES(true,0,false);
CREATE TABLE vault_sessions (session_hash text PRIMARY KEY, actor_id integer NOT NULL, expires_at timestamptz NOT NULL, denied boolean NOT NULL DEFAULT false);
CREATE TABLE vault_grants (token_hash text PRIMARY KEY, session_hash text NOT NULL REFERENCES vault_sessions, actor_id integer NOT NULL, authority_hash text NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE vault_attempts (scope text PRIMARY KEY, window_start timestamptz NOT NULL, attempts integer NOT NULL);
CREATE TABLE vault_replays (actor_id integer NOT NULL, mfa_version text NOT NULL, time_step bigint NOT NULL, PRIMARY KEY(actor_id,mfa_version,time_step));
CREATE TABLE vault_operations (request_key uuid PRIMARY KEY, actor_id integer NOT NULL, payload_hmac text NOT NULL, hmac_key_id text NOT NULL, record_id uuid NOT NULL, client_id integer NOT NULL, onboarding_id integer NOT NULL, version integer NOT NULL CHECK(version>0), state text NOT NULL CHECK(state IN ('pending','active','confirmed','abandoned')), authority_xid text, authority_main_pin text, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE vault_versions (record_id uuid NOT NULL, version integer NOT NULL, operation_key uuid NOT NULL UNIQUE REFERENCES vault_operations(request_key), client_id integer NOT NULL, onboarding_id integer NOT NULL, envelope jsonb NOT NULL, key_id text NOT NULL, nonce text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(record_id,version),UNIQUE(key_id,nonce));
CREATE TABLE vault_audit (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor_id integer NOT NULL, action text NOT NULL, client_id integer, onboarding_id integer, record_id uuid, version integer, result text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
`;
const expected=['vault_identity','vault_lifecycle','vault_sessions','vault_grants','vault_attempts','vault_replays','vault_operations','vault_versions','vault_audit'].sort();
export function configuration(env){
 if(env.VAULT_PRIME_ENABLED!=='1')fail();
 const sessionEpoch=Number(env.VAULT_PRIME_SESSION_EPOCH);if(!/^[1-9][0-9]{0,11}$/.test(env.VAULT_PRIME_SESSION_EPOCH||'')||!Number.isSafeInteger(sessionEpoch)||sessionEpoch>Math.floor(Date.now()/1000))fail();
 const ring=keyring(env),url=new URL(env.DATABASE_URL_VAULT_PRIME||'invalid');
 if(!['postgres:','postgresql:'].includes(url.protocol)||url.search)fail();
 const file=env.VAULT_PRIME_CA_FILE;if(!file||!file.startsWith('/')||!env.VAULT_PRIME_TARGET_PIN)fail();
 const ca=fs.readFileSync(file);if(createHash('sha256').update(ca).digest('hex')!==env.VAULT_PRIME_CA_SHA256)fail();
 return {ring,sessionEpoch,enabled:true,poolOptions:{connectionString:url.href,ssl:{rejectUnauthorized:true,ca:ca.toString(),servername:url.hostname},max:8,connectionTimeoutMillis:4000,query_timeout:10000,application_name:'App_Prime_JMC/vault'},target:env.VAULT_PRIME_TARGET_PIN,allowInitialize:env.VAULT_PRIME_ALLOW_INITIALIZE==='1'};
}
async function validateSchema(c,legacy=false){
 const required={vault_identity:'singleton namespace schema_version',vault_sessions:'session_hash actor_id expires_at denied',vault_grants:'token_hash session_hash actor_id authority_hash expires_at',vault_attempts:'scope window_start attempts',vault_replays:'actor_id mfa_version time_step',vault_operations:'request_key actor_id payload_hmac hmac_key_id record_id client_id onboarding_id version state authority_xid authority_main_pin created_at',vault_versions:'record_id version operation_key client_id onboarding_id envelope key_id nonce created_at',vault_audit:'id actor_id action client_id onboarding_id record_id version result created_at'};
 if(!legacy)required.vault_lifecycle='singleton session_epoch enabled';
 const columns=(await c.query("SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' ORDER BY ordinal_position")).rows;
 const integers=new Set(['actor_id','client_id','onboarding_id','version','schema_version','attempts']),uuids=new Set(['request_key','record_id','operation_key']),times=new Set(['expires_at','window_start','created_at']);
 for(const col of columns){const expected=integers.has(col.column_name)?'integer':uuids.has(col.column_name)?'uuid':times.has(col.column_name)?'timestamp with time zone':['singleton','denied','enabled'].includes(col.column_name)?'boolean':col.column_name==='envelope'?'jsonb':['id','time_step','session_epoch'].includes(col.column_name)?'bigint':'text';if(col.data_type!==expected)fail();}
 for(const [table,names]of Object.entries(required)){const actual=columns.filter(x=>x.table_name===table).map(x=>x.column_name);if(JSON.stringify(actual)!==JSON.stringify(names.split(' ')))fail();}
 const constraints=(await c.query("SELECT c.relname,k.contype,k.confdeltype,coalesce(f.relname,'') AS foreign_table,ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY v(n,i) JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=v.n ORDER BY v.i) AS columns FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_class f ON f.oid=k.confrelid WHERE n.nspname='public' AND k.contype<>'n'")).rows;
 const keys={vault_identity:[['p','singleton']],vault_sessions:[['p','session_hash']],vault_grants:[['p','token_hash'],['f','session_hash','vault_sessions']],vault_attempts:[['p','scope']],vault_replays:[['p','actor_id,mfa_version,time_step']],vault_operations:[['p','request_key']],vault_versions:[['p','record_id,version'],['u','operation_key'],['u','key_id,nonce'],['f','operation_key','vault_operations']],vault_audit:[['p','id']]};
 if(!legacy)keys.vault_lifecycle=[['p','singleton']];
 for(const [table,checks]of Object.entries(keys)){
  const actual=constraints.filter(x=>x.relname===table&&x.contype!=='c');if(actual.length!==checks.length)fail();
  for(const [type,cols,target='']of checks)if(!actual.some(x=>x.contype===type&&x.columns.join(',')===cols&&x.foreign_table===target&&(type!=='f'||x.confdeltype==='a')))fail();
 }
}
export async function ensureStorage(pool,mainPool,config){
 const c=await pool.connect();
 try{
  await c.query('BEGIN');await c.query('SET LOCAL statement_timeout=10000');await c.query('SELECT pg_advisory_xact_lock(176930415,20261204)');
  const target=(await c.query(identitySql)).rows[0],primary=(await mainPool.query(identitySql)).rows[0];
  if(pin(target)!==config.target||target.cluster===primary.cluster)fail();
  if((await c.query("SELECT 1 FROM pg_namespace WHERE nspname<>'public' AND nspname<>'information_schema' AND nspname !~ '^pg_' UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' LIMIT 1")).rowCount)fail();
  const objects=(await c.query("SELECT n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND c.relkind IN ('r','v','m','f','p') ORDER BY c.relname")).rows;
  if(objects.some(o=>o.nspname!=='public'||!expected.includes(o.relname)))fail();
  if(objects.length===0){if(!config.allowInitialize)fail();await c.query(schema);}
  else{
   const names=objects.map(o=>o.relname).sort();if(JSON.stringify(names)!==JSON.stringify(expected)&&JSON.stringify(names)!==JSON.stringify(expected.filter(n=>n!=='vault_lifecycle')))fail();
   const own=(await c.query('SELECT namespace,schema_version FROM vault_identity WHERE singleton=true')).rows;
   if(own.length!==1||own[0].namespace!==namespace||![1,2].includes(own[0].schema_version))fail();
   if(own[0].schema_version===1){await validateSchema(c,true);await c.query("CREATE TABLE vault_lifecycle(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),session_epoch bigint NOT NULL,enabled boolean NOT NULL);INSERT INTO vault_lifecycle VALUES(true,0,false);ALTER TABLE vault_operations DROP CONSTRAINT vault_operations_state_check;ALTER TABLE vault_operations ADD CONSTRAINT vault_operations_state_check CHECK(state IN ('pending','active','confirmed','abandoned'));UPDATE vault_identity SET schema_version=2");}
   // Every runtime column is exercised before accepting the marker. No repair of unknown schemas.
   await c.query('SELECT s.session_hash,g.authority_hash,a.window_start,r.time_step,o.authority_xid,v.envelope,e.result FROM vault_sessions s LEFT JOIN vault_grants g ON false LEFT JOIN vault_attempts a ON false LEFT JOIN vault_replays r ON false LEFT JOIN vault_operations o ON false LEFT JOIN vault_versions v ON false LEFT JOIN vault_audit e ON false LIMIT 0');
  }
  await validateSchema(c);
  if(config.sessionEpoch){
   const life=(await c.query('SELECT session_epoch,enabled FROM vault_lifecycle WHERE singleton=true FOR UPDATE')).rows[0],current=Number(life.session_epoch);
   if(config.enabled!==false&&(config.sessionEpoch<current||(!life.enabled&&config.sessionEpoch<=current)))fail();
   await c.query('UPDATE vault_lifecycle SET session_epoch=$1,enabled=$2 WHERE singleton=true',[Math.max(current,config.sessionEpoch),config.enabled!==false]);
  }
  await c.query('COMMIT');
 }catch{await c.query('ROLLBACK').catch(()=>{});fail();}finally{c.release();}
}
export function createPool(options){const pool=new pg.Pool(options);pool.on('error',()=>{});return pool;}
