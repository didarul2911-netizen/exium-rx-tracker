"""Verify the pure static docs/ GitHub Pages bundle mounted under /exium-rx-tracker/."""
import functools
import http.server
import os
import socketserver
import threading
import time
from playwright.sync_api import sync_playwright

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOCS_DIR = os.path.join(ROOT_DIR, "docs")


class SubpathStaticHandler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean.startswith("/exium-rx-tracker"):
            clean = clean[len("/exium-rx-tracker"):] or "/"
        rel = clean.lstrip("/")
        return os.path.join(DOCS_DIR, rel.replace("/", os.sep))

    def log_message(self, format, *args):
        pass


def main():
    os.makedirs(DOCS_DIR, exist_ok=True)
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 8098), SubpathStaticHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    time.sleep(0.3)

    base_url = "http://127.0.0.1:8098/exium-rx-tracker/"
    errors = []
    bad_statuses = []

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 390, "height": 844})
            # Prevent test writes from reaching the live production Google Sheet
            ctx.add_init_script("Object.defineProperty(window, 'EXIUM_DEFAULT_CLOUD_URL', { get: () => '', set: () => {} });")
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
            page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
            page.on("response", lambda r: bad_statuses.append((r.status, r.url)) if r.status >= 400 else None)

            page.goto(base_url, wait_until="networkidle")

            # 1. MIO Login via Quick SAP
            page.click("#role-btn-MIO")
            page.fill("#sap-lookup-input", "3012")
            page.wait_for_selector("#login-pin-section:not(.hidden)")
            page.fill("#login-pin-input", "6388")
            page.click("#login-submit-btn")
            page.wait_for_selector("#mio-workspace:not(.hidden)")
            page.wait_for_selector("#mio-doctors-list > div")

            body_txt = page.inner_text("#mio-doctors-list")
            assert ("EMP:" in body_txt or "EXM:" in body_txt), "Missing EMP/EXM badges in static mode"
            page.locator("#mio-doctors-list button:has-text('+')").first.click()
            page.locator("#mio-doctors-list button:has-text('+')").first.click()
            assert page.inner_text("#mio-live-total-rx") == "2"
            page.click("#mio-submit-btn")
            page.wait_for_timeout(400)
            assert "Pending Approval" in page.inner_text("#mio-sub-status-badge")

            # 1b. Zero-Rx offline draft restore + consistent stepper class check
            page.locator("#mio-doctors-list button:has-text('-')").first.click()
            page.locator("#mio-doctors-list button:has-text('-')").first.click()
            assert page.inner_text("#mio-live-total-rx") == "0"
            assert "w-11" in page.locator("#mio-doctors-list input[type='number']").first.get_attribute("class")
            page.reload(wait_until="networkidle")
            page.wait_for_selector("#mio-workspace:not(.hidden)")
            page.wait_for_selector("#mio-doctors-list > div")
            assert page.inner_text("#mio-live-total-rx") == "0", "Zero-Rx draft did not restore!"
            assert not page.locator("#mio-draft-badge").is_hidden()

            # 2. RH Review, Edit & Approve All (same local store in static mode)
            page.click("button:has-text('Logout')")
            page.wait_for_selector("#login-view:not(.hidden)")
            page.click("#role-btn-RH")
            page.fill("#sap-lookup-input", "1745")
            page.wait_for_selector("#login-pin-section:not(.hidden)")
            page.fill("#login-pin-input", "3840")
            page.click("#login-submit-btn")
            page.wait_for_selector("#rh-workspace:not(.hidden)")
            page.locator("button:has-text('Review / Edit')").first.click()
            page.wait_for_selector("button:has-text('Save & Approve All')")
            page.locator("#rh-queue-list input[type='number']").first.fill("5")
            page.locator("#rh-queue-list input[type='number']").first.dispatch_event("input")
            page.locator("button:has-text('Save & Approve All')").first.click()
            page.wait_for_timeout(400)
            assert "All Pending Approved" in page.inner_text("#rh-approve-all-btn")

            # 3. ZH Read-Only Report Check
            page.click("button:has-text('Logout')")
            page.wait_for_selector("#login-view:not(.hidden)")
            page.click("#role-btn-ZH")
            page.fill("#sap-lookup-input", "2847")
            page.wait_for_selector("#login-pin-section:not(.hidden)")
            page.fill("#login-pin-input", "6300")
            page.click("#login-submit-btn")
            page.wait_for_selector("#reports-workspace:not(.hidden)")
            page.wait_for_selector("#rep-readonly-note:not(.hidden)")
            page.wait_for_selector("#rep-kpis > div")
            assert page.locator("button:has-text('Approve'):visible").count() == 0
            kpis_txt = page.inner_text("#rep-kpis")
            assert "5" in kpis_txt, f"Expected 5 in KPIs, got: {kpis_txt}"

            # 3b. Reversed custom date Apply resets period pill highlight & keeps total
            page.fill("#rep-end-date", "2020-01-01")
            page.locator("#reports-workspace button:has-text('Apply')").click()
            page.wait_for_timeout(300)
            assert page.locator(".rep-prd-pill.bg-slate-900").count() == 0, "Apply did not clear active period pill"
            assert "5" in page.inner_text("#rep-kpis")

            # 3c. Static adapter normalization check for ISO UTC timestamps & limit param
            norm_ok = page.evaluate("""async () => {
              const subsKey = 'exium_rx_local_subs_v1';
              const subs = JSON.parse(localStorage.getItem(subsKey) || '{}');
              const k = Object.keys(subs)[0];
              const orig = subs[k];
              const d = orig.rx_date;
              const dt = new Date(d + 'T00:00:00+06:00').toISOString();
              subs[k] = Object.assign({}, orig, { rx_date: dt, region_sap: '' });
              localStorage.setItem(subsKey, JSON.stringify(subs));
              const res = await window.STATIC_ADAPTER.handle('./api/reports/doctors?limit=50000&start_date=2020-01-01&end_date=' + d, {}, state.user);
              return res.doctors.length > 0 && res.doctors[0].region_name.length > 0 && res.doctors[0].zone_name.length > 0;
            }""")
            assert norm_ok, "Static adapter ISO date normalization or region/zone enrichment failed"

            # 4. National Overview Cloud Sync Card Check
            page.click("button:has-text('Logout')")
            page.wait_for_selector("#login-view:not(.hidden)")
            page.click("button:has-text('National Overview')")
            page.fill("#admin-password-input", "Exium MUPS")
            page.click("#admin-modal button[type='submit']")
            page.wait_for_selector("#cloud-setup-card:not(.hidden)")

            ctx.close()
            browser.close()
    finally:
        server.shutdown()

    assert not bad_statuses, f"HTTP >=400 errors in static mode: {bad_statuses}"
    assert not errors, f"Console/page errors in static mode: {errors}"
    print("Static GitHub Pages subpath verification PASSED 100%!")


if __name__ == "__main__":
    main()
