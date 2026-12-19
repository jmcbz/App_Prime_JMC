import { currentSessionActor } from '../session-policy.js';

const ROLES = ['prime', 'admin', 'sac', 'client', 'supplier'];
const VALUES = new Set([null, 'R', 'A', 'C', 'I']);
const MAX_BYTES = 131072;
const MAX_REVISION = 2147483647;

// These columns describe responsibilities only; only users.role grants access.
const STARTER_ROWS = [
  ['review-followups', 'Suivis', 'Revoir les suivis ouverts et leurs échéances', ['R', 'A', 'C', 'I', null]],
  ['close-followup', 'Suivis', 'Confirmer la résolution et documenter la fermeture', ['R', 'A', 'C', 'I', null]],
  ['update-record', 'Mises à jour', 'Tenir à jour le dossier client et les changements convenus', ['R', 'A', 'C', 'C', null]],
  ['share-status', 'Mises à jour', 'Communiquer l’état et les prochaines étapes', ['R', 'A', 'C', 'I', null]],
  ['review-risk', 'Proactif', 'Revoir les risques, capacités et renouvellements à venir', ['R', 'A', 'C', 'C', 'C']],
  ['recommend-action', 'Proactif', 'Proposer les actions préventives et convenir des priorités', ['R', 'A', 'C', 'C', null]],
  ['triage-escalation', 'Escalade', 'Qualifier un blocage et déclencher l’escalade', ['R', 'A', 'C', 'I', null]],
  ['coordinate-escalation', 'Escalade', 'Coordonner la résolution et informer les parties concernées', ['R', 'A', 'C', 'I', 'C']],
  ['involve-supplier', 'Tiers', 'Mandater le fournisseur et préciser le résultat attendu', ['R', 'A', 'C', 'I', 'C']],
  ['confirm-delivery', 'Tiers', 'Vérifier les engagements et la livraison du fournisseur', ['A', 'I', 'C', 'I', 'R']],
].map(([id, category, task, values]) => ({ id, category, task, assignments: Object.fromEntries(ROLES.map((role, i) => [role, values[i]])) }));

const schema = (size) => `CREATE TABLE IF NOT EXISTS prime_governance_raci (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${MAX_REVISION}),
  rows_json TEXT NOT NULL CHECK (${size} <= ${MAX_BYTES})
)`;

export async function createSchemaPg(connection) {
  await connection.query(schema('octet_length(rows_json)'));
  await connection.query('INSERT INTO prime_governance_raci (id, revision, rows_json) VALUES (1, 1, $1) ON CONFLICT (id) DO NOTHING', [JSON.stringify(STARTER_ROWS)]);
}

export function createSchemaSqlite(sqlite) {
  sqlite.exec(schema('length(CAST(rows_json AS BLOB))'));
  sqlite.prepare('INSERT INTO prime_governance_raci (id, revision, rows_json) VALUES (1, 1, ?) ON CONFLICT (id) DO NOTHING').run(JSON.stringify(STARTER_ROWS));
}

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function text(value, max) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value) || !value.trim() || value.trim().length > max) {
    fail(400, 'Renseignez une catégorie (80 caractères maximum) et une tâche (240 caractères maximum) sur une seule ligne.');
  }
  return value.trim();
}

function validateRows(rows) {
  if (!Array.isArray(rows) || rows.length > 150) fail(400, 'La matrice accepte au maximum 150 tâches.');
  const ids = new Set();
  const normalized = rows.map(row => {
    if (!exactKeys(row, ['id', 'category', 'task', 'assignments']) ||
        typeof row.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(row.id) || /\s/u.test(row.id) || ids.has(row.id)) {
      fail(400, 'Identifiant de tâche invalide ou en double.');
    }
    ids.add(row.id);
    if (!exactKeys(row.assignments, ROLES) || ROLES.some(role => !VALUES.has(row.assignments[role]))) {
      fail(400, 'Chaque rôle doit être vide ou recevoir R, A, C ou I.');
    }
    return { id: row.id, category: text(row.category, 80), task: text(row.task, 240), assignments: Object.fromEntries(ROLES.map(role => [role, row.assignments[role]])) };
  });
  if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_BYTES) fail(400, 'La matrice dépasse la taille maximale.');
  return normalized;
}

