// Real Chromium + built App shell + production vault routes + two disposable PostgreSQL clusters.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import express from 'express';import cookieParser from 'cookie-parser';
import {authenticator} from 'otplib';import pg from 'pg';
import * as db from '../database/index.js';import * as auth from '../auth.js';import {encryptSecret} from '../mfa-service.js';
import {createVaultGateway} from './routes.js';import {ensureStorage,identitySql,pin} from './storage.js';import {keyring} from './crypto.js';
if(process.env.HOME!=='/tmp'||process.env.LAB_VAULT_URL!=='postgresql://postgres@localhost:55433/postgres')throw Error('isolated only');
const driver=await db.initDb(),ca=fs.readFileSync('/tmp/vault-ca.crt'),pool=new pg.Pool({connectionString:process.env.LAB_VAULT_URL,ssl:{rejectUnauthorized:true,ca:ca.toString()}});
const env={NODE_ENV:'test',VAULT_PRIME_ENABLED:'1',DATABASE_URL_VAULT_PRIME:process.env.LAB_VAULT_URL,VAULT_PRIME_CA_FILE:'/tmp/vault-ca.crt',VAULT_PRIME_CA_SHA256:createHash('sha256').update(ca).digest('hex'),VAULT_PRIME_ACTIVE_KEY_ID:'V1',VAULT_PRIME_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64'),VAULT_PRIME_TARGET_PIN:pin((await pool.query(identitySql)).rows[0])};
env.VAULT_PRIME_SESSION_EPOCH=String(Math.floor(Date.now()/1000)-60);
await ensureStorage(pool,driver.pool,{target:env.VAULT_PRIME_TARGET_PIN,allowInitialize:false,ring:keyring(env)});
const user=await db.createUser({email:'browser-'+randomUUID()+'@invalid.test',passwordHash:'synthetic-only',prenom:'Admin',nom:'Navigateur',role:'admin'}),secret=authenticator.generateSecret();await db.upsertMfaPending(user.id,encryptSecret(secret));await db.enableMfa(user.id);
const session=auth.issueSessionToken(user,await db.getMfaByUserId(user.id)),p=await db.createPrime({nom:'Prime navigateur',specialites:[]}),client=await db.createClient({nom:'Client navigateur synthétique',secteur:'Lab',clientType:'ti',primeId:p.id});
const decoded=(await import('jsonwebtoken')).default.verify(session,process.env.JWT_SECRET);
const dossier=await db.createClientOnboarding({client_id:client.id,titre:'Dossier navigateur',statut:'En cours',priorite:'Moyenne'},[],decoded,randomUUID());
const origin='http://localhost:4100';env.VAULT_PRIME_PUBLIC_ORIGIN=origin;
const runtime=spawn(process.execPath,['server/vault/browser-runtime.mjs'],{cwd:'/tmp/build',env:{...process.env,...env,PORT:'4100'},stdio:['ignore',fs.openSync('/out/browser-server.log','w'),fs.openSync('/out/browser-server-error.log','w')]});
for(let i=0;i<100;i++){try{if((await fetch(origin+'/api/health')).status===200)break;}catch{}await new Promise(r=>setTimeout(r,50));}
assert.equal((await fetch(origin+'/api/health')).status,200);
const server={close(done){runtime.once('exit',done);runtime.kill('SIGTERM');}};
const chrome=spawn('/opt/google/chrome/chrome',['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--remote-debugging-port=9222','--user-data-dir=/tmp/chrome-vault','about:blank'],{stdio:['ignore','ignore',fs.openSync('/out/chromium.log','w')]});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let socket,offRuntime;const pending=new Map();let seq=0;
async function send(method,params={}){const id=++seq;return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});}
try{
 let tabs;for(let i=0;i<100;i++){try{tabs=await(await fetch('http://localhost:9222/json')).json();break;}catch{await sleep(100);}}assert.ok(tabs?.[0]);
 socket=new WebSocket(tabs[0].webSocketDebuggerUrl);await new Promise((r,j)=>{socket.onopen=r;socket.onerror=j;});socket.onmessage=event=>{const message=JSON.parse(event.data);if(message.id){const p=pending.get(message.id);pending.delete(message.id);if(message.error)p.reject(Error(message.error.message));else p.resolve(message.result);}else if(message.method==='Page.javascriptDialogOpening'){void send('Page.handleJavaScriptDialog',{accept:true});}};
 const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('browser evaluation failed: '+(r.exceptionDetails.exception?.description?.split('\n')[0]||r.exceptionDetails.text));return r.result?.value;};
 const wait=async(expression,timeout=10000)=>{for(const end=Date.now()+timeout;Date.now()<end;){if(await evaluate(expression))return;await sleep(50);}throw Error('browser wait failed: '+expression);};
 const click=async expression=>{
  await evaluate(`(()=>{const e=${expression};if(!e)throw Error('missing control');e.scrollIntoView({block:'center',behavior:'instant'});return true;})()`);await sleep(100);
  const rect=await evaluate(`(()=>{const e=${expression};const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;if(e.disabled)throw Error('control disabled');if(!e.contains(document.elementFromPoint(x,y)))throw Error('control occluded');return {x,y};})()`);
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:rect.x,y:rect.y});await send('Input.dispatchMouseEvent',{type:'mousePressed',x:rect.x,y:rect.y,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:rect.x,y:rect.y,button:'left',clickCount:1});await sleep(50);
 };
 const btn=text=>`[...document.querySelectorAll('.vault-prime-panel button')].find(e=>e.textContent===${JSON.stringify(text)})`;
 const fill=async(expression,text)=>{await click(expression);await send('Input.insertText',{text});};
 await send('Page.enable');await send('Page.bringToFront');
 await send('Network.enable');await send('Network.setCookie',{name:auth.COOKIE_NAME,value:session,url:origin,httpOnly:true,sameSite:'Lax'});
 await send('Browser.grantPermissions',{origin,permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
 await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:origin+`/procedures/prise-en-charge?dossier=${dossier.id}`});
 await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('0 accès')`);
 console.log('browser: shell and registered dossier loaded');
 await click(btn('Ajouter un accès'));
 await wait(`!!document.querySelector('[name="vault-label"]')`);
 const bundle={label:'Équipement canari navigateur',url:'https://browser-fixture.invalid/secret',username:'browser-user-canari',password:'  BrowserCanari-秘密  ',notes:'Notes sensibles canari navigateur'};
 for(const [key,value]of Object.entries(bundle))await fill(`document.querySelector('[name="vault-${key==='notes'?'memo':key}"]')`,value);
 await click(btn('Enregistrer dans le coffre'));
 console.log('browser: save clicked');
 await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('1 accès') && !document.querySelector('[name="vault-password"]')`);
 assert.equal((await pool.query('SELECT count(*)::integer AS n FROM vault_versions WHERE onboarding_id=$1',[dossier.id])).rows[0].n,1);
 const raw=JSON.stringify((await pool.query('SELECT * FROM vault_versions WHERE onboarding_id=$1',[dossier.id])).rows);for(const value of Object.values(bundle))assert.equal(raw.includes(value),false);
 await send('Page.reload');await sleep(500);await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('1 accès')`);
 console.log('browser: encrypted SQL and masked reload checked');
 assert.equal(await evaluate(`document.body.textContent.includes(${JSON.stringify(bundle.password)})`),false);
 await fill(`document.querySelector('input[aria-label="Code MFA du coffre"]')`,authenticator.generate(secret));await click(btn('Déverrouiller cinq minutes'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('MFA valide encore')`);
 await click(btn('Afficher l’accès'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes(${JSON.stringify(bundle.password)})`);
 await click(btn('Masquer l’accès'));await click(btn('Copier le mot de passe'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('Copié dans le presse-papiers')`);
 console.log('browser: explicit reveal and copy checked');
 assert.equal(await evaluate('navigator.clipboard.readText()'),bundle.password);
 assert.equal((await pool.query("SELECT count(*)::integer AS n FROM vault_audit WHERE onboarding_id=$1 AND action='copy'",[dossier.id])).rows[0].n,1);
 const storage=await evaluate('JSON.stringify({local:{...localStorage},session:{...sessionStorage}})');for(const value of Object.values(bundle))assert.equal(storage.includes(value),false);
 // Exercise the real 30-second client inactivity timer, not a mocked clock.
 await click(btn('Afficher l’accès'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes(${JSON.stringify(bundle.password)})`);await sleep(31500);assert.equal(await evaluate(`document.body.textContent.includes(${JSON.stringify(bundle.password)})`),false);console.log('browser: actual idle timeout passed');
 // Never-arrived write: block only the exact POST URL, wipe the secret, then explicit fenced abandon.
 await click(btn('Ajouter un accès'));await wait(`!!document.querySelector('[name="vault-label"]')`);await fill(`document.querySelector('[name="vault-label"]')`,'synthetic lost draft');
 await send('Network.setBlockedURLs',{urls:[origin+`/api/vault-prime/onboardings/${dossier.id}`]});await click(btn('Enregistrer dans le coffre'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('Résultat à vérifier')`);await send('Network.setBlockedURLs',{urls:[]});
 const abandonedKey=await evaluate("document.querySelector('.vault-prime-panel').textContent.match(/clé ([0-9a-f-]{36})/)[1]");await evaluate("window.dispatchEvent(new Event('focus'));true");await wait(`!document.querySelector('[name="vault-password"]') && !!${btn('Abandonner cette intention absente')}`);await click(btn('Abandonner cette intention absente'));await click(btn('Confirmer l’abandon définitif'));await wait(`!document.querySelector('.vault-prime-panel').textContent.includes('Résultat à vérifier')`);
 const late=await fetch(origin+`/api/vault-prime/onboardings/${dossier.id}`,{method:'POST',headers:{Cookie:auth.COOKIE_NAME+'='+session,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({requestKey:abandonedKey,bundle})});assert.equal(late.status,409);console.log('browser: cleared uncertain draft abandoned; late POST fenced');
 // The true App verification-start path must discard plaintext without touching ordinary fields.
 await evaluate(`window.dispatchEvent(new Event('focus'));true`);await wait(`!document.body.textContent.includes(${JSON.stringify(bundle.password)})`);
 await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('1 accès') && !!document.querySelector('input[aria-label="Code MFA du coffre"]')`);
 await evaluate("document.querySelector('.vault-prime-panel').scrollIntoView({block:'start'});true");
 fs.writeFileSync('/out/browser-desktop.png',Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
 await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await sleep(200);
 assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
 await evaluate("document.querySelector('.vault-prime-panel').scrollIntoView({block:'start'});true");
 fs.writeFileSync('/out/browser-mobile.png',Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
 // Full mobile flow, including keyboard Tab/Enter on the MFA button.
 await fill(`document.querySelector('input[aria-label="Code MFA du coffre"]')`,authenticator.generate(secret));await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});assert.equal(await evaluate('document.activeElement.textContent'),'Déverrouiller cinq minutes');await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('MFA valide encore')`);
 await click(btn('Ajouter un accès'));await wait(`!!document.querySelector('[name="vault-label"]')`);const mobileBundle={...bundle,label:'Mobile synthetic',password:bundle.password+'mobile'};for(const [key,value]of Object.entries(mobileBundle))await fill(`document.querySelector('[name="vault-${key==='notes'?'memo':key}"]')`,value);await click(btn('Enregistrer dans le coffre'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('2 accès')`);
 const ordered=(await pool.query('SELECT record_id,max(created_at) AS latest FROM vault_versions WHERE onboarding_id=$1 GROUP BY record_id ORDER BY record_id',[dossier.id])).rows;assert.equal(ordered.length,2);const newest=[...ordered].sort((a,b)=>new Date(b.latest)-new Date(a.latest))[0].record_id;const mobileIndex=ordered.findIndex(row=>row.record_id===newest);
 const lastBtn=text=>`[...document.querySelectorAll('.vault-prime-panel button')].filter(e=>e.textContent===${JSON.stringify(text)})[${mobileIndex}]`;await click(lastBtn('Afficher l’accès'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes(${JSON.stringify(mobileBundle.password)})`);await click(lastBtn('Masquer l’accès'));await click(lastBtn('Copier le mot de passe'));await wait(`document.querySelector('.vault-prime-panel')?.textContent.includes('Copié dans le presse-papiers')`);assert.equal(await evaluate('navigator.clipboard.readText()'),mobileBundle.password);console.log('browser: full mobile unlock/save/reveal/copy and native keyboard passed');
 // Real PDF/XLSX controls remain ordinary projections after a secret exists and was revealed/copied.
 await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:'/tmp/downloads',eventsEnabled:true});
 await click(`[...document.querySelectorAll('button')].find(e=>e.textContent==='Excel')`);
 for(let i=0;i<100&&!fs.existsSync('/tmp/downloads');i++)await sleep(50);
 await sleep(1500);
 const xlsx=fs.readdirSync('/tmp/downloads').find(n=>n.endsWith('.xlsx'));assert.ok(xlsx);fs.copyFileSync('/tmp/downloads/'+xlsx,'/out/browser-export.xlsx');
 await click(`[...document.querySelectorAll('button')].find(e=>e.textContent==='PDF')`);await sleep(1500);const pdf=fs.readdirSync('/tmp/downloads').find(n=>n.endsWith('.pdf'));assert.ok(pdf);fs.copyFileSync('/tmp/downloads/'+pdf,'/out/browser-export.pdf');
 offRuntime=spawn(process.execPath,['server/vault/browser-runtime.mjs'],{cwd:'/tmp/build',env:{...process.env,...env,PORT:'4101',VAULT_PRIME_ENABLED:'0',DATABASE_URL_VAULT_PRIME:'postgresql://postgres@localhost:1/postgres'},stdio:['ignore',fs.openSync('/out/off-server.log','w'),fs.openSync('/out/off-server-error.log','w')]});
 for(let i=0;i<100;i++){try{if((await fetch('http://localhost:4101/api/health')).status===200)break;}catch{}await sleep(50);}
 assert.equal((await fetch('http://localhost:4101/api/health')).status,200);const cookie={Cookie:auth.COOKIE_NAME+'='+session};assert.equal((await fetch('http://localhost:4101/api/auth/me',{headers:cookie})).status,200);assert.equal((await fetch('http://localhost:4101/api/auth/logout',{method:'POST',headers:{...cookie,Origin:'http://localhost:4101'}})).status,200);assert.equal((await fetch(origin+`/api/vault-prime/onboardings/${dossier.id}`,{headers:cookie})).status,401);console.log('browser: real OFF vault outage health/me/logout work, old JWT cannot reopen ON vault');
 console.log('PASS desktop/mobile: save -> PG encrypted -> reload masked -> MFA -> explicit reveal/copy -> real clipboard -> focus wipe; browser storage free of secret canaries; ordinary PDF/XLSX downloaded');
}catch(e){if(socket)try{fs.writeFileSync('/out/browser-failure.png',Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));}catch{}console.error(e.message);process.exitCode=1;}finally{if(socket)socket.close();if(offRuntime&&offRuntime.exitCode===null)await new Promise(r=>{offRuntime.once('exit',r);offRuntime.kill('SIGTERM');});if(chrome.exitCode===null)await new Promise(r=>{chrome.once('exit',r);chrome.kill('SIGTERM');});await new Promise(r=>server.close(r));await pool.end();await driver.pool.end();}
