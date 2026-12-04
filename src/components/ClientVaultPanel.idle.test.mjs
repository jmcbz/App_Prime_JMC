import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {Simulate} from 'react-dom/test-utils';
import {JSDOM} from 'jsdom';
import {build} from 'esbuild';
import {writeFileSync} from 'node:fs';

// Real component and real 31.5 s wait. API/auth are synthetic; abort is deliberately ignored
// by delayed responses to model already-accepted/buffered responses, not a backend lease defect.
const output='/tmp/vault-idle-panel.mjs';
const listeners=new Set();
globalThis.__idleAuth={user:{id:1,role:'admin'},verified:true,loading:false,verificationEpoch:0,onVerificationStart:fn=>{listeners.add(fn);return()=>listeners.delete(fn);}};
await build({entryPoints:[new URL('./ClientVaultPanel.tsx',import.meta.url).pathname],outfile:output,bundle:true,format:'esm',platform:'node',packages:'external',jsx:'automatic',plugins:[{name:'auth',setup(p){p.onResolve({filter:/context\/AuthContext$/},()=>({path:'auth',namespace:'fixture'}));p.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const useAuth=()=>globalThis.__idleAuth;',loader:'js'}));}}]});
const Panel=(await import(output)).default;
test('idle fence rejects late view/edit/copy/unlock, retains pending UUID and accepts metadata resolutions',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'https://fixture.invalid'});
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const copied=[],delayed=new Map(),signals=new Map(),keys=new Map(),guards=new Map();
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async value=>{copied.push(value);}}}});
 const bundle={label:'IDLE_LABEL_ONLY_CANARY',url:'https://idle-only.invalid',username:'IDLE_USER_ONLY_CANARY',password:'IDLE_PASSWORD_ONLY_CANARY',notes:'IDLE_NOTES_ONLY_CANARY'};
 const id=i=>`0000000${i}-1111-4111-8111-111111111111`;
 const response=value=>({ok:true,json:async()=>value});
 const hold=(i,options,value)=>new Promise(resolve=>{signals.set(i,options.signal);delayed.set(i,()=>resolve(response(value())));});
 globalThis.fetch=async(path,options)=>{
  if(path.endsWith('/step-up')){const code=JSON.parse(options.body).code;const proof=()=>({grant:'g'.repeat(43),expiresAt:Date.now()+240000});return code==='777777'?hold(7,options,proof):response(proof());}
  const i=Number(path.match(/onboardings\/(\d+)/)[1]);
  if(path.endsWith('/reveal'))return hold(i,options,()=>({bundle,version:1,expiresAt:Date.now()+180000}));
  if(path.includes('/reconcile/')){const receipt=()=>({id:id(i),version:1,requestKey:keys.get(i)});return i===6?hold(i,options,receipt):response(receipt());}
  if(options.method==='POST'){
   keys.set(i,JSON.parse(options.body).requestKey);
   if(i===4)return hold(i,options,()=>({id:id(i),version:1,requestKey:keys.get(i)}));
   throw Error('Synthetic response lost; no plaintext recovery');
  }
  return response({available:true,editable:true,entries:[{id:id(i),version:1,created_at:'2026-12-04'}]});
 };
 const root=createRoot(document.getElementById('root'));
 const tick=()=>act(async()=>{await new Promise(r=>setTimeout(r,0));});
 const panel=i=>document.querySelectorAll('.vault-prime-panel')[i-1];
 const button=(i,text)=>[...panel(i).querySelectorAll('button')].find(b=>b.textContent===text);
 const click=(i,text)=>act(async()=>{const b=button(i,text);assert.ok(b&&!b.disabled,text);b.click();});
 await act(async()=>root.render(React.createElement(React.Fragment,null,...Array.from({length:7},(_,j)=>React.createElement(Panel,{key:j,onboardingId:j+1,onGuardChange:g=>guards.set(j+1,g)})))));await tick();
 for(const i of [1,2,3,7]){
  await act(async()=>Simulate.change(panel(i).querySelector('input[aria-label="Code MFA du coffre"]'),{target:{value:String(i).repeat(6)}}));
  await click(i,'Déverrouiller cinq minutes');await tick();
 }
 for(const [i,label]of [[1,'Afficher l’accès'],[2,'Modifier l’accès'],[3,'Copier le mot de passe']]){await click(i,label);await tick();}
 for(const i of [4,5,6]){
  await click(i,'Ajouter un accès');await tick();
  await act(async()=>Simulate.change(panel(i).querySelector('[name="vault-password"]'),{target:{value:bundle.password}}));
  await click(i,'Enregistrer dans le coffre');await tick();assert.ok(keys.get(i));
 }
 await click(6,'Vérifier la même opération');await tick();
 const pendingBefore=Object.fromEntries([4,5,6].map(i=>[i,keys.get(i)]));
 const started=Date.now();await act(async()=>{await new Promise(r=>setTimeout(r,31500));});
 for(const i of [1,2,3,7])assert.equal(signals.get(i).aborted,true,`sensitive ${i} aborted at idle`);
 for(const i of [4,6])assert.equal(signals.get(i).aborted,false,`metadata ${i} not cancelled by idle`);
 for(const i of [4,5,6]){assert.ok(panel(i).textContent.includes(pendingBefore[i]),`pending UUID ${i} preserved`);assert.equal(guards.get(i).busy,true);}
 for(const i of [1,2,3,7,4,6])await act(async()=>delayed.get(i)());await tick();
 for(const value of Object.values(bundle)){
  assert.equal(document.body.textContent.includes(value),false);
  assert.equal(document.body.innerHTML.includes(value),false);
  assert.equal([...document.querySelectorAll('input,textarea')].some(e=>e.value.includes(value)),false);
 }
 assert.deepEqual(copied,[]);assert.equal(document.body.textContent.includes('MFA valide encore'),false);
 for(const i of [4,6])assert.equal(panel(i).textContent.includes('Résultat à vérifier'),false,`metadata ${i} resolved after idle`);
 assert.ok(panel(5).textContent.includes(pendingBefore[5]));
 await click(5,'Vérifier la même opération');await tick();assert.equal(panel(5).textContent.includes('Résultat à vérifier'),false);
 const result={passed:true,elapsed_ms:Date.now()-started,late_sensitive_intents:['view','edit','copy','unlock'],clipboard_writes:copied.length,dom_value_or_attribute_secret_restored:false,pending_uuid_preserved:true,metadata_save_and_reconcile_survive_idle:true,real_network:false,synthetic_only:true};
 writeFileSync('/out/idle-regression-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 await act(async()=>root.unmount());dom.window.close();
});
