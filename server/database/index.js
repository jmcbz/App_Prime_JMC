/**
 * Couche base de données PRIsME Prime.
 * Même philosophie que la flotte PRIsME BZ : PostgreSQL en production (DATABASE_URL présent),
 * SQLite (better-sqlite3) en développement local. Interface asynchrone unique.
 */
import * as toolActivity from './tool-activity.js';
import * as skills from './skills.js';
import * as governanceRaci from './governance-raci.js';
import { beginLoadPg, beginLoadSqlite, loadLock, reconcilePg, reconcileSqlite, readTower, startLoadClock } from './monthly-load.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { migratePgMetier, checkSqliteMetierIdentity, migrateSqliteMetier, migrateSqliteRubriqueEcheance } from './metier-migration.js';
import { applyPrimePortfolio } from './prime-portfolio.js';
import * as onboardings from './client-onboardings.js';
import * as workstation from './workstation-procedures.js';
import { createOnboardingSchemaSqlite, createOnboardingSchemaPg } from './client-onboardings.js';
import { guardSqlite, withSqliteOwner } from './sqlite-isolation.js';
import { backfillTableaux, createInitialTableauSqlite, createTableauForClient, listTableaux as listTableauxRows, updateRubrique as updateRubriqueRow } from './tableaux-suivi.js';
import * as suiviComplements from './suivi-complements.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USE_PG = Boolean(process.env.DATABASE_URL);

let driver = null; // { kind, query? , sqlite? }

/** Initialise la connexion et crée les tables si absentes. */
export async function initDb() {
  if (process.env.NODE_ENV === 'production' && !USE_PG) {
    throw new Error('DATABASE_URL requis en production: SQLite local interdit pour App Prime');
  }
  if (driver) return driver;

  if (USE_PG) {
    const pgMod = await import('pg');
    const { Pool } = pgMod.default || pgMod;
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
    });
    try {
      // Validate ownership, create missing tables and migrate as one locked transaction.
      const legacyColumns = await migratePgMetier(pool, createSchemaPg);
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_servo_id ON clients ((data->>'servoClientId')) WHERE data ? 'servoClientId'");
      driver = { kind: 'pg', pool, legacyColumns };
      await backfillTableaux(driver);
      console.log('✅ Base de données PostgreSQL initialisée');
    } catch (error) {
      driver = null;
      await pool.end();
      throw error;
    }
  } else {
    let BetterSqlite3;
    try {
      BetterSqlite3 = (await import('better-sqlite3')).default;
    } catch (err) {
      throw new Error(
        'Aucune base de données configurée : définissez DATABASE_URL (PostgreSQL) en production. ' +
          'Le mode SQLite local nécessite le module optionnel better-sqlite3. Détail : ' + err.message
      );
    }
    const dbPath = process.env.SQLITE_PATH || path.join(__dirname, '..', 'data', 'app-prime.db');
    const fs = await import('fs');
    if (process.env.SQLITE_PATH && process.env.APP_PRIME_ALLOW_NEW_DATABASE !== '1' && !fs.existsSync(dbPath)) {
      throw new Error('Base App Prime non reconnue: provisionnement explicite requis pour un nouveau chemin SQLite');
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const sqlite = new BetterSqlite3(dbPath);
    try {
      // Rebuilding the legacy onboarding table requires FK enforcement off
      // before BEGIN; verify all references before turning it back on.
      sqlite.pragma('foreign_keys = OFF');
      const legacyColumns = sqlite.transaction(() => {
        checkSqliteMetierIdentity(sqlite);
        createSchemaSqlite(sqlite);
        governanceRaci.createSchemaSqlite(sqlite);
        if(!sqlite.prepare('PRAGMA table_info(users)').all().some(c=>c.name==='vault_session_version'))sqlite.exec('ALTER TABLE users ADD COLUMN vault_session_version INTEGER NOT NULL DEFAULT 0 CHECK(vault_session_version>=0)');
      sqlite.exec(skills.skillsSchema(false));
        for(const [i,name] of skills.INITIAL_SKILLS.entries()) sqlite.prepare('INSERT INTO prime_competences(id,name) VALUES (?,?) ON CONFLICT(id) DO NOTHING').run(`ti-${i+1}`,name);
        migrateSqliteRubriqueEcheance(sqlite);
        const legacyColumns = migrateSqliteMetier(sqlite);
        skills.importSpecialtiesSqlite(sqlite);
        sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_servo_id ON clients(json_extract(data, '$.servoClientId')) WHERE json_extract(data, '$.servoClientId') IS NOT NULL");
        createOnboardingSchemaSqlite(sqlite);
        workstation.migrateSqlite(sqlite);
        if (sqlite.pragma('foreign_key_check').length) throw new Error('Schéma App Prime: références étrangères invalides');
        return legacyColumns;
      }).immediate();
      sqlite.pragma('foreign_keys = ON');
      sqlite.pragma('journal_mode = WAL');
      driver = { kind: 'sqlite', sqlite: guardSqlite(sqlite), legacyColumns };
      await backfillTableaux(driver);
      console.log(`✅ Base de données SQLite initialisée (${dbPath})`);
    } catch (error) {
      driver = null;
      sqlite.close();
      throw error;
    }
  }
  return driver;
}

