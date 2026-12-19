import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useBlocker } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { RACI_ROLES, RACI_VALUES, RaciRequestError, requestRaci } from '../services/governanceRaciService';
import type { RaciMatrix, RaciRow, RaciValue } from '../services/governanceRaciService';

const primary = 'rounded-lg bg-titan-cyan px-4 py-2 text-sm font-bold text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white disabled:opacity-50';
const secondary = 'rounded-lg border border-white/20 px-3 py-2 text-sm font-medium text-white hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-titan-cyan disabled:opacity-50';
const field = 'mt-1 w-full min-w-0 rounded-lg border border-white/20 bg-slate-950 px-2 py-2 text-base text-white';
const abandon = 'Abandonner les modifications non enregistrées de la matrice RACI?';

function ReadMatrix({ rows }: { rows: RaciRow[] }) {
  if (!rows.length) return <p className="rounded-xl border border-white/10 p-4 text-slate-300">Aucune tâche dans la matrice.</p>;
  return <>
    <div className="hidden overflow-x-auto rounded-xl border border-white/10 bg-slate-950/60 lg:block">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">Attribution des responsabilités par tâche</caption>
        <thead className="bg-white/5 text-slate-300"><tr>
          <th scope="col" className="p-3 text-left">Catégorie</th><th scope="col" className="p-3 text-left">Tâche</th>
          {RACI_ROLES.map(([key, label]) => <th scope="col" key={key} className="p-3 text-center">{label}</th>)}
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.id} className="border-t border-white/10">
          <td className="break-words p-3 text-slate-300">{row.category}</td>
          <th scope="row" className="break-words p-3 text-left font-medium">{row.task}</th>
          {RACI_ROLES.map(([key]) => <td key={key} className="p-3 text-center font-bold text-titan-cyan">{row.assignments[key] ?? '—'}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    <ul className="grid gap-3 lg:hidden">{rows.map(row => <li key={row.id} className="min-w-0 rounded-xl border border-white/10 bg-slate-950/60 p-3">
      <p className="break-words text-xs font-semibold text-titan-cyan">{row.category}</p>
      <h2 className="mt-1 break-words font-semibold">{row.task}</h2>
      <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">{RACI_ROLES.map(([key, label]) => <div key={key} className="rounded-lg bg-white/5 px-2 py-1">
        <dt className="text-xs text-slate-300">{label}</dt><dd className="font-bold text-titan-cyan">{row.assignments[key] ?? '—'}</dd>
      </div>)}</dl>
    </li>)}</ul>
  </>;
}

