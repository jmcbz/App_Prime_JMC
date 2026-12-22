# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.65.2"]
# ///
"""After npm run build: uv run scripts/login-autofill.browser.py [scenario ...].
Set CHROME_BIN for system Chrome. Loopback dist + synthetic responses only;
no backend, saved credentials or native PIN.
"""

import os
import sys
from collections import defaultdict
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import Any

from playwright.sync_api import expect, sync_playwright

ME, LOGIN, MFA, LOGOUT, SETUP = ('/api/auth/' + suffix for suffix in
                                 ('me', 'login', 'mfa/login/verify', 'logout', 'mfa/setup/confirm'))
REVEAL = '[data-testid="sign-in-reveal"]'
OBSERVE_REVEAL = f'''window.revealCount = 0;
    window.revealTimes = [];
    new MutationObserver(records => {{
      for (const record of records) {{
        for (const node of record.addedNodes) if (node.nodeType === 1 && node.matches({REVEAL!r})) {{
          window.revealCount++;
          window.revealTimes.push(performance.now());
        }}
        for (const node of record.removedNodes)
          if (node.nodeType === 1 && node.matches({REVEAL!r})) window.revealTimes.push(performance.now());
      }}
    }}).observe(document, {{subtree: true, childList: true}});'''
INPUT = {'email': 'autofill@example.invalid', 'password': 'browser-fixture-only'}
CHALLENGE = {'mfaRequired': True, 'mfaToken': 'fixture-challenge'}
CODE = '123456'
ANONYMOUS = {'status': 401, 'json': {'error': 'Fixture: no session'}}
A, B = ({'id': i, 'email': f'account-{i}@example.invalid', 'prenom': 'Fixture',
         'nom': str(i), 'role': 'prime', 'is_active': True} for i in (101, 202))


class Fixture:
    def __init__(self, context, origin):
        self.origin = origin
        self.requests = defaultdict(list)
        self.unexpected = []
        self.errors = []
        context.route('**/*', self.intercept)
        self.page = context.new_page()
        self.page.set_default_timeout(3000)
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.goto(origin)
        self.email = self.page.locator('#login-email')
        self.otp = self.page.locator('input[autocomplete="one-time-code"]')
        self.sidebar = self.page.locator('#primary-navigation')
        self.form = self.page.locator('form')

    def intercept(self, route):
        request = route.request
        if request.url.startswith(self.origin + '/'):
            path = request.url[len(self.origin):]
            if (request.method, path) in {('GET', ME), ('POST', LOGIN), ('POST', MFA), ('POST', LOGOUT), ('POST', SETUP)}:
                self.requests[path].append(route)
                return
            if request.method == 'GET' and not path.startswith('/api/'):
                route.continue_()
                return
            # This fixture verifies the shell, not dashboard data.
            if request.method == 'GET' and path in {'/api/control-tower', '/api/tool-activity'}:
                route.fulfill(status=503, json={'error': 'Fixture: no dashboard data'})
                return
        if request.url.startswith('https://fonts.googleapis.com/css2?') and request.resource_type == 'stylesheet':
            route.fulfill(content_type='text/css', body='')
            return
        self.unexpected.append((request.method, request.url))
        route.abort()

    def settle_ui(self):
        self.page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')

    def request(self, path, action):
        count = len(self.requests[path])
        with self.page.expect_request(self.origin + path):
            action()
        self.settle_ui()
        assert len(self.requests[path]) == count + 1, f'Expected exactly one {path} request'
        return self.requests[path][-1]

    def respond(self, route, **response):
        with self.page.expect_request_finished(lambda req: req == route.request):
            route.fulfill(**response)
        self.settle_ui()

    def initial(self, response=ANONYMOUS):
        expect(self.page.locator('.animate-spin')).to_be_visible()
        expect(self.page.locator('#login-email, #primary-navigation')).to_have_count(0)
        assert len(self.requests[ME]) == 1, 'Expected one initial session check'
        self.respond(self.requests[ME][0], **response)

    def refresh(self, event):
        if event == 'focus':
            js = "window.dispatchEvent(new Event('focus'))"
        else:
            js = """() => {
                if (document.visibilityState !== 'visible') throw new Error('Expected visible page');
                document.dispatchEvent(new Event('visibilitychange'));
            }"""
        return self.request(ME, lambda: self.page.evaluate(js))

    def fill_credentials(self):
        expect(self.page.get_by_role('heading', name='Connexion')).to_be_visible()
        actual = self.form.locator('input').evaluate_all("""inputs => inputs.map(input => [
          input.type, input.labels[0]?.textContent.trim() ?? null,
          input.id, input.name, input.getAttribute('autocomplete'),
        ])""")
        assert actual == [['email', 'Courriel', 'login-email', 'email', 'username'],
                          ['password', 'Mot de passe', 'login-password', 'password', 'current-password']], actual
        for label, value in zip(('Courriel', 'Mot de passe'), INPUT.values()):
            control = self.page.get_by_label(label, exact=True)
            expect(control).to_have_value('')
            control.fill(value)

    def submit(self, path, payload):
        route = self.request(path, self.form.locator('button[type="submit"]').click)
        assert route.request.post_data_json == payload, f'Unexpected payload for {path}'
        return route

    def challenge(self):
        self.respond(self.submit(LOGIN, INPUT), json=CHALLENGE)
        expect(self.page.get_by_text('Vérification', exact=True)).to_be_visible()
        expect(self.otp).to_have_value('')
        self.otp.fill(CODE)

    def submit_code(self):
        return self.submit(MFA, {'mfaToken': CHALLENGE['mfaToken'], 'code': CODE})

    def preserve(self, event):
        nodes = self.form.locator('input').element_handles()
        assert nodes, 'Expected form controls before refresh'
        values = [node.evaluate('node => node.value') for node in nodes]
        held = self.refresh(event)
        attached = "node => node.isConnected && node.form === document.querySelector('form')"
        for phase in ('pending', 'after 401'):
            assert all(node.evaluate(attached) for node in nodes), f'{event}: original input detached ({phase})'
            assert [node.evaluate('node => node.value') for node in nodes] == values, f'{event}: lost input values ({phase})'
            expect(self.form).to_be_visible()
            button = self.form.locator('button[type="submit"]')
            if phase == 'pending':
                expect(button).to_be_disabled()
                counts = [len(self.requests[path]) for path in (LOGIN, MFA)]
                self.form.dispatch_event('submit')
                self.settle_ui()
                assert [len(self.requests[path]) for path in (LOGIN, MFA)] == counts, 'Submitted during /me'
                self.respond(held, **ANONYMOUS)
            else:
                expect(button).to_be_enabled()

    def shell(self, user):
        expect(self.sidebar.get_by_text(user['email'], exact=True)).to_be_visible()


