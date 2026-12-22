# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright==1.65.2"]
# ///
"""App Prime compiled UI; isolated synthetic HTTP fixtures, no external requests."""
import os
import runpy
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
workspace = runpy.run_path(str(ROOT / 'scripts/workstation-workspace.browser.py'))
Fixture = workspace['Fixture']


class Handler(workspace['QuietHandler']):
    def do_GET(self):
        if '.' not in urlsplit(self.path).path:
            self.path = '/index.html'
        super().do_GET()


class AppFixture(Fixture):
    def route(self, route):
        req = route.request
        url = urlsplit(req.url)
        p = url.path
        if req.url.startswith(self.origin + '/api/') and req.method == 'GET':
            today = '2026-12-22'
            prime = dict(id=1, nom='Prime Démo', avatarInitiales='PD', specialites=['Réseau'], disponibilite='disponible')
            data = {
                '/api/control-tower': dict(period=dict(key='2026-12', start='2026-12-01', end='2027-01-01', last='2026-12-31', today=today, timeZone='America/Toronto'), clientCount=1, riskCount=0, primes=[], tasks=[]),
                '/api/clients': dict(clients=[dict(workspace['CLIENTS'][0], secteur='Démo', statut='actif')]),
                '/api/primes': dict(primes=[prime]),
                '/api/suivis': dict(suivis=[]),
                '/api/tableaux-suivi': dict(tableaux=[]),
                '/api/servo/clients': dict(clients=[]),
                '/api/admin/users': dict(users=[]),
                '/api/governance-raci': dict(canEdit=self.role == 'admin', revision=1, rows=[]),
                '/api/tool-activity': dict(recent=[], active=[], activeTotal=0, recentHasMore=False, activeHasMore=False, limit=10),
                '/api/client-onboardings/options': dict(clients=workspace['CLIENTS'][:1], techniciens=[dict(id=1, prenom='Prime', nom='Démo')]),
                '/api/client-onboardings': [],
                '/api/skills': dict(specialties=[], competences=[dict(id='network', name='Réseau', archived=False, version=1)], evaluations=[], primes=[dict(prime, monthlyCount=0)], canEdit=self.role == 'admin', availabilityAt=today),
            }
            if p in data:
                return route.fulfill(json=data[p])
        return super().route(route)


