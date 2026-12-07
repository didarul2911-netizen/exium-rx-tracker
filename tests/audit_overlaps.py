"""Playwright layout overlap, sticky collision, and overflow auditor across Desktop & Mobile."""
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
from playwright.sync_api import sync_playwright
from werkzeug.serving import make_server

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ORIG_DB = os.path.join(ROOT_DIR, "data", "rx_app.db")

OVERLAP_JS = """
() => {
  const issues = [];
  const vw = window.innerWidth;
  if (document.documentElement.scrollWidth > vw + 2) {
    issues.push({ type: 'horizontal_overflow', scrollWidth: document.documentElement.scrollWidth, vw });
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0.5 || r.height <= 0.5) return false;
    // Check ancestors for hidden/display:none
    let p = el.parentElement;
    while (p) {
      const ps = window.getComputedStyle(p);
      if (ps.display === 'none' || ps.visibility === 'hidden') return false;
      p = p.parentElement;
    }
    return true;
  }

  // Collect visible non-occluded UI elements
  const hdr = document.querySelector('#app-shell > header');
  const hdrBottom = (hdr && isVisible(hdr)) ? hdr.getBoundingClientRect().bottom : 0;
  const mobNav = document.getElementById('mobile-bottom-nav');
  const subBar = document.getElementById('mio-sticky-submit-bar');
  const footerTop = Math.min(
    (mobNav && isVisible(mobNav)) ? mobNav.getBoundingClientRect().top : 99999,
    (subBar && isVisible(subBar)) ? subBar.getBoundingClientRect().top : 99999
  );

  function isBehindStickyChrome(el, r) {
    if (hdr && hdr.contains(el)) return false;
    if (mobNav && mobNav.contains(el)) return false;
    if (subBar && subBar.contains(el)) return false;
    const searchSticky = document.getElementById('mio-doc-search')?.closest('.bg-white');
    if (searchSticky && window.getComputedStyle(searchSticky).position === 'sticky' && searchSticky.contains(el)) return false;
    if (r.top < hdrBottom - 1) return true;
    if (footerTop < 99999 && r.bottom > footerTop + 1) return true;
    return false;
  }

  const items = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  const seenEls = new Set();
  while ((node = walker.nextNode())) {
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const el = node.parentElement;
    if (!el || seenEls.has(el) || !isVisible(el)) continue;
    seenEls.add(el);
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const clippedR = (cs.overflowX === 'hidden' || cs.overflow === 'hidden')
      ? { left: Math.max(r.left, elRect.left), top: Math.max(r.top, elRect.top), right: Math.min(r.right, elRect.right), bottom: Math.min(r.bottom, elRect.bottom) }
      : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    if (clippedR.right - clippedR.left < 1 || clippedR.bottom - clippedR.top < 1) continue;
    if (isBehindStickyChrome(el, clippedR)) continue;
    items.push({
      tag: el.tagName,
      id: el.id || '',
      cls: (el.className || '').toString().slice(0, 60),
      text: node.nodeValue.trim().slice(0, 40),
      rect: clippedR,
      el
    });
  }

  // Also include interactive inputs/selects/buttons boxes
  document.querySelectorAll('input, select, button').forEach((el) => {
    if (!isVisible(el) || seenEls.has(el)) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    if (isBehindStickyChrome(el, r)) return;
    items.push({
      tag: el.tagName,
      id: el.id || '',
      cls: (el.className || '').toString().slice(0, 60),
      text: (el.value || el.placeholder || el.innerText || '').trim().slice(0, 30),
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      el
    });
  });

  // Check pairwise overlaps between unrelated elements
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ix = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const iy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (ix > 2 && iy > 2) {
        // Ignore legitimate modal backdrop behind modal
        const aInModal = !!a.el.closest('[id$="-modal"]:not(.hidden)');
        const bInModal = !!b.el.closest('[id$="-modal"]:not(.hidden)');
        if (aInModal !== bInModal) continue;
        // Ignore elements clipped inside an overflow-hidden/scroll container that aren't visually crossing
        issues.push({
          type: 'overlap',
          ix: Math.round(ix),
          iy: Math.round(iy),
          a: `${a.tag}#${a.id}("${a.text}")`,
          b: `${b.tag}#${b.id}("${b.text}")`,
          aRect: a.rect,
          bRect: b.rect,
        });
      }
    }
  }

  // Check sticky header vs sticky search bar & bottom nav vs submit bar explicitly
  const searchSticky = document.getElementById('mio-doc-search')?.closest('.bg-white');
  if (hdr && searchSticky && isVisible(hdr) && isVisible(searchSticky)) {
    const hr = hdr.getBoundingClientRect();
    const sr = searchSticky.getBoundingClientRect();
    const cs = window.getComputedStyle(searchSticky);
    if (cs.position === 'sticky' && sr.top < hr.bottom - 1) {
      issues.push({ type: 'sticky_header_collision', headerBottom: hr.bottom, searchTop: sr.top });
    }
  }
  if (subBar && mobNav && isVisible(subBar) && isVisible(mobNav)) {
    const br = subBar.getBoundingClientRect();
    const nr = mobNav.getBoundingClientRect();
    if (br.bottom > nr.top + 1) {
      issues.push({ type: 'bottom_bar_collision', submitBottom: br.bottom, navTop: nr.top });
    }
  }
  return issues;
}
"""