def credentials_survive(fixture, event):
    fixture.initial()
    fixture.fill_credentials()
    fixture.preserve(event)
    assert not fixture.requests[LOGIN]
    fixture.challenge()
    assert len(fixture.requests[LOGIN]) == 1


def mfa_survives(fixture):
    fixture.initial()
    fixture.fill_credentials()
    fixture.challenge()
    for event in ('focus', 'visibilitychange'):
        fixture.preserve(event)
    fixture.respond(fixture.submit_code(), json={'success': True, 'user': A})
    fixture.shell(A)


def protected_shell(fixture):
    fixture.initial({'json': {'user': A}})
    fixture.shell(A)
    old = fixture.sidebar.element_handle()
    for event, user in (('focus', A), ('visibilitychange', B), ('focus', None)):
        held = fixture.refresh(event)
        expect(fixture.sidebar).to_be_hidden()
        assert fixture.sidebar.evaluate("node => !!node.closest('[hidden][inert][aria-hidden=true]')")
        assert not fixture.email.count()
        fixture.respond(held, **({'json': {'user': user}} if user else ANONYMOUS))
        if user:
            fixture.shell(user)
            assert old.evaluate('node => node.isConnected') == (user == A)
        else:
            expect(fixture.email).to_be_visible()
            assert not fixture.sidebar.count(), '401 must unmount the private shell'