function GovernanceEditor({ isAdmin }: { isAdmin: boolean }) {
  const [matrix, setMatrix] = useState<RaciMatrix | null>(null);
  const [draft, setDraft] = useState<RaciRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [readAttempt, setReadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [needsReadback, setNeedsReadback] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef<AbortController | null>(null);
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(matrix?.rows);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (dirty || saving) && currentLocation.pathname !== nextLocation.pathname);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (inFlight.current || !window.confirm(abandon)) blocker.reset();
    else blocker.proceed();
  }, [blocker]);

  useEffect(() => {
    if (!dirty && !saving) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    const beforeLogout = (event: Event) => { if (inFlight.current || !window.confirm(abandon)) event.preventDefault(); };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('client-onboarding:before-logout', beforeLogout);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('client-onboarding:before-logout', beforeLogout);
    };
  }, [dirty, saving]);

  useEffect(() => {
    const controller = new AbortController();
    requestRaci(undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) setMatrix(data);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Matrice RACI indisponible. Réessayez.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [readAttempt]);
  useEffect(() => () => { inFlight.current?.abort(); }, []);

  function reload() {
    setDraft(null); setMatrix(null); setLoading(true); setNeedsReadback(false);
    setError(''); setNotice(''); setReadAttempt(attempt => attempt + 1);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!matrix?.canEdit || !isAdmin || !draft || !dirty || inFlight.current || needsReadback) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setSaving(true); setError(''); setNotice('');
    try {
      const saved = await requestRaci({ expectedRevision: matrix.revision, rows: draft }, controller.signal);
      if (controller.signal.aborted) return;
      setMatrix(saved); setDraft(null); setNotice('Matrice enregistrée.');
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof RaciRequestError && [400, 409, 413].includes(cause.status)) {
        setError(cause.message);
        setNeedsReadback(cause.status === 409);
      } else {
        setError('Enregistrement non confirmé. Votre brouillon est conservé; vérifiez la matrice enregistrée avant de recommencer.');
        setNeedsReadback(true);
      }
    } finally {
      inFlight.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function changeRow(id: string, change: (row: RaciRow) => RaciRow) {
    setDraft(rows => rows?.map(row => row.id === id ? change(row) : row) ?? null);
  }

  const canEdit = isAdmin && matrix?.canEdit;
  return <section className="min-w-0 space-y-4 px-3 py-5 text-white sm:px-6">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><p className="text-sm font-semibold text-titan-cyan">Gouvernance</p>
        <h1 className="text-2xl font-bold sm:text-3xl">Matrice RACI</h1>
        <p className="mt-1 text-sm text-slate-300">Référentiel commun à tous les Primes, indépendant des dossiers et des suivis clients.</p>
      </div>
      {matrix && <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-slate-300">Révision {matrix.revision}</span>
        {!canEdit && <span className="rounded-lg border border-white/20 px-3 py-2 text-sm">Lecture seule</span>}
        {canEdit && !draft && <button type="button" className={primary} onClick={() => { setNotice(''); setDraft(matrix.rows); }}>Modifier la matrice</button>}
      </div>}
    </header>
    <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-sm text-slate-200">
      <ul id="raci-legend" className="flex flex-wrap gap-x-5 gap-y-1">{RACI_VALUES.map(([code, label]) => <li key={code}><strong className="text-titan-cyan">{code}</strong> {label}</li>)}<li>— Non attribué</li></ul>
      <p className="mt-2 text-slate-300">Les colonnes de la matrice ne donnent aucun accès à App Prime.</p>
    </div>
    {loading && <p role="status">Chargement de la matrice…</p>}
    {error && <p role="alert" className="rounded-lg border border-red-400/40 bg-red-950/80 p-3 text-red-100">{error}</p>}
    {notice && <p role="status" className="text-emerald-300">{notice}</p>}
    {!loading && !matrix && <button type="button" className={secondary} onClick={reload}>Réessayer</button>}
    {matrix && (!draft || !canEdit) && <ReadMatrix rows={matrix.rows} />}
    {matrix && draft && canEdit && <form className="space-y-3" onSubmit={save}>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={saving || !dirty || needsReadback}>{saving ? 'Enregistrement…' : 'Enregistrer la matrice'}</button>
        <button type="button" className={secondary} disabled={saving} onClick={() => {
          if (dirty && !window.confirm(abandon)) return;
          if (needsReadback) reload(); else { setDraft(null); setError(''); }
        }}>{needsReadback ? 'Abandonner et recharger' : 'Annuler'}</button>
        <button type="button" className={secondary} disabled={saving || draft.length >= 150} onClick={() => setDraft(rows => rows && [
          { id: globalThis.crypto?.randomUUID?.() ?? `tache-${Date.now()}-${Math.random().toString(36).slice(2)}`, category: '', task: '', assignments: { prime: null, admin: null, sac: null, client: null, supplier: null } }, ...rows,
        ])}>Ajouter une tâche</button>
      </div>
      <p className="text-sm text-slate-300">{draft.length} / 150 tâches · Les changements s’appliquent à tous les Primes après enregistrement.</p>
      {!draft.length && <p className="text-sm text-slate-300">Aucune tâche dans le brouillon.</p>}
      {draft.map((row, index) => <fieldset key={row.id} disabled={saving} className="min-w-0 rounded-xl border border-white/20 bg-slate-950/60 p-3 disabled:opacity-75">
        <legend className="px-1 text-sm font-semibold text-titan-cyan">Tâche {index + 1}</legend>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-end">
          <label className="text-sm">Catégorie<input required maxLength={80} className={field} value={row.category} onChange={event => { const category = event.target.value; changeRow(row.id, current => ({ ...current, category })); }} /></label>
          <label className="text-sm">Tâche<input required maxLength={240} className={field} value={row.task} onChange={event => { const task = event.target.value; changeRow(row.id, current => ({ ...current, task })); }} /></label>
          <button type="button" className={secondary} onClick={() => setDraft(rows => rows?.filter(item => item.id !== row.id) ?? null)}>Retirer la tâche</button>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
          {RACI_ROLES.map(([key, label]) => <div key={key} className="min-w-0 text-sm">
            <label htmlFor={`raci-${row.id}-${key}`}>{label}</label>
            <select id={`raci-${row.id}-${key}`} aria-describedby="raci-legend" className={field} value={row.assignments[key] ?? ''} onChange={event => {
              const value = (event.target.value || null) as RaciValue;
              changeRow(row.id, current => ({ ...current, assignments: { ...current.assignments, [key]: value } }));
            }}><option value="">—</option>{RACI_VALUES.map(([code]) => <option key={code} value={code}>{code}</option>)}</select>
          </div>)}
        </div>
      </fieldset>)}
    </form>}
  </section>;
}

export default function GovernanceRaci() {
  const { user } = useAuth();
  return <GovernanceEditor key={user?.role} isAdmin={user?.role === 'admin'} />;
}