function createSchemaSqlite(sqlite) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      prenom TEXT NOT NULL DEFAULT '',
      nom TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'prime',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS user_mfa (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      secret_encrypted TEXT NOT NULL,
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      pending_setup INTEGER NOT NULL DEFAULT 1,
      enabled_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS primes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      data TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prime_id INTEGER REFERENCES primes(id) ON DELETE SET NULL,
      data TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS suivis (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
      prime_id INTEGER REFERENCES primes(id) ON DELETE SET NULL,
      data TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS prime_user_links (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      prime_id INTEGER NOT NULL UNIQUE REFERENCES primes(id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS idx_clients_prime ON clients(prime_id);
    CREATE INDEX IF NOT EXISTS idx_suivis_client ON suivis(client_id);
    CREATE TABLE IF NOT EXISTS suivi_complements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      suivi_id INTEGER NOT NULL REFERENCES suivis(id) ON DELETE RESTRICT,
      author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      statut TEXT NOT NULL CHECK (statut IN ('a_faire','en_cours','bloque','termine')),
      echeance TEXT,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_suivi_complements_history ON suivi_complements(suivi_id,id DESC);
    CREATE TABLE IF NOT EXISTS tableaux_suivi (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      archived_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tableaux_active_client ON tableaux_suivi(client_id) WHERE archived_at IS NULL;
    CREATE TABLE IF NOT EXISTS tableau_rubriques (
      tableau_id INTEGER NOT NULL REFERENCES tableaux_suivi(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      statut TEXT NOT NULL DEFAULT 'a_faire',
      date TEXT,
      note TEXT NOT NULL DEFAULT '',
      prochaine_action TEXT NOT NULL DEFAULT '',
      prochaine_action_echeance TEXT,
      version TEXT,
      PRIMARY KEY (tableau_id, key)
    );
  `);
}

async function createSchemaPg(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      prenom TEXT NOT NULL DEFAULT '',
      nom TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'prime',
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS vault_session_version INTEGER NOT NULL DEFAULT 0 CHECK(vault_session_version>=0);
    CREATE TABLE IF NOT EXISTS user_mfa (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      secret_encrypted TEXT NOT NULL,
      mfa_enabled BOOLEAN NOT NULL DEFAULT false,
      pending_setup BOOLEAN NOT NULL DEFAULT true,
      enabled_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS primes (
      id SERIAL PRIMARY KEY,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS clients (
      id SERIAL PRIMARY KEY,
      prime_id INTEGER REFERENCES primes(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS suivis (
      id SERIAL PRIMARY KEY,
      client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
      prime_id INTEGER REFERENCES primes(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS prime_user_links (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      prime_id INTEGER NOT NULL UNIQUE REFERENCES primes(id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS idx_clients_prime ON clients(prime_id);
    CREATE INDEX IF NOT EXISTS idx_suivis_client ON suivis(client_id);
    CREATE TABLE IF NOT EXISTS suivi_complements (
      id SERIAL PRIMARY KEY,
      suivi_id INTEGER NOT NULL REFERENCES suivis(id) ON DELETE RESTRICT,
      author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      statut TEXT NOT NULL CHECK (statut IN ('a_faire','en_cours','bloque','termine')),
      echeance TEXT,
      note TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_suivi_complements_history ON suivi_complements(suivi_id,id DESC);
    CREATE TABLE IF NOT EXISTS tableaux_suivi (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      archived_at TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tableaux_active_client ON tableaux_suivi(client_id) WHERE archived_at IS NULL;
    CREATE TABLE IF NOT EXISTS tableau_rubriques (
      tableau_id INTEGER NOT NULL REFERENCES tableaux_suivi(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      statut TEXT NOT NULL DEFAULT 'a_faire',
      date TEXT,
      note TEXT NOT NULL DEFAULT '',
      prochaine_action TEXT NOT NULL DEFAULT '',
      prochaine_action_echeance TEXT,
      version TEXT,
      PRIMARY KEY (tableau_id, key)
    );
  `);
  await governanceRaci.createSchemaPg(pool);
}

/** Normalise un enregistrement usager (booléens cohérents entre SQLite/PG). */
function normalizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    password_hash: row.password_hash,
    prenom: row.prenom,
    nom: row.nom,
    role: row.role,
    is_active: row.is_active === true || row.is_active === 1,
    created_at: row.created_at,
    vault_session_version: Number(row.vault_session_version ?? 0),
  };
}

function normalizeMfa(row) {
  if (!row) return null;
  return {
    user_id: row.user_id,
    secret_encrypted: row.secret_encrypted,
    mfa_enabled: row.mfa_enabled === true || row.mfa_enabled === 1,
    pending_setup: row.pending_setup === true || row.pending_setup === 1,
    enabled_at: row.enabled_at || null,
    updated_at: row.updated_at || null,
  };
}

// ---------- Usagers ----------

export async function getUserByEmail(email) {
  const key = String(email || '').trim().toLowerCase();
  if (driver.kind === 'pg') {
    const r = await driver.pool.query('SELECT * FROM users WHERE LOWER(email) = $1', [key]);
    return normalizeUser(r.rows[0]);
  }
  return normalizeUser(driver.sqlite.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(key));
}

export async function getUserById(id) {
  if (driver.kind === 'pg') {
    const r = await driver.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return normalizeUser(r.rows[0]);
  }
  return normalizeUser(driver.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

// Private non-secret counter; logout invalidates vault sessions even with feature OFF and vault down.
export async function revokeAllVaultSessionsForDisabledActivation(){
  if(driver.kind==='pg')await driver.pool.query('UPDATE users SET vault_session_version=vault_session_version+1');
  else driver.sqlite.prepare('UPDATE users SET vault_session_version=vault_session_version+1').run();
}
export async function revokeVaultUserSessions(id) {
  if(driver.kind==='pg')await driver.pool.query('UPDATE users SET vault_session_version=vault_session_version+1 WHERE id=$1',[id]);
  else driver.sqlite.prepare('UPDATE users SET vault_session_version=vault_session_version+1 WHERE id=?').run(id);
}

export async function listUsers() {
  if (driver.kind === 'pg') {
    const r = await driver.pool.query(`
      SELECT u.*, m.mfa_enabled, m.pending_setup, link.prime_id AS linked_prime_id, p.data AS prime_data
      FROM users u LEFT JOIN user_mfa m ON m.user_id = u.id
      LEFT JOIN prime_user_links link ON link.user_id = u.id
      LEFT JOIN primes p ON p.id = link.prime_id
      ORDER BY u.nom ASC, u.prenom ASC`);
    return r.rows.map((row) => ({
      ...normalizeUser(row),
      primeId: row.linked_prime_id ?? null,
      primeNom: row.prime_data ? parseData(row.prime_data).nom || null : null,
      mfa_enabled: row.mfa_enabled === true,
      mfa_pending: row.pending_setup === true,
    }));
  }
  const rows = driver.sqlite.prepare(`
    SELECT u.*, m.mfa_enabled, m.pending_setup, link.prime_id AS linked_prime_id, p.data AS prime_data
    FROM users u LEFT JOIN user_mfa m ON m.user_id = u.id
    LEFT JOIN prime_user_links link ON link.user_id = u.id
    LEFT JOIN primes p ON p.id = link.prime_id
    ORDER BY u.nom ASC, u.prenom ASC`).all();
  return rows.map((row) => ({
    ...normalizeUser(row),
    primeId: row.linked_prime_id ?? null,
    primeNom: row.prime_data ? parseData(row.prime_data).nom || null : null,
    mfa_enabled: row.mfa_enabled === 1,
    mfa_pending: row.pending_setup === 1,
  }));
}

export async function createUser({ email, passwordHash, prenom, nom, role }) {
  const key = String(email).trim().toLowerCase();
  if (driver.kind === 'pg') {
    const r = await driver.pool.query(
      `INSERT INTO users (email, password_hash, prenom, nom, role)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [key, passwordHash, prenom || '', nom || '', role || 'prime']
    );
    return normalizeUser(r.rows[0]);
  }
  const info = driver.sqlite.prepare(
    `INSERT INTO users (email, password_hash, prenom, nom, role) VALUES (?,?,?,?,?)`
  ).run(key, passwordHash, prenom || '', nom || '', role || 'prime');
  return getUserById(info.lastInsertRowid);
}

export async function createUserWithPrime({ email, passwordHash, prenom, nom, role }) {
  const key = String(email).trim().toLowerCase();
  const displayName = [prenom, nom].map((part) => String(part || '').trim()).filter(Boolean).join(' ') || key.split('@')[0];
  const initials = [prenom, nom].map((part) => String(part || '').trim().charAt(0).toUpperCase()).join('') || displayName.slice(0, 2).toUpperCase();
  const profile = { nom: displayName, avatarInitiales: initials, codeTitan: '', specialites: [], disponibilite: 'disponible' };
  if (driver.kind === 'pg') {
    const connection = await driver.pool.connect();
    try {
      await connection.query('BEGIN'); await loadLock(connection);
      const result = await connection.query(
        `INSERT INTO users (email, password_hash, prenom, nom, role)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [key, passwordHash, prenom || '', nom || '', role || 'prime']);
      const user = normalizeUser(result.rows[0]);
      const prime = await createPrime(profile, connection);
      await connection.query('INSERT INTO prime_user_links (user_id, prime_id) VALUES ($1,$2)', [user.id, prime.id]);
      await connection.query('COMMIT');
      return { user, prime };
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally { connection.release(); }
  }
  const ids = driver.sqlite.transaction(() => {
    const user = driver.sqlite.prepare('INSERT INTO users (email, password_hash, prenom, nom, role) VALUES (?,?,?,?,?)')
      .run(key, passwordHash, prenom || '', nom || '', role || 'prime');
    const data = primeData(profile);
    const fields = { data: JSON.stringify(data), ...legacyValues('primes', data) };
    const columns = [...Object.keys(fields), 'updated_at'];
    const prime = driver.sqlite.prepare(`INSERT INTO primes (${columns.join(',')}) VALUES (${Object.keys(fields).map(() => '?').join(',')},datetime('now'))`)
      .run(...Object.values(fields));
    driver.sqlite.prepare('INSERT INTO prime_user_links (user_id, prime_id) VALUES (?,?)')
      .run(user.lastInsertRowid, prime.lastInsertRowid);
    return { userId: user.lastInsertRowid, primeId: prime.lastInsertRowid };
  }).immediate();
  return { user: await getUserById(ids.userId), prime: await getPrimeForUser(ids.userId) };
}

export async function getPrimeForUser(userId) {
  if (driver.kind === 'pg') {
    const result = await driver.pool.query(
      'SELECT p.* FROM primes p JOIN prime_user_links link ON link.prime_id = p.id WHERE link.user_id = $1', [userId]);
    return normalizePrime(result.rows[0]);
  }
  return normalizePrime(driver.sqlite.prepare(
    'SELECT p.* FROM primes p JOIN prime_user_links link ON link.prime_id = p.id WHERE link.user_id = ?').get(userId));
}

export async function linkExistingUserToPrime(userId, primeId) {
  const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(primeId) || primeId <= 0) {
    throw fail(400, 'Usager ou Prime invalide');
  }
  if (driver.kind === 'pg') {
    const connection = await driver.pool.connect();
    try {
      await connection.query('BEGIN'); await loadLock(connection);
      const user = await connection.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE', [userId]);
      const prime = await connection.query('SELECT id FROM primes WHERE id = $1 FOR KEY SHARE', [primeId]);
      if (!user.rowCount || !prime.rowCount) throw fail(404, 'Usager ou Prime introuvable');
      const inserted = await connection.query(
        'INSERT INTO prime_user_links (user_id, prime_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING user_id', [userId, primeId]);
      if (!inserted.rowCount) throw fail(409, 'Cet usager ou ce Prime possède déjà une association');
      await connection.query('COMMIT');
    } catch (error) { await connection.query('ROLLBACK'); throw error; }
    finally { connection.release(); }
  } else {
    driver.sqlite.transaction(() => {
      const user = driver.sqlite.prepare('SELECT id FROM users WHERE id = ?').get(userId);
      const prime = driver.sqlite.prepare('SELECT id FROM primes WHERE id = ?').get(primeId);
      if (!user || !prime) throw fail(404, 'Usager ou Prime introuvable');
      const inserted = driver.sqlite.prepare('INSERT INTO prime_user_links (user_id, prime_id) VALUES (?,?) ON CONFLICT DO NOTHING')
        .run(userId, primeId);
      if (!inserted.changes) throw fail(409, 'Cet usager ou ce Prime possède déjà une association');
    }).immediate();
  }
  return getPrimeForUser(userId);
}

export async function seedAdminIfNone({ email, passwordHash, prenom, nom }) {
  const key = String(email).trim().toLowerCase();
  if (driver.kind === 'pg') {
    const connection = await driver.pool.connect();
    try {
      await connection.query('BEGIN'); await loadLock(connection);
      await connection.query("SELECT pg_advisory_xact_lock(hashtext('app-prime-admin-seed-v1'))");
      const existing = await connection.query(
        "SELECT 1 FROM users WHERE (role = 'admin' AND is_active = true) OR LOWER(email) = $1 LIMIT 1", [key],
      );
      let created = false;
      if (!existing.rowCount) {
        const result = await connection.query(
          `INSERT INTO users (email, password_hash, prenom, nom, role)
           VALUES ($1,$2,$3,$4,'admin') ON CONFLICT (email) DO NOTHING RETURNING id`,
          [key, passwordHash, prenom || '', nom || ''],
        );
        created = result.rowCount === 1;
      }
      await connection.query('COMMIT');
      return created;
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }
  return driver.sqlite.transaction(() => {
    const existing = driver.sqlite.prepare(
      "SELECT 1 FROM users WHERE (role = 'admin' AND is_active = 1) OR LOWER(email) = ? LIMIT 1",
    ).get(key);
    if (existing) return false;
    const result = driver.sqlite.prepare(
      `INSERT INTO users (email, password_hash, prenom, nom, role)
       VALUES (?,?,?,?,'admin') ON CONFLICT(email) DO NOTHING`,
    ).run(key, passwordHash, prenom || '', nom || '');
    return result.changes === 1;
  }).immediate();
}

export async function setUserActive(id, active) {
  if (driver.kind === 'pg') {
    await driver.pool.query('UPDATE users SET is_active = $1 WHERE id = $2', [!!active, id]);
  } else {
    driver.sqlite.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id);
  }
  return getUserById(id);
}

export async function updateUserRole(id, role) {
  if (driver.kind === 'pg') {
    await driver.pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, id]);
  } else {
    driver.sqlite.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  }
  return getUserById(id);
}

export async function countAdmins() {
  if (driver.kind === 'pg') {
    const r = await driver.pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND is_active = true`);
    return r.rows[0].n;
  }
  return driver.sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1`).get().n;
}

// ---------- MFA ----------

export async function getMfaByUserId(userId) {
  if (driver.kind === 'pg') {
    const r = await driver.pool.query('SELECT * FROM user_mfa WHERE user_id = $1', [userId]);
    return normalizeMfa(r.rows[0]);
  }
  return normalizeMfa(driver.sqlite.prepare('SELECT * FROM user_mfa WHERE user_id = ?').get(userId));
}

export async function upsertMfaPending(userId, secretEncrypted) {
  if (driver.kind === 'pg') {
    await driver.pool.query(
      `INSERT INTO user_mfa (user_id, secret_encrypted, mfa_enabled, pending_setup)
       VALUES ($1,$2,false,true)
       ON CONFLICT (user_id) DO UPDATE SET
         secret_encrypted = EXCLUDED.secret_encrypted,
         mfa_enabled = false, pending_setup = true, enabled_at = NULL,
         updated_at = CURRENT_TIMESTAMP`,
      [userId, secretEncrypted]
    );
  } else {
    driver.sqlite.prepare(
      `INSERT INTO user_mfa (user_id, secret_encrypted, mfa_enabled, pending_setup)
       VALUES (?,?,0,1)
       ON CONFLICT(user_id) DO UPDATE SET
         secret_encrypted = excluded.secret_encrypted,
         mfa_enabled = 0, pending_setup = 1, enabled_at = NULL,
         updated_at = datetime('now')`
    ).run(userId, secretEncrypted);
  }
  return getMfaByUserId(userId);
}

export async function enableMfa(userId) {
  if (driver.kind === 'pg') {
    await driver.pool.query(
      `UPDATE user_mfa SET mfa_enabled = true, pending_setup = false,
       enabled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1`,
      [userId]
    );
  } else {
    driver.sqlite.prepare(
      `UPDATE user_mfa SET mfa_enabled = 1, pending_setup = 0,
       enabled_at = datetime('now'), updated_at = datetime('now') WHERE user_id = ?`
    ).run(userId);
  }
  return getMfaByUserId(userId);
}

export async function resetMfa(userId) {
  if (driver.kind === 'pg') {
    await driver.pool.query('DELETE FROM user_mfa WHERE user_id = $1', [userId]);
  } else {
    driver.sqlite.prepare('DELETE FROM user_mfa WHERE user_id = ?').run(userId);
  }
}

// ---------- Métier : stockage JSON (pattern PRIsME BZ — colonne `data`) ----------
// Les entités stockent leur contenu dans une colonne `data` (JSONB en PG, TEXT JSON en SQLite).
// Les clés relationnelles (prime_id, client_id) sont AUSSI en colonnes réelles pour les jointures/cascades.

function parseData(value) {
  if (value && typeof value === 'object') return value; // PG JSONB déjà objet
  if (!value) return {};
  try { return JSON.parse(value); } catch { return {}; }
}

// Keep the old typed columns usable during the additive JSON migration.
// Clean databases have no such columns and only write `data`.
function legacyValues(table, data) {
  if (!driver.legacyColumns?.[table]) return {};
  if (table === 'primes') return {
    nom: data.nom, code_titan: data.codeTitan,
    specialites: JSON.stringify(data.specialites), disponibilite: data.disponibilite,
    avatar_initiales: data.avatarInitiales,
  };
  if (table === 'clients') return { nom: data.nom, secteur: data.secteur, statut: data.statut };
  return { titre: data.titre, statut: data.statut, echeance: data.echeance, note: data.note };
}

/** Insère une ligne {data, <fk>} et relit (SQLite/PG). */
async function insertJsonRow(table, data, fks = {}, connection = null) {
  if (driver.kind==='pg' && !connection) return loadMutationPg(tx=>insertJsonRow(table,data,fks,tx));
  const json = JSON.stringify(data || {});
  const fields = { ...fks, data: json, ...legacyValues(table, data) };
  const cols = Object.keys(fields);
  const values = Object.values(fields);
  if (driver.kind === 'pg') {
    const ph = cols.map((c, i) => (c === 'data' || c === 'specialites' ? `$${i + 1}::jsonb` : `$${i + 1}`));
    const r = await (connection || driver.pool).query(
      `INSERT INTO ${table} (${cols.join(',')}) VALUES (${ph.join(',')}) RETURNING *`, values,
    );
    if(table==='primes')await skills.ensureSpecialties(skills.adapter(driver,connection),data.specialites);
    return r.rows[0];
  }
  return driver.sqlite.transaction(() => {
  const loadAt=beginLoadSqlite(driver.sqlite);
  const sqliteCols = [...cols, 'updated_at'];
  const info = driver.sqlite.prepare(
    `INSERT INTO ${table} (${sqliteCols.join(',')}) VALUES (${cols.map(() => '?').join(',')},datetime('now'))`
  ).run(...values);
  if(table==='primes')skills.ensureSpecialtiesSqlite(driver.sqlite,data.specialites);
  reconcileSqlite(driver.sqlite,loadAt);
  return driver.sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(info.lastInsertRowid);
  }).immediate();
}

/** Met à jour data + fks et relit. */
async function updateJsonRow(table, id, data, fks = {}, connection=null) {
  if(driver.kind==='pg' && !connection) return loadMutationPg(tx=>updateJsonRow(table,id,data,fks,tx));
  const json = JSON.stringify(data || {});
  const fields = { data: json, ...fks, ...legacyValues(table, data) };
  const keepSpecialties=table==='primes'&&!Object.hasOwn(data,'specialites');
  if(keepSpecialties)delete fields.specialites;
  const cols = Object.keys(fields);
  const values = Object.values(fields);
  if (driver.kind === 'pg') {
    const sets = [...cols.map((c, i) =>
      c==='data'&&keepSpecialties?`data = jsonb_set($${i+1}::jsonb,'{specialites}',COALESCE(data->'specialites','[]'::jsonb))`:`${c} = $${i + 1}${c === 'data' || c === 'specialites' ? '::jsonb' : ''}`),
      'updated_at = CURRENT_TIMESTAMP'];
    const r = await connection.query(
      `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${cols.length + 1} RETURNING *`,
      [...values, id]
    );
    if(table==='primes'&&!keepSpecialties&&r.rows.length)await skills.ensureSpecialties(skills.adapter(driver,connection),data.specialites);
    return r.rows[0] || null;
  }
  return driver.sqlite.transaction(() => {
  const loadAt=beginLoadSqlite(driver.sqlite);
  const sets = [...cols.map(c => c==='data'&&keepSpecialties?"data = json_set(?, '$.specialites', json_extract(data,'$.specialites'))":`${c} = ?`), "updated_at = datetime('now')"];
  driver.sqlite.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values, id);
  if(table==='primes'&&!keepSpecialties&&driver.sqlite.prepare('SELECT 1 FROM primes WHERE id=?').get(id))skills.ensureSpecialtiesSqlite(driver.sqlite,data.specialites);
  reconcileSqlite(driver.sqlite,loadAt);
  return driver.sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) || null;
  }).immediate();
}