def stale_success(fixture, kind, boundary):
    fixture.initial()
    fixture.fill_credentials()
    if kind == 'mfa':
        fixture.challenge()
        post = fixture.submit_code()
    else:
        post = fixture.submit(LOGIN, INPUT)
    held = fixture.refresh('focus')
    if boundary == 'anonymous':
        fixture.respond(held, **ANONYMOUS)
        fixture.respond(post, json={'success': True, 'user': A})
        assert not fixture.sidebar.count(), 'Late POST superseded a newer 401'
        expect(fixture.page.get_by_text('La session a été revérifiée pendant la connexion. Réessayez.')).to_be_visible()
        # A subsequent independent /me can still adopt the verified cookie.
        fixture.respond(fixture.refresh('visibilitychange'), json={'user': A})
        fixture.shell(A)
        return
    if boundary == 'pending':
        fixture.respond(post, json={'success': True, 'user': A})
        assert not fixture.sidebar.count(), 'Late POST bypassed pending /me'
    fixture.respond(held, json={'user': B})
    fixture.shell(B)
    if boundary == 'logout':
        logout = fixture.request(LOGOUT, fixture.sidebar.get_by_role('button', name='Se déconnecter').click)
        expect(fixture.email).to_be_visible()
    if boundary != 'pending':
        fixture.respond(post, json={'success': True, 'user': A})
    if boundary == 'logout':
        assert not fixture.sidebar.count(), 'Late POST exposed a private shell during logout'
        fixture.respond(logout, json={'success': True})
        expect(fixture.email).to_be_visible()
        assert not fixture.sidebar.count(), 'Late POST retained a private shell after logout'
    else:
        fixture.shell(B)


def wing_success(fixture, kind, dismissal='natural'):
    page = fixture.page
    reveal = page.locator(REVEAL)
    fixture.initial()
    expect(reveal).to_have_count(0)
    fixture.fill_credentials()
    fixture.respond(fixture.submit(LOGIN, INPUT), status=401, json={'error': 'Fixture: incorrect password'})
    expect(page.get_by_text('Fixture: incorrect password')).to_be_visible()
    expect(reveal).to_have_count(0)
    if kind == 'mfa':
        fixture.challenge()
        expect(reveal).to_have_count(0)
        fixture.preserve('visibilitychange')
        fixture.respond(fixture.submit_code(), status=401, json={'error': 'Fixture: incorrect code'})
        expect(page.get_by_text('Fixture: incorrect code')).to_be_visible()
        expect(reveal).to_have_count(0)
        fixture.otp.fill(CODE)
        post = fixture.submit_code()
    elif kind == 'setup':
        fixture.respond(fixture.submit(LOGIN, INPUT), json={'mfaSetupRequired': True, 'setupToken': 'setup-fixture', 'otpauthUrl': '', 'qrDataUrl': ''})
        expect(fixture.otp).to_be_visible()
        expect(reveal).to_have_count(0)
        fixture.otp.fill(CODE)
        post = fixture.submit(SETUP, {'setupToken': 'setup-fixture', 'code': CODE})
    else:
        post = fixture.submit(LOGIN, INPUT)
    expect(reveal).to_have_count(0)
    fixture.respond(post, json={'success': True, 'user': A})

    mobile = page.viewport_size['width'] < 768
    reduced = page.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches")
    if not mobile:
        fixture.shell(A)
    else:
        expect(page.get_by_role('button', name='Ouvrir le menu')).to_be_visible()
    if reduced:
        expect(reveal).to_have_count(0)
        assert page.evaluate('window.revealCount') == 0
        return
    assert reveal.count() == 1, 'Accepted interactive sign-in did not mount a reveal'
    expect(reveal).to_be_visible()
    expect(reveal).to_have_attribute('aria-hidden', 'true')
    assert reveal.evaluate('node => getComputedStyle(node).pointerEvents') == 'none'
    assert reveal.locator('a, button, input, [tabindex], audio').count() == 0
    assert reveal.evaluate('''node => {
        const art = node.querySelector('svg').getBoundingClientRect();
        const duration = parseFloat(getComputedStyle(node).animationDuration) * 1000;
        return art.left >= 0 && art.right <= innerWidth && duration >= 800 && duration <= 1000;
    }'''), 'Animation must fit the viewport and last 0.8–1.0 s'
    if mobile:
        page.get_by_role('button', name='Ouvrir le menu').click()
        fixture.shell(A)
        assert reveal.count() == 1, 'Menu interaction waited for the reveal to finish'
    if kind == 'setup':
        # Concealment wins immediately while the reveal is active; a change of
        # account must remove the old shell and cannot replay the flourish.
        previous = fixture.sidebar.element_handle()
        held = fixture.refresh('focus')
        expect(fixture.sidebar).to_be_hidden()
        expect(reveal).to_have_count(0)
        fixture.respond(held, json={'user': B})
        fixture.shell(B)
        assert not previous.evaluate('node => node.isConnected')
    elif dismissal == 'motion-change':
        page.emulate_media(reduced_motion='reduce')
        expect(reveal).to_have_count(0)
        page.emulate_media(reduced_motion='no-preference')
    elif dismissal == 'timer':
        reveal.evaluate("node => { node.style.animation = 'none'; }")
        expect(reveal).to_have_count(0, timeout=1250)
        elapsed = page.evaluate('window.revealTimes[1] - window.revealTimes[0]')
        assert 950 <= elapsed <= 1120, f'Expected fallback cleanup near 1000ms, got {elapsed}ms'
    else:
        expect(reveal).to_have_count(0, timeout=1250)
        elapsed = page.evaluate('window.revealTimes[1] - window.revealTimes[0]')
        assert 800 <= elapsed <= 1070, f'Expected one short reveal, got {elapsed}ms'
    assert page.evaluate('window.revealCount') == 1
    expect(page).to_have_url(fixture.origin + '/')
    if not mobile:
        fixture.sidebar.get_by_role('link', name='Trousse d’outils').click()
        expect(page).to_have_url(fixture.origin + '/procedures')
        fixture.sidebar.get_by_role('link', name='Tour de contrôle').click()
        expect(page).to_have_url(fixture.origin + '/')
        assert page.evaluate('window.revealCount') == 1
    # Restoring this account with a fresh GET /me cannot create another intro.
    restored = fixture.request(ME, lambda: page.reload())
    fixture.respond(restored, json={'user': B if kind == 'setup' else A})
    expect(reveal).to_have_count(0)
    assert page.evaluate('window.revealCount') == 0


