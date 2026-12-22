# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.65.2"]
# ///
"""After npm run build: uv run scripts/workstation-workspace.browser.py.
Full App/AuthProvider and native Chrome; synthetic API only, no backend.
Optional WORKSTATION_EVIDENCE captures screenshots and native downloads.
"""
import os
import runpy
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
QuietHandler = runpy.run_path(str(ROOT / 'scripts/login-autofill.browser.py'))['QuietHandler']
PAGE = '/procedures/installation-postes'
API = '/api/workstation-procedures'
CLIENTS = [{'id': 2, 'nom': 'Atelier Boréal', 'clientType': 'ti', 'primeId': 1},
           {'id': 4, 'nom': 'Studio Rivage', 'clientType': 'telecom', 'primeId': 1},
           {'id': 5, 'nom': 'Maison du Parc', 'clientType': None, 'primeId': None}]
STEPS = [{'title': 'Préparer le poste', 'steps': [
    {'id': 's1', 'title': 'Vérifier le clavier', 'note': 'NOTE-BOREAL'},
    {'id': 's2', 'title': 'Vérifier les applications', 'note': 'Consulter la liste du client.'},
]}]
A = dict(id=30, clientId=2, version=1, name='Préparation Windows', sections=STEPS)
B = dict(A, id=29, clientId=4, name='Poste de réception', sections=[dict(STEPS[0], steps=[dict(STEPS[0]['steps'][0], note='NOTE-RIVAGE')])])
VARIANT = dict(A, id=20, name='Variante — poste de prêt', sections=[dict(STEPS[0], steps=[dict(STEPS[0]['steps'][0], note='NOTE-PRET')])])
GLOBAL = dict(A, id=31, clientId=None, name='Montage Windows — standard')
HISTORY = dict(id=11, clientId=2, clientName=CLIENTS[0]['nom'], templateId=30,
               employee='Technicien démo', computer='POSTE-DEMO', ticket='TEST-1', date='2026-12-02',
               version=1, archivedAt='2026-12-03', sections=[{'title': 'Installation antérieure',
                   'steps': [dict(STEPS[0]['steps'][0], etat='fait', commentaire='COMMENTAIRE HISTORIQUE')]}])


class Handler(QuietHandler):
    def do_GET(self):
        if self.path == PAGE:
            self.path = '/index.html'
        super().do_GET()


class Fixture:
    def __init__(self, browser, origin, width, height, role='admin'):
        self.origin, self.role = origin, role
        self.templates: dict[int, dict[str, Any]] = {int(str(item['id'])): item for item in (A, B, VARIANT, GLOBAL)}
        self.receipts, self.calls, self.errors, self.unexpected = {}, [], [], []
        self.identity, self.fail_session = 88, False
        self.context = browser.new_context(viewport={'width': width, 'height': height},
                                           has_touch=width < 600, service_workers='block')
        self.context.route('**/*', self.route)
        self.page = self.context.new_page()
        self.page.set_default_timeout(3500)
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.goto(origin + PAGE)
        expect(self.page.get_by_role('heading', name='Procédures par client')).to_be_visible()

    def route(self, route):
        req = route.request
        url = urlsplit(req.url)
        method, path, query = req.method, url.path, parse_qs(url.query)
        if req.url.startswith(self.origin + '/'):
            if method == 'GET' and not path.startswith('/api/'):
                return route.continue_()
            self.calls.append((method, path, query, req.post_data_json if method in ('POST','PUT') else None))
            if path == '/api/auth/me':
                if self.fail_session:
                    return route.fulfill(status=503, json={'error': 'Fixture indisponible'})
                return route.fulfill(json={'user': {'id': self.identity, 'email':'demo@example.invalid',
                    'prenom':'Compte', 'nom':'Démo', 'role':self.role, 'is_active':True}})
            if path == '/api/clients':
                return route.fulfill(json={'clients': CLIENTS})
            if path == API + '/templates':
                if method == 'POST':
                    body = req.post_data_json
                    item = dict(body, id=40, version=1)
                    item.pop('requestKey')
                    self.templates[40] = self.receipts[body['requestKey']] = item
                    return route.fulfill(status=201, json={'template': item})
                if 'before' in query:
                    return route.fulfill(json=dict(templates=[VARIANT], nextBefore=None, hasMore=False))
                return route.fulfill(json=dict(templates=[self.templates[i] for i in sorted(self.templates, reverse=True) if i >= 29], nextBefore=29, hasMore=True))
            if path == API + '/templates/standard':
                return route.fulfill(json={'template': GLOBAL})
            if path.startswith(API + '/templates/by-request/'):
                key = path.rsplit('/',1)[1]
                return route.fulfill(json={'template': self.receipts[key]})
            if method == 'PUT' and path == API + '/templates/40':
                body = req.post_data_json
                assert body['expectedVersion'] == self.templates[40]['version']
                self.templates[40] = dict(self.templates[40], version=body['expectedVersion'] + 1, name=body['name'], sections=body['sections'])
                return route.fulfill(json={'template': self.templates[40]})
            if path == API + '/dossiers':
                return route.fulfill(json=dict(dossiers=[HISTORY], hasMore=False, nextBefore=None))
            if path == API + '/dossiers/11':
                return route.fulfill(json={'dossier': HISTORY})
            if path == API + '/audit-source':
                t = self.templates[int(query['templateId'][0])]
                c = next(c for c in CLIENTS if c['id'] == int(query['clientId'][0]))
                assert t['clientId'] == c['id']
                return route.fulfill(json={'client': c, 'template': t})
            if path == '/api/tool-activity' and method == 'POST':
                return route.fulfill(json=dict(recorded=True, module='workstation', id=11, openedAt='2026-12-02T12:00:00Z'))
        if url.netloc == 'fonts.googleapis.com' and req.resource_type == 'stylesheet':
            return route.fulfill(content_type='text/css', body='')
        self.unexpected.append((method, req.url))
        route.abort()

    def snap(self, name):
        if directory := os.environ.get('WORKSTATION_EVIDENCE'):
            self.page.screenshot(path=Path(directory) / f'{name}.png', animations='disabled')

    def finish(self):
        assert not self.errors, self.errors
        assert not self.unexpected, self.unexpected
        self.context.close()


