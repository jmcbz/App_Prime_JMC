# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.65.2"]
# ///
"""Run after npm run build: uv run scripts/login-autofill.browser.py.
Use Playwright Chromium (install it first) or set CHROME_BIN to a local Chrome.
Only serves dist/ on loopback; no backend, saved credentials, or native PIN.
"""

import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


def check_login(origin):
    submissions = []
    unexpected = []
    errors = []
    fixture = {"email": "autofill@example.invalid", "password": "browser-fixture-only"}

    def intercept(route):
        request = route.request
        if request.url == f"{origin}/api/auth/me" and request.method == "GET":
            route.fulfill(status=401, json={"error": "Fixture: no session"})
        elif request.url == f"{origin}/api/auth/login" and request.method == "POST":
            submissions.append(request.post_data_json)
            route.fulfill(json={"mfaRequired": True, "mfaToken": "fixture-challenge"})
        elif request.url.startswith("https://fonts.googleapis.com/css2?") and request.resource_type == "stylesheet":
            route.fulfill(content_type="text/css", body="")  # Keep the fixture offline.
        elif request.url.startswith(f"{origin}/") and request.method == "GET" and not request.url.startswith(f"{origin}/api/"):
            route.continue_()
        else:
            unexpected.append((request.method, request.url))
            route.abort()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("CHROME_BIN"))
        try:
            context = browser.new_context(service_workers="block")
            context.route("**/*", intercept)
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(origin)
            form = page.locator("form").filter(has=page.get_by_role("heading", name="Connexion"))
            expect(form).to_be_visible()
            fields = [
                ("email", "Courriel", "login-email", "email", "username"),
                ("password", "Mot de passe", "login-password", "password", "current-password"),
            ]
            actual = form.locator("input").evaluate_all("""inputs => inputs.map(input => [
              input.type, input.labels[0]?.textContent.trim() ?? null,
              input.getAttribute('id'), input.getAttribute('name'), input.getAttribute('autocomplete'),
            ])""")
            expected = [list(field) for field in fields]
            assert actual == expected, f"Credential DOM: expected {expected!r}, got {actual!r}"
            for _, label, field_id, name, _ in fields:
                expect(form.locator(f'label[for="{field_id}"]')).to_have_text(label)
                control = form.get_by_label(label, exact=True)
                expect(control).to_have_value("")
                control.fill(fixture[name])  # Synthetic browser input, not password-manager autofill.
            assert not submissions, "login submitted before user action"
            form.get_by_role("button", name="Se connecter", exact=True).click()
            expect(page.get_by_text("Vérification", exact=True)).to_be_visible()
            expect(page.locator('input[autocomplete="one-time-code"]')).to_have_value("")
            assert submissions == [fixture], "login did not submit the fixture credentials exactly once"
            assert not unexpected, f"Unexpected requests: {unexpected!r}"
            assert not errors, f"Uncaught browser errors: {errors!r}"
            print("PASS: credential DOM, synthetic browser fill, one login POST, and mocked MFA transition")
        finally:
            browser.close()


if __name__ == "__main__":
    dist = Path(__file__).resolve().parents[1] / "dist"
    if not (dist / "index.html").is_file():
        raise SystemExit("Missing dist/index.html; run npm run build first.")
    handler = partial(SimpleHTTPRequestHandler, directory=dist)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            check_login(f"http://127.0.0.1:{server.server_port}")
        finally:
            server.shutdown()
            worker.join()