def wing_stale(fixture):
    stale_success(fixture, 'mfa', 'account')
    assert fixture.page.evaluate('window.revealCount') == 0


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def check_login(origin, selected):
    scenarios = {
        'credentials-focus': partial(credentials_survive, event='focus'),
        'credentials-visibility': partial(credentials_survive, event='visibilitychange'),
        'mfa-preservation': mfa_survives,
        'protected-shell': protected_shell,
        **{f'stale-{kind}-{boundary}': partial(stale_success, kind=kind, boundary=boundary)
           for kind in ('credentials', 'mfa') for boundary in ('pending', 'anonymous', 'account', 'logout')},
        'wing-mfa': partial(wing_success, kind='mfa'),
        'wing-no-mfa-mobile': partial(wing_success, kind='credentials'),
        'wing-mfa-setup': partial(wing_success, kind='setup'),
        'wing-reduced-motion': partial(wing_success, kind='credentials'),
        'wing-motion-change': partial(wing_success, kind='credentials', dismissal='motion-change'),
        'wing-lifetime-fallback': partial(wing_success, kind='credentials', dismissal='timer'),
        'wing-stale': wing_stale,
    }
    expect.set_options(timeout=3000)
    failed = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROME_BIN'))
        for name in selected or scenarios:
            options: dict[str, Any] = {}
            if name.endswith('-mobile'):
                options.update(viewport={'width': 360, 'height': 740}, is_mobile=True, has_touch=True)
            if name == 'wing-reduced-motion':
                options['reduced_motion'] = 'reduce'
            with browser.new_context(service_workers='block', **options) as context:
                try:
                    if name.startswith('wing-'):
                        context.add_init_script(OBSERVE_REVEAL)
                    fixture = Fixture(context, origin)
                    scenarios[name](fixture)
                    assert not fixture.unexpected, f'Unexpected requests: {fixture.unexpected!r}'
                    assert not fixture.errors, f'Uncaught browser errors: {fixture.errors!r}'
                except Exception as error:
                    failed.append(name)
                    print(f'FAIL {name}: {error}', flush=True)
                else:
                    print(f'PASS {name}', flush=True)
                finally:
                    context.unroute_all(behavior='ignoreErrors')
        browser.close()
    if failed:
        raise SystemExit(f'Failed scenarios: {", ".join(failed)}')


if __name__ == '__main__':
    dist = Path(__file__).resolve().parents[1] / 'dist'
    if not (dist / 'index.html').is_file():
        raise SystemExit('Missing dist/index.html; run npm run build first.')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=dist)) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            check_login(f'http://127.0.0.1:{server.server_port}', sys.argv[1:])
        finally:
            server.shutdown()
            worker.join()
