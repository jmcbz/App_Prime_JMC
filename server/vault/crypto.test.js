import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
test('bundle Unicode exact, nonce frais, AAD et tag authentifiés, validation stricte',async()=>{
 const {keyring,encrypt,decrypt,validateBundle}=await import('./crypto.js');
 const keys=keyring({VAULT_PRIME_ACTIVE_KEY_ID:'V1',VAULT_PRIME_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64')});
 const context={id:randomUUID(),client_id:2,onboarding_id:3,version:1};
 const bundle={label:'Équipement 🔐',url:'https://synthetic.invalid/é',username:'élève',password:'  ⛄\n秘密  ',notes:'ligne\nété'};
 const a=encrypt(keys,context,bundle),b=encrypt(keys,context,bundle);
 assert.deepEqual(decrypt(keys,context,a),bundle);assert.notEqual(a.nonce,b.nonce);
 for(const k of ['id','client_id','onboarding_id','version'])assert.throws(()=>decrypt(keys,{...context,[k]:k==='id'?randomUUID():99},a));
 for(const k of ['nonce','tag','ciphertext']){const bytes=Buffer.from(a[k],'base64');bytes[0]^=1;assert.throws(()=>decrypt(keys,context,{...a,[k]:bytes.toString('base64')}));}
 assert.throws(()=>decrypt(keyring({VAULT_PRIME_ACTIVE_KEY_ID:'V1',VAULT_PRIME_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64')}),context,a));
 assert.throws(()=>keyring({}));assert.throws(()=>keyring({VAULT_PRIME_ACTIVE_KEY_ID:'V1',VAULT_PRIME_ENCRYPTION_KEY_V1:'a'.repeat(44)}));
 assert.throws(()=>validateBundle({...bundle,role:'admin'}));assert.throws(()=>validateBundle({...bundle,notes:'é'.repeat(8192)}));
 assert.throws(()=>validateBundle({...bundle,password:'\ud800'}));assert.deepEqual(validateBundle(bundle),bundle);
});
