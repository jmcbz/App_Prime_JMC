# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.65.2"]
# ///
"""Run after npm run build: CHROME_BIN=/path/to/chrome uv run scripts/governance-raci.browser.py.
Uses the login browser harness's loopback static server and synthetic API policy.
Optional RACI_EVIDENCE points to a directory for screenshots; no backend is started.
"""
import copy
import os
import runpy
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

QuietHandler = runpy.run_path(str(Path(__file__).with_name('login-autofill.browser.py')))['QuietHandler']
MATRIX = '/api/governance-raci'
ROLES = ('prime', 'admin', 'sac', 'client', 'supplier')
DATA = [
    ('Suivis', 'Planifier la rencontre de suivi mensuelle', 'RACII'),
    ('Suivis', 'Consigner les décisions et les prochaines actions', 'RAC--'),
    ('Mises à jour', 'Valider la fenêtre de maintenance', 'CRIAI'),
    ('Mises à jour', 'Confirmer le déploiement des correctifs', 'ARCIR'),
    ('Proactif', 'Passer en revue les risques et les recommandations', 'RACII'),
    ('Escalade', 'Coordonner la résolution d’un incident prioritaire', 'CRAIR'),
    ('Tiers', 'Faire le point sur les engagements du fournisseur', 'ARCIR'),
    ('Suivis', 'Revoir les actions ouvertes après l’intervention', 'RC-AI'),
]
ROWS = [dict(id=f'fixture-{i}', category=category, task=task,
             assignments=dict(zip(ROLES, [None if c == '-' else c for c in codes])))
        for i, (category, task, codes) in enumerate(DATA)]


class RaciHandler(QuietHandler):
    def do_GET(self):
        if self.path == '/gouvernance':
            self.path = '/index.html'
        super().do_GET()


class Fixture:
    def __init__(self, browser, origin, width, height, role, can_edit):
        self.origin = origin
        self.role = role
        self.can_edit = can_edit
        self.revision = 8
        self.rows = copy.deepcopy(ROWS)
        self.writes = []
        self.unexpected = []
        self.errors = []
        self.context = browser.new_context(viewport={'width': width, 'height': height},
                                           has_touch=width < 600, service_workers='block')
        self.context.route('**/*', self.route)
        self.page = self.context.new_page()
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.goto(origin + '/gouvernance')
        expect(self.page.get_by_role('heading', name='Matrice RACI')).to_be_visible()
        expect(self.page.get_by_text('Révision 8', exact=True)).to_be_visible()

    def route(self, route):
        request = route.request
        url = urlsplit(request.url)
        method = request.method
        if f'{url.scheme}://{url.netloc}' == self.origin:
            if (method, url.path) == ('GET', '/api/auth/me'):
                route.fulfill(json={'user': {'id': 88, 'email': 'raci@example.invalid', 'prenom': 'Compte',
                                             'nom': 'Démo', 'role': self.role, 'is_active': True}})
                return
            if (method, url.path) == ('PUT', MATRIX):
                body = request.post_data_json
                self.writes.append(body)
                if self.role != 'admin' or not self.can_edit:
                    route.fulfill(status=403, json={'error': 'Fixture : écriture refusée.'})
                    return
                if body['expectedRevision'] != self.revision:
                    route.fulfill(status=409, json={'error': 'Fixture : la matrice a été modifiée ailleurs.'})
                    return
                self.rows = body['rows']
                self.revision += 1
            if url.path == MATRIX and method in ('GET', 'PUT'):
                route.fulfill(json=dict(rows=self.rows, canEdit=self.can_edit, revision=self.revision))
                return
            if method == 'GET' and not url.path.startswith('/api/'):
                route.continue_()
                return
        if url.netloc == 'fonts.googleapis.com' and request.resource_type == 'stylesheet':
            route.fulfill(content_type='text/css', body='')
            return
        self.unexpected.append((method, request.url))
        route.abort()

    def snap(self, name):
        if directory := os.environ.get('RACI_EVIDENCE'):
            self.page.screenshot(path=Path(directory) / f'{name}.png', animations='disabled')

    def verify(self):
        assert not self.unexpected, self.unexpected
        assert not self.errors, self.errors

    def close(self):
        self.context.close()