async function loadMutationPg(fn) {
 const tx=await driver.pool.connect();
 try {await tx.query('BEGIN');const loadAt=await beginLoadPg(tx);const result=await fn(tx);await reconcilePg(tx,loadAt);await tx.query('COMMIT');return result;}
 catch(e){await tx.query('ROLLBACK');throw e;}finally{tx.release();}
}
async function deleteRow(table, id) {
  if (driver.kind === 'pg') await loadMutationPg(tx=>tx.query(`DELETE FROM ${table} WHERE id = $1`, [id]));
  else driver.sqlite.transaction(()=>{const loadAt=beginLoadSqlite(driver.sqlite);driver.sqlite.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);reconcileSqlite(driver.sqlite,loadAt);}).immediate();
}

async function selectAll(table, orderBy) {
  if (driver.kind === 'pg') return (await driver.pool.query(`SELECT * FROM ${table} ORDER BY ${orderBy}`)).rows;
  return driver.sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all();
}

// ---------- Primes ----------

function normalizePrime(row) {
  if (!row) return null;
  const d = parseData(row.data);
  return {
    id: row.id,
    nom: d.nom || '',
    codeTitan: d.codeTitan || '',
    specialites: Array.isArray(d.specialites) ? d.specialites : [],
    disponibilite: d.disponibilite || 'disponible',
    avatarInitiales: d.avatarInitiales || '',
  };
}

