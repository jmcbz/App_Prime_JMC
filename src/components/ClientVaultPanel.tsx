import {useCallback,useEffect,useRef,useState} from 'react';
import {useAuth} from '../context/AuthContext';
import {abandonVault,listVault,reconcileVault,revealVault,saveVault,stepUpVault,type VaultBundle,type VaultEntry,type VaultList} from '../services/clientVaultService';
const empty=():VaultBundle=>({label:'',url:'',username:'',password:'',notes:''});
const labels:Record<keyof VaultBundle,string>={label:'Service ou équipement',url:'URL',username:'Identifiant',password:'Mot de passe',notes:'Notes sensibles'};
const inputStyle='mt-1 w-full rounded-lg border border-white/20 bg-bz-dark px-3 py-2 text-white focus:border-titan-cyan';
const buttonStyle='rounded-lg border border-white/20 px-3 py-2 text-sm text-white focus:outline focus:outline-2 focus:outline-titan-cyan disabled:opacity-40';
type Guard={busy:boolean;dirty:boolean};
type Intent={key:string;target?:VaultEntry};
export default function ClientVaultPanel({onboardingId,onGuardChange}:{onboardingId?:number;onGuardChange?:(guard:Guard)=>void}){
 const auth=useAuth();
 const [list,setList]=useState<VaultList|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[code,setCode]=useState('');
 const [form,setForm]=useState<VaultBundle|null>(null),[target,setTarget]=useState<VaultEntry|undefined>(),[revealed,setRevealed]=useState<{id:string;bundle:VaultBundle}|null>(null);
 const [pending,setPending]=useState<Intent|null>(null),[unlockedUntil,setUnlockedUntil]=useState(0),[clock,setClock]=useState(Date.now());
 const [confirmAbandon,setConfirmAbandon]=useState(false);
 const generation=useRef(0),controller=useRef(new AbortController()),grant=useRef<{token:string;expiresAt:number}|null>(null),payload=useRef<VaultBundle|null>(null),lastActivity=useRef(Date.now());
 const sensitiveGeneration=useRef(0),sensitiveController=useRef(new AbortController()),sensitivePending=useRef(false);
 const verified=auth.verified===true&&!auth.loading&&auth.user?.role==='admin';
 // Idle revokes sensitive requests, never metadata receipts or their pending UUID.
 const clearSensitive=useCallback(()=>{
  sensitiveGeneration.current++;sensitiveController.current.abort();sensitiveController.current=new AbortController();grant.current=null;payload.current=null;
  setForm(null);setTarget(undefined);setRevealed(null);setCode('');setUnlockedUntil(0);
  if(sensitivePending.current){sensitivePending.current=false;setBusy(false);}
 },[]);
 const wipe=useCallback(()=>{
  generation.current++;controller.current.abort();controller.current=new AbortController();clearSensitive();
  setConfirmAbandon(false);setForm(null);setTarget(undefined);setRevealed(null);setCode('');setUnlockedUntil(0);setBusy(false);
 },[clearSensitive]);
 useEffect(()=>auth.onVerificationStart?.(wipe),[auth.onVerificationStart,wipe]);
 useEffect(()=>{if(!verified)wipe();},[verified,wipe]);
 useEffect(()=>{
  const onBlur=()=>wipe(),onVisibility=()=>{if(document.hidden)wipe();};
  window.addEventListener('blur',onBlur);document.addEventListener('visibilitychange',onVisibility);
  return()=>{window.removeEventListener('blur',onBlur);document.removeEventListener('visibilitychange',onVisibility);generation.current++;controller.current.abort();sensitiveGeneration.current++;sensitiveController.current.abort();grant.current=null;payload.current=null;};
 },[wipe]);
 useEffect(()=>{
  const timer=window.setInterval(()=>{
   const now=Date.now();setClock(now);
   if((grant.current&&now>=grant.current.expiresAt)||now-lastActivity.current>=30000){
    clearSensitive();
   }
  },1000);return()=>window.clearInterval(timer);
 },[clearSensitive]);
 useEffect(()=>{onGuardChange?.({busy:busy||!!pending,dirty:!!form});},[busy,pending,form,onGuardChange]);
 useEffect(()=>()=>onGuardChange?.({busy:false,dirty:false}),[onGuardChange]);
 useEffect(()=>{
  const guard=(event:Event)=>{if(pending||busy)event.preventDefault();};
  window.addEventListener('client-onboarding:before-logout',guard);return()=>window.removeEventListener('client-onboarding:before-logout',guard);
 },[pending,busy]);
 const refresh=async()=>{
  if(!onboardingId||!verified)return;const epoch=generation.current;
  try{const next=await listVault(onboardingId,controller.current.signal);if(epoch===generation.current){setList(next);setError('');}}
  catch{if(epoch===generation.current){setList(null);setError('Coffre indisponible : configuration ou connexion non vérifiée. Le dossier ordinaire reste utilisable.');}}
 };
 useEffect(()=>{wipe();setList(null);if(verified&&onboardingId)void refresh();},[onboardingId,verified,auth.verificationEpoch,wipe]);
 const perform=async(fn:(epoch:number,secretEpoch:number)=>Promise<void>,sensitive=false)=>{
  if(busy||!verified)return;const epoch=generation.current,secretEpoch=sensitiveGeneration.current;lastActivity.current=Date.now();setBusy(true);setError('');if(sensitive)sensitivePending.current=true;
  const current=()=>epoch===generation.current&&(!sensitive||secretEpoch===sensitiveGeneration.current);
  try{await fn(epoch,secretEpoch);}catch(e){if(current())setError(e instanceof Error?e.message:'Opération coffre refusée.');}
  finally{if(current()){if(sensitive)sensitivePending.current=false;setBusy(false);}}
 };
 const sensitiveCurrent=(epoch:number,secretEpoch:number)=>epoch===generation.current&&secretEpoch===sensitiveGeneration.current&&Date.now()-lastActivity.current<30000;
 const currentGrant=()=>{if(!grant.current||Date.now()>=grant.current.expiresAt)throw Error('Confirmez votre code MFA récent.');return grant.current.token;};
 const unlock=()=>perform(async (epoch,secretEpoch)=>{const proof=await stepUpVault(code,sensitiveController.current.signal);if(!sensitiveCurrent(epoch,secretEpoch))return;grant.current=proof;setUnlockedUntil(proof.expiresAt);setCode('');},true);
 const show=(entry:VaultEntry,intent:'view'|'edit'|'copy',field:keyof VaultBundle='password')=>perform(async (epoch,secretEpoch)=>{
  const result=await revealVault(onboardingId!,entry.id,intent,sensitiveController.current.signal,currentGrant());
  if(!sensitiveCurrent(epoch,secretEpoch)||result.expiresAt<=Date.now())return;
  if(intent==='copy'){
   // The server audited permission before returning this value. OS clipboard erasure is not promised.
   await navigator.clipboard.writeText(result.bundle[field]);if(sensitiveCurrent(epoch,secretEpoch))setError('Copié dans le presse-papiers système; son effacement n’est pas garanti.');
  }else if(intent==='edit'){setRevealed(null);setTarget({...entry,version:result.version});setForm(result.bundle);}
  else setRevealed({id:entry.id,bundle:result.bundle});
 },true);
 const save=()=>perform(async epoch=>{
  if(!form||!onboardingId)return;
  if(new TextEncoder().encode(JSON.stringify(form)).length>8192)throw Error('La saisie dépasse 8 Kio. Réduisez les notes sensibles.');
  const intent=pending??{key:crypto.randomUUID(),target};setPending(intent);payload.current=form;
  const result=await saveVault(onboardingId,intent.key,payload.current,controller.current.signal,intent.target,intent.target?currentGrant():undefined);
  if(epoch!==generation.current)return;
  if(result.requestKey!==intent.key)throw Error('Confirmation coffre invalide.');setPending(null);payload.current=null;setForm(null);setTarget(undefined);await refresh();
 });
 const reconcile=()=>perform(async epoch=>{
  if(!pending||!onboardingId)return;const result=await reconcileVault(onboardingId,pending.key,controller.current.signal,pending.target?currentGrant():undefined);
  if(epoch!==generation.current)return;if(result.requestKey!==pending.key)throw Error('Confirmation coffre invalide.');setPending(null);payload.current=null;setForm(null);setTarget(undefined);await refresh();
 });
 const abandon=()=>{if(!pending)return;if(!confirmAbandon){setConfirmAbandon(true);return;}void perform(async epoch=>{const key=pending.key;await abandonVault(onboardingId!,key,controller.current.signal);if(epoch!==generation.current)return;setPending(null);payload.current=null;setForm(null);setTarget(undefined);setRevealed(null);setConfirmAbandon(false);setError('Intention abandonnée. Vous pouvez ajouter un nouvel accès, avec une nouvelle saisie.');});};
 if(auth.user?.role!=='admin')return null;
 return <section aria-label="Coffre administrateur" className="vault-prime-panel rounded-xl border border-titan-cyan/30 bg-white/5 p-4 print:hidden" onPointerDown={()=>{lastActivity.current=Date.now();}} onKeyDown={()=>{lastActivity.current=Date.now();}}>
  <h2 className="font-bold text-white">Coffre administrateur</h2>
  <p className="mt-1 text-xs text-slate-300">Accès chiffrés séparément. Jamais inclus dans les réponses partagées, les brouillons du dossier ou les exports. Masquage après 30 secondes d’inactivité.</p>
  {!verified?<p role="status">Vérification de session : coffre verrouillé.</p>:!onboardingId?<p className="mt-3 text-sm text-amber-300">Enregistrez puis ouvrez le dossier avant d’ajouter un accès.</p>:<>
   {error&&<p role="alert" className="mt-3 text-sm text-amber-300">{error}</p>}
   {!list?<button type="button" className={buttonStyle+' mt-3'} disabled={busy} onClick={()=>void refresh()}>Réessayer le coffre</button>:<>
    <p className="mt-3 text-xs text-slate-300">{list.entries.length} accès · {list.editable?'Ajout et modification autorisés':'Dossier terminé ou archivé : consultation seulement'}</p>
    <div className="mt-3 flex flex-wrap items-end gap-2">
     <label className="text-xs text-slate-300">Code MFA récent<input aria-label="Code MFA du coffre" name="vault-factor" autoComplete="off" data-lpignore="true" data-1p-ignore="true" inputMode="numeric" maxLength={6} value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,'').slice(0,6))} className={inputStyle}/></label>
     <button type="button" className={buttonStyle} disabled={busy||code.length!==6} onClick={()=>void unlock()}>Déverrouiller cinq minutes</button>
     {unlockedUntil>clock&&<span role="status" className="text-xs text-emerald-300">MFA valide encore {Math.ceil((unlockedUntil-clock)/1000)} s</span>}
     <button type="button" className={buttonStyle} onClick={clearSensitive}>Masquer et verrouiller</button>
    </div>
    {pending&&<div role="alert" className="mt-3 text-sm text-amber-300">Résultat à vérifier (clé {pending.key}). Navigation et déconnexion bloquées; ne créez pas une nouvelle intention. <button type="button" className={buttonStyle} disabled={busy} onClick={()=>void reconcile()}>Vérifier la même opération</button><button type="button" className={buttonStyle} disabled={busy} onClick={abandon}>{confirmAbandon?'Confirmer l’abandon définitif':'Abandonner cette intention absente'}</button>{confirmAbandon&&<p>Après vérification serveur, cet UUID sera clôturé et toute arrivée tardive refusée. Aucun secret perdu ne sera recréé. <button type="button" className={buttonStyle} onClick={()=>setConfirmAbandon(false)}>Ne pas abandonner</button></p>}{form&&payload.current&&<button type="button" className={buttonStyle} disabled={busy} onClick={()=>void save()}>Réessayer la même intention</button>}</div>}
    <div className="mt-3 space-y-2">{list.entries.map((entry,index)=><div key={entry.id} className="rounded-lg border border-white/10 p-3">
     <p className="text-sm text-white">Accès {index+1} · version {entry.version}</p>
     <div className="mt-2 flex flex-wrap gap-2"><button type="button" className={buttonStyle} disabled={busy||!!pending||unlockedUntil<=clock} onClick={()=>void show(entry,'view')}>Afficher l’accès</button><button type="button" className={buttonStyle} disabled={busy||!!pending||unlockedUntil<=clock} onClick={()=>void show(entry,'copy','username')}>Copier l’identifiant</button><button type="button" className={buttonStyle} disabled={busy||!!pending||unlockedUntil<=clock} onClick={()=>void show(entry,'copy')}>Copier le mot de passe</button><button type="button" className={buttonStyle} disabled={busy||!!pending||!list.editable||unlockedUntil<=clock} onClick={()=>void show(entry,'edit')}>Modifier l’accès</button></div>
     {revealed?.id===entry.id&&<><dl className="mt-3 grid min-w-0 gap-2">{(Object.keys(labels) as (keyof VaultBundle)[]).map(k=><div key={k}><dt className="text-xs text-slate-300">{labels[k]}</dt><dd className="whitespace-pre-wrap break-all text-sm text-white">{revealed.bundle[k]}</dd></div>)}</dl><button type="button" className={buttonStyle+' mt-2'} onClick={()=>setRevealed(null)}>Masquer l’accès</button></>}
    </div>)}</div>
    {!form&&<button type="button" className={buttonStyle+' mt-3'} disabled={busy||!!pending||!list.editable} onClick={()=>{lastActivity.current=Date.now();setForm(empty());setTarget(undefined);setRevealed(null);}}>Ajouter un accès</button>}
    {form&&<div className="mt-4 space-y-3" role="group" aria-label="Accès chiffré">
     <p className="text-xs text-amber-300">Saisie en mémoire uniquement; aucun brouillon récupérable après fermeture ou vérification de session. Taille maximale du bundle : 8 Kio.</p>
     <fieldset disabled={busy||!!pending} className="grid gap-3 sm:grid-cols-2">{(Object.keys(labels) as (keyof VaultBundle)[]).map(k=><label key={k} className="min-w-0 text-xs text-slate-300">{labels[k]}{k==='notes'?<textarea autoComplete="off" name="vault-memo" value={form[k]} onChange={e=>setForm({...form,[k]:e.target.value})} className={inputStyle}/>:<input type={k==='password'?'password':'text'} autoComplete="off" name={`vault-${k}`} data-lpignore="true" data-1p-ignore="true" value={form[k]} onChange={e=>setForm({...form,[k]:e.target.value})} className={inputStyle}/>}</label>)}</fieldset>
     <div className="flex flex-wrap gap-2"><button type="button" className={buttonStyle} disabled={busy||!!pending} onClick={()=>void save()}>Enregistrer dans le coffre</button><button type="button" className={buttonStyle} disabled={busy||!!pending} onClick={()=>{payload.current=null;setForm(null);setTarget(undefined);}}>Annuler la saisie</button></div>
    </div>}
   </>}
  </>}
 </section>;
}