def presentation(f):
    p = f.page
    table = p.get_by_role('table', name='Attribution des responsabilités par tâche')
    f.snap('desktop-read')
    expect(table.get_by_role('columnheader', name='Direction TI', exact=True)).to_be_visible()
    expect(table.get_by_role('columnheader', name='Admin', exact=True)).to_have_count(0)
    assert table.get_by_role('columnheader').all_text_contents() == ['Tâche', 'Prime', 'Direction TI', 'SAC', 'Client', 'Fournisseur']

    headings = table.locator('th[scope="rowgroup"]').all_text_contents()
    assert headings == ['Suivis', 'Mises à jour', 'Proactif', 'Escalade', 'Tiers', 'Suivis'], headings
    assert table.locator('th[scope="row"]').all_text_contents() == [row['task'] for row in ROWS]
    cells = table.get_by_role('row').filter(has_text=ROWS[1]['task']).get_by_role('cell')
    assert cells.all_text_contents() == ['R', 'A', 'C', '—', '—']
    expect(cells.nth(1)).to_have_accessible_name('A — Approuve et répond du résultat')
    expect(cells.nth(3)).to_have_accessible_name('Non attribué')
    legend = p.locator('#raci-legend')
    for text in ('Réalise la tâche', 'Approuve et répond du résultat', 'Est consulté', 'Est informé', 'Non attribué'):
        expect(legend.get_by_text(text, exact=True)).to_be_visible()
    styles = legend.locator('li > span:first-child').evaluate_all('''nodes => {
        const luminance = color => color.match(/\\d+/g).slice(0, 3).map(Number).map(value => {
            const s = value / 255;
            return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
        }).reduce((total, value, i) => total + value * [.2126, .7152, .0722][i], 0);
        return nodes.slice(0,4).map(node => {
            const css = getComputedStyle(node);
            const l = [luminance(css.color), luminance(css.backgroundColor)].sort((a,b) => a-b);
            return [css.backgroundColor, (l[1] + .05) / (l[0] + .05)];
        });
    }''')
    assert len({color for color, _ in styles}) == 4 and all(ratio >= 4.5 for _, ratio in styles), styles
    print('Badge text contrast:', [round(ratio, 2) for _, ratio in styles], flush=True)
    assert not f.writes
    p.get_by_role('button', name='Modifier la matrice').click()
    f.snap('desktop-edit')
    expect(p.get_by_label('Direction TI', exact=True).first).to_have_value('A')
    expect(p.get_by_label('Admin', exact=True)).to_have_count(0)


def write_contract(f):
    p = f.page
    p.get_by_role('button', name='Modifier la matrice').click()
    field = p.locator('#raci-fixture-0-admin')
    save = p.get_by_role('button', name='Enregistrer la matrice')
    expect(save).to_be_disabled()
    p.get_by_role('button', name='Ajouter une tâche').click()
    first = p.get_by_role('group', name='Tâche 1', exact=True)
    expect(first.get_by_label('Catégorie', exact=True)).to_have_value('')
    first.get_by_role('button', name='Retirer la tâche').click()
    expect(save).to_be_disabled()
    field.click(); field.press('c'); field.press('Enter')
    expect(field).to_have_value('C')
    assert not f.writes
    p.once('dialog', lambda dialog: dialog.dismiss())
    p.get_by_role('button', name='Annuler').click()
    expect(field).to_have_value('C')
    p.once('dialog', lambda dialog: dialog.accept())
    p.get_by_role('button', name='Annuler').click()
    expect(field).to_have_count(0)
    assert not f.writes
    p.get_by_role('button', name='Modifier la matrice').click()
    field.select_option('C')
    save.click()
    expect(p.get_by_text('Matrice enregistrée.', exact=True)).to_be_visible()
    expect(p.get_by_text('Révision 9', exact=True)).to_be_visible()
    expected = copy.deepcopy(ROWS)
    expected[0]['assignments'] = {**dict(zip(ROLES, 'RACII')), 'admin': 'C'}
    assert f.writes == [{'expectedRevision': 8, 'rows': expected}]
    p.reload()
    expect(p.get_by_text('Révision 9', exact=True)).to_be_visible()
    p.get_by_role('button', name='Modifier la matrice').click()
    expect(field).to_have_value('C')
    field.select_option('I')
    f.revision = 10
    save.click()
    expect(p.get_by_role('alert')).to_have_text('Fixture : la matrice a été modifiée ailleurs.')
    expect(field).to_have_value('I')
    expect(save).to_be_disabled()
    assert f.writes[-1]['expectedRevision'] == 9 and len(f.writes) == 2
    assert f.rows == expected
    p.once('dialog', lambda dialog: dialog.accept())
    p.get_by_role('button', name='Abandonner et recharger').click()
    expect(p.get_by_text('Révision 10', exact=True)).to_be_visible()
    p.get_by_role('button', name='Modifier la matrice').click()
    expect(field).to_have_value('C')