def workspace(f, tag):
    p = f.page
    expect(p.get_by_label('Client', exact=True).locator('option').filter(has_text='Atelier Boréal')).to_have_count(1)
    f.snap(f'{tag}-accueil')
    tabs = p.get_by_role('tablist')
    expect(tabs.get_by_role('tab')).to_have_count(3)
    client, templates, history = [tabs.get_by_role('tab', name=name) for name in ('Procédures client','Gabarits globaux','Historiques')]
    for tab in (templates, history, client):
        tab.click()
        panel = p.get_by_role('tabpanel')
        expect(panel).to_have_count(1)
        guide = panel.locator('details').filter(has_text='Guide de cette page')
        guide.locator('summary').click()
        expect(guide.get_by_text('Esprit', exact=True)).to_be_visible()
        expect(guide.get_by_text('Fonctionnement', exact=True)).to_be_visible()
        guide.locator('summary').click()
    expect(p.get_by_role('button', name='Télécharger la procédure HTML')).to_have_count(0)
    selector = p.get_by_label('Client', exact=True)
    selector.select_option('2')
    procedure = p.get_by_label('Procédure enregistrée', exact=True)
    expect(procedure.locator('option').filter(has_text=VARIANT['name'])).to_have_count(1)
    expect(procedure.locator('option').filter(has_text=B['name'])).to_have_count(0)
    f.snap(f'{tag}-choix-client')
    if tag == 'bureau':
        procedure.focus()
        p.keyboard.press('ArrowDown')
        p.keyboard.press('ArrowDown')
        state = procedure.evaluate('(select) => [select.value, document.activeElement === select]')
        assert state == [str(VARIANT['id']), True], f'Two native ArrowDown presses should select the second procedure without leaving the select; got {state}'
        p.keyboard.press('ArrowUp')
        expect(procedure).to_have_value(str(A['id']))
        f.snap(f'{tag}-action-ouvrir')
        p.keyboard.press('Tab')
        expect(p.get_by_role('button', name='Ouvrir la procédure', exact=True)).to_be_focused()
        p.keyboard.press('Enter')
    else:
        procedure.select_option(str(A['id']))
        expect(p.get_by_role('heading', name='Éditeur de procédure client')).not_to_be_focused()
        f.snap(f'{tag}-action-ouvrir')
        p.get_by_role('button', name='Ouvrir la procédure', exact=True).tap()
    expect(p.get_by_role('heading', name='Éditeur de procédure client')).to_be_focused()
    expect(p.get_by_role('button', name='Télécharger la procédure HTML')).to_be_visible()
    expect(p.get_by_text('Audit Windows (.zip)', exact=True)).to_be_visible()
    assert p.evaluate('document.documentElement.scrollWidth === innerWidth'), 'horizontal overflow'
    if p.viewport_size['width'] < 600:
        assert p.get_by_role('heading', name='Éditeur de procédure client').bounding_box()['y'] < 440
    f.snap(f'{tag}-procedure')


