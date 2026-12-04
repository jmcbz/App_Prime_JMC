export type VaultBundle = {label:string;url:string;username:string;password:string;notes:string};
export type VaultEntry = {id:string;version:number;created_at:string};
export type VaultList = {available:true;editable:boolean;entries:VaultEntry[]};
export type VaultReceipt = {id:string;version:number;requestKey:string};
const base='/api/vault-prime';
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const version=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const messages:Record<string,string>={VAULT_ABANDONED:'Intention abandonnée. Une nouvelle saisie est nécessaire.',VAULT_UNAVAILABLE:'Coffre indisponible : configuration ou connexion non vérifiée.',VAULT_MFA_REQUIRED:'Confirmez votre code MFA récent.',VAULT_MFA_INVALID:'Code invalide ou déjà utilisé. Attendez le prochain code.',VAULT_RATE_LIMIT:'Trop de tentatives. Attendez cinq minutes.',VAULT_IMMUTABLE:'Dossier terminé ou archivé : modification interdite.',VAULT_CONFLICT:'Conflit de version ou de clé de requête.',VAULT_PENDING:'Résultat à vérifier avec la même clé de requête.',VAULT_SESSION:'Session coffre invalide. Reconnectez-vous.',VAULT_NOT_FOUND:'Accès indisponible.',VAULT_INVALID:'Données invalides.',VAULT_INTEGRITY:'Intégrité du coffre non vérifiée.',VAULT_TOO_LARGE:'Limite de taille du coffre dépassée.'};
async function request(path:string,signal:AbortSignal,body?:unknown,grant?:string):Promise<unknown>{
 const response=await fetch(base+path,{method:body===undefined?'GET':'POST',credentials:'include',cache:'no-store',signal,headers:{'Content-Type':'application/json',...(grant?{'X-Vault-Grant':grant}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const value:unknown=await response.json();if(!response.ok)throw new Error(object(value)&&typeof value.error==='string'?messages[value.error]||'Opération coffre refusée.':'Opération coffre refusée.');return value;
}
function receipt(value:unknown):VaultReceipt{if(!object(value)||!uuid(value.id)||!uuid(value.requestKey)||!version(value.version))throw Error('Confirmation coffre invalide; vérifier la même clé.');return {id:value.id,version:value.version,requestKey:value.requestKey};}
export async function listVault(oid:number,signal:AbortSignal):Promise<VaultList>{
 const v=await request(`/onboardings/${oid}`,signal);if(!object(v)||v.available!==true||typeof v.editable!=='boolean'||!Array.isArray(v.entries)||v.entries.length>100)throw Error('Liste coffre invalide.');
 const entries=v.entries.map(e=>{if(!object(e)||!uuid(e.id)||!version(e.version)||typeof e.created_at!=='string')throw Error('Métadonnées coffre invalides.');return {id:e.id,version:e.version,created_at:e.created_at};});return {available:true,editable:v.editable,entries};
}
export async function stepUpVault(code:string,signal:AbortSignal){const v=await request('/step-up',signal,{code});if(!object(v)||typeof v.grant!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(v.grant)||typeof v.expiresAt!=='number'||v.expiresAt<=Date.now()||v.expiresAt>Date.now()+301000)throw Error('Preuve MFA invalide.');return {token:v.grant,expiresAt:v.expiresAt};}
export async function saveVault(oid:number,key:string,bundle:VaultBundle,signal:AbortSignal,target?:VaultEntry,grant?:string){const body={requestKey:key,bundle:{label:bundle.label,url:bundle.url,username:bundle.username,password:bundle.password,notes:bundle.notes},...(target?{expectedVersion:target.version}:{})};return receipt(await request(`/onboardings/${oid}${target?`/${target.id}`:''}`,signal,body,grant));}
export async function abandonVault(oid:number,key:string,signal:AbortSignal){const v=await request(`/onboardings/${oid}/abandon/${key}`,signal,{confirm:true});if(!object(v)||v.abandoned!==true||v.requestKey!==key)throw Error('Abandon non confirmé; conserver la même intention.');return {abandoned:true,requestKey:key};}
export async function reconcileVault(oid:number,key:string,signal:AbortSignal,grant?:string){return receipt(await request(`/onboardings/${oid}/reconcile/${key}`,signal,{},grant));}
export async function revealVault(oid:number,id:string,intent:'view'|'copy'|'edit',signal:AbortSignal,grant:string){
 const v=await request(`/onboardings/${oid}/${id}/reveal`,signal,{intent},grant);
 if(!object(v)||!object(v.bundle)||!version(v.version)||typeof v.expiresAt!=='number'||v.expiresAt<=Date.now())throw Error('Réponse coffre invalide.');const b=v.bundle;
 if(['label','url','username','password','notes'].some(k=>typeof b[k]!=='string')||new TextEncoder().encode(JSON.stringify(b)).length>8192)throw Error('Réponse coffre invalide.');
 return {bundle:{label:b.label as string,url:b.url as string,username:b.username as string,password:b.password as string,notes:b.notes as string},version:v.version,expiresAt:v.expiresAt};
}