function authorize(actor, user, mfa, writing) {
  const current = currentSessionActor(actor, user, mfa);
  if (!current) fail(401, 'Session invalide ou révoquée.');
  if (!['admin', 'prime'].includes(current.role) || (writing && current.role !== 'admin')) {
    fail(403, writing ? 'Accès réservé aux administrateurs.' : 'Accès réservé aux comptes App Prime.');
  }
  return current.role === 'admin';
}

function matrixDto(row, canEdit) {
  if (!row) throw new Error('Matrice RACI absente');
  return { revision: row.revision, rows: JSON.parse(row.rows_json), canEdit };
}

function validateChange(body, row) {
  if (!exactKeys(body, ['expectedRevision', 'rows']) || !Number.isInteger(body.expectedRevision) ||
      body.expectedRevision < 1 || body.expectedRevision > MAX_REVISION) fail(400, 'Révision attendue invalide.');
  if (!row) throw new Error('Matrice RACI absente');
  if (row.revision !== body.expectedRevision || row.revision === MAX_REVISION) {
    fail(409, 'La matrice ne correspond plus à votre révision. Vérifiez la version enregistrée avant de reprendre.');
  }
  return JSON.stringify(validateRows(body.rows));
}

const SELECT_MATRIX = 'SELECT revision, rows_json FROM prime_governance_raci WHERE id = 1';
const SELECT_USER = 'SELECT id, email, role, is_active FROM users WHERE id = ';
const SELECT_MFA = 'SELECT mfa_enabled, secret_encrypted FROM user_mfa WHERE user_id = ';

async function access(driver, actor, writing, body) {
  if (driver.kind === 'sqlite') {
    const sqlite = driver.sqlite;
    return sqlite.transaction(() => {
      const row = sqlite.prepare(SELECT_MATRIX).get();
      const canEdit = authorize(actor, sqlite.prepare(SELECT_USER + '?').get(actor.sub), sqlite.prepare(SELECT_MFA + '?').get(actor.sub), writing);
      if (!writing) return matrixDto(row, canEdit);
      const json = validateChange(body, row);
      const saved = sqlite.prepare('UPDATE prime_governance_raci SET rows_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ? RETURNING revision, rows_json').get(json, body.expectedRevision);
      if (!saved) fail(409, 'La matrice a été modifiée.');
      return matrixDto(saved, canEdit);
    }).immediate();
  }
  const connection = await driver.pool.connect();
  try {
    await connection.query('BEGIN');
    const row = (await connection.query(SELECT_MATRIX + (writing ? ' FOR UPDATE' : ' FOR SHARE'))).rows[0];
    // Re-read and lock the current identity after any wait on the matrix.
    const user = (await connection.query(SELECT_USER + '$1 FOR SHARE', [actor.sub])).rows[0];
    const mfa = (await connection.query(SELECT_MFA + '$1 FOR SHARE', [actor.sub])).rows[0];
    const canEdit = authorize(actor, user, mfa, writing);
    let result = matrixDto(row, canEdit);
    if (writing) {
      const json = validateChange(body, row);
      const saved = (await connection.query('UPDATE prime_governance_raci SET rows_json = $1, revision = revision + 1 WHERE id = 1 AND revision = $2 RETURNING revision, rows_json', [json, body.expectedRevision])).rows[0];
      if (!saved) fail(409, 'La matrice a été modifiée.');
      result = matrixDto(saved, canEdit);
    }
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally { connection.release(); }
}

export const readMatrix = (driver, actor) => access(driver, actor, false);
export const saveMatrix = (driver, actor, body) => access(driver, actor, true, body);