def audit_view(page, label):
    issues = page.evaluate(OVERLAP_JS)
    print(f"  [{label}] issues={len(issues)}")
    for it in issues[:8]:
        print("   ->", it)
    return issues


def main():
    tmp_dir = tempfile.mkdtemp(prefix="exium_audit_")
    tmp_db = os.path.join(tmp_dir, "rx_audit.db")
    shutil.copy2(ORIG_DB, tmp_db)
    os.environ["RX_DB_PATH"] = tmp_db
    sys.path.insert(0, ROOT_DIR)
    import app as app_mod

    conn = sqlite3.connect(tmp_db)
    conn.row_factory = sqlite3.Row
    row = conn.execute("""
        SELECT t.sap_code AS terr_sap, t.mio_sap, t.pin_last4 AS mio_pin,
               r.head_sap AS rh_sap, r.pin_last4 AS rh_pin,
               z.head_sap AS zh_sap, z.pin_last4 AS zh_pin
        FROM territories t
        JOIN regions r ON r.sap_code = t.region_sap
        JOIN zones z ON z.sap_code = t.zone_sap
        WHERE t.mio_sap != '0' AND t.mio_sap != ''
        LIMIT 1
    """).fetchone()
    conn.close()

    server = make_server("127.0.0.1", 8097, app_mod.app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    time.sleep(0.3)

    total_issues = 0
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            for vp in [{"width": 360, "height": 740}, {"width": 390, "height": 844}, {"width": 1280, "height": 800}]:
                tag = f"{vp['width']}x{vp['height']}"
                print(f"\n=== Viewport {tag} ===")
                ctx = browser.new_context(viewport=vp)
                p = ctx.new_page()
                p.goto("http://127.0.0.1:8097", wait_until="networkidle")
                total_issues += len(audit_view(p, f"{tag} Login Initial"))

                p.click("#role-btn-MIO")
                p.fill("#sap-lookup-input", row["mio_sap"])
                p.wait_for_selector("#login-pin-section:not(.hidden)")
                total_issues += len(audit_view(p, f"{tag} Login PIN"))

                p.fill("#login-pin-input", row["mio_pin"])
                p.click("#login-submit-btn")
                p.wait_for_selector("#mio-workspace:not(.hidden)")
                p.wait_for_selector("#mio-doctors-list > div")
                # Type a long search query to test search Clear button overlap!
                p.fill("#mio-doc-search", "Professor Doctor Long Search Query Test Overlap")
                total_issues += len(audit_view(p, f"{tag} MIO Entry Top + Search"))
                p.fill("#mio-doc-search", "")
                p.wait_for_timeout(150)

                # Scroll down and audit sticky header vs sticky search bar vs doctor cards vs bottom bar!
                p.evaluate("window.scrollTo(0, 420)")
                p.wait_for_timeout(200)
                total_issues += len(audit_view(p, f"{tag} MIO Entry Scrolled"))

                # Submit 2 Rx so RH has pending entries to expand & edit
                p.evaluate("window.scrollTo(0, 0)")
                p.locator("#mio-doctors-list button:has-text('+')").first.click()
                p.click("#mio-submit-btn")
                p.wait_for_timeout(400)

                p.locator("button:has-text('My History'):visible").first.click()
                p.wait_for_selector("#mio-tab-history:not(.hidden)")
                p.wait_for_timeout(300)
                total_issues += len(audit_view(p, f"{tag} MIO History"))

                # RH View
                p.click("button:has-text('Logout')")
                p.wait_for_selector("#login-view:not(.hidden)")
                p.click("#role-btn-RH")
                p.fill("#sap-lookup-input", row["rh_sap"])
                p.wait_for_selector("#login-pin-section:not(.hidden)")
                p.fill("#login-pin-input", row["rh_pin"])
                p.click("#login-submit-btn")
                p.wait_for_selector("#rh-workspace:not(.hidden)")
                p.wait_for_selector("#rh-queue-list > div")
                total_issues += len(audit_view(p, f"{tag} RH Queue"))

                p.locator("button:has-text('Review / Edit')").first.click()
                p.wait_for_selector("button:has-text('Save & Approve All')")
                total_issues += len(audit_view(p, f"{tag} RH Expanded Edit"))

                # Reports View (ZH)
                p.click("button:has-text('Logout')")
                p.wait_for_selector("#login-view:not(.hidden)")
                p.click("#role-btn-ZH")
                p.fill("#sap-lookup-input", row["zh_sap"])
                p.wait_for_selector("#login-pin-section:not(.hidden)")
                p.fill("#login-pin-input", row["zh_pin"])
                p.click("#login-submit-btn")
                p.wait_for_selector("#reports-workspace:not(.hidden)")
                p.wait_for_selector("#rep-kpis > div")
                total_issues += len(audit_view(p, f"{tag} ZH Reports Summary"))

                p.click("#rep-subtab-hierarchy")
                p.wait_for_timeout(200)
                total_issues += len(audit_view(p, f"{tag} ZH Reports Hierarchy"))

                p.click("#rep-subtab-doctors")
                p.wait_for_timeout(300)
                total_issues += len(audit_view(p, f"{tag} ZH Reports Doctors"))

                ctx.close()
            browser.close()
    finally:
        server.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)
    print(f"\nTOTAL ISSUES FOUND: {total_issues}")


if __name__ == "__main__":
    main()
