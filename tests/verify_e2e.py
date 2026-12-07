"""End-to-end API and Playwright UI verification on an isolated copy of rx_app.db."""
import io
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import openpyxl
from playwright.sync_api import sync_playwright
from werkzeug.serving import make_server

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ORIG_DB = os.path.join(ROOT_DIR, "data", "rx_app.db")


def find_sample_hierarchy(db_path: str) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    row = conn.execute("""
        SELECT
            t.sap_code AS terr_sap, t.name AS terr_name, t.mio_sap, t.pin_last4 AS mio_pin,
            r.sap_code AS reg_sap, r.name AS reg_name, r.head_sap AS rh_sap, r.pin_last4 AS rh_pin,
            z.sap_code AS zone_sap, z.name AS zone_name, z.head_sap AS zh_sap, z.pin_last4 AS zh_pin,
            d.sap_code AS div_sap, d.name AS div_name, d.head_sap AS dh_sap, d.pin_last4 AS dh_pin
        FROM territories t
        JOIN regions r ON r.sap_code = t.region_sap
        JOIN zones z ON z.sap_code = t.zone_sap
        JOIN divisions d ON d.sap_code = t.division_sap
        WHERE t.mio_sap != '0' AND t.mio_sap != ''
        LIMIT 1
    """).fetchone()

    peer_terr = conn.execute("""
        SELECT sap_code AS terr_sap, name AS terr_name, mio_sap, pin_last4 AS mio_pin
        FROM territories
        WHERE region_sap = ? AND sap_code != ?
        LIMIT 1
    """, (row["reg_sap"], row["terr_sap"])).fetchone()

    other_reg_terr = conn.execute("""
        SELECT sap_code AS terr_sap
        FROM territories
        WHERE region_sap != ?
        LIMIT 1
    """, (row["reg_sap"],)).fetchone()

    other_zone = conn.execute("""
        SELECT sap_code FROM zones WHERE sap_code != ? LIMIT 1
    """, (row["zone_sap"],)).fetchone()

    counts = {
        "divisions": conn.execute("SELECT COUNT(*) FROM divisions").fetchone()[0],
        "zones": conn.execute("SELECT COUNT(*) FROM zones").fetchone()[0],
        "regions": conn.execute("SELECT COUNT(*) FROM regions").fetchone()[0],
        "territories": conn.execute("SELECT COUNT(*) FROM territories").fetchone()[0],
        "doctors": conn.execute("SELECT COUNT(*) FROM doctors").fetchone()[0],
        "exium_mapped": conn.execute("SELECT COUNT(*) FROM doctors WHERE is_exium_mapped = 1").fetchone()[0],
    }
    conn.close()
    return {
        "primary": dict(row),
        "peer": dict(peer_terr),
        "other_reg_terr": other_reg_terr["terr_sap"],
        "other_zone": other_zone["sap_code"],
        "counts": counts,
    }


