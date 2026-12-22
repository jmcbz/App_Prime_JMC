import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import PageGuide from '../components/PageGuide';
import { pageGuides } from '../components/pageGuides';
import { useBlocker } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { RACI_ROLES, RACI_VALUES, RaciRequestError, requestRaci } from '../services/governanceRaciService';
import type { RaciMatrix, RaciRow, RaciValue } from '../services/governanceRaciService';

const primary = 'min-h-11 rounded-lg bg-titan-cyan px-4 py-2 text-sm font-bold text-slate-950 enabled:hover:bg-cyan-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-50';
const secondary = 'min-h-11 rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm font-medium text-slate-100 enabled:hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-titan-cyan disabled:opacity-50';
const field = 'mt-1.5 block min-h-11 w-full min-w-0 rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-base text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-titan-cyan';
const abandon = 'Abandonner les modifications non enregistrées de la matrice RACI?';

// A business label in this matrix, not an application role or a transport key.
const roleLabel = (key: keyof RaciRow['assignments'], label: string) => key === 'admin' ? 'Direction TI' : label;
const badgeTone = {
  R: 'border-cyan-700/60 bg-cyan-950 text-cyan-200',
  A: 'border-amber-700/60 bg-amber-950 text-amber-200',
  C: 'border-violet-700/60 bg-violet-950 text-violet-200',
  I: 'border-sky-700/60 bg-sky-950 text-sky-200',
};

function AssignmentBadge({ value }: { value: RaciValue }) {
  return <span aria-hidden="true" className={`inline-grid h-7 w-7 shrink-0 place-items-center rounded-md border text-xs font-bold ${value ? badgeTone[value] : 'border-transparent text-slate-400'}`}>{value ?? '—'}</span>;
}

function ReadMatrix({ rows }: { rows: RaciRow[] }) {
  if (!rows.length) return <p className="rounded-xl border border-white/10 p-4 text-slate-300">Aucune tâche dans la matrice.</p>;
  // Group adjacent categories only: a repeated category must not reorder saved rows.
  const groups: RaciRow[][] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last?.[0].category === row.category) last.push(row);
    else groups.push([row]);
  }
  return <div className="rounded-xl border border-slate-700 bg-slate-950/80">
    <p className="border-b border-slate-700 px-4 py-2 text-xs text-slate-300 min-[960px]:hidden">Faites défiler le tableau pour voir tous les rôles. <span aria-hidden="true">↔</span></p>
    <div role="region" aria-labelledby="raci-caption" tabIndex={0} className="overflow-x-auto overscroll-x-contain rounded-b-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-titan-cyan min-[960px]:rounded-t-xl">
      <table className="w-full min-w-[41rem] table-fixed border-collapse text-sm">
        <caption id="raci-caption" className="sr-only">Attribution des responsabilités par tâche</caption>
        <colgroup><col className="w-1/4 sm:w-[34%]" />{RACI_ROLES.map(([key]) => <col key={key} />)}</colgroup>
        <thead className="bg-slate-800 text-slate-100"><tr>
          <th scope="col" className="px-4 py-3.5 text-left font-semibold sm:px-5">Tâche</th>
          {RACI_ROLES.map(([key, label]) => <th scope="col" key={key} className="border-l border-slate-700 px-1.5 py-3.5 text-center font-semibold">{roleLabel(key, label)}</th>)}
        </tr></thead>
        {groups.map(group => <tbody key={group[0].id}>
          <tr><th scope="rowgroup" colSpan={1 + RACI_ROLES.length} className="break-words border-y border-slate-700 bg-slate-900 px-4 py-2 text-left text-xs font-semibold uppercase tracking-wider text-cyan-200 sm:px-5">
            <span className="block max-w-[18rem]">{group[0].category}</span>
          </th></tr>
          {group.map(row => <tr key={row.id} className="border-t border-slate-800/90 even:bg-slate-900/30 hover:bg-slate-800/60">
            <th scope="row" className="break-words px-4 py-3 text-left font-medium leading-snug text-slate-100 sm:px-5">{row.task}</th>
            {RACI_ROLES.map(([key]) => {
              const value = row.assignments[key];
              const meaning = RACI_VALUES.find(([code]) => code === value)?.[1];
              const description = value ? `${value} — ${meaning}` : 'Non attribué';
              return <td key={key} aria-label={description} title={description} className="border-l border-slate-800/90 px-1 py-2 text-center">
                <AssignmentBadge value={value} />
              </td>;
            })}
          </tr>)}
        </tbody>)}
      </table>
    </div>
  </div>;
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
  return <section className="min-w-0 space-y-4 px-4 py-5 text-white sm:px-6 sm:py-7">
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4 border-b border-slate-700/80 pb-4 sm:pb-5">
      <div><p className="text-xs font-semibold uppercase tracking-widest text-titan-cyan">Gouvernance</p>
        <h1 className="mt-1.5 text-3xl font-bold tracking-tight sm:text-4xl">Matrice RACI</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300">Référentiel commun à tous les Primes, indépendant des dossiers et des suivis clients.</p>
      </div>
      {matrix && <div className="flex flex-wrap items-center gap-3">
        <span className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium tabular-nums text-slate-300">Révision {matrix.revision}</span>
        {!canEdit && <span className="rounded-lg border border-white/20 px-3 py-2 text-sm">Lecture seule</span>}
        {canEdit && !draft && <button type="button" className={primary} onClick={() => { setNotice(''); setDraft(matrix.rows); }}>Modifier la matrice</button>}
      </div>}
    </header>
    <PageGuide {...pageGuides.raci} />
    <div className="rounded-xl border border-slate-700 bg-slate-900/95 px-4 py-3 text-sm text-slate-200">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">Légende des responsabilités</h2>
      <ul id="raci-legend" className="mt-2.5 flex flex-wrap gap-x-5 gap-y-2.5">
        {RACI_VALUES.map(([code, label]) => <li key={code} className="inline-flex items-center gap-2"><AssignmentBadge value={code} /><span className="sr-only">{code} — </span><span>{label}</span></li>)}
        <li className="inline-flex items-center gap-2"><AssignmentBadge value={null} /><span>Non attribué</span></li>
      </ul>
      <p className="mt-2.5 border-t border-slate-700/80 pt-2.5 text-xs leading-relaxed text-slate-300">Les colonnes de la matrice ne donnent aucun accès à App Prime.</p>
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
      {draft.map((row, index) => <fieldset key={row.id} disabled={saving} className="min-w-0 rounded-xl border border-slate-700 bg-slate-900/95 p-4 disabled:opacity-75">
        <legend className="px-2 text-xs font-semibold uppercase tracking-wider text-cyan-200">Tâche {index + 1}</legend>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-end">
          <label className="text-sm">Catégorie<input required maxLength={80} className={field} value={row.category} onChange={event => { const category = event.target.value; changeRow(row.id, current => ({ ...current, category })); }} /></label>
          <label className="text-sm">Tâche<input required maxLength={240} className={field} value={row.task} onChange={event => { const task = event.target.value; changeRow(row.id, current => ({ ...current, task })); }} /></label>
          <button type="button" className={secondary} onClick={() => setDraft(rows => rows?.filter(item => item.id !== row.id) ?? null)}>Retirer la tâche</button>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-700 pt-3 sm:grid-cols-3 xl:grid-cols-5">
          {RACI_ROLES.map(([key, label]) => <div key={key} className="min-w-0 text-sm">
            <label htmlFor={`raci-${row.id}-${key}`}>{roleLabel(key, label)}</label>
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
