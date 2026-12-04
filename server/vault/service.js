import express from 'express';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {authenticator} from 'otplib';
import {currentSessionActor,mfaVersion} from '../session-policy.js';
import {decryptSecret} from '../mfa-service.js';
import {provenClientSql} from '../database/client-onboardings.js';
import {identitySql,pin} from './storage.js';
import {fail,strictObject,validateBundle,encrypt,decrypt,digest,equal} from './crypto.js';

const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const hash=v=>createHash('sha256').update(v).digest('hex');
const safeCodes=new Set(['VAULT_INVALID','VAULT_TOO_LARGE','VAULT_UNAVAILABLE','VAULT_INTEGRITY','VAULT_NOT_FOUND','VAULT_IMMUTABLE','VAULT_CONFLICT','VAULT_MFA_REQUIRED','VAULT_MFA_INVALID','VAULT_RATE_LIMIT','VAULT_SESSION','VAULT_PENDING','VAULT_ABANDONED']);
export function createVaultService({driver,pool,ring,sessionEpoch=0}){
 const router=express.Router();
 async function audit(c,actor,action,scope={},result='ok'){
  await c.query('INSERT INTO vault_audit(actor_id,action,client_id,onboarding_id,record_id,version,result) VALUES ($1,$2,$3,$4,$5,$6,$7)',[actor.sub,action,scope.client_id??null,scope.onboarding_id??null,scope.id??null,scope.version??null,result]);
 }
 async function authority(req,oid,mutation,fn){
  if(driver.kind!=='pg')fail();
  if(!req.vaultSessionHash||!uuid(req.auth?.jti))fail(401,'VAULT_SESSION');
  const c=await driver.pool.connect();let lost=false;
  const onError=()=>{lost=true;};c.on('error',onError);
  try{
   await c.query('BEGIN');await c.query("SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='8s'; SET LOCAL idle_in_transaction_session_timeout='15s'");
   await c.query('SELECT pg_advisory_xact_lock_shared(176930415,20261120)');
   const user=(await c.query('SELECT id,email,role,is_active,password_hash,vault_session_version FROM users WHERE id=$1 FOR SHARE',[req.auth.sub])).rows[0];
   const mfa=(await c.query('SELECT mfa_enabled,secret_encrypted,pending_setup FROM user_mfa WHERE user_id=$1 FOR SHARE',[req.auth.sub])).rows[0];
   const actor=currentSessionActor(req.auth,user,mfa);
   if(!actor||req.auth.vaultSessionVersion!==user.vault_session_version||(sessionEpoch&&(!Number.isSafeInteger(actor.iat)||actor.iat<=sessionEpoch)))fail(401,'VAULT_SESSION');if(actor.role!=='admin')fail(404,'VAULT_NOT_FOUND');
   let scope={};
   if(oid!==null){
    if(!/^[1-9][0-9]{0,9}$/.test(String(oid)))fail(404,'VAULT_NOT_FOUND');
    const initial=(await c.query('SELECT client_id FROM client_onboardings WHERE id=$1',[oid])).rows[0];if(!initial)fail(404,'VAULT_NOT_FOUND');
    const client=(await c.query('SELECT id,prime_id FROM clients WHERE id=$1 FOR SHARE',[initial.client_id])).rows[0];
    if(!client||(await c.query('SELECT id FROM primes WHERE id=$1 FOR SHARE',[client.prime_id])).rowCount!==1)fail(404,'VAULT_NOT_FOUND');
    const o=(await c.query('SELECT id,client_id,archived,statut FROM client_onboardings WHERE id=$1 FOR SHARE',[oid])).rows[0];
    if(!o||o.client_id!==client.id||(await c.query(`SELECT 1 FROM client_onboardings o WHERE o.id=$1 AND ${provenClientSql(true)}`,[oid])).rowCount!==1)fail(404,'VAULT_NOT_FOUND');
    if(mutation&&(o.archived||o.statut==='Fait'))fail(409,'VAULT_IMMUTABLE');
    scope={client_id:client.id,onboarding_id:o.id,editable:!o.archived&&o.statut!=='Fait'};
   }
   const guard=async()=>{if(lost||!currentSessionActor(req.auth,user,mfa))fail(401,'VAULT_SESSION');await c.query('SELECT 1');if(lost)fail();};
   const authHash=digest(ring,'authority',JSON.stringify([actor.sub,actor.mfaVersion,user.password_hash,sessionEpoch,user.vault_session_version]));
   req.vaultScope=scope;
   const mainPin=pin((await c.query(identitySql)).rows[0]);
   const context={c,actor,mfa,scope,guard,authHash,mainPin};const result=await fn(context);
   await guard();await c.query('COMMIT');return result;
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.removeListener('error',onError);c.release(lost);}
 }
 async function vaultTx(req,ctx,fn){
  const v=await pool.connect();
  try{
   await v.query('BEGIN');await v.query("SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='8s'");
   const life=(await v.query('SELECT session_epoch,enabled FROM vault_lifecycle WHERE singleton=true FOR SHARE')).rows[0];
   if(sessionEpoch&&(!life.enabled||Number(life.session_epoch)!==sessionEpoch))fail(401,'VAULT_SESSION');
   if(ctx.scope.onboarding_id)await v.query('SELECT pg_advisory_xact_lock(176930415,$1)',[ctx.scope.onboarding_id]);
   await v.query('INSERT INTO vault_sessions(session_hash,actor_id,expires_at) VALUES ($1,$2,to_timestamp($3)) ON CONFLICT DO NOTHING',[req.vaultSessionHash,ctx.actor.sub,ctx.actor.exp]);
   const session=(await v.query('SELECT actor_id,denied FROM vault_sessions WHERE session_hash=$1 FOR UPDATE',[req.vaultSessionHash])).rows[0];
   await ctx.guard();
   if(!session||session.denied||session.actor_id!==ctx.actor.sub)fail(401,'VAULT_SESSION');
   const result=await fn(v);await ctx.guard();await v.query('COMMIT');return result;
  }catch(e){await v.query('ROLLBACK').catch(()=>{});throw e;}finally{v.release();}
 }
 async function granted(v,req,ctx){
  const raw=req.get('x-vault-grant');if(typeof raw!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(raw))fail(403,'VAULT_MFA_REQUIRED');
  const g=(await v.query('SELECT expires_at FROM vault_grants WHERE token_hash=$1 AND session_hash=$2 AND actor_id=$3 AND authority_hash=$4 AND expires_at>clock_timestamp() FOR SHARE',[hash(raw),req.vaultSessionHash,ctx.actor.sub,ctx.authHash])).rows[0];
  if(!g||new Date(g.expires_at).getTime()<=Date.now())fail(403,'VAULT_MFA_REQUIRED');return new Date(g.expires_at).getTime();
 }
 async function committed(ctx,op){
  if(!['active','confirmed'].includes(op.state)||op.authority_main_pin!==ctx.mainPin||!op.authority_xid)return false;
  if(op.state==='confirmed')return true;
  // An activation committed only in the vault is NOT authoritative. Unknown/aged XIDs fail closed.
  const r=await ctx.c.query('SELECT pg_xact_status($1::xid8) AS status',[op.authority_xid]);return r.rows[0]?.status==='committed';
 }
 async function versions(v,ctx,id=null){
  const args=[ctx.scope.client_id,ctx.scope.onboarding_id];if(id)args.push(id);
  const r=await v.query(`SELECT o.state,o.authority_xid,o.authority_main_pin,o.request_key,v.record_id AS id,v.version,v.client_id,v.onboarding_id,v.envelope,v.created_at FROM vault_versions v JOIN vault_operations o ON o.request_key=v.operation_key WHERE v.client_id=$1 AND v.onboarding_id=$2 ${id?'AND v.record_id=$3':''} ORDER BY v.record_id,v.version DESC LIMIT 1001`,args);
  if(r.rows.length>1000)fail(413,'VAULT_TOO_LARGE');const result=new Map();
  for(const row of r.rows)if(row.state==='confirmed'&&!result.has(row.id)&&await committed(ctx,row))result.set(row.id,row);
  if(result.size>100)fail(413,'VAULT_TOO_LARGE');return [...result.values()];
 }
 const metadata=r=>({id:r.id,version:r.version,created_at:r.created_at});
 function wrap(fn){return async(req,res)=>{
  res.set({'Cache-Control':'no-store, private','Pragma':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
  try{if(req.auth?.role!=='admin')fail(404,'VAULT_NOT_FOUND');await fn(req,res);}catch(e){
   const code=safeCodes.has(e?.code)?e.code:'VAULT_UNAVAILABLE';const status=safeCodes.has(e?.code)?e.status:503;
   if(req.auth?.sub)await audit(pool,req.auth,'denied',{...req.vaultScope,...(uuid(req.params.id)?{id:req.params.id}:{})},code).catch(()=>{});
   if(!res.headersSent)res.status(status).json({error:code});
  }
 };}
 router.get('/onboardings/:oid',wrap(async(req,res)=>authority(req,req.params.oid,false,async ctx=>{
  const result=await vaultTx(req,ctx,async v=>{const entries=(await versions(v,ctx)).map(metadata);await audit(v,ctx.actor,'metadata',ctx.scope);return {available:true,editable:ctx.scope.editable,entries};});
  await ctx.guard();res.json(result);
 })));
 router.post('/step-up',wrap(async(req,res)=>{
  strictObject(req.body,['code']);if(typeof req.body.code!=='string'||!/^\d{6}$/.test(req.body.code))fail(400,'VAULT_INVALID');
  await authority(req,null,false,async ctx=>{
   const result=await vaultTx(req,ctx,async v=>{
    const now=Date.now(),scopes=[`actor:${ctx.actor.sub}`,`ip:${hash(req.socket.remoteAddress||'unknown')}`];let limited=false;
    for(const scope of scopes){const r=await v.query("INSERT INTO vault_attempts(scope,window_start,attempts) VALUES ($1,clock_timestamp(),1) ON CONFLICT(scope) DO UPDATE SET attempts=CASE WHEN vault_attempts.window_start<clock_timestamp()-interval '5 minutes' THEN 1 ELSE vault_attempts.attempts+1 END,window_start=CASE WHEN vault_attempts.window_start<clock_timestamp()-interval '5 minutes' THEN clock_timestamp() ELSE vault_attempts.window_start END RETURNING attempts",[scope]);if(r.rows[0].attempts>(scope.startsWith('actor')?5:30))limited=true;}
    let step=null;
    if(!limited&&!ctx.mfa.pending_setup){
     try{const verifier=authenticator.clone();verifier.options={window:1};const delta=verifier.checkDelta(req.body.code,decryptSecret(ctx.mfa.secret_encrypted));if(Number.isInteger(delta))step=Math.floor(now/30000)+delta;}catch{/* no setup, no secret-bearing errors */}
    }
    if(step!==null){const replay=await v.query('INSERT INTO vault_replays(actor_id,mfa_version,time_step) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[ctx.actor.sub,mfaVersion(ctx.mfa),step]);if(replay.rowCount!==1)step=null;}
    if(limited||step===null){const error=limited?'VAULT_RATE_LIMIT':'VAULT_MFA_INVALID';await audit(v,ctx.actor,'step-up',{},error);return {error,status:limited?429:403};}
    const grant=randomBytes(32).toString('base64url'),expiresAt=Math.min(now+300000,ctx.actor.exp*1000);
    await v.query('INSERT INTO vault_grants(token_hash,session_hash,actor_id,authority_hash,expires_at) VALUES ($1,$2,$3,$4,to_timestamp($5/1000.0))',[hash(grant),req.vaultSessionHash,ctx.actor.sub,ctx.authHash,expiresAt]);
    await audit(v,ctx.actor,'step-up');return {grant,expiresAt};
   });await ctx.guard();res.status(result.status||200).json(result);
  });
 }));
 async function save(req,res,id=null){
  strictObject(req.body,id?['requestKey','expectedVersion','bundle']:['requestKey','bundle']);
  if(!uuid(req.body.requestKey)||(id&&!uuid(id))||(id&&(!Number.isSafeInteger(req.body.expectedVersion)||req.body.expectedVersion<1)))fail(400,'VAULT_INVALID');
  const bundle=validateBundle(req.body.bundle),key=req.body.requestKey;
  const result=await authority(req,req.params.oid,true,async ctx=>{
   // Stage encrypted immutable material first. It is unreadable until authority XID is committed.
   const operation=await vaultTx(req,ctx,async v=>{
    const payload=JSON.stringify([ctx.scope.client_id,ctx.scope.onboarding_id,id,req.body.expectedVersion??null,bundle]);
    if(id)await granted(v,req,ctx);
    await v.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7624))',[key]);
    const old=(await v.query('SELECT * FROM vault_operations WHERE request_key=$1 FOR UPDATE',[key])).rows[0];
    if(old?.state==='abandoned')fail(409,'VAULT_ABANDONED');
    if(old){if(old.actor_id!==ctx.actor.sub||!equal(old.payload_hmac,digest(ring,'idempotency',payload,old.hmac_key_id)))fail(409,'VAULT_CONFLICT');return old;}
    const capacity=(await v.query('SELECT count(*)::integer AS versions,count(DISTINCT record_id)::integer AS records FROM vault_versions WHERE client_id=$1 AND onboarding_id=$2',[ctx.scope.client_id,ctx.scope.onboarding_id])).rows[0];
    if(capacity.versions>=1000||(!id&&capacity.records>=100))fail(413,'VAULT_TOO_LARGE');
    let version=1,recordId=randomUUID();
    if(id){
     await granted(v,req,ctx);const current=(await versions(v,ctx,id))[0];if(!current)fail(404,'VAULT_NOT_FOUND');if(current.version!==req.body.expectedVersion)fail(409,'VAULT_CONFLICT');version=current.version+1;recordId=id;
     if((await v.query('SELECT 1 FROM vault_versions WHERE record_id=$1 AND version>$2',[id,current.version])).rowCount)fail(409,'VAULT_PENDING');
    }
    const record={id:recordId,version,client_id:ctx.scope.client_id,onboarding_id:ctx.scope.onboarding_id},envelope=encrypt(ring,record,bundle);
    const op=(await v.query("INSERT INTO vault_operations(request_key,actor_id,payload_hmac,hmac_key_id,record_id,client_id,onboarding_id,version,state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending') RETURNING *",[key,ctx.actor.sub,digest(ring,'idempotency',payload),ring.active,recordId,record.client_id,record.onboarding_id,version])).rows[0];
    await v.query('INSERT INTO vault_versions(record_id,version,operation_key,client_id,onboarding_id,envelope,key_id,nonce) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',[recordId,version,key,record.client_id,record.onboarding_id,envelope,envelope.key_id,envelope.nonce]);
    await audit(v,ctx.actor,'prepare',record);return op;
   });
   if(!await committed(ctx,operation))await activate(req,ctx,operation);
   return {id:operation.record_id,version:operation.version,requestKey:key};
  });
  // Fresh authority and durable primary COMMIT evidence, never a success on an uncertain connection.
  await authority(req,req.params.oid,false,async ctx=>{
   await confirm(req,ctx,key);
   await ctx.guard();res.json(result);
  });
 }
 async function activate(req,ctx,op){
  const xid=(await ctx.c.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
  await vaultTx(req,ctx,async v=>{
   const locked=(await v.query('SELECT * FROM vault_operations WHERE request_key=$1 FOR UPDATE',[op.request_key])).rows[0];
   if(await committed(ctx,locked))return;
   if(locked.actor_id!==ctx.actor.sub||locked.onboarding_id!==ctx.scope.onboarding_id||locked.client_id!==ctx.scope.client_id)fail(404,'VAULT_NOT_FOUND');
   if(locked.authority_main_pin&&locked.authority_main_pin!==ctx.mainPin)fail(409,'VAULT_PENDING');
   await v.query("UPDATE vault_operations SET state='active',authority_xid=$2,authority_main_pin=$3 WHERE request_key=$1",[op.request_key,xid,ctx.mainPin]);
   await audit(v,ctx.actor,op.version===1?'create':'update',{...ctx.scope,id:op.record_id,version:op.version});
  });
 }
 async function confirm(req,ctx,key){
  await vaultTx(req,ctx,async v=>{
   const op=(await v.query('SELECT * FROM vault_operations WHERE request_key=$1 FOR UPDATE',[key])).rows[0];
   if(!op||op.actor_id!==ctx.actor.sub||op.client_id!==ctx.scope.client_id||op.onboarding_id!==ctx.scope.onboarding_id||!await committed(ctx,op))fail(409,'VAULT_PENDING');
   if(op.state!=='confirmed'){
    await v.query("UPDATE vault_operations SET state='confirmed' WHERE request_key=$1",[key]);
    await audit(v,ctx.actor,'confirmed',{...ctx.scope,id:op.record_id,version:op.version});
   }
  });
 }
 router.post('/onboardings/:oid',wrap((req,res)=>save(req,res)));
 router.post('/onboardings/:oid/:id',wrap((req,res)=>save(req,res,req.params.id)));
 router.post('/onboardings/:oid/reconcile/:key',wrap(async(req,res)=>{
  strictObject(req.body,[]);if(!uuid(req.params.key))fail(400,'VAULT_INVALID');
  const result=await authority(req,req.params.oid,false,async ctx=>{
   const op=(await pool.query('SELECT * FROM vault_operations WHERE request_key=$1',[req.params.key])).rows[0];
   if(!op||op.actor_id!==ctx.actor.sub||op.client_id!==ctx.scope.client_id||op.onboarding_id!==ctx.scope.onboarding_id)fail(404,'VAULT_NOT_FOUND');
   if(!await committed(ctx,op)){
    if(!ctx.scope.editable)fail(409,'VAULT_IMMUTABLE');
    if(op.version>1)await vaultTx(req,ctx,v=>granted(v,req,ctx));
    await activate(req,ctx,op);
   }
   return {id:op.record_id,version:op.version,requestKey:op.request_key};
  });
  await authority(req,req.params.oid,false,async ctx=>{await confirm(req,ctx,result.requestKey);await ctx.guard();res.json(result);});
 }));
 // Exact-key negative reconciliation and permanent fencing share the write's global key lock.
 router.post('/onboardings/:oid/abandon/:key',wrap(async(req,res)=>{
  strictObject(req.body,['confirm']);if(req.body.confirm!==true||!uuid(req.params.key))fail(400,'VAULT_INVALID');
  await authority(req,req.params.oid,false,async ctx=>{
   await vaultTx(req,ctx,async v=>{
    const key=req.params.key;await v.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7624))',[key]);
    const old=(await v.query('SELECT * FROM vault_operations WHERE request_key=$1 FOR UPDATE',[key])).rows[0];
    if(old){if(old.actor_id!==ctx.actor.sub||old.client_id!==ctx.scope.client_id||old.onboarding_id!==ctx.scope.onboarding_id)fail(409,'VAULT_CONFLICT');if(old.state!=='abandoned')fail(409,'VAULT_PENDING');return;}
    await v.query("INSERT INTO vault_operations(request_key,actor_id,payload_hmac,hmac_key_id,record_id,client_id,onboarding_id,version,state) VALUES($1,$2,'abandoned',$3,$4,$5,$6,1,'abandoned')",[key,ctx.actor.sub,ring.active,randomUUID(),ctx.scope.client_id,ctx.scope.onboarding_id]);
    await audit(v,ctx.actor,'abandoned',ctx.scope);
   });await ctx.guard();res.json({abandoned:true,requestKey:req.params.key});
  });
 }));
 router.post('/onboardings/:oid/:id/reveal',wrap(async(req,res)=>{
  strictObject(req.body,['intent']);if(!uuid(req.params.id)||!['view','copy','edit'].includes(req.body.intent))fail(400,'VAULT_INVALID');
  await authority(req,req.params.oid,false,async ctx=>{
   let plain;const result=await vaultTx(req,ctx,async v=>{
    const expiresAt=await granted(v,req,ctx),record=(await versions(v,ctx,req.params.id))[0];if(!record)fail(404,'VAULT_NOT_FOUND');
    if(req.body.intent==='edit'&&!ctx.scope.editable)fail(409,'VAULT_IMMUTABLE');
    plain=decrypt(ring,record,record.envelope);await granted(v,req,ctx);await audit(v,ctx.actor,req.body.intent,record);return {expiresAt,version:record.version};
   });
   await ctx.guard();if(Date.now()>=result.expiresAt)fail(403,'VAULT_MFA_REQUIRED');res.json({...result,bundle:plain});plain=null;
  });
 }));
 router.get('/onboardings/:oid/audit',wrap(async(req,res)=>authority(req,req.params.oid,false,async ctx=>{
  const rows=await vaultTx(req,ctx,async v=>{await audit(v,ctx.actor,'audit',ctx.scope);return (await v.query('SELECT id,actor_id,action,record_id,version,result,created_at FROM vault_audit WHERE client_id=$1 AND onboarding_id=$2 ORDER BY id DESC LIMIT 100',[ctx.scope.client_id,ctx.scope.onboarding_id])).rows;});await ctx.guard();res.json({entries:rows});
 })));
 async function denySession(sessionHash,actor){
  await pool.query('INSERT INTO vault_sessions(session_hash,actor_id,expires_at,denied) VALUES ($1,$2,to_timestamp($3),true) ON CONFLICT(session_hash) DO UPDATE SET denied=true',[sessionHash,actor.sub,actor.exp]);
  await pool.query('DELETE FROM vault_grants WHERE session_hash=$1',[sessionHash]);
 }
 async function noteDisabled(){await pool.query('UPDATE vault_lifecycle SET enabled=false WHERE singleton=true AND session_epoch=$1',[sessionEpoch]);}
 return {router,denySession,noteDisabled};
}
