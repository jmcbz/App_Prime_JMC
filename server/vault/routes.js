import express from 'express';
import jwt from 'jsonwebtoken';
import {createHash} from 'node:crypto';
import {getJwtSecret} from '../session-policy.js';
import {readToken,requireAuth} from '../auth.js';
import {initDb,revokeVaultUserSessions,revokeAllVaultSessionsForDisabledActivation} from '../database/index.js';
import {configuration,createPool,ensureStorage} from './storage.js';
import {createVaultService} from './service.js';

// No production key, connection, migration or bootstrap at application startup.
export function createVaultGateway(env=process.env){
 const router=express.Router();let ready=null;
 const getService=()=>{
  if(!ready)ready=(async()=>{
   let pool;
   try{const config=configuration({...env,VAULT_PRIME_ENABLED:'1'}),driver=await initDb();config.enabled=env.VAULT_PRIME_ENABLED==='1';if(driver.kind!=='pg')throw Error();pool=createPool(config.poolOptions);await ensureStorage(pool,driver.pool,config);return createVaultService({driver,pool,ring:config.ring,sessionEpoch:config.sessionEpoch});}
   catch{if(pool)await pool.end().catch(()=>{});throw Error('VAULT_UNAVAILABLE');}
  })().catch(e=>{ready=null;throw e;});
  return ready;
 };
 router.use((req,res,next)=>{
  res.set({'Cache-Control':'no-store, private','Pragma':'no-cache','Referrer-Policy':'no-referrer'});
  if(env.NODE_ENV==='production'){
   const secure=req.socket.encrypted||(env.VAULT_PRIME_TRUST_PROXY==='1'&&req.get('x-forwarded-proto')==='https');
   if(!secure)return res.status(503).json({error:'VAULT_UNAVAILABLE'});
  }
  if(!['GET','HEAD'].includes(req.method)){
   const expected=env.VAULT_PRIME_PUBLIC_ORIGIN||env.FRONTEND_URL;
   if(!expected||req.get('origin')!==expected)return res.status(403).json({error:'VAULT_ORIGIN'});
  }
  next();
 });
 router.use(express.json({limit:'12kb',strict:true}));
 router.use((e,req,res,next)=>{if(e)return res.status(e.type==='entity.too.large'?413:400).json({error:'VAULT_INVALID'});next();});
 router.use(requireAuth);
 router.use(async(req,res,next)=>{
  if(req.auth.role!=='admin')return res.status(404).json({error:'VAULT_NOT_FOUND'});
  try{const service=await getService();if(env.VAULT_PRIME_ENABLED!=='1'){await service.noteDisabled();return res.status(503).json({error:'VAULT_UNAVAILABLE'});}return service.router(req,res,next);}catch{return res.status(503).json({error:'VAULT_UNAVAILABLE'});}
 });
 async function logout(req){
  const token=readToken(req);if(!token)return;
  let actor;try{actor=jwt.verify(token,getJwtSecret());}catch{return;}
  if(actor.purpose!=='session'||!actor.sub||!actor.exp)return;
  // Refuse a misleading successful logout when the vault denial cannot be persisted.
  await initDb();await revokeVaultUserSessions(actor.sub);
  try{const service=await getService();if(env.VAULT_PRIME_ENABLED!=='1')await service.noteDisabled();await service.denySession(createHash('sha256').update(token).digest('hex'),actor);}
  catch(e){if(env.VAULT_PRIME_ENABLED==='1')throw e;}
 }
 async function initializeLifecycle(){if(env.VAULT_PRIME_ENABLED!=='1'&&env.DATABASE_URL_VAULT_PRIME){await initDb();await revokeAllVaultSessionsForDisabledActivation();}}
 return {router,logout,initializeLifecycle};
}