def native_exports(f, folder, tag, client_id, procedure_id, marker):
    p = f.page
    button = p.get_by_role('button', name='Audit Windows (.zip)', exact=True)
    before = len(f.calls)
    with p.expect_download() as html_event:
        p.get_by_role('button', name='Télécharger la procédure HTML').click()
    html = html_event.value
    assert html.failure() is None and html.suggested_filename.endswith('.html')
    html_path = folder / f'{tag}.html'
    html.save_as(html_path)
    text = html_path.read_text()
    assert marker in text and 'COMMENTAIRE HISTORIQUE' not in text
    if button.get_attribute('aria-expanded') == 'false':
        button.click()
    f.snap(f'{tag}-audit')
    with p.expect_download() as zip_event:
        p.get_by_role('button', name='Télécharger la trousse d’audit (.zip)').click()
    zip_dl = zip_event.value
    assert zip_dl.failure() is None and zip_dl.suggested_filename == f'audit-client-{client_id}-procedure-{procedure_id}.zip'
    zip_path = folder / zip_dl.suggested_filename
    zip_dl.save_as(zip_path)
    with ZipFile(zip_path) as archive:
        assert archive.testzip() is None
        assert len(archive.namelist()) == 2
        ps1 = next(name for name in archive.namelist() if name.endswith('.ps1'))
        cmd = next(name for name in archive.namelist() if name.endswith('.cmd'))
        assert archive.read(ps1).startswith(b'\xef\xbb\xbf')
        script = archive.read(ps1).decode('utf-8-sig')
        assert marker in script and 'COMMENTAIRE HISTORIQUE' not in script
        assert ps1 in archive.read(cmd).decode('ascii')
    assert [q for method, path, q, _ in f.calls[before:] if path == API + '/audit-source'] == [
        {'clientId': [str(client_id)], 'templateId': [str(procedure_id)]}] * 2
    assert p.evaluate('document.documentElement.scrollWidth === innerWidth')
    return html_path


