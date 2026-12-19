import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';

const enabled = process.env.APP_PRIME_RACI_FIXTURE === '1';
const base = 'http://127.0.0.1:4196';
const dsn = 'postgresql://raci_fixture@localhost/raci_fixture?host=/var/lib/postgresql/prime-raci&port=5496&sslmode=disable';

// No application imports or database access before proving isolation.
test('shared governance matrix: grants, revision, validation and upgrade preservation', { skip: !enabled }, async () => {
  for (const ns of ['mnt', 'net']) assert.notEqual(readlinkSync(`/proc/self/ns/${ns}`), readlinkSync(`/proc/1/ns/${ns}`));
  assert.equal(process.env.DATABASE_URL, dsn);
  assert.ok(statSync('/var/lib/postgresql/prime-raci/.s.PGSQL.5496').isSocket());
  assert.match(readFileSync('/proc/self/mountinfo', 'utf8'), / \/var\/lib\/postgresql .* - tmpfs /);
  assert.ok(!existsSync('.env') && !existsSync('server/.env'));

  const db = await import('./database/index.js');
  const auth = await import('./auth.js');
  let child, driver;
  async function start(root = '.') {
    let log = '';
    child = spawn(process.execPath, ['server/index.js'], { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', b => log += b);
    child.stderr.on('data', b => log += b);
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* booting */ }
      if (child.exitCode !== null) break;
      await wait(50);
    }
    throw new Error(log);
  }
  async function stop() {
    if (child?.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
  }
  async function call(method, token, body, path = '/api/governance-raci', headers = {}) {
    const response = await fetch(base + path, {
      method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }
  async function issue(user) {
    await db.upsertMfaPending(user.id, `isolated-account-${user.id}`);
    return auth.issueSessionToken(user, await db.enableMfa(user.id));
  }
  try {
    // Boot the remote baseline first, then exercise candidate boot on its populated schema.
    await start(process.env.RACI_BASELINE);
    const { Pool } = (await import('pg')).default;
    const baseline = new Pool({ connectionString: dsn, ssl: false });
    const snapshot = pool => pool.query(`SELECT 'primes' AS relation, id, row_to_json(primes)::text AS row FROM primes UNION ALL
      SELECT 'clients', id, row_to_json(clients)::text FROM clients UNION ALL SELECT 'suivis', id, row_to_json(suivis)::text FROM suivis
      UNION ALL SELECT 'tableaux_suivi', id, row_to_json(tableaux_suivi)::text FROM tableaux_suivi
      UNION ALL SELECT 'tableau_rubriques', tableau_id, row_to_json(tableau_rubriques)::text FROM tableau_rubriques
      UNION ALL SELECT 'suivi_complements', id, row_to_json(suivi_complements)::text FROM suivi_complements
      ORDER BY relation,id,row`).then(r => r.rows);
    let original;
    try {
      assert.equal((await baseline.query("SELECT to_regclass('prime_governance_raci') AS matrix")).rows[0].matrix, null);
      await baseline.query(`INSERT INTO suivi_complements (suivi_id, author_id, statut, note)
        VALUES ((SELECT min(id) FROM suivis), (SELECT min(id) FROM users), 'en_cours', 'Témoin historique')`);
      original = await snapshot(baseline);
      for (const relation of ['primes', 'clients', 'suivis', 'tableaux_suivi', 'tableau_rubriques', 'suivi_complements']) assert.ok(original.some(row => row.relation === relation), relation);
    } finally { await baseline.end(); }
    await stop();
    await start();
    driver = await db.initDb();
    assert.deepEqual(await snapshot(driver.pool), original);

    const admin = await db.getUserByEmail('raci-admin@example.invalid');
    const adminToken = await issue(admin);
    const prime = await db.createUser({ email: 'raci-prime@example.invalid', passwordHash: 'fixture', prenom: 'Prime', nom: 'Fixture', role: 'prime' });
    const primeToken = await issue(prime); // No portfolio linkage required for the shared matrix.
    const initial = await call('GET', adminToken);
    assert.equal(initial.status, 200, 'matrix endpoint exists');
    assert.equal(initial.data.revision, 1);
    assert.equal(initial.data.canEdit, true);
    assert.deepEqual([...new Set(initial.data.rows.map(row => row.category))], ['Suivis', 'Mises à jour', 'Proactif', 'Escalade', 'Tiers']);
    const shared = await call('GET', primeToken);
    assert.deepEqual(shared, { status: 200, data: { ...initial.data, canEdit: false } });
    assert.equal((await call('GET')).status, 401);
    assert.equal((await call('PUT', undefined, {})).status, 401);
    const rows = initial.data.rows.map((row, i) => i === 0 ? { ...row, task: 'Suivi révisé', assignments: { ...row.assignments, sac: 'C' } } : row);
    rows.push({ id: 'fixture-task', category: 'Tiers', task: 'Vérifier les engagements', assignments: { prime: 'R', admin: 'A', sac: 'C', client: 'I', supplier: null } });
    const edit = { expectedRevision: 1, rows };
    assert.equal((await call('PUT', primeToken, edit)).status, 403);
    assert.equal((await call('PUT', undefined, edit, undefined, { Cookie: `${auth.COOKIE_NAME}=${adminToken}`, Origin: 'https://fixture.invalid' })).status, 403);
    const first = rows[0];
    for (const bad of [
      { ...edit, expectedRevision: '1' }, { ...edit, canEdit: true }, { ...edit, rows: [first, first] },
      { ...edit, rows: [{ ...first, task: '   ' }] }, { ...edit, rows: [{ ...first, assignments: { ...first.assignments, client: 'admin' } }] },
      { ...edit, rows: [{ ...first, assignments: { ...first.assignments, thirdParty: 'I' } }] },
      { ...edit, rows: [{ ...first, id: 'fake\n' }] }, { ...edit, rows: Array(151).fill(first) },
    ]) assert.equal((await call('PUT', adminToken, bad)).status, 400);
    assert.deepEqual(await call('GET', adminToken), initial);
    const race = await Promise.all([edit, { ...edit, rows: rows.slice(1) }].map(body => call('PUT', adminToken, body)));
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    const winner = race.find(r => r.status === 200).data;
    assert.equal(winner.revision, 2);
    assert.deepEqual((await call('GET', primeToken)).data, { ...winner, canEdit: false });
    await stop(); await start();
    assert.deepEqual((await call('GET', adminToken)).data, winner);

    // Revoke the role while the authenticated HTTP writer is waiting on the singleton.
    const blocker = await driver.pool.connect();
    let pending;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM prime_governance_raci WHERE id=1 FOR UPDATE');
      pending = call('PUT', adminToken, { expectedRevision: 2, rows });
      let observed = false;
      for (let i = 0; i < 100 && !observed; i++) {
        observed = (await driver.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%prime_governance_raci%FOR UPDATE%' AND pid<>pg_backend_pid()")).rows.length > 0;
        if (!observed) await wait(20);
      }
      assert.ok(observed, 'writer waits on real singleton lock');
      await db.updateUserRole(admin.id, 'prime');
      await blocker.query('COMMIT');
      assert.equal((await pending).status, 403);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await pending; }
    assert.deepEqual((await call('GET', adminToken)).data, { ...winner, canEdit: false });
    await db.resetMfa(prime.id);
    assert.equal((await call('GET', primeToken)).status, 401);
    assert.deepEqual(await snapshot(driver.pool), original);
    if (process.env.RACI_BROWSER) {
      await db.updateUserRole(admin.id, 'admin');
      const browserPrime = await issue(prime);
      const browser = spawnSync(process.env.RACI_PYTHON, [process.env.RACI_BROWSER], {
        env: { ...process.env, RACI_COOKIE_NAME: auth.COOKIE_NAME, RACI_ADMIN: adminToken, RACI_PRIME: browserPrime }, stdio: 'inherit', timeout: 90000,
      });
      assert.ifError(browser.error);
      assert.equal(browser.status, 0, 'real Chromium acceptance');
      assert.deepEqual(await snapshot(driver.pool), original);
    }
  } finally {
    await stop();
    await driver?.pool.end();
  }
});