def run_api_tests(app_mod, info: dict):
    client = app_mod.app.test_client()
    p = info["primary"]
    peer = info["peer"]

    print("[1/4] Verifying master database counts & health endpoint...")
    assert info["counts"] == {
        "divisions": 7,
        "zones": 35,
        "regions": 252,
        "territories": 1869,
        "doctors": 78490,
        "exium_mapped": 64976,
    }, f"Unexpected counts: {info['counts']}"

    r = client.get("/api/health")
    assert r.status_code == 200 and r.get_json()["doctors"] == 78490
    assert client.get("/manifest.webmanifest").status_code == 200
    assert client.get("/sw.js").status_code == 200

    print("[2/4] Verifying login, role isolation, and forbidden approval guards...")
    # Bad PIN rejected
    bad = client.post("/api/auth/login", json={"role": "MIO", "target_sap": p["terr_sap"], "pin": "0000"})
    if p["mio_pin"] != "0000":
        assert bad.status_code == 401

    # Login all 4 roles + Admin
    def login(role, target_sap, pin):
        res = client.post("/api/auth/login", json={"role": role, "target_sap": target_sap, "pin": pin})
        assert res.status_code == 200, f"Login failed for {role}: {res.get_json()}"
        return res.get_json()["token"]

    mio_tok = login("MIO", p["terr_sap"], p["mio_pin"])
    peer_tok = login("MIO", peer["terr_sap"], peer["mio_pin"])
    rh_tok = login("RH", p["reg_sap"], p["rh_pin"])
    zh_tok = login("ZH", p["zone_sap"], p["zh_pin"])
    dh_tok = login("DH", p["div_sap"], p["dh_pin"])
    adm_tok = login("ADMIN", "NATIONAL", "Exium MUPS")

    def hdr(tok):
        return {"Authorization": f"Bearer {tok}"}

    # Role isolation checks
    assert client.get("/api/rh/queue", headers=hdr(mio_tok)).status_code == 403
    assert client.get("/api/reports/overview", headers=hdr(mio_tok)).status_code == 403
    assert client.post("/api/rh/approve-mio", json={"sap_area_code": p["terr_sap"], "rx_date": "2026-12-07"}, headers=hdr(zh_tok)).status_code == 403
    assert client.post("/api/rh/approve-mio", json={"sap_area_code": p["terr_sap"], "rx_date": "2026-12-07"}, headers=hdr(dh_tok)).status_code == 403
    assert client.post("/api/rh/approve-all-pending", json={"rx_date": "2026-12-07"}, headers=hdr(zh_tok)).status_code == 403
    # RH cannot approve outside their own region
    assert client.post("/api/rh/approve-mio", json={"sap_area_code": info["other_reg_terr"], "rx_date": "2026-12-07"}, headers=hdr(rh_tok)).status_code == 403

    print("[3/4] Verifying MIO submission, RH edit + batch approval, ZH/DH reports & Excel export...")
    today = app_mod.db.today_str()
    sheet = client.get(f"/api/mio/entry-sheet?date={today}", headers=hdr(mio_tok)).get_json()
    docs = [d for d in sheet["doctors"] if d["is_exium_mapped"] == 1]
    assert len(docs) >= 3
    d1, d2, d3 = docs[0], docs[1], docs[2]

    # Submit 5 + 3 = 8 Exium Rx
    sub_res = client.post("/api/mio/submit", json={
        "rx_date": today,
        "entries": [{"doctor_id": d1["id"], "rx_count": 5}, {"doctor_id": d2["id"], "rx_count": 3}],
    }, headers=hdr(mio_tok))
    assert sub_res.status_code == 200
    assert sub_res.get_json()["submission"]["total_rx"] == 8

    # Peer MIO submits 4 Rx
    peer_docs = [d for d in client.get(f"/api/mio/entry-sheet?date={today}", headers=hdr(peer_tok)).get_json()["doctors"] if d["is_exium_mapped"] == 1]
    assert client.post("/api/mio/submit", json={
        "rx_date": today,
        "entries": [{"doctor_id": peer_docs[0]["id"], "rx_count": 4}],
    }, headers=hdr(peer_tok)).status_code == 200

    # RH views queue and sees 2 pending MIOs
    q = client.get(f"/api/rh/queue?date={today}", headers=hdr(rh_tok)).get_json()
    assert q["kpis"]["pending_mios"] == 2
    assert q["kpis"]["pending_rx"] == 12

    # RH edits primary MIO (d1: 5->6, d2: 3, adds d3: 2 -> total 11) and approves all for that MIO
    app_res = client.post("/api/rh/approve-mio", json={
        "sap_area_code": p["terr_sap"],
        "rx_date": today,
        "edits": [
            {"doctor_id": d1["id"], "rx_count": 6},
            {"doctor_id": d2["id"], "rx_count": 3},
            {"doctor_id": d3["id"], "rx_count": 2},
        ],
        "rh_note": "Verified with chamber",
    }, headers=hdr(rh_tok))
    assert app_res.status_code == 200
    assert app_res.get_json()["submission"]["status"] == "approved"
    assert app_res.get_json()["submission"]["total_rx"] == 11
    assert app_res.get_json()["submission"]["edited_by_rh"] == 1

    # MIO locked after RH approval
    assert client.post("/api/mio/submit", json={
        "rx_date": today, "entries": [{"doctor_id": d1["id"], "rx_count": 9}]
    }, headers=hdr(mio_tok)).status_code == 409

    # RH batch-approves remaining peer MIO, then verifies edit-revert resets doc edited_by_rh flag
    batch_res = client.post("/api/rh/approve-all-pending", json={"rx_date": today}, headers=hdr(rh_tok))
    assert batch_res.status_code == 200 and batch_res.get_json()["approved_count"] == 1
    assert client.post("/api/rh/approve-mio", json={
        "sap_area_code": peer["terr_sap"], "rx_date": today,
        "edits": [{"doctor_id": peer_docs[0]["id"], "rx_count": 6}],
    }, headers=hdr(rh_tok)).status_code == 200
    assert client.post("/api/rh/approve-mio", json={
        "sap_area_code": peer["terr_sap"], "rx_date": today,
        "edits": [{"doctor_id": peer_docs[0]["id"], "rx_count": 4}],
    }, headers=hdr(rh_tok)).status_code == 200
    q_after = client.get(f"/api/rh/queue?date={today}", headers=hdr(rh_tok)).get_json()
    peer_row = next(x for x in q_after["queue"] if x["territory_sap"] == peer["terr_sap"])
    assert peer_row["entries"][0]["edited_by_rh"] == 0

    # ZH report check (strictly scoped to own zone even if other zone passed, and reversed dates normalized)
    zh_rep = client.get(f"/api/reports/overview?start_date={today}&end_date={today}&zone_sap={info['other_zone']}", headers=hdr(zh_tok)).get_json()
    assert zh_rep["applied_scope"]["zone_sap"] == p["zone_sap"]
    assert zh_rep["kpis"]["approved_rx"] == 15
    assert zh_rep["kpis"]["total_rx"] == 15
    zh_rev = client.get(f"/api/reports/overview?start_date={today}&end_date=2020-01-01", headers=hdr(zh_tok)).get_json()
    assert zh_rev["start_date"] == "2020-01-01" and zh_rev["end_date"] == today and zh_rev["kpis"]["approved_rx"] == 15

    # DH & Admin report check + Excel export
    dh_rep = client.get(f"/api/reports/overview?start_date={today}&end_date={today}", headers=hdr(dh_tok)).get_json()
    assert dh_rep["kpis"]["approved_rx"] == 15
    adm_docs = client.get(f"/api/reports/doctors?start_date={today}&end_date={today}", headers=hdr(adm_tok)).get_json()["doctors"]
    assert len(adm_docs) == 4

    xls_res = client.get(f"/api/reports/export-excel?start_date={today}&end_date={today}", headers=hdr(zh_tok))
    assert xls_res.status_code == 200
    wb = openpyxl.load_workbook(io.BytesIO(xls_res.data))
    assert "MIO Wise Summary" in wb.sheetnames and "Doctor Wise Exium Rx" in wb.sheetnames
    print("API assertions passed 100%.")