def workflows(f, folder, tag):
    p = f.page
    client, templates, history = [p.get_by_role('tab', name=n, exact=True) for n in ('Procédures client','Gabarits globaux','Historiques')]
    procedure = p.get_by_label('Procédure enregistrée', exact=True)
    selector = p.get_by_label('Client', exact=True)
    heading = p.get_by_role('heading', name='Éditeur de procédure client')
    note = p.get_by_label('Note étape 1.1')
    client.press('ArrowRight')
    expect(templates).to_be_focused()
    expect(templates).to_have_attribute('aria-selected', 'true')
    f.snap(f'{tag}-gabarits')
    if f.role != 'admin':
        expect(p.get_by_role('button', name='Nouveau modèle global')).to_have_count(0)
        expect(p.get_by_role('button', name='Ouvrir le gabarit', exact=False)).to_have_count(0)
    history.click()
    p.get_by_role('button', name='Ouvrir Technicien démo', exact=False).click()
    expect(p.get_by_role('heading', name='Dossier d’installation — Atelier Boréal')).to_be_focused()
    expect(p.get_by_label('Commentaire — Vérifier le clavier')).to_be_disabled()
    expect(p.get_by_role('button', name='Télécharger la procédure HTML')).to_have_count(0)
    if f.role != 'admin':
        expect(p.get_by_role('button', name='Supprimer l’historique', exact=False)).to_have_count(0)
    f.snap(f'{tag}-historique')
    p.evaluate('window.print = () => { window.printCalled = true; }')
    p.get_by_role('button', name='Imprimer', exact=True).click()
    assert p.evaluate('window.printCalled === true')
    p.emulate_media(media='print')
    expect(p.locator('.workstation-print-answer').filter(has_text='COMMENTAIRE HISTORIQUE')).to_be_visible()
    expect(p.get_by_role('tablist')).to_have_count(0)
    pdf = p.pdf(path=folder / f'{tag}-historique.pdf', format='Letter')
    assert pdf.startswith(b'%PDF')
    p.emulate_media(media='screen')
    client.click()
    expect(procedure).to_have_value(str(A['id']))
    note.fill('BROUILLON À CONSERVER')
    p.get_by_role('button', name='Ouvrir la procédure', exact=True).click()
    expect(heading).to_be_focused()
    expect(note).to_have_value('BROUILLON À CONSERVER')
    p.once('dialog', lambda dialog: dialog.dismiss())
    procedure.select_option(str(VARIANT['id']))
    expect(procedure).to_have_value(str(A['id']))
    expect(note).to_have_value('BROUILLON À CONSERVER')
    history.click()
    client.click()
    expect(note).to_have_value('BROUILLON À CONSERVER')
    p.once('dialog', lambda dialog: dialog.dismiss())
    selector.select_option('4')
    expect(selector).to_have_value('2')
    expect(note).to_have_value('BROUILLON À CONSERVER')
    f.fail_session = True
    p.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(p.get_by_role('button', name='Session non vérifiée — réessayer')).to_be_visible()
    expect(heading).to_have_count(0)
    f.fail_session = False
    p.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(note).to_have_value('BROUILLON À CONSERVER')
    # The copy action must respect the same unsaved-work confirmation.
    templates.click()
    duplicate = p.get_by_role('button', name=f"Dupliquer pour un client · {GLOBAL['name']}")
    p.once('dialog', lambda dialog: dialog.dismiss())
    duplicate.click()
    expect(templates).to_have_attribute('aria-selected', 'true')
    assert not [m for m,path,_,_ in f.calls if m in ('POST','PUT') and path.startswith(API + '/templates')]
    p.once('dialog', lambda dialog: dialog.accept())
    duplicate.click()
    expect(heading).to_be_focused()
    expect(p.get_by_label('Client du modèle')).to_have_value('2')
    expect(selector).to_have_count(0)
    expect(p.get_by_role('button', name='Télécharger la procédure HTML')).to_have_count(0)
    note.fill('COPIE-DEMO-ENREGISTREE')
    f.snap(f'{tag}-copie')
    p.get_by_role('button', name='Enregistrer pour ce client').click()
    expect(procedure).to_have_value('40')
    writes = [(m,b) for m,path,_,b in f.calls if m in ('POST','PUT') and path.startswith(API + '/templates')]
    assert len(writes) == 1 and writes[0][0] == 'POST' and writes[0][1]['clientId'] == 2
    assert f.templates[31] == GLOBAL
    p.reload()
    selector.select_option('2')
    procedure.select_option('40')
    expect(note).to_have_value('COPIE-DEMO-ENREGISTREE')
    native_exports(f, folder, f'{tag}-copie-export', 2, 40, 'COPIE-DEMO-ENREGISTREE')
    note.fill('VERSION-DEMO-2')
    p.get_by_role('button', name='Enregistrer pour ce client').click()
    expect(p.get_by_role('status').get_by_text('Procédure enregistrée pour Atelier Boréal.', exact=False)).to_be_visible()
    writes = [(m,b) for m,path,_,b in f.calls if m in ('POST','PUT') and path.startswith(API + '/templates')]
    assert len(writes) == 2 and writes[1][0] == 'PUT' and writes[1][1]['expectedVersion'] == 1
    p.reload()
    selector.select_option('2')
    procedure.select_option('40')
    expect(note).to_have_value('VERSION-DEMO-2')
    selector.select_option('4')
    procedure.select_option('29')
    native_exports(f, folder, f'{tag}-client-b', 4, 29, 'NOTE-RIVAGE')
    selector.select_option('2')
    procedure.select_option('20')
    html = native_exports(f, folder, f'{tag}-variante', 2, 20, 'NOTE-PRET')
    offline_context = f.context.browser.new_context(offline=True)
    offline = offline_context.new_page()
    offline.goto(html.as_uri())
    offline.get_by_role('checkbox', name='Terminé — Vérifier le clavier').check()
    assert offline.pdf(format='Letter').startswith(b'%PDF')
    offline_context.close()


if __name__ == '__main__':
    if directory := os.environ.get('WORKSTATION_EVIDENCE'):
        Path(directory).mkdir(parents=True, exist_ok=True)
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=ROOT / 'dist')) as server, sync_playwright() as pw, TemporaryDirectory() as scratch:
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f'http://127.0.0.1:{server.server_port}'
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_BIN'), args=['--no-sandbox', '--disable-dev-shm-usage'])
        for width, height, tag in ((1440,1000,'bureau'), (390,844,'mobile')):
            fixture = Fixture(browser, origin, width, height, 'admin' if tag == 'bureau' else 'prime')
            workspace(fixture, tag)
            workflows(fixture, Path(os.environ.get('WORKSTATION_EVIDENCE', scratch)), tag)
            fixture.finish()
            print(f'PASS workspace {tag}', flush=True)
        browser.close()
        server.shutdown()
