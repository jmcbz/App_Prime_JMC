import { currentOnboardingSessionGeneration } from './onboardingSessionGeneration';

export const RACI_ROLES = [
  ['prime', 'Prime'], ['admin', 'Admin'], ['sac', 'SAC'], ['client', 'Client'], ['supplier', 'Fournisseur'],
] as const;
export const RACI_VALUES = [
  ['R', 'Réalise la tâche'], ['A', 'Approuve et répond du résultat'], ['C', 'Est consulté'], ['I', 'Est informé'],
] as const;
export type RaciValue = typeof RACI_VALUES[number][0] | null;
export type RaciRow = { id: string; category: string; task: string; assignments: Record<typeof RACI_ROLES[number][0], RaciValue> };
export type RaciMatrix = { revision: number; rows: RaciRow[]; canEdit: boolean };

export class RaciRequestError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

function validMatrix(data: RaciMatrix | null): data is RaciMatrix {
  if (!data || !Number.isSafeInteger(data.revision) || data.revision < 1 || typeof data.canEdit !== 'boolean' ||
      !Array.isArray(data.rows) || data.rows.length > 150) return false;
  const ids = new Set<string>();
  return data.rows.every(row => {
    if (!row || typeof row.id !== 'string' || ids.has(row.id) ||
        typeof row.category !== 'string' || typeof row.task !== 'string' || !row.assignments ||
        !RACI_ROLES.every(([key]) => row.assignments[key] === null || RACI_VALUES.some(([code]) => code === row.assignments[key]))) return false;
    ids.add(row.id);
    return true;
  });
}

export async function requestRaci(change?: { expectedRevision: number; rows: RaciRow[] }, signal?: AbortSignal) {
  const generation = currentOnboardingSessionGeneration();
  const response = await fetch('/api/governance-raci', {
    credentials: 'include', method: change ? 'PUT' : 'GET', signal,
    ...(change ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) } : {}),
  });
  if (response.status === 401) window.dispatchEvent(new CustomEvent('client-onboarding:unauthorized', { detail: { generation } }));
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new RaciRequestError(typeof data?.error === 'string' ? data.error : 'Matrice RACI indisponible.', response.status);
  if (!validMatrix(data) || (change && (data.revision !== change.expectedRevision + 1 || !data.canEdit))) {
    throw new Error('Réponse de la matrice RACI invalide.');
  }
  return data;
}
