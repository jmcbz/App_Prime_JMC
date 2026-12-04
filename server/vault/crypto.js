import {createCipheriv,createDecipheriv,createHmac,randomBytes,timingSafeEqual,hkdfSync} from 'node:crypto';
export const namespace='App_Prime_JMC/vault-prime/v1';
export function fail(status=503,code='VAULT_UNAVAILABLE'){throw Object.assign(new Error(code),{status,code});}
export function strictObject(value,fields){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!fields.includes(k)))fail(400,'VAULT_INVALID');return value;}
export function validateBundle(value){
 const fields=['label','url','username','password','notes'];strictObject(value,fields);
 if(fields.some(k=>typeof value[k]!=='string'||/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value[k])))fail(400,'VAULT_INVALID');
 const result=Object.fromEntries(fields.map(k=>[k,value[k]]));
 if(Buffer.byteLength(JSON.stringify(result),'utf8')>8192)fail(413,'VAULT_TOO_LARGE');return result;
}
function b64(s,n){if(typeof s!=='string'||!s||!/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s))fail();const b=Buffer.from(s,'base64');if(b.toString('base64')!==s||(n&&b.length!==n))fail();return b;}
export function keyring(env){
 const active=env.VAULT_PRIME_ACTIVE_KEY_ID;if(!/^V[1-9][0-9]{0,3}$/.test(active||''))fail();
 const keys=new Map();for(const [name,value]of Object.entries(env))if(/^VAULT_PRIME_ENCRYPTION_KEY_V[1-9][0-9]{0,3}$/.test(name))keys.set(name.slice('VAULT_PRIME_ENCRYPTION_KEY_'.length),b64(value,32));
 if(!keys.has(active))fail();return {active,keys};
}
function aad(c,key){if(typeof c.id!=='string'||!Number.isSafeInteger(c.client_id)||!Number.isSafeInteger(c.onboarding_id)||!Number.isSafeInteger(c.version))fail();return Buffer.from(JSON.stringify([namespace,c.id,c.client_id,c.onboarding_id,c.version,key]));}
export function encrypt(r,c,bundle){
 const key_id=r.active,nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',r.keys.get(key_id),nonce);cipher.setAAD(aad(c,key_id));
 const ciphertext=Buffer.concat([cipher.update(JSON.stringify(validateBundle(bundle)),'utf8'),cipher.final()]);
 return {format_version:1,key_id,nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
}
export function decrypt(r,c,e){
 try{if(e.format_version!==1||!r.keys.has(e.key_id))fail();const d=createDecipheriv('aes-256-gcm',r.keys.get(e.key_id),b64(e.nonce,12));d.setAAD(aad(c,e.key_id));d.setAuthTag(b64(e.tag,16));const plain=Buffer.concat([d.update(b64(e.ciphertext)),d.final()]);try{return validateBundle(JSON.parse(plain.toString('utf8')));}finally{plain.fill(0);}}
 catch{fail(503,'VAULT_INTEGRITY');}
}
export function digest(r,purpose,value,keyId=r.active){const key=r.keys.get(keyId);if(!key)fail();return createHmac('sha256',Buffer.from(hkdfSync('sha256',key,namespace,purpose,32))).update(value).digest('hex');}
export function equal(a,b){return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));}