def run(f, mobile, baseline):
    p = f.page
    admin = f.role == 'admin'
    surfaces = set()
    evidence = os.environ.get('GUIDES_EVIDENCE')

    def screenshot(name):
        if evidence:
            p.screenshot(path=Path(evidence) / f'{f.role}-{p.viewport_size["width"]}-{name}.png', animations='disabled')

    def click(locator):
        locator.tap() if mobile else locator.click()

    def sidebar(label, path):
        menu = p.get_by_role('button', name='Ouvrir le menu')
        if mobile:
            click(menu)
        click(p.locator('#sidebar-links').get_by_role('link', name=label, exact=True))
        expect(p).to_have_url(f.origin + path)
        if mobile:
            expect(menu).to_have_attribute('aria-expanded', 'false')

    expected_paths = ['/', '/primes', '/clients', '/procedures', '/suivis', '/gouvernance']
    if admin:
        expected_paths.append('/administration')
    paths = p.locator('#sidebar-links a').evaluate_all('links => links.map(link => link.getAttribute("href"))')
    assert paths == expected_paths, (paths, expected_paths)

    def guide(key, screenshot_name=None):
        visible = p.locator('main details:visible').filter(has=p.locator('summary').get_by_text('Guide de cette page', exact=True))
        expect(visible).to_have_count(1)
        summary = visible.locator('summary')
        expect(summary).to_be_visible()
        expect(visible.locator('dt')).to_have_text(['Esprit', 'Fonctionnement'])
        expect(visible.locator('dd').first).to_be_hidden()
        bounds = summary.bounding_box()
        assert bounds and bounds['x'] >= 0 and bounds['x'] + bounds['width'] <= p.viewport_size['width'] + 1 and 44 <= bounds['height'] <= 48, (key, bounds)
        if mobile:
            summary.tap()
        else:
            summary.focus()
            p.keyboard.press('Shift+Tab')
            p.keyboard.press('Tab')
            expect(summary).to_be_focused()
            assert summary.evaluate("node => node.matches(':focus-visible')")
            summary.press('Enter')
        expect(visible.locator('dt').last).to_be_visible()
        copy = tuple(visible.locator('dd').all_text_contents())
        assert len(copy) == 2 and all(copy) and copy not in surfaces, (key, copy)
        surfaces.add(copy)
        assert visible.evaluate('node => node.scrollWidth <= node.clientWidth + 1'), key
        assert summary.evaluate('node => {const r=node.getBoundingClientRect(); return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===node || node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}'), key
        if screenshot_name:
            screenshot(screenshot_name)
        click(summary) if mobile else summary.press('Space')
        expect(visible.locator('dd').first).to_be_hidden()
        print(f'{f.role} {key}: {copy[0]} | {copy[1]}', flush=True)

    sidebar('Tour de contrôle', '/')
    if baseline:
        screenshot('baseline-dashboard')
    else:
        screenshot('dashboard-closed')
    guide('dashboard', 'dashboard-open')
    if mobile:
        menu = p.get_by_role('button', name='Ouvrir le menu')
        menu.tap()
        p.keyboard.press('Escape')
        expect(menu).to_be_focused()
    sidebar('Les Primes' if admin else 'Mon Prime', '/primes')
    guide('profiles')
    expect(p.get_by_text('Prime Démo', exact=True)).to_be_visible()
    if admin:
        click(p.get_by_role('button', name='Modifier', exact=True))
        expect(p.get_by_text('Modifier le Prime', exact=True)).to_be_visible()
        click(p.get_by_role('button', name='Annuler'))
    click(p.get_by_role('button', name='Maîtrise de polyvalence', exact=True))
    guide('skills-matrix')
    click(p.get_by_role('button', name='Synthèse équipe' if admin else 'Ma synthèse'))
    guide('skills-summary')
    if admin:
        click(p.get_by_role('button', name='Aide à l’attribution'))
        guide('skills-match')
        click(p.get_by_role('button', name='Gérer les compétences'))
        guide('skills-manage')
    else:
        expect(p.get_by_role('button', name='Aide à l’attribution')).to_have_count(0)
        expect(p.get_by_role('button', name='Gérer les compétences')).to_have_count(0)
    click(p.get_by_role('button', name='Profils et clients'))
    expect(p.get_by_text('Prime Démo', exact=True)).to_be_visible()
    sidebar('Clients', '/clients')
    guide('clients')
    expect(p.get_by_text('Atelier Boréal', exact=True)).to_be_visible()
    if admin:
        click(p.get_by_role('button', name='Modifier', exact=True))
        expect(p.get_by_text('Modifier le client', exact=True)).to_be_visible()
        click(p.get_by_role('button', name='Annuler'))
    sidebar('Suivis', '/suivis')
    guide('suivis')
    click(p.get_by_role('button', name='Ouvrir Atelier Boréal'))
    expect(p.get_by_role('button', name='Nouveau tableau')).to_be_visible()
    click(p.get_by_role('button', name='← Vue d’ensemble des clients'))
    sidebar('Gouvernance', '/gouvernance')
    guide('raci')
    if admin:
        click(p.get_by_role('button', name='Modifier la matrice'))
        click(p.get_by_role('button', name='Ajouter une tâche'))
        p.get_by_label('Tâche', exact=True).fill('Tâche fictive')
        p.once('dialog', lambda d: d.accept())
        click(p.get_by_role('button', name='Annuler'))
        expect(p.get_by_role('button', name='Modifier la matrice')).to_be_visible()
        sidebar('Administration', '/administration')
        guide('admin', 'administration-open')
    else:
        expect(p.get_by_role('button', name='Modifier la matrice')).to_have_count(0)
        expect(p.locator('#sidebar-links a[href="/administration"]')).to_have_count(0)
        p.goto(f.origin + '/administration')
        expect(p).to_have_url(f.origin + '/')
    sidebar('Trousse d’outils', '/procedures')
    guide('toolkit')
    click(p.get_by_role('link', name='Ouvrir l’outil →').and_(p.locator('a[href="/procedures/prise-en-charge"]')))
    expect(p).to_have_url(f.origin + '/procedures/prise-en-charge')
    guide('onboarding-register')
    title = p.get_by_label('Titre', exact=True)
    title.fill('Brouillon synthétique')
    click(p.get_by_role('button', name='Fonctionnement', exact=True))
    guide('onboarding-instructions')
    expect(p.get_by_text('1. Cadrer le client', exact=True)).to_be_visible()
    click(p.get_by_role('button', name='Registre'))
    expect(title).to_have_value('Brouillon synthétique')
    p.once('dialog', lambda d: d.accept())
    click(p.get_by_role('button', name='Nouvelle'))
    click(p.get_by_role('link', name='← Trousse d’outils'))
    click(p.get_by_role('link', name='Ouvrir l’outil →').and_(p.locator('a[href="/procedures/installation-postes"]')))
    expect(p).to_have_url(f.origin + workspace['PAGE'])
    guide('workstation-client', 'workstation-open')
    click(p.get_by_role('tab', name='Gabarits globaux'))
    guide('workstation-templates')
    click(p.get_by_role('tab', name='Historiques'))
    guide('workstation-history')
    assert len(surfaces) == (16 if admin else 13), len(surfaces)
    assert not [call for call in f.calls if call[0] != 'GET'], f.calls
    f.finish()


if __name__ == '__main__':
    dist = os.environ.get('GUIDES_DIST', ROOT / 'dist')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=dist)) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f'http://127.0.0.1:{server.server_port}'
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_BIN', '/usr/bin/google-chrome'), args=['--no-sandbox', '--disable-dev-shm-usage'])
        baseline = os.environ.get('GUIDES_BASELINE') == '1'
        for role in ('admin', 'prime'):
            for width, height in ((1440, 900), (390, 850)):
                run(AppFixture(browser, origin, width, height, role), width < 600, baseline)
                print(f'PASS {role} {width}×{height}', flush=True)
        browser.close()
