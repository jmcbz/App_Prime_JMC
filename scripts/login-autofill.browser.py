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

from playwright.sync_api import expect, sync_playwright

ME, LOGIN, MFA, LOGOUT = ('/api/auth/' + suffix for suffix in
                          ('me', 'login', 'mfa/login/verify', 'logout'))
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
            if (request.method, path) in {('GET', ME), ('POST', LOGIN), ('POST', MFA), ('POST', LOGOUT)}:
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
    }
    expect.set_options(timeout=3000)
    failed = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROME_BIN'))
        for name in selected or scenarios:
            with browser.new_context(service_workers='block') as context:
                try:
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