def run_playwright_ui_tests(base_url: str, info: dict):
    print("[4/4] Running Playwright UI tests across Mobile (MIO) and Desktop (RH/ZH/DH)...")
    p = info["primary"]
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)

        # 1. Mobile MIO UI (390x844)
        mob_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        page = mob_ctx.new_page()
        errors = []
        page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
        page.on("console", lambda msg: errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None)

        page.goto(base_url, wait_until="networkidle")
        page.click("#role-btn-MIO")
        page.fill("#sap-lookup-input", p["mio_sap"])
        page.wait_for_selector("#login-pin-section:not(.hidden)")
        page.fill("#login-pin-input", p["mio_pin"])
        page.click("#login-submit-btn")
        page.wait_for_selector("#mio-workspace:not(.hidden)")
        page.wait_for_selector("#mio-doctors-list > div")

        # Verify EMP / EXM category badges exist & approved lock works (from step 3)
        body_text = page.inner_text("#mio-doctors-list")
        assert ("EMP:" in body_text or "EXM:" in body_text), "Expected EMP/EXM category badge on doctor card"

        # Switch to Yesterday and enter Rx via tap stepper!
        page.click("#mio-date-btn-yesterday")
        page.wait_for_timeout(400)
        plus_btn = page.locator("#mio-doctors-list button:has-text('+')").first
        plus_btn.click()
        plus_btn.click()
        assert page.inner_text("#mio-live-total-rx") == "2"
        page.click("#mio-submit-btn")
        page.wait_for_timeout(600)
        assert "Pending Approval" in page.inner_text("#mio-sub-status-badge")

        # Check My History tab
        page.locator("#mobile-bottom-nav button:has-text('My History')").click()
        page.wait_for_selector("#mio-tab-history:not(.hidden)")
        page.wait_for_timeout(400)
        assert not errors, f"MIO Mobile UI errors: {errors}"
        mob_ctx.close()

        # 2. Desktop RH Approval & Edit UI (1280x800)
        desk_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        rpage = desk_ctx.new_page()
        r_errors = []
        rpage.on("pageerror", lambda err: r_errors.append(f"pageerror: {err}"))
        rpage.on("console", lambda msg: r_errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None)

        rpage.goto(base_url, wait_until="networkidle")
        rpage.click("#role-btn-RH")
        rpage.fill("#sap-lookup-input", p["rh_sap"])
        rpage.wait_for_selector("#login-pin-section:not(.hidden)")
        rpage.fill("#login-pin-input", p["rh_pin"])
        rpage.click("#login-submit-btn")
        rpage.wait_for_selector("#rh-workspace:not(.hidden)")

        # Jump to Yesterday's pending submission, expand Review / Edit, increment Rx, and Save & Approve All!
        rpage.click("#rh-date-btn-yesterday")
        rpage.wait_for_selector("button:has-text('Review / Edit')")
        rpage.locator("button:has-text('Review / Edit')").first.click()
        rpage.wait_for_selector("button:has-text('Save & Approve All')")
        rpage.locator("#rh-queue-list input[type='number']").first.fill("4")
        rpage.locator("#rh-queue-list input[type='number']").first.dispatch_event("input")
        rpage.locator("button:has-text('Save & Approve All')").first.click()
        rpage.wait_for_timeout(600)
        assert "All Pending Approved" in rpage.inner_text("#rh-approve-all-btn")

        # Switch to RH Reports
        rpage.locator("#desktop-nav-tabs button:has-text('Reports')").click()
        rpage.wait_for_selector("#reports-workspace:not(.hidden)")
        rpage.wait_for_timeout(500)
        assert not r_errors, f"RH Desktop UI errors: {r_errors}"

        # 3. ZH Read-Only UI Check (Verify ZERO approval controls!)
        rpage.click("button:has-text('Logout')")
        rpage.wait_for_selector("#login-view:not(.hidden)")
        rpage.click("#role-btn-ZH")
        rpage.fill("#sap-lookup-input", p["zh_sap"])
        rpage.wait_for_selector("#login-pin-section:not(.hidden)")
        rpage.fill("#login-pin-input", p["zh_pin"])
        rpage.click("#login-submit-btn")
        rpage.wait_for_selector("#reports-workspace:not(.hidden)")
        rpage.wait_for_selector("#rep-readonly-note:not(.hidden)")
        assert rpage.locator("#rh-workspace:not(.hidden)").count() == 0
        assert rpage.locator("button:has-text('Approve'):visible").count() == 0

        rpage.click("#rep-subtab-hierarchy")
        rpage.wait_for_selector("#rep-rh-table table")
        rpage.wait_for_selector("#rep-mio-table table")

        rpage.click("#rep-subtab-doctors")
        rpage.wait_for_selector("#rep-doctors-table table")
        doc_tbl_text = rpage.inner_text("#rep-doctors-table")
        assert ("EMP:" in doc_tbl_text or "EXM:" in doc_tbl_text)

        # 4. DH Login via Location Dropdowns + Read-Only Verification
        rpage.click("button:has-text('Logout')")
        rpage.wait_for_selector("#login-view:not(.hidden)")
        rpage.click("#role-btn-DH")
        rpage.click("#mode-btn-location")
        rpage.select_option("#sel-div", p["div_sap"])
        rpage.wait_for_selector("#login-pin-section:not(.hidden)")
        rpage.fill("#login-pin-input", p["dh_pin"])
        rpage.click("#login-submit-btn")
        rpage.wait_for_selector("#reports-workspace:not(.hidden)")
        rpage.wait_for_selector("#rep-readonly-note:not(.hidden)")
        assert rpage.locator("button:has-text('Approve'):visible").count() == 0
        assert not r_errors, f"Desktop UI errors: {r_errors}"
        desk_ctx.close()
        browser.close()
    print("Playwright Mobile + Desktop UI tests passed 100%.")


def main():
    tmp_dir = tempfile.mkdtemp(prefix="exium_rx_test_")
    tmp_db = os.path.join(tmp_dir, "rx_app_test.db")
    try:
        shutil.copy2(ORIG_DB, tmp_db)
        os.environ["RX_DB_PATH"] = tmp_db
        sys.path.insert(0, ROOT_DIR)
        import app as app_mod

        info = find_sample_hierarchy(tmp_db)
        run_api_tests(app_mod, info)

        server = make_server("127.0.0.1", 8099, app_mod.app, threaded=True)
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        time.sleep(0.4)
        try:
            run_playwright_ui_tests("http://127.0.0.1:8099", info)
        finally:
            server.shutdown()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    print("\nALL E2E VERIFICATIONS PASSED CLEANLY!")


if __name__ == "__main__":
    main()