def readonly(f):
    p = f.page
    expect(p.get_by_text('Lecture seule', exact=True)).to_be_visible()
    expect(p.get_by_role('button', name='Modifier la matrice')).to_have_count(0)
    expect(p.get_by_role('table').get_by_text(ROWS[0]['task'], exact=True)).to_be_visible()
    assert not f.writes
    if f.role == 'prime' and not f.can_edit:
        f.snap('desktop-prime-readonly')


def responsive(f):
    p = f.page
    width = p.viewport_size['width']
    f.snap(f'{width}-read')
    region = p.get_by_role('region', name='Attribution des responsabilités par tâche')
    expect(region).to_be_visible()
    assert p.evaluate('document.documentElement.scrollWidth === innerWidth')
    m = region.evaluate('''el => { const r = el.getBoundingClientRect();
        return {left:r.left,right:r.right,client:el.clientWidth,scroll:el.scrollWidth,overflow:getComputedStyle(el).overflowX}; }''')
    assert 0 <= m['left'] < m['right'] <= width, m
    assert m['overflow'] in ('auto', 'scroll'), m
    def paint_header(name):
        header = region.get_by_role('columnheader', name=name, exact=True)
        paint = header.evaluate('''el => { const range = document.createRange(); range.selectNodeContents(el);
            return [...range.getClientRects()].every(r => [0.05,0.25,0.5,0.75,0.95].every(f =>
                el.contains(document.elementFromPoint(r.left + f * r.width, r.top + r.height / 2)))); }''')
        assert paint, f'{width}: {name} clipped or occluded'
    if width < 600:
        assert m['scroll'] > m['client'], m
        for name in ('Tâche', 'Prime', 'Direction TI'):
            paint_header(name)
        region.hover(position={'x': 100, 'y': 25})
        p.mouse.wheel(m['scroll'], 0)
        p.wait_for_function('''el => el.scrollLeft >= el.scrollWidth - el.clientWidth - 2''', arg=region.element_handle())
        f.snap(f'{width}-scrolled')
        paint_header('Fournisseur')
        # Swiping right from the far edge must move the actual scrollport back left.
        cdp = f.context.new_cdp_session(p)
        box = region.bounding_box()
        assert box is not None
        y = int(box['y'] + 25)
        for event, points in [('touchStart', [{'x': 66, 'y': y}]),
                              *[('touchMove', [{'x': x, 'y': y}]) for x in (90, 140, 200, 260, 320)],
                              ('touchEnd', [])]:
            cdp.send('Input.dispatchTouchEvent', {'type': event, 'touchPoints': points})
        p.wait_for_function('''el => el.scrollLeft < el.scrollWidth - el.clientWidth - 60''', arg=region.element_handle())
    else:
        for name in ('Tâche', 'Direction TI', 'Fournisseur'):
            paint_header(name)
    if width < 600:
        p.get_by_role('button', name='Modifier la matrice').click()
        field = p.get_by_label('Direction TI', exact=True).first
        field.click(); field.press('i'); field.press('Enter')
        expect(field).to_have_value('I')
        f.snap(f'{width}-edit')
        assert p.evaluate('document.documentElement.scrollWidth === innerWidth')
        p.get_by_role('button', name='Enregistrer la matrice').click()
        expect(p.get_by_text('Révision 9', exact=True)).to_be_visible()
        assert f.writes[0]['rows'][0]['assignments']['admin'] == 'I'


def main(browser, origin):
    print('Chrome', browser.version, flush=True)
    scenarios = [
        (presentation, 1440, 1000, 'admin', True),
        (write_contract, 1440, 1000, 'admin', True),
        (readonly, 1440, 1000, 'prime', False),
        (readonly, 1440, 1000, 'prime', True),
        (readonly, 1440, 1000, 'admin', False),
        (responsive, 390, 844, 'admin', True),
        (responsive, 1024, 900, 'admin', True),
    ]
    failures = []
    expect.set_options(timeout=2500)
    for check, width, height, role, can_edit in scenarios:
        name = f'{check.__name__} {width}×{height} {role} canEdit={can_edit}'
        fixture = Fixture(browser, origin, width, height, role, can_edit)
        try:
            check(fixture)
            fixture.verify()
        except Exception as error:
            failures.append(name)
            print(f'FAIL {name}: {error}', flush=True)
        else:
            print(f'PASS {name}', flush=True)
        finally:
            fixture.close()
    if failures:
        raise SystemExit(f'Failed: {failures}')


if __name__ == '__main__':
    dist = Path(__file__).resolve().parents[1] / 'dist'
    if not (dist / 'index.html').is_file():
        raise SystemExit('Missing dist/index.html; run npm run build first.')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(RaciHandler, directory=dist)) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=os.environ.get('CHROME_BIN'))
                main(browser, f'http://127.0.0.1:{server.server_port}')
        finally:
            server.shutdown()
            worker.join()