function primeData({ nom, codeTitan, specialites, disponibilite, avatarInitiales }) {
  if(specialites!==undefined&&!Array.isArray(specialites))throw Object.assign(new Error('Spécialités invalides'),{statusCode:400});
  return {
    nom: nom || '',
    codeTitan: codeTitan || '',
    specialites: Array.isArray(specialites) ? specialites : [],
    disponibilite: disponibilite || 'disponible',
    avatarInitiales: avatarInitiales || '',
  };
}

export async function listPrimes() {
  return (await selectAll('primes', 'id ASC')).map(normalizePrime);
}

export async function listPrimesForUser(userId) {
  const own = await getPrimeForUser(userId);
  return own ? [own] : [];
}

export async function createPrime(input, connection = null) {
  return normalizePrime(await insertJsonRow('primes', primeData(input), {}, connection));
}

export async function updatePrime(id, input) {
  const data=primeData(input);
  if(!Object.hasOwn(input,'specialites'))delete data.specialites;
  return normalizePrime(await updateJsonRow('primes', id, data));
}

export async function updatePrimePortfolio(id, prime, changes) {
  return applyPrimePortfolio(driver, { primeData, clientData, legacyValues, normalizeClient, normalizePrime, parseData }, id, prime, changes);
}

export async function deletePrime(id) {
  const retained = () => Object.assign(new Error('Ce Prime possède des anciens suivis qui doivent être conservés'), { statusCode: 409 });
  try {
    if (driver.kind === 'sqlite') {
      return driver.sqlite.transaction(() => {
        if (driver.sqlite.prepare('SELECT 1 FROM suivis WHERE prime_id = ? LIMIT 1').get(id)) throw retained();
        driver.sqlite.prepare('DELETE FROM primes WHERE id = ?').run(id);
      }).immediate();
    }
    const tx = await driver.pool.connect();
    try {
      await tx.query('BEGIN'); await loadLock(tx);
      const present = (await tx.query('SELECT id FROM primes WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (present) {
        const history = await tx.query('SELECT 1 FROM suivis WHERE prime_id = $1 LIMIT 1', [id]);
        if (history.rowCount) throw retained();
        await tx.query('DELETE FROM primes WHERE id = $1', [id]);
      }
      await tx.query('COMMIT');
    } catch (error) { await tx.query('ROLLBACK'); throw error; }
    finally { tx.release(); }
  } catch (error) {
    if (error.code === '23503' || error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY'
      || (error.code === 'SQLITE_CONSTRAINT_TRIGGER' && error.message === 'FOREIGN KEY constraint failed')) {
      const conflict = new Error('Ce Prime est relié à un usager et ne peut pas être supprimé');
      conflict.statusCode = 409;
      throw conflict;
    }
    throw error;
  }
}

// ---------- Clients ----------

function normalizeClient(row) {
  if (!row) return null;
  const d = parseData(row.data);
  return {
    id: row.id,
    nom: d.nom || '',
    secteur: d.secteur || '',
    primeId: row.prime_id ?? null,
    statut: d.statut || 'actif',
    clientType: d.clientType === 'ti' || d.clientType === 'telecom' ? d.clientType : null,
    servoClientId: Number.isSafeInteger(d.servoClientId) && d.servoClientId > 0 ? d.servoClientId : null,
  };
}

function validateClientType(value) {
  if (value !== null && value !== 'ti' && value !== 'telecom') {
    throw Object.assign(new Error('Type de client invalide'), { statusCode: 400 });
  }
  return value;
}
function clientData({ nom, secteur, statut, servoClientId, clientType = null }) {
  return { nom: nom || '', secteur: secteur || '', statut: statut || 'actif',
    clientType: validateClientType(clientType),
    ...(Number.isSafeInteger(servoClientId) && servoClientId > 0 ? { servoClientId } : {}) };
}

export async function listClients() {
  return (await selectAll('clients', 'id ASC')).map(normalizeClient);
}

export async function listClientsForUser(userId) {
  const sql = `SELECT c.* FROM clients c
    JOIN prime_user_links link ON link.prime_id = c.prime_id
    WHERE link.user_id = ${driver.kind === 'pg' ? '$1' : '?'} ORDER BY c.id`;
  const rows = driver.kind === 'pg'
    ? (await driver.pool.query(sql, [userId])).rows
    : driver.sqlite.prepare(sql).all(userId);
  return rows.map(normalizeClient);
}

export async function createClient(input, connection = null) {
  if (driver.kind === 'pg') {
    if (connection) {
      const client = normalizeClient(await insertJsonRow('clients', clientData(input), { prime_id: input.primeId ?? null }, connection));
      await createTableauForClient(driver, client.id, connection);
      return client;
    }
    const tx = await driver.pool.connect();
    try {
      await tx.query('BEGIN'); await loadLock(tx);
      const client = await createClient(input, tx);
      await tx.query('COMMIT');
      return client;
    } catch (error) { await tx.query('ROLLBACK'); throw error; }
    finally { tx.release(); }
  }
  return driver.sqlite.transaction(() => {
    const data = clientData(input);
    const fields = { prime_id: input.primeId ?? null, data: JSON.stringify(data), ...legacyValues('clients', data) };
    const columns = Object.keys(fields);
    const row = driver.sqlite.prepare(`INSERT INTO clients (${columns.join(',')}, updated_at) VALUES (${columns.map(() => '?').join(',')}, datetime('now')) RETURNING *`)
      .get(...Object.values(fields));
    createInitialTableauSqlite(driver, row.id);
    return normalizeClient(row);
  }).immediate();
}

export async function toolFeed(actor) { return toolActivity.feed(driver,actor); }
export async function skillsMatrix(actor) {
 return skills.matrix(driver,actor);
}
export async function recordToolOpen(actor,module,id) { return toolActivity.recordOpen(driver,actor,module,id); }
export async function primeProfiles(actor) {
 const tower=await readTower(driver,actor);
 return tower.primes.map(p=>({id:p.id,nom:p.nom,codeTitan:p.codeTitan,specialites:p.specialites,avatarInitiales:p.avatarInitiales,disponibilite:p.manualAvailability,effectiveAvailability:p.effectiveAvailability,autoCharge:p.autoCharge,monthlyCount:p.monthlyCount}));
}
export async function controlTower(actor, now) { return readTower(driver,actor,now); }
export async function initializeLoadClock() { await readTower(driver); return startLoadClock(driver); }

export async function listTableaux(userId, admin) { return listTableauxRows(driver, userId, admin); }
export async function createTableau(clientId, userId, admin, expectedActiveId) { return createTableauForClient(driver, clientId, null, userId, admin, expectedActiveId); }
export async function updateTableauRubrique(id, key, input, userId, admin) {
  return updateRubriqueRow(driver, id, key, input, userId, admin);
}

export async function updateClient(id, input, expected) {
  const bad = () => Object.assign(new Error('État initial du client requis'), { statusCode: 400 });
  const conflict = () => Object.assign(new Error('Association modifiée depuis l’ouverture : rechargez les clients'), { statusCode: 409 });
  if (!expected || !Object.hasOwn(expected, 'primeId') || !Object.hasOwn(expected, 'servoClientId') ||
    (expected.primeId !== null && (!Number.isSafeInteger(expected.primeId) || expected.primeId <= 0)) ||
    (expected.servoClientId !== null && (!Number.isSafeInteger(expected.servoClientId) || expected.servoClientId <= 0))) throw bad();
  if (Object.hasOwn(input, 'clientType')) validateClientType(input.clientType);
  const update = (row) => {
    const current = normalizeClient(row);
    if (current.primeId !== expected.primeId || current.servoClientId !== expected.servoClientId) throw conflict();
    const nextType = Object.hasOwn(input, 'clientType') ? validateClientType(input.clientType) : current.clientType;
    if (current.clientType === 'ti' && nextType !== 'ti') {
      const exists = driver.kind === 'sqlite'
        ? driver.sqlite.prepare('SELECT 1 FROM client_onboardings WHERE client_id = ? UNION SELECT 1 FROM workstation_templates WHERE client_id = ? UNION SELECT 1 FROM workstation_dossiers WHERE client_id = ? LIMIT 1').get(id,id,id)
        : null;
      if (exists) throw Object.assign(new Error('Classement TI requis tant que des prises en charge sont conservées'), { statusCode: 409 });
    }
    const data = { ...parseData(row.data), ...clientData({ ...input, clientType: nextType, servoClientId: current.servoClientId }) };
    return { data: JSON.stringify(data), prime_id: input.primeId ?? null, ...legacyValues('clients', data) };
  };
  if (driver.kind === 'sqlite') {
    return driver.sqlite.transaction(() => {
      const loadAt=beginLoadSqlite(driver.sqlite);
      const row = driver.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(id);
      if (!row) return null;
      const fields = update(row);
      const keys = Object.keys(fields);
      driver.sqlite.prepare(`UPDATE clients SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
        .run(...Object.values(fields), id);
      reconcileSqlite(driver.sqlite,loadAt);
      return normalizeClient(driver.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(id));
    }).immediate();
  }
  const connection = await driver.pool.connect();
  try {
    await connection.query('BEGIN'); const loadAt=await beginLoadPg(connection);
    await connection.query("SELECT pg_advisory_xact_lock(hashtext('app-prime-servo-portfolio-v1'))");
    const row = (await connection.query('SELECT * FROM clients WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!row) { await connection.query('ROLLBACK'); return null; }
    if (normalizeClient(row).clientType === 'ti' && Object.hasOwn(input, 'clientType') && input.clientType !== 'ti') {
      const retained = await connection.query('SELECT 1 FROM client_onboardings WHERE client_id = $1 UNION SELECT 1 FROM workstation_templates WHERE client_id = $1 UNION SELECT 1 FROM workstation_dossiers WHERE client_id = $1 LIMIT 1', [id]);
      if (retained.rowCount) throw Object.assign(new Error('Classement TI requis tant que des prises en charge sont conservées'), { statusCode: 409 });
    }
    const fields = update(row);
    const keys = Object.keys(fields), values = Object.values(fields);
    const updated = (await connection.query(`UPDATE clients SET ${keys.map((key, i) => `${key} = $${i + 1}${key === 'data' ? '::jsonb' : ''}`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${keys.length + 1} RETURNING *`, [...values, id])).rows[0];
    await reconcilePg(connection,loadAt);
    await connection.query('COMMIT');
    return normalizeClient(updated);
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally { connection.release(); }
}

export async function listClientOnboardings(actor, filters) { return onboardings.list(driver,actor,filters); }
export async function listWorkstationTemplates(actor,query) { return workstation.listTemplates(driver,actor,query); }
export async function standardWorkstationTemplate() { return workstation.getStandardTemplate(driver); }
export async function reconcileWorkstationTemplate(actor,key) { return workstation.reconcileTemplate(driver,actor,key); }
export async function createWorkstationTemplate(actor,input) { return workstation.createTemplate(driver,actor,input); }
export async function updateWorkstationTemplate(actor,id,input) { return workstation.updateTemplate(driver,actor,id,input); }
export async function listWorkstationDossiers(actor,query) { return workstation.listDossiers(driver,actor,query); }
export async function reconcileWorkstationDossier(actor,key) { return workstation.reconcileDossier(driver,actor,key); }
export async function getWorkstationDossier(actor,id) { return workstation.getDossier(driver,actor,id); }
export async function createWorkstationDossier(actor,input) { return workstation.createDossier(driver,actor,input); }
export async function updateWorkstationDossier(actor,id,input) { return workstation.updateDossier(driver,actor,id,input); }
export async function archiveWorkstationDossier(actor,id,version) { return workstation.archiveDossier(driver,actor,id,version); }
export async function getClientOnboarding(id, actor) { return onboardings.detail(driver,id,actor); }
export async function getClientOnboardingHistory(id, actor, params) { return onboardings.historyPage(driver,id,actor,params); }
export async function createClientOnboarding(data, items, actor, requestKey) { return onboardings.create(driver,data,items,actor,requestKey); }
export async function reconcileClientOnboarding(requestKey, actor) { return onboardings.reconcile(driver,requestKey,actor); }
export async function updateClientOnboarding(id, data, items, actor, expectedVersion) { return onboardings.mutate(driver,id,data,items,actor,'updated',expectedVersion); }
export async function archiveClientOnboarding(id, actor, expectedVersion) { return onboardings.mutate(driver,id,null,undefined,actor,'deleted',expectedVersion); }
export async function restoreClientOnboarding(id, actor, expectedVersion) { return onboardings.mutate(driver,id,null,undefined,actor,'restored',expectedVersion); }
export async function clientOnboardingOptions(actor) { return onboardings.options(driver,actor); }

export async function deleteClient(id) {
  const retained = () => Object.assign(new Error('Client non supprimable : ses tableaux et anciens suivis doivent être conservés. Retirez plutôt son attribution au Prime.'), { statusCode: 409 });
  if (driver.kind === 'sqlite') {
    return driver.sqlite.transaction(() => {
      const present = driver.sqlite.prepare('SELECT 1 FROM clients WHERE id = ?').get(id);
      if (!present) return;
      const history = driver.sqlite.prepare('SELECT 1 FROM tableaux_suivi WHERE client_id = ? UNION SELECT 1 FROM suivis WHERE client_id = ? UNION SELECT 1 FROM client_onboardings WHERE client_id = ? UNION SELECT 1 FROM workstation_templates WHERE client_id = ? UNION SELECT 1 FROM workstation_dossiers WHERE client_id = ? LIMIT 1').get(id,id,id,id,id);
      if (history) throw retained();
      driver.sqlite.prepare('DELETE FROM clients WHERE id = ?').run(id);
    }).immediate();
  }
  const tx = await driver.pool.connect();
  try {
    await tx.query('BEGIN'); await loadLock(tx);
    const present = (await tx.query('SELECT id FROM clients WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (present) {
      const history = await tx.query('SELECT 1 FROM tableaux_suivi WHERE client_id = $1 UNION SELECT 1 FROM suivis WHERE client_id = $1 UNION SELECT 1 FROM client_onboardings WHERE client_id = $1 UNION SELECT 1 FROM workstation_templates WHERE client_id = $1 UNION SELECT 1 FROM workstation_dossiers WHERE client_id = $1 LIMIT 1', [id]);
      if (history.rowCount) throw retained();
      await tx.query('DELETE FROM clients WHERE id = $1', [id]);
    }
    await tx.query('COMMIT');
  } catch (error) { await tx.query('ROLLBACK'); throw error; }
  finally { tx.release(); }
}

// ---------- Suivis ----------

function normalizeSuivi(row) {
  if (!row) return null;
  const d = parseData(row.data);
  return {
    id: row.id,
    titre: d.titre || '',
    clientId: row.client_id ?? null,
    primeId: row.prime_id ?? null,
    statut: d.statut || 'a_faire',
    echeance: d.echeance || null,
    note: d.note || null,
  };
}

function suiviData({ titre, statut, echeance, note }) {
  return {
    titre: titre || '',
    statut: statut || 'a_faire',
    echeance: echeance || null,
    note: note || null,
  };
}

export async function listSuivis() {
  const sql=suiviComplements.listSql(driver.kind==='pg',false);
  const rows=driver.kind==='pg'?(await driver.pool.query(sql)).rows:driver.sqlite.prepare(sql).all();
  return rows.map(row=>suiviComplements.effective(row,normalizeSuivi));
}

export async function listSuivisForUser(userId) {
  const sql = suiviComplements.listSql(driver.kind==='pg',true);
  const rows = driver.kind === 'pg'
    ? (await driver.pool.query(sql, [userId])).rows
    : driver.sqlite.prepare(sql).all(userId);
  return rows.map((row) => ({ ...suiviComplements.effective(row,normalizeSuivi), primeId: row.effective_prime_id }));
}
export async function listSuiviComplements(id,actor,before) {return suiviComplements.history(driver,id,actor,before);}
export async function addSuiviComplement(id,actor,input) {return suiviComplements.append(driver,id,actor,input,normalizeSuivi);}

export async function createSuivi(input, connection = null) {
  return normalizeSuivi(await insertJsonRow('suivis', suiviData(input), { client_id: input.clientId ?? null, prime_id: input.primeId ?? null }, connection));
}

export async function updateSuivi(id, input) {
  return normalizeSuivi(await updateJsonRow('suivis', id, suiviData(input), { client_id: input.clientId ?? null, prime_id: input.primeId ?? null }));
}

export async function deleteSuivi(id) {
  await deleteRow('suivis', id);
}

// ---------- Seed métier (une seule fois, si les tables sont vides) ----------

async function countRows(table, connection = null) {
  if (driver.kind === 'pg') {
    const r = await (connection || driver.pool).query(`SELECT COUNT(*)::int AS n FROM ${table}`);
    return r.rows[0].n;
  }
  return driver.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

/** Insère les données initiales si primes/clients/suivis sont vides. Idempotent. */
export async function seedMetier() {
  return driver.kind === 'sqlite' ? withSqliteOwner(seedMetierBody) : seedMetierBody();
}

async function seedMetierBody() {
  const connection = driver.kind === 'pg' ? await driver.pool.connect() : null;
  const execute = sql => connection ? connection.query(sql) : driver.sqlite.exec(sql);
  try {
    await execute(connection ? 'BEGIN' : 'BEGIN IMMEDIATE');
    if (connection) await loadLock(connection);
    if (connection) await execute("SELECT pg_advisory_xact_lock(hashtext('app-prime-metier-seed-v1'))");
    if ((await countRows('primes', connection)) > 0 ||
        (await countRows('clients', connection)) > 0 ||
        (await countRows('suivis', connection)) > 0) {
      await execute('COMMIT');
      return false;
    }

  const primes = [
    { nom: 'Jean-Michel Caouette', codeTitan: 'Nightwing', specialites: ['M365', 'Power Automate', 'Gouvernance TI'], disponibilite: 'charge', avatarInitiales: 'JM' },
    { nom: 'Alexane Morin', codeTitan: 'Starfire', specialites: ['Réseau', 'Sécurité', 'FortiGate'], disponibilite: 'disponible', avatarInitiales: 'AM' },
    { nom: 'Carl Thibault', codeTitan: 'Cyborg', specialites: ['Infra serveur', 'SharePoint', 'Migration'], disponibilite: 'surcharge', avatarInitiales: 'CT' },
    { nom: 'Maude Girard', codeTitan: 'Raven', specialites: ['Sauvegardes', 'Continuité', 'Audit'], disponibilite: 'disponible', avatarInitiales: 'MG' },
  ];
  const primeIds = [];
  for (const p of primes) primeIds.push((await createPrime(p, connection)).id);

  const clients = [
    { nom: 'Coopérative funéraire des Deux Rives', secteur: 'Services funéraires', prime: 0, statut: 'actif' },
    { nom: 'Ville de Saint-Lin-Laurentides', secteur: 'Municipal', prime: 0, statut: 'actif' },
    { nom: 'COEFICIA CPA', secteur: 'Comptabilité / CPA', prime: 1, statut: 'actif' },
    { nom: 'Chabot Carrosserie', secteur: 'Automobile', prime: 2, statut: 'risque' },
    { nom: 'Ambioner', secteur: 'Ingénierie-conseil', prime: 2, statut: 'onboarding' },
    { nom: 'APE – Services d’aide à l’emploi', secteur: 'OBNL / Emploi', prime: 3, statut: 'actif' },
  ];
  const clientIds = [];
  for (const c of clients) clientIds.push((await createClient({ nom: c.nom, secteur: c.secteur, primeId: primeIds[c.prime], statut: c.statut }, connection)).id);

  const suivis = [
    { titre: 'Migration SharePoint — phase pilote', client: 4, prime: 2, statut: 'en_cours', echeance: '2026-11-15', note: 'Compagnie pilote du groupe.' },
    { titre: 'Test de restauration sauvegardes', client: 0, prime: 0, statut: 'a_faire', echeance: '2026-10-31' },
    { titre: 'Activation MFA tous comptes', client: 3, prime: 2, statut: 'bloque', echeance: '2026-10-25', note: 'En attente d’accès admin client.' },
    { titre: 'Prise de besoin initiale', client: 2, prime: 1, statut: 'termine', echeance: '2026-10-10' },
    { titre: 'Rapport trimestriel Q4', client: 5, prime: 3, statut: 'a_faire', echeance: '2026-12-15' },
    { titre: 'Revue posture sécurité', client: 1, prime: 0, statut: 'en_cours', echeance: '2026-11-05' },
  ];
  for (const s of suivis) await createSuivi({ titre: s.titre, clientId: clientIds[s.client], primeId: primeIds[s.prime], statut: s.statut, echeance: s.echeance, note: s.note || null }, connection);

  await execute('COMMIT');
  console.log('🌱 Données métier initiales insérées (primes/clients/suivis).');
  return true;
  } catch (error) {
    await execute('ROLLBACK');
    throw error;
  } finally {
    connection?.release();
  }
}
